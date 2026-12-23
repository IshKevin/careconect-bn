import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { BaseError, NotFoundError } from '../utils/errors';
import { approvalRecord, releaseCheck, type ReleaseState } from './clinical-release.service';
import { evaluateRuleSet, loadRuleSet, type Evaluation, type Facts } from './rules-engine.service';

// Content for PD08 health education, PD09 wellbeing check-ins and EM04 the crisis pathway. All of it
// lives in isanomed-clinical and is checked by its scripts/validate.py; the same release rule as every
// other clinical content applies (clinical-release.service): drafts only where
// ALLOW_DRAFT_CLINICAL_CONTENT is true, approved content only with its approval record.

export class ContentUnavailableError extends BaseError {
  constructor(message: string) {
    super(message, 503, 'CONTENT_UNAVAILABLE');
  }
}

const root = () => path.resolve(process.cwd(), config.clinicalContent.dir);
const localized = z.object({ en: z.string().min(1), rw: z.string().min(1).nullable().optional() });
const SAFE_ID = /^[a-z0-9-]+$/;
const SAFE_VERSION = /^\d+\.\d+\.\d+$/;
export const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
export const textIn = (value: { en?: string; rw?: string | null } | null | undefined, language: string) =>
  (language === 'rw' && value?.rw) || value?.en || '';
const compareVersions = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

// ---------------------------------------------------------------- PD08 health education

const articleSchema = z.object({
  id: z.string().regex(SAFE_ID),
  version: z.string().regex(SAFE_VERSION),
  status: z.enum(['draft', 'approved', 'retired']),
  statusNote: z.string().optional(),
  owner: z.object({ name: z.string().min(1), role: z.string().min(1) }),
  reviewDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  languages: z.array(z.string()),
  topics: z.array(z.string()).default([]),
  title: localized,
  summary: localized,
  body: z.array(localized).min(1),
});
export type Article = z.infer<typeof articleSchema>;

interface LoadedArticle {
  doc: Article;
  fingerprint: string;
}

