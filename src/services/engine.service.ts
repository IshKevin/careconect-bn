import fs from 'fs';
import path from 'path';
import { and, desc, eq, gte } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { patientMeasurements, prescriptions, userProfiles, type EngineAssessment, type IsanoLanguage, type StoredProposal } from '../db/schemas';
import type { Facts } from '../triage/engine';
import {
  durationDaysIn,
  matchProtocols,
  ONSET_DAYS,
  symptomCodesIn,
  type ProgrammeContent,
  type ProgrammeTemplate,
  type ProtocolContent,
  type ProtocolItem,
  type ProtocolProposal,
  type VocabularyEntry,
} from '../triage/protocols';
import { releaseCheck } from './clinical-release.service';
import { checkWith, patientMedicationFacts } from './medication-safety.service';

// The engine: the deterministic part of IsanoMed that the apps label as AI. It never calls a language
// model to decide anything. This file loads the DRAFT content (treatment protocols, screening
// programme templates, the symptom vocabulary with its keyword terms) from isanomed-clinical, builds
// the facts about a patient (their words, approved-question answers, readings, age, sex, pregnancy,
// previous prescriptions, allergies and current medicines), and runs the shared matcher in
// ../triage/protocols.ts. "The algorithm proposes, the doctor signs": a proposal is only shown to
// doctors; the patient never sees a medicine name before a doctor has signed.

const DAY = 86_400_000;

type Loaded<T> = { doc: T; draft: boolean } | null;
const cache = new Map<string, unknown>();

