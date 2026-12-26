import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { isanoPhotoReadings, type IsanoLanguage } from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { callAi, type ReadingPhotoResult } from './ai-client.service';
import { hasConsent } from './consent.service';
import { getFileRow, readFile, removeFile, scanStoredFile, storeFile, type UploadedFile } from './file.service';
import { contentRef, photoContent, screenPatientText, textOf } from './isano-content.service';
import { MEASUREMENT_TYPES } from './measurement.service';

// Isano photo entry: the patient photographs the screen of a home device (blood pressure monitor,
// glucometer, thermometer, scale, pulse oximeter). The photo is stored like any upload (encrypted,
// malware-scanned before anything reads it), the AI reads the numbers, and the patient checks or
// corrects them before saving through POST /patient/measurements (source 'photo', fileId).
// Nothing is saved as a reading here.

export interface PhotoSuggestion {
  type: string;
  values: { value: number; value2?: number };
  unit: string;
  takenAt?: string;
  confidence: 'high' | 'medium' | 'low';
}

const NOTES: Record<string, Record<IsanoLanguage, string>> = {
  noAi: {
    en: 'Reading photos needs AI assistance. Type the numbers from the screen yourself, or turn on AI assistance in your privacy choices.',
    fr: "La lecture des photos nécessite l'assistance IA. Saisissez vous-même les chiffres de l'écran, ou activez l'assistance IA dans vos choix de confidentialité.",
    rw: "Gusoma amafoto bisaba ubufasha bwa AI. Andika imibare iri kuri ecran wowe ubwawe, cyangwa ufungure ubufasha bwa AI mu mahitamo yawe y'ibanga.",
  },
  unavailable: {
    en: 'Reading photos is not available right now. Type the numbers from the screen yourself.',
    fr: "La lecture des photos n'est pas disponible pour le moment. Saisissez vous-même les chiffres de l'écran.",
    rw: 'Gusoma amafoto ntibishoboka ubu. Andika imibare iri kuri ecran wowe ubwawe.',
  },
  blocked: {
    en: 'This photo did not pass the safety check, so it was not read. Take a new photo or type the numbers yourself.',
    fr: "Cette photo n'a pas passé le contrôle de sécurité, elle n'a donc pas été lue. Prenez une nouvelle photo ou saisissez les chiffres vous-même.",
    rw: "Iyi foto ntiyatsinze isuzuma ry'umutekano, bityo ntiyasomwe. Fata indi foto cyangwa wandike imibare wowe ubwawe.",
  },
  notDevice: {
    en: 'I could not find a measuring device screen in this photo. Take a photo of the screen only, or type the numbers yourself.',
    fr: "Je n'ai pas trouvé d'écran d'appareil de mesure sur cette photo. Photographiez seulement l'écran, ou saisissez les chiffres vous-même.",
    rw: 'Sinabonye ecran y’igikoresho gipima muri iyi foto. Fotora ecran gusa, cyangwa wandike imibare wowe ubwawe.',
  },
  check: {
    en: 'Check these numbers against the screen and correct them before you save.',
    fr: "Comparez ces chiffres avec l'écran et corrigez-les avant d'enregistrer.",
    rw: 'Genzura iyi mibare uyigereranya n’iri kuri ecran, uyikosore mbere yo kubika.',
  },
};

/** Checks a suggested reading against the device list and the physical limits. Pure, for tests. */
export const checkSuggestion = (reading: ReadingPhotoResult['reading'], allowedTypes: string[]): PhotoSuggestion | null => {
  if (!reading || !allowedTypes.includes(reading.type)) return null;
  const type = MEASUREMENT_TYPES[reading.type];
  if (!type || !type.units.includes(reading.unit)) return null;
  const canonical = type.toCanonical?.[reading.unit]?.(reading.value) ?? reading.value;
  if (canonical < type.range.hardMin || canonical > type.range.hardMax) return null;
  if (type.second) {
    if (reading.value2 === null || reading.value2 < type.second.range.hardMin || reading.value2 > type.second.range.hardMax || reading.value2 >= reading.value) return null;
  } else if (reading.value2 !== null) return null;
  const takenAt = reading.takenAt && !Number.isNaN(Date.parse(reading.takenAt)) && Date.parse(reading.takenAt) <= Date.now() + 600_000 ? new Date(reading.takenAt).toISOString() : undefined;
  return {
    type: reading.type,
    values: type.second ? { value: reading.value, value2: reading.value2 as number } : { value: reading.value },
    unit: reading.unit,
    ...(takenAt ? { takenAt } : {}),
    confidence: reading.confidence,
  };
};

