import fs from 'fs';
import { releaseCheck } from './clinical-release.service';
import path from 'path';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { BaseError } from '../utils/errors';
import type { IntakeAnswerValue, IntakeProfile } from '../db/schemas/intake';

// Reads question graphs from the isanomed-clinical repository (CLINICAL_CONTENT_DIR).
// The applicability and emergency rules here must give the same results as the reference
// implementation in isanomed-clinical/scripts/validate.py; the shared test cases in
// isanomed-clinical/test-cases are run against this file by intake.test.ts.

export class IntakeUnavailableError extends BaseError {
  constructor(message: string) {
    super(message, 503, 'INTAKE_UNAVAILABLE');
  }
}

const localized = z.object({ en: z.string().min(1), rw: z.string().min(1).nullable().optional() });
const option = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,64}$/),
  text: localized,
  emergency: z.boolean().optional(),
  exclusive: z.boolean().optional(),
});
const ageBand = z.enum(['0-4', '5-17', '18-39', '40-64', '65+']);
const sex = z.enum(['female', 'male', 'other', 'unknown']);
const question = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,64}$/),
  order: z.number().int(),
  type: z.enum(['single', 'multi', 'scale', 'text']),
  required: z.boolean(),
  text: localized,
  options: z.array(option).optional(),
  min: z.number().int().optional(),
  max: z.number().int().optional(),
  maxLength: z.number().int().positive().optional(),
  appliesWhen: z
    .object({
      answerIn: z.record(z.array(z.string())).optional(),
      profileIn: z.object({ sex: z.array(sex).optional(), ageBand: z.array(ageBand).optional() }).optional(),
    })
    .optional(),
});
const graphSchema = z.object({
  id: z.string(),
  version: z.string(),
  status: z.enum(['draft', 'approved', 'retired']),
  languages: z.array(z.string()),
  warningQuestionId: z.string(),
  questions: z.array(question).min(1),
});

export type QuestionGraph = z.infer<typeof graphSchema>;
export type GraphQuestion = z.infer<typeof question>;
export type AnswerMap = Record<string, IntakeAnswerValue>;

const cache = new Map<string, QuestionGraph>();

const contentRoot = () => path.resolve(process.cwd(), config.clinicalContent.dir);

export const parseGraphRef = (ref: string) => {
  const [id, version] = ref.split('@');
  return { id, version };
};

/** Loads and checks a graph. Throws IntakeUnavailableError when it cannot be used. */
export const loadGraph = (id: string, version: string, opts: { allowDraft?: boolean } = {}): QuestionGraph => {
  const key = `${id}@${version}`;
  let graph = cache.get(key);
  if (!graph) {
    if (!/^[a-z0-9-]+$/.test(id) || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new IntakeUnavailableError('Intake questions are not configured correctly.');
    }
    const file = path.join(contentRoot(), 'question-graphs', id, `${version}.json`);
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      logger.error(`Question graph ${key} could not be read from ${file}: ${error instanceof Error ? error.message : String(error)}`);
      throw new IntakeUnavailableError('Intake questions are not available right now.');
    }
    const parsed = graphSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== id || parsed.data.version !== version) {
      logger.error(`Question graph ${key} is malformed`);
      throw new IntakeUnavailableError('Intake questions are not available right now.');
    }
    graph = { ...parsed.data, questions: [...parsed.data.questions].sort((a, b) => a.order - b.order) };
    const warning = graph.questions.find((q) => q.id === graph!.warningQuestionId);
    if (!warning || warning.type !== 'multi' || !warning.options?.some((o) => o.emergency)) {
      logger.error(`Question graph ${key} has no usable warning question`);
      throw new IntakeUnavailableError('Intake questions are not available right now.');
    }
    cache.set(key, graph);
  }
  const allowDraft = opts.allowDraft ?? config.clinicalContent.allowDraft;
  // AD08: approved content also needs its approval record.
  if (!releaseCheck(graph, allowDraft).usable) {
    throw new IntakeUnavailableError('Online intake is waiting for clinical approval of its questions. Please book an appointment directly.');
  }
  return graph;
};

export const loadIntakeGraph = () => {
  const { id, version } = parseGraphRef(config.clinicalContent.intakeGraph);
  return loadGraph(id, version);
};

/** For tests: forget loaded graphs. */
export const clearGraphCache = () => cache.clear();

export const questionById = (graph: QuestionGraph, id: string) => graph.questions.find((q) => q.id === id);

export const textFor = (value: { en?: string; rw?: string | null }, language: string): string =>
  (language === 'rw' && value.rw) || value.en || '';

/** A question applies when every condition in appliesWhen holds. */
export const applies = (q: GraphQuestion, answers: AnswerMap, profile: Partial<IntakeProfile>): boolean => {
  for (const [ref, values] of Object.entries(q.appliesWhen?.answerIn ?? {})) {
    const given = answers[ref];
    const list = Array.isArray(given) ? given : given === undefined ? [] : [String(given)];
    if (!values.some((v) => list.includes(v))) return false;
  }
  for (const [key, values] of Object.entries(q.appliesWhen?.profileIn ?? {})) {
    const actual = profile[key as keyof IntakeProfile];
    if (!actual || !(values as string[]).includes(actual)) return false;
  }
  return true;
};

