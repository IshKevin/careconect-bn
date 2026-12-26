import fs from 'fs';
import path from 'path';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { releaseCheck } from './clinical-release.service';
import type { IsanoLanguage } from '../db/schemas';

// Isano's clinical content (isanomed-clinical/clinical-content/isano-companion and reading-photo, DRAFT)
// and the deterministic checks that do not involve the AI:
//  - warning-sign and crisis phrases, matched in the patient's own words BEFORE the AI sees them;
//  - the screen for patient-facing AI text: no medicine names, doses or diagnosis wording. A hit
//    means the AI text is not shown (the fixed fallback text is used instead).
// Pure functions where possible, so they are unit-tested without a database.

type Localized = { en: string; fr?: string | null; rw?: string | null };
type PhraseList = { en: string[]; fr?: string[]; rw?: string[] };

export interface CompanionContent {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  questionLists: { graph: string; questionIds: string[] }[];
  warningSignPhrases: Record<string, PhraseList>;
  crisisPhrases: PhraseList;
  texts: Record<
    'welcome' | 'noAi' | 'noAiNoConsent' | 'guidedAck' | 'guidedDone' | 'aiFallback' | 'redFlag' | 'crisis' | 'possibleDanger' | 'summaryNoAi' | 'aiNotice',
    Localized
  >;
}

export interface PhotoContent {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  devices: { type: string; device: string; label: Localized }[];
}

const cache = new Map<string, unknown>();

const loadContent = <T extends { id: string; version: string }>(ref: string, check: (doc: T) => boolean): T | null => {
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

/** The companion content, or null when it is missing or not released (drafts refused in production). */
export const companionContent = (): CompanionContent | null => {
  const doc = loadContent<CompanionContent>(config.clinicalContent.isanoCompanion, (d) => Array.isArray(d.questionLists) && !!d.texts && !!d.warningSignPhrases);
  return doc && releaseCheck(doc).usable ? doc : null;
};

/**
 * Warning-sign phrases are a safety net: they are used even when the content is not released, so a
 * patient describing an emergency always gets the safety reply. (Content that cannot be read at all
 * falls back to the minimal built-in list below.)
 */
const phraseSource = (): CompanionContent | null =>
  loadContent<CompanionContent>(config.clinicalContent.isanoCompanion, (d) => !!d.warningSignPhrases && !!d.crisisPhrases);

export const photoContent = (): PhotoContent | null => {
  const doc = loadContent<PhotoContent>(config.clinicalContent.readingPhoto, (d) => Array.isArray(d.devices) && d.devices.length > 0);
  return doc && releaseCheck(doc).usable ? doc : null;
};

/** For tests. */
export const clearIsanoContentCache = () => cache.clear();

export const contentRef = (doc: { id: string; version: string }) => `${doc.id}@${doc.version}`;

export const textOf = (value: Localized | undefined, language: IsanoLanguage, fields: Record<string, string | number> = {}): string => {
  const raw = (value && (value[language] || value.en)) || '';
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => (k in fields ? String(fields[k]) : `{${k}}`));
};

// ---------------------------------------------------------------------------------------------
// Deterministic warning-sign and crisis matching (before and independent of the AI)
// ---------------------------------------------------------------------------------------------

/** Lower case, accents kept, apostrophes unified, whitespace collapsed. */
export const normalise = (text: string) =>
  ` ${text.toLowerCase().replace(/[\u2018\u2019\u02bc`]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;

const contains = (haystack: string, phrase: string) => haystack.includes(` ${normalise(phrase).trim()} `);

// Used only when the content file cannot be read at all: the safe direction is to keep checking.
const BUILT_IN_SIGNS: Record<string, string[]> = {
  chest_pain: ['chest pain'],
  difficulty_breathing: ["can't breathe", 'cannot breathe', 'difficulty breathing'],
  fainting: ['fainted', 'passed out'],
  severe_bleeding: ['heavy bleeding', 'bleeding heavily'],
  stroke_signs: ['face drooping', 'slurred speech'],
  confusion: ['suddenly confused'],
  seizure: ['seizure', 'convulsion'],
};
const BUILT_IN_CRISIS = ['kill myself', 'suicide', 'end my life', 'want to die', 'hurt myself'];

export interface SafetyMatch {
  warningSigns: string[];
  crisis: boolean;
}