export const readPhoto = async (patientUserId: string, upload: UploadedFile | undefined, language: IsanoLanguage = 'en') => {
  const stored = await storeFile({ purpose: 'reading_photo', ownerUserId: patientUserId, subjectUserId: patientUserId, file: upload });
  if (!['image/jpeg', 'image/png'].includes(stored.contentType)) {
    await removeFile(stored.fileId, patientUserId).catch(() => undefined);
    throw new ValidationError('Upload a JPEG or PNG photo of the device screen');
  }
  const content = photoContent();
  const record = async (outcome: string, suggestion: PhotoSuggestion | null, runId: string | null = null) => {
    try {
      await db.insert(isanoPhotoReadings).values({ patientUserId, fileId: stored.fileId, runId, contentVersion: content ? contentRef(content) : 'none', suggestion, outcome });
    } catch (error) {
      logger.error(`Photo reading could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const result = (suggestion: PhotoSuggestion | null, note: string) => ({ fileId: stored.fileId, suggestion, note });

  // The scan runs now, so the photo is never read before it passed.
  if (stored.scanStatus === 'pending') {
    try {
      await scanStoredFile(stored.fileId);
    } catch (error) {
      logger.warn(`Reading photo scan failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const scanned = await getFileRow(stored.fileId);
  const clean = scanned?.scanStatus === 'clean' || (scanned?.scanStatus === 'not_scanned' && config.storage.scan === 'none');
  if (!clean) {
    await record('blocked', null);
    return result(null, NOTES.blocked[language]);
  }
  if (!content) {
    await record('content_unavailable', null);
    return result(null, NOTES.unavailable[language]);
  }
  if (!(await hasConsent(patientUserId, 'ai_assistance'))) {
    await record('no_consent', null);
    return result(null, NOTES.noAi[language]);
  }
  const { data } = await readFile(stored.fileId);
  const types = content.devices.map((d) => d.type).filter((t) => MEASUREMENT_TYPES[t]);
  const outcome = await callAi(
    'reading_photo',
    {
      image: { id: stored.fileId, contentType: stored.contentType, data: data.toString('base64') },
      deviceTypes: content.devices
        .filter((d) => MEASUREMENT_TYPES[d.type])
        .map((d) => ({ type: d.type, label: textOf(d.label, 'en'), device: d.device, units: MEASUREMENT_TYPES[d.type].units, twoValues: Boolean(MEASUREMENT_TYPES[d.type].second) })),
      content: { id: content.id, version: content.version },
      language,
    },
    { intakeId: null, patientUserId, contentVersion: contentRef(content) },
  );
  if (!outcome.ok) {
    await record(`ai_failed:${outcome.code}`.slice(0, 30), null, outcome.runId);
    return result(null, NOTES.unavailable[language]);
  }
  if (!outcome.result.isDevice) {
    await record('not_a_device', null, outcome.runId);
    return result(null, NOTES.notDevice[language]);
  }
  const suggestion = checkSuggestion(outcome.result.reading, types);
  await record(suggestion ? 'suggested' : 'unreadable', suggestion, outcome.runId);
  const aiNote = outcome.result.note.trim();
  // The AI's own note is shown only in English sessions and only when it passes the text screen.
  const note = aiNote && language === 'en' && !screenPatientText(aiNote) ? aiNote : NOTES.check[language];
  return result(suggestion, suggestion ? note : aiNote && !screenPatientText(aiNote) ? aiNote : NOTES.unavailable[language]);
};

/** A photo reading may only name the patient's own photo that passed the malware check. */
export const assertPhotoFile = async (patientUserId: string, fileId: string) => {
  const file = await getFileRow(fileId);
  if (!file || file.deletedAt || file.purpose !== 'reading_photo' || file.ownerUserId !== patientUserId) throw new NotFoundError('Photo');
  const clean = file.scanStatus === 'clean' || (file.scanStatus === 'not_scanned' && config.storage.scan === 'none');
  if (!clean) throw new ConflictError('This photo has not passed the safety check');
};