/** Every readable article file, newest version first per id. Unreadable files are logged and skipped. */
export const readLibrary = (): LoadedArticle[] => {
  const dir = path.join(root(), 'health-education');
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(dir).filter((d) => SAFE_ID.test(d));
  } catch {
    logger.warn(`Health education folder ${dir} not found`);
    return [];
  }
  const out: LoadedArticle[] = [];
  for (const id of ids) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(path.join(dir, id)).filter((f) => /^\d+\.\d+\.\d+\.json$/.test(f));
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(dir, id, file));
        const doc = articleSchema.parse(JSON.parse(raw.toString('utf8')));
        if (doc.id !== id || `${doc.version}.json` !== file) throw new Error('id or version does not match the file name');
        out.push({ doc, fingerprint: createHash('sha256').update(raw).digest('hex') });
      } catch (error) {
        logger.error(`Health education ${id}/${file} could not be used: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return out.sort((a, b) => a.doc.id.localeCompare(b.doc.id) || compareVersions(b.doc.version, a.doc.version));
};

/** Patients see an item only when it may be used here (approved, or a draft where drafts are allowed) and is not past its review date. */
export const articleVisible = (doc: Pick<Article, 'id' | 'version' | 'status' | 'reviewDate'>, today: string, allowDraft = config.clinicalContent.allowDraft) =>
  releaseCheck(doc, allowDraft).usable && doc.reviewDate >= today;

/** The version of each item a patient may read now: the newest visible one. */
export const visibleArticles = (today = kigaliToday(), allowDraft = config.clinicalContent.allowDraft): Article[] => {
  const chosen = new Map<string, Article>();
  for (const { doc } of readLibrary()) {
    if (chosen.has(doc.id)) continue;
    if (articleVisible(doc, today, allowDraft)) chosen.set(doc.id, doc);
  }
  return [...chosen.values()];
};

const articleView = (doc: Article, language: string, full: boolean) => ({
  itemId: doc.id,
  version: doc.version,
  title: textIn(doc.title, language),
  summary: textIn(doc.summary, language),
  topics: doc.topics,
  reviewDate: doc.reviewDate,
  owner: doc.owner.name,
  // Drafts are only served where drafts are allowed (development); the app says so plainly.
  draft: doc.status !== 'approved',
  language: language === 'rw' && doc.title.rw ? 'rw' : 'en',
  ...(full ? { body: doc.body.map((p) => textIn(p, language)) } : {}),
});

export const listArticles = (language = 'en') => {
  const items = visibleArticles();
  return {
    available: items.length > 0,
    // Said plainly in production, where drafts are refused and nothing is approved yet.
    message: items.length ? null : 'Health articles are not available yet. They will appear here once clinicians have reviewed them.',
    items: items.map((doc) => articleView(doc, language, false)),
  };
};

export const findArticle = (itemId: string): Article => {
  if (!SAFE_ID.test(itemId)) throw new NotFoundError('Article');
  const doc = visibleArticles().find((a) => a.id === itemId);
  if (!doc) throw new NotFoundError('Article');
  return doc;
};

export const getArticle = (itemId: string, language = 'en') => articleView(findArticle(itemId), language, true);

/** The text the AI may explain: exactly what the patient sees (AI08). */
export const articleSourceText = (doc: Article, language: string) => ({
  title: textIn(doc.title, language),
  paragraphs: [textIn(doc.summary, language), ...doc.body.map((p) => textIn(p, language))],
});

/** PD08 admin view: every item and version, its owner and review date, what is overdue and what patients see. */
export const libraryOverview = (today = kigaliToday()) => {
  const allowDraft = config.clinicalContent.allowDraft;
  const loaded = readLibrary();
  const shown = new Map(visibleArticles(today, allowDraft).map((a) => [a.id, a.version]));
  const days = (date: string) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  const items = loaded.map(({ doc, fingerprint }) => {
    const check = releaseCheck(doc, allowDraft);
    return {
      itemId: doc.id,
      version: doc.version,
      title: doc.title.en,
      status: doc.status,
      state: check.state as ReleaseState,
      owner: doc.owner,
      reviewDate: doc.reviewDate,
      daysUntilReview: days(doc.reviewDate),
      overdue: doc.reviewDate < today,
      languages: doc.languages,
      translated: { rw: Boolean(doc.title.rw) && doc.body.every((p) => Boolean(p.rw)) },
      shownToPatients: shown.get(doc.id) === doc.version,
      approval: doc.status === 'approved' ? approvalRecord(doc.id, doc.version) : null,
      statusNote: doc.statusNote ?? null,
      fingerprint,
    };
  });
  return {
    today,
    draftsAllowed: allowDraft,
    items,
    summary: {
      total: items.length,
      shown: items.filter((i) => i.shownToPatients).length,
      overdue: items.filter((i) => i.overdue && i.status !== 'retired').length,
      dueWithin30Days: items.filter((i) => !i.overdue && i.daysUntilReview <= 30 && i.status !== 'retired').length,
      drafts: items.filter((i) => i.status === 'draft').length,
    },
  };
};

// ---------------------------------------------------------------- PD09 wellbeing check-in

const checkinOption = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,64}$/),
  text: localized,
  crisisFlag: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
  referral: z.boolean().optional(),
});
const checkinQuestion = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,64}$/),
  order: z.number().int(),
  type: z.enum(['single', 'scale']),
  required: z.boolean(),
  text: localized,
  options: z.array(checkinOption).optional(),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
});
const checkinSchema = z.object({
  id: z.string().regex(SAFE_ID),
  version: z.string().regex(SAFE_VERSION),
  status: z.enum(['draft', 'approved', 'retired']),
  licenceNote: z.string().min(1),
  languages: z.array(z.string()),
  title: localized,
  intro: localized,
  questions: z.array(checkinQuestion).min(1),
});
export type WellbeingCheckinContent = z.infer<typeof checkinSchema>;

let checkinCache: { ref: string; doc: WellbeingCheckinContent } | null = null;

/** The configured check-in. Throws ContentUnavailableError when it may not be used here. */
export const loadCheckin = (opts: { allowDraft?: boolean } = {}): WellbeingCheckinContent => {
  const ref = config.clinicalContent.wellbeingCheckin;
  if (checkinCache?.ref !== ref) {
    const [id, version] = ref.split('@');
    const file = path.join(root(), 'wellbeing', 'check-ins', id, `${version}.json`);
    try {
      const doc = checkinSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (doc.id !== id || doc.version !== version) throw new Error('id or version does not match the file name');
      doc.questions.sort((a, b) => a.order - b.order);
      checkinCache = { ref, doc };
    } catch (error) {
      logger.error(`Wellbeing check-in ${ref} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      throw new ContentUnavailableError('Wellbeing check-ins are not available right now.');
    }
  }
  const doc = checkinCache.doc;
  if (!releaseCheck(doc, opts.allowDraft ?? config.clinicalContent.allowDraft).usable) {
    throw new ContentUnavailableError('Wellbeing check-ins are not available yet. They are waiting for clinical approval of their questions.');
  }
  return doc;
};

export const checkinForClient = (doc: WellbeingCheckinContent, language = 'en') => ({
  contentRef: `${doc.id}@${doc.version}`,
  draft: doc.status !== 'approved',
  title: textIn(doc.title, language),
  intro: textIn(doc.intro, language),
  questions: doc.questions.map((q) => ({
    id: q.id,
    type: q.type,
    required: q.required,
    text: textIn(q.text, language),
    ...(q.type === 'scale' ? { min: q.min ?? 0, max: q.max ?? 10 } : {}),
    // crisisFlag is not sent: the server alone decides what an answer starts (EM04).
    options: (q.options ?? []).map((o) => ({ id: o.id, text: textIn(o.text, language), referral: o.referral === true })),
  })),
});