/** Every language's phrases are checked, whatever the session language (people mix languages). */
export const matchSafety = (text: string, content: Pick<CompanionContent, 'warningSignPhrases' | 'crisisPhrases'> | null = phraseSource()): SafetyMatch => {
  const t = normalise(text);
  const all = (list: PhraseList | string[] | undefined) => (Array.isArray(list) ? list : [...(list?.en ?? []), ...(list?.fr ?? []), ...(list?.rw ?? [])]);
  const signs = content ? Object.entries(content.warningSignPhrases).map(([k, v]) => [k, all(v)] as const) : Object.entries(BUILT_IN_SIGNS);
  const warningSigns = signs.filter(([, phrases]) => phrases.some((p) => contains(t, p))).map(([k]) => k);
  const crisis = all(content ? content.crisisPhrases : BUILT_IN_CRISIS).some((p) => contains(t, p));
  return { warningSigns, crisis };
};

// ---------------------------------------------------------------------------------------------
// Screen for patient-facing AI text (the AI service checks the same; this is the second line)
// ---------------------------------------------------------------------------------------------

const DOSING = [
  /\b\d+(?:[.,]\d+)?\s?(?:mg|mcg|µg|g|ml|millilitres?|milliliters?|tablets?|tabs?|capsules?|caps?|drops?|puffs?|units?|iu)\b/i,
  /\b(?:once|twice|three times|four times|\d+ times)\s+(?:a|per|each)\s+day\b/i,
  /\b(?:once|twice) daily\b/i,
  /\bevery \d+\s*(?:hours?|hrs?)\b/i,
  /\b(?:dose|dosage|doses)\b/i,
  /\b(?:fois par jour|comprimés?|gélules?)\b/i,
];
const DIAGNOSIS = [
  /(?<!\b(?:if|when|do|did|whether|since)\s)\byou (?:have|'ve got|have got|are suffering from|suffer from)\s+(?:a |an |the )?(?!told|said|mentioned|been|had|to\b|not\b|no\b|any\b|some\b|a question|questions|readings?|added|shared|recorded|entered|asked|noted)/i,
  /\byou(?:'re| are) (?:probably |likely )?(?:diabetic|hypertensive|anaemic|anemic|asthmatic|infected)\b/i,
  /\bdiagnos/i,
  /\b(?:it|this) (?:is|sounds|looks) (?:probably|likely|like)\s+(?:a |an )?(?:infection|malaria|flu|covid|pneumonia|diabetes|hypertension|migraine|cancer|stroke|heart attack)\b/i,
  /\bvous avez (?:un|une|le|la|du|des)\s+(?:infection|paludisme|grippe|diabète|hypertension|cancer)/i,
];
const MEDICINE_WORDS = /\b(?:take|start|stop|use|try|increase|decrease|double)\s+(?:your |some |an? )?(?:medicine|medication|tablets?|pills?|antibiotics?|painkillers?|inhaler)\b/i;

/** Medicine names from the clinical medicines lists (every version and status: refusing more is safe). */
let catalogNames: string[] | null = null;
export const medicineNames = (): string[] => {
  if (catalogNames) return catalogNames;
  const names = new Set<string>();
  try {
    const dir = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'clinical-content', 'medicines');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as { medicines?: { name?: string }[] };
      for (const m of doc.medicines ?? []) for (const part of String(m.name ?? '').split('+')) if (part.trim().length >= 3) names.add(part.trim().toLowerCase());
    }
  } catch (error) {
    logger.error(`Medicine names for the Isano text screen could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A small built-in list so the screen never runs empty.
  for (const n of ['paracetamol', 'ibuprofen', 'amoxicillin', 'aspirin', 'metformin', 'amlodipine', 'artemether', 'lumefantrine', 'diclofenac', 'omeprazole', 'salbutamol', 'insulin', 'prednisolone', 'ciprofloxacin', 'metronidazole', 'doxycycline', 'cotrimoxazole', 'quinine', 'tramadol', 'codeine']) names.add(n);
  catalogNames = [...names];
  return catalogNames;
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export type ScreenProblem = 'medicine_name' | 'dosing' | 'diagnosis' | 'medicine_instruction';

/** Returns what is wrong with a patient-facing text, or null when it may be shown. */
export const screenPatientText = (text: string, extraNames: string[] = []): ScreenProblem | null => {
  const names = [...medicineNames(), ...extraNames.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 3)];
  if (names.some((n) => new RegExp(`(^|[^\\p{L}])${escape(n)}($|[^\\p{L}])`, 'iu').test(text))) return 'medicine_name';
  if (DOSING.some((r) => r.test(text))) return 'dosing';
  if (DIAGNOSIS.some((r) => r.test(text))) return 'diagnosis';
  if (MEDICINE_WORDS.test(text)) return 'medicine_instruction';
  return null;
};

/** The first words of the patient's own medicine names, so the AI cannot repeat them either. */
export const ownMedicineWords = (names: string[]) =>
  [...new Set(names.flatMap((n) => [n.split(/[\d(]/)[0].trim(), n.split(/\s+/)[0]]).map((w) => w.trim()).filter((w) => w.length >= 3))];