const readContent = <T extends { id: string; version: string; status: string }>(ref: string, check: (d: T) => boolean): T | null => {
  if (cache.has(ref)) return cache.get(ref) as T | null;
  const [id, version] = ref.split('@');
  let doc: T | null = null;
  try {
    const file = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'clinical-content', id, `${version}.json`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    if (parsed.id !== id || parsed.version !== version || !check(parsed)) throw new Error('malformed');
    doc = parsed;
  } catch (error) {
    logger.error(`Clinical content ${ref} could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }
  cache.set(ref, doc);
  return doc;
};

const released = <T extends { id: string; version: string; status: string }>(doc: T | null): Loaded<T> =>
  doc && releaseCheck(doc).usable ? { doc, draft: doc.status !== 'approved' } : null;

/** The treatment protocols, or null when missing or not released (drafts refused in production). */
export const protocolContent = (): Loaded<ProtocolContent> =>
  released(readContent<ProtocolContent>(config.clinicalContent.treatmentProtocols, (d) => Array.isArray(d.protocols) && Array.isArray(d.globalExclusions)));

/** The screening programme templates, or null when missing or not released. */
export const programmeContent = (): Loaded<ProgrammeContent> =>
  released(readContent<ProgrammeContent>(config.clinicalContent.screeningProgrammes, (d) => Array.isArray(d.templates) && d.templates.length > 0));

export const templateById = (templateId: string): { template: ProgrammeTemplate; ref: string; draft: boolean } | null => {
  const c = programmeContent();
  const template = c?.doc.templates.find((t) => t.id === templateId);
  return c && template ? { template, ref: `${c.doc.id}@${c.doc.version}`, draft: c.draft } : null;
};

/** Symptom codes with their keyword terms; empty when the vocabulary cannot be used. */
export const vocabulary = (): VocabularyEntry[] => {
  const doc = readContent<{ id: string; version: string; status: string; symptoms: VocabularyEntry[] }>(config.clinicalContent.symptomVocabulary, (d) => Array.isArray(d.symptoms));
  return doc && releaseCheck(doc).usable ? doc.symptoms : [];
};

export const clearEngineContentCache = () => cache.clear();

// ---------------------------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------------------------

const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

/** Whole years and months between a date of birth and today (Kigali). Pure. */
export const ageOf = (dob: string | null | undefined, today = kigaliToday()): { years: number | null; months: number | null } => {
  if (!dob || !/^\d{4}-\d{2}-\d{2}/.test(dob)) return { years: null, months: null };
  const [y, m, d] = dob.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  let months = (ty - y) * 12 + (tm - m) - (td < d ? 1 : 0);
  if (months < 0 || months > 130 * 12) return { years: null, months: null };
  months = Math.max(0, months);
  return { years: Math.floor(months / 12), months };
};

/** Reading keys the protocols and programmes use. */
export const readingKeys = (type: string, value: number, value2: number | null): Record<string, number> =>
  type === 'blood_pressure' ? { bp_systolic: value, ...(value2 !== null ? { bp_diastolic: value2 } : {}) } : { [type]: value };

const ANSWER_SYMPTOMS: Array<[string, (v: unknown) => boolean, string]> = [
  ['fever', (v) => v === 'yes', 'fever'],
  ['cough', (v) => v === 'dry' || v === 'phlegm' || v === 'blood', 'cough'],
  ['vomiting', (v) => v === 'yes', 'vomiting'],
  ['diarrhoea', (v) => v === 'yes', 'diarrhoea'],
  ['urine_pain', (v) => v === 'yes', 'painful_urination'],
  ['rash_spreading', (v) => v === 'yes', 'rash'],
];
const PREGNANT_WORDS = /(^|[^\p{L}])(pregnant|pregnancy|enceinte|grossesse|ndatwite|inda)($|[^\p{L}])/iu;

export interface WordsAndAnswers {
  /** The patient's own words (messages, notes) and summary labels. */
  texts: string[];
  /** Answers to approved intake questions (questionId -> value). */
  answers: Record<string, unknown>;
  redFlag: boolean;
}

/** Facts from words and answers alone (pure; tests cover it). */
export const factsFromWords = (input: WordsAndAnswers, vocab: VocabularyEntry[]) => {
  const text = input.texts.filter(Boolean).join('\n');
  const symptoms = new Set(symptomCodesIn(text, vocab));
  for (const [q, test, code] of ANSWER_SYMPTOMS) if (test(input.answers[q])) symptoms.add(code);
  const onset = input.answers.onset;
  const durationDays = typeof onset === 'string' && onset in ONSET_DAYS ? ONSET_DAYS[onset] : durationDaysIn(text);
  const pregnantAnswer = input.answers.pregnant;
  const pregnant = pregnantAnswer === 'yes' || PREGNANT_WORDS.test(text) ? true : pregnantAnswer === 'no' ? false : null;
  const facts: Facts = { symptoms: [...symptoms], durationDays, durationUnknown: durationDays === null, pregnant, redFlag: input.redFlag };
  for (const [k, v] of Object.entries(input.answers)) {
    if (typeof v === 'string' || typeof v === 'number' || (Array.isArray(v) && v.every((x) => typeof x === 'string'))) facts[`answer.${k}`] = v as string | number | string[];
  }
  return facts;
};

const ABNORMAL = new Set(['low', 'high', 'urgent']);

/** Facts from the patient's record: age, sex, readings, previous prescriptions. */
export const recordFacts = async (patientUserId: string) => {
  const [[profile], readings, rx] = await Promise.all([
    db.select({ dob: userProfiles.dateOfBirth, gender: userProfiles.gender }).from(userProfiles).where(eq(userProfiles.userId, patientUserId)).limit(1),
    db
      .select()
      .from(patientMeasurements)
      .where(and(eq(patientMeasurements.patientUserId, patientUserId), gte(patientMeasurements.measuredAt, new Date(Date.now() - 30 * DAY))))
      .orderBy(desc(patientMeasurements.measuredAt))
      .limit(500),
    db
      .select({ items: prescriptions.items, signedAt: prescriptions.signedAt })
      .from(prescriptions)
      .where(and(eq(prescriptions.patientUserId, patientUserId), eq(prescriptions.status, 'signed'), gte(prescriptions.signedAt, new Date(Date.now() - 180 * DAY))))
      .orderBy(desc(prescriptions.signedAt))
      .limit(20),
  ]);
  const age = ageOf(profile?.dob ?? null);
  const gender = profile?.gender;
  const sex = gender === 'female' || gender === 'male' || gender === 'other' ? gender : 'unknown';
  const weekAgo = Date.now() - 7 * DAY;
  const latest: Record<string, number> = {};
  const abnormal = new Set<string>();
  const recentTypes = new Set<string>();
  for (const r of readings) {
    // newest first
    recentTypes.add(r.type);
    if (r.measuredAt.getTime() < weekAgo) continue;
    if (ABNORMAL.has(r.flag)) abnormal.add(r.type);
    for (const [k, v] of Object.entries(readingKeys(r.type, Number(r.value), r.value2 === null ? null : Number(r.value2)))) if (!(k in latest)) latest[k] = v;
  }
  const previousItems: ProtocolItem[] = rx.flatMap((p) =>
    p.items.map((i) => ({ medicineCode: i.medicineCode, dose: i.dose, frequency: i.frequency, durationDays: i.durationDays, quantity: i.quantity, instructions: i.instructions ?? null })),
  );
  const facts: Facts = {
    ageYears: age.years,
    ageMonths: age.months,
    sex,
    abnormalReadingCount: abnormal.size,
    abnormalReadings: [...abnormal],
    previousMedicines: [...new Set(previousItems.map((i) => i.medicineCode))],
    'recentReading.blood_pressure': recentTypes.has('blood_pressure'),
    'recentReading.blood_glucose': recentTypes.has('blood_glucose'),
  };
  for (const [k, v] of Object.entries(latest)) facts[`reading.${k}`] = v;
  return { facts, previousItems, age, sex };
};

// ---------------------------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------------------------

const NO_MEDICATION_RULES = 'Allergy and interaction rules are not available here: check the allergies and current medicines yourself.';

/**
 * Runs the protocol engine for a patient. Null when the protocols cannot be used (drafts refused in
 * production, or the file is missing): callers then show no proposal and the doctor decides alone.
 */
export const proposeTreatment = async (patientUserId: string, words: WordsAndAnswers, language: IsanoLanguage = 'en'): Promise<StoredProposal | null> => {
  const content = protocolContent();
  if (!content) return null;
  const record = await recordFacts(patientUserId);
  const fromWords = factsFromWords(words, vocabulary());
  const facts: Facts = { ...record.facts, ...fromWords };
  const ageYears = record.age.years;
  facts.pregnancyUnknown = facts.pregnant === null && record.sex === 'female' && ageYears !== null && ageYears >= 12 && ageYears <= 55;

  // Every medicine a protocol could propose, checked one by one against this patient's record.
  const codes = new Set<string>([...content.doc.protocols.flatMap((p) => p.items.map((i) => i.medicineCode)), ...record.previousItems.map((i) => i.medicineCode)]);
  const blocked: Array<{ medicineCode: string; reason: string }> = [];
  const cautions: Array<{ medicineCode: string; reason: string }> = [];
  const medicineChecks: StoredProposal['medicineChecks'] = [];
  let medicationRulesMissing = false;
  try {
    const med = await patientMedicationFacts(patientUserId);
    for (const code of codes) {
      // A repeat of the same medicine is not a duplicate of itself.
      const current = med.current.filter((c) => c.code !== code);
      const check = checkWith([code], med.allergies, current);
      if (check.status !== 'checked') {
        medicationRulesMissing = true;
        continue;
      }
      for (const f of check.findings) {
        const finding = { medicineCode: code, severity: f.severity, message: f.message };
        if (f.severity === 'serious') blocked.push({ medicineCode: code, reason: f.message });
        else cautions.push({ medicineCode: code, reason: f.message });
        medicineChecks.push(finding);
      }
    }
  } catch (error) {
    medicationRulesMissing = true;
    logger.error('Medication facts for the protocol engine could not be read', { error: error instanceof Error ? error.message : String(error) });
  }
  const proposal: ProtocolProposal = matchProtocols(content.doc, { facts, previousItems: record.previousItems, blockedMedicines: blocked, medicineCautions: cautions, language });
  if (medicationRulesMissing && proposal.items.length) proposal.cautions.push(NO_MEDICATION_RULES);
  return {
    ...proposal,
    draft: content.draft,
    at: new Date().toISOString(),
    facts: {
      symptoms: (fromWords.symptoms as string[]) ?? [],
      durationDays: (fromWords.durationDays as number | null) ?? null,
      ageYears,
      sex: record.sex,
      pregnant: (facts.pregnant as boolean | null) ?? null,
      redFlag: words.redFlag,
      abnormalReadings: (record.facts.abnormalReadings as string[]) ?? [],
    },
    medicineChecks: medicineChecks.filter((m) => proposal.items.some((i) => i.medicineCode === m.medicineCode)),
  };
};

const LEVEL_OF_OUTCOME: Record<string, EngineAssessment['level']> = { treat: 'normal', self_care: 'normal', visit: 'see_doctor', emergency: 'urgent' };

/** A short, doctor-facing assessment from a proposal (for the video call and the review queue). */
export const assessmentOf = (p: StoredProposal | null, symptomsFallback: string[] = []): EngineAssessment => {
  if (!p) {
    return {
      content: null,
      level: 'see_doctor',
      summary: 'The treatment protocols are not in use here, so the engine made no assessment.',
      reasons: [],
      symptoms: symptomsFallback,
      protocolId: null,
      draft: false,
      at: new Date().toISOString(),
    };
  }
  const hits = p.exclusionsChecked.filter((c) => c.hit).map((c) => c.reason);
  return {
    content: p.content,
    level: LEVEL_OF_OUTCOME[p.outcome] ?? 'see_doctor',
    outcome: p.outcome,
    summary: p.explanation,
    reasons: [...p.reasons, ...hits],
    symptoms: p.facts.symptoms,
    protocolId: p.protocol?.id ?? null,
    draft: p.draft,
    at: p.at,
  };
};