/** Checks every answer; returns what to store, crisis flags and whether the patient asked to be contacted. */
export const assessCheckinAnswers = (doc: WellbeingCheckinContent, answers: Record<string, unknown>) => {
  const errors: { field: string; message: string }[] = [];
  const stored: Record<string, string | number> = {};
  const flags = new Set<string>();
  let wantsContact = false;
  for (const key of Object.keys(answers)) {
    if (!doc.questions.some((q) => q.id === key)) errors.push({ field: key, message: 'Unknown question' });
  }
  for (const q of doc.questions) {
    const value = answers[q.id];
    if (value === undefined || value === null || value === '') {
      if (q.required) errors.push({ field: q.id, message: 'This question needs an answer' });
      continue;
    }
    if (q.type === 'single') {
      const option = (q.options ?? []).find((o) => o.id === value);
      if (!option) {
        errors.push({ field: q.id, message: 'Choose one of the listed answers' });
        continue;
      }
      stored[q.id] = option.id;
      if (option.crisisFlag) flags.add(option.crisisFlag);
      if (option.referral) wantsContact = true;
    } else {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isInteger(n) || n < (q.min ?? 0) || n > (q.max ?? 10)) {
        errors.push({ field: q.id, message: `Choose a whole number from ${q.min ?? 0} to ${q.max ?? 10}` });
        continue;
      }
      stored[q.id] = n;
    }
  }
  return { errors, stored, crisisFlags: [...flags].sort(), wantsContact };
};

/** The answers in words, for the patient and (if shared) the care team. */
export const describeAnswers = (doc: WellbeingCheckinContent | null, answers: Record<string, string | number>, language = 'en') =>
  Object.entries(answers).map(([questionId, value]) => {
    const q = doc?.questions.find((x) => x.id === questionId);
    const option = q?.options?.find((o) => o.id === value);
    return {
      questionId,
      question: q ? textIn(q.text, language) : questionId,
      answer: option ? textIn(option.text, language) : String(value),
    };
  });

/** For describing stored answers: the check-in version that asked them, whatever its status now. */
export const readCheckinVersion = (ref: string): WellbeingCheckinContent | null => {
  const [id, version] = ref.split('@');
  if (!SAFE_ID.test(id ?? '') || !SAFE_VERSION.test(version ?? '')) return null;
  if (checkinCache?.ref === ref) return checkinCache.doc;
  try {
    return checkinSchema.parse(JSON.parse(fs.readFileSync(path.join(root(), 'wellbeing', 'check-ins', id, `${version}.json`), 'utf8')));
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- EM04 crisis pathway

/** Crisis rules for check-in flags and "I need help now". Null rule set when they cannot be used here. */
export const evaluateCrisis = (facts: Facts, profile: { ageBand?: string; sex?: string } = {}): Evaluation => {
  const ruleSet = loadRuleSet(config.clinicalContent.crisisRules);
  if (!ruleSet) return { ruleSet: null, applies: false, level: 'information', matched: [] };
  return evaluateRuleSet(ruleSet, facts, profile);
};

const supportSchema = z.object({
  id: z.literal('crisis-support'),
  version: z.string().regex(SAFE_VERSION),
  status: z.enum(['draft', 'approved', 'retired']),
  languages: z.array(z.string()),
  screen: z.object({ title: localized, body: localized, whileYouWait: localized }),
  helplines: z.array(z.object({ name: localized, number: z.string().regex(/^\+?\d{2,15}$/), hours: localized.optional() })),
});

/** Shown when the approved wording is not available: only the emergency number, nothing invented. */
export const FALLBACK_CRISIS_SCREEN = {
  title: 'Help is being arranged',
  body: 'We have asked a person from IsanoMed to contact you. If you are in danger now, call {emergencyNumber}.',
  whileYouWait: 'If you can, stay with someone you trust, or call one of your emergency contacts.',
};

/** The crisis screen's words and approved helplines. Falls back to fixed text and no helplines. */
export const crisisSupport = (language = 'en', emergencyNumber = '912') => {
  const version = config.clinicalContent.crisisSupportVersion;
  const fill = (text: string) => text.replace(/\{emergencyNumber\}/g, emergencyNumber).replace(/\b912\b/g, emergencyNumber);
  try {
    const doc = supportSchema.parse(JSON.parse(fs.readFileSync(path.join(root(), 'wellbeing', 'crisis-support', `${version}.json`), 'utf8')));
    if (doc.version !== version) throw new Error('version does not match the file name');
    if (releaseCheck(doc).usable) {
      return {
        contentRef: `crisis-support@${doc.version}`,
        draft: doc.status !== 'approved',
        title: textIn(doc.screen.title, language),
        body: fill(textIn(doc.screen.body, language)),
        whileYouWait: textIn(doc.screen.whileYouWait, language),
        helplines: doc.helplines.map((h) => ({ name: textIn(h.name, language), number: h.number, hours: h.hours ? textIn(h.hours, language) : null })),
      };
    }
  } catch (error) {
    logger.error(`Crisis screen content ${version} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    contentRef: null,
    draft: false,
    title: FALLBACK_CRISIS_SCREEN.title,
    body: fill(FALLBACK_CRISIS_SCREEN.body),
    whileYouWait: FALLBACK_CRISIS_SCREEN.whileYouWait,
    helplines: [] as { name: string; number: string; hours: string | null }[],
  };
};

/** For tests. */
export const clearPatientSupportCache = () => {
  checkinCache = null;
};