/** Emergency options chosen in the warning question (deterministic; AI never decides this). */
export const emergencyOptionsChosen = (graph: QuestionGraph, answers: AnswerMap): string[] => {
  const warning = questionById(graph, graph.warningQuestionId)!;
  const chosen = answers[warning.id];
  if (!Array.isArray(chosen)) return [];
  const emergencyIds = new Set((warning.options ?? []).filter((o) => o.emergency).map((o) => o.id));
  return chosen.filter((c) => emergencyIds.has(c)).sort();
};

/** Required questions that apply and are not yet answered, in graph order. */
export const remainingRequired = (graph: QuestionGraph, answers: AnswerMap, profile: Partial<IntakeProfile>) =>
  graph.questions.filter((q) => q.required && !(q.id in answers) && applies(q, answers, profile));

/** Optional questions that apply and are not yet answered, in graph order (the AI's candidates). */
export const remainingOptional = (graph: QuestionGraph, answers: AnswerMap, profile: Partial<IntakeProfile>) =>
  graph.questions.filter((q) => !q.required && !(q.id in answers) && applies(q, answers, profile));

export class AnswerError extends Error {}

/**
 * Checks an answer against its question and returns the stored value and the text the patient saw.
 * Returns null for a skipped optional question.
 */
export const normalizeAnswer = (
  q: GraphQuestion,
  value: unknown,
  language: string,
): { answer: IntakeAnswerValue; answerText: string } | null => {
  const empty = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  if (empty) {
    if (q.required) throw new AnswerError('This question needs an answer');
    return null;
  }
  const options = q.options ?? [];
  const optionText = (id: string) => {
    const o = options.find((opt) => opt.id === id);
    if (!o) throw new AnswerError('Choose one of the listed answers');
    return textFor(o.text, language);
  };
  switch (q.type) {
    case 'single': {
      if (typeof value !== 'string') throw new AnswerError('Choose one answer');
      return { answer: value, answerText: optionText(value) };
    }
    case 'multi': {
      if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw new AnswerError('Choose one or more answers');
      const unique = [...new Set(value as string[])];
      const texts = unique.map(optionText);
      const exclusive = unique.filter((id) => options.find((o) => o.id === id)?.exclusive);
      if (exclusive.length && unique.length > 1) {
        throw new AnswerError(`"${optionText(exclusive[0])}" cannot be combined with other answers`);
      }
      return { answer: unique, answerText: texts.join('; ') };
    }
    case 'scale': {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isInteger(n) || n < (q.min ?? 0) || n > (q.max ?? 10)) {
        throw new AnswerError(`Choose a whole number from ${q.min ?? 0} to ${q.max ?? 10}`);
      }
      return { answer: n, answerText: `${n} out of ${q.max ?? 10}` };
    }
    case 'text': {
      if (typeof value !== 'string') throw new AnswerError('Enter text');
      const trimmed = value.trim();
      if (!trimmed) {
        if (q.required) throw new AnswerError('This question needs an answer');
        return null;
      }
      const max = q.maxLength ?? 1000;
      if (trimmed.length > max) throw new AnswerError(`Keep the answer under ${max} characters`);
      return { answer: trimmed, answerText: trimmed };
    }
  }
};

/** Age band from a date of birth, on the given day. */
export const ageBandFor = (dateOfBirth: string | null | undefined, today: string): IntakeProfile['ageBand'] => {
  if (!dateOfBirth || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return 'unknown';
  const [y, m, d] = dateOfBirth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age -= 1;
  if (age < 0 || age > 130) return 'unknown';
  if (age <= 4) return '0-4';
  if (age <= 17) return '5-17';
  if (age <= 39) return '18-39';
  if (age <= 64) return '40-64';
  return '65+';
};

const vocabularySchema = z.object({
  id: z.string(),
  version: z.string(),
  status: z.enum(['draft', 'approved', 'retired']),
  symptoms: z.array(z.object({ code: z.string(), label: localized, recheckWarningOption: z.string().optional() })),
});
let vocabularyCache: { key: string; recheck: Map<string, string> } | null = null;

/**
 * Symptom code -> warning option to ask about again when the AI reports that symptom in the
 * patient's own words. Empty (so no re-check) when the vocabulary cannot be used; that never
 * blocks intake, because the patient has already answered the warning question once.
 */
export const warningRecheckMap = (): Map<string, string> => {
  const key = config.clinicalContent.symptomVocabulary;
  if (vocabularyCache?.key === key) return vocabularyCache.recheck;
  const { id, version } = parseGraphRef(key);
  const recheck = new Map<string, string>();
  try {
    const file = path.join(contentRoot(), 'clinical-content', id, `${version}.json`);
    const parsed = vocabularySchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
    if (!releaseCheck({ id, version, status: parsed.status }).usable) {
      logger.warn(`Symptom vocabulary ${key} is ${parsed.status}; warning re-checks are off`);
    } else {
      for (const s of parsed.symptoms) if (s.recheckWarningOption) recheck.set(s.code, s.recheckWarningOption);
    }
  } catch (error) {
    logger.error(`Symptom vocabulary ${key} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  vocabularyCache = { key, recheck };
  return recheck;
};
