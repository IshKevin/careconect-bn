import fs from 'fs';
import { releaseCheck } from './clinical-release.service';
import path from 'path';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { TRIAGE_LEVELS, type TriageLevel } from '../db/schemas/emergency';

// EM01: deterministic, versioned clinical rules read from isanomed-clinical/rules/<kind>/<id>/<version>.json.
// Must give the same results as the reference evaluator in isanomed-clinical/scripts/validate.py;
// the shared test cases (isanomed-clinical/test-cases/<rule set id>/) run against this file in
// emergency.test.ts. The AI service is never consulted here, so AI cannot lower a level (section 7.3).

// Cast: with strictNullChecks off, Zod infers every key as optional.
const condition: z.ZodType<Condition> = z.lazy((): z.ZodTypeAny =>
  z.union([
    z.object({ all: z.array(condition).min(1) }).strict(),
    z.object({ any: z.array(condition).min(1) }).strict(),
    z
      .object({
        fact: z.string().min(1),
        op: z.enum(['=', '!=', '<', '<=', '>', '>=', 'in', 'includesAny']),
        value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
      })
      .strict(),
  ]),
) as unknown as z.ZodType<Condition>;
export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { fact: string; op: '=' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'includesAny'; value: string | number | boolean | Array<string | number> };

const ruleSetSchema = z.object({
  id: z.string(),
  version: z.string(),
  kind: z.string(),
  status: z.enum(['draft', 'approved', 'retired']),
  appliesTo: z.object({ ageBand: z.array(z.string()).optional(), sex: z.array(z.string()).optional() }).optional(),
  rules: z
    .array(
      z.object({
        id: z.string(),
        level: z.enum(['watch', 'urgent', 'emergency']),
        advice: z.object({ en: z.string().min(1), rw: z.string().nullable().optional() }),
        when: condition,
      }),
    )
    .min(1),
});
export type RuleSet = z.infer<typeof ruleSetSchema>;
export type Facts = Record<string, string | number | boolean | string[] | null | undefined>;

export interface Evaluation {
  /** 'kind/id@version', or null when no rule set could be used. */
  ruleSet: string | null;
  applies: boolean;
  level: TriageLevel;
  matched: Array<{ id: string; level: TriageLevel; advice: string }>;
}

const rank = (level: TriageLevel) => TRIAGE_LEVELS.indexOf(level);
export const higher = (a: TriageLevel, b: TriageLevel): TriageLevel => (rank(b) > rank(a) ? b : a);

export const holds = (cond: Condition, facts: Facts): boolean => {
  if ('all' in cond) return cond.all.every((c) => holds(c, facts));
  if ('any' in cond) return cond.any.some((c) => holds(c, facts));
  const actual = facts[cond.fact];
  if (actual === undefined || actual === null) return false; // a missing fact never matches
  const value = cond.value;
  const numeric = typeof actual === 'number';
  switch (cond.op) {
    case '=':
      return actual === value;
    case '!=':
      return actual !== value;
    case '<':
      return numeric && typeof value === 'number' && actual < value;
    case '<=':
      return numeric && typeof value === 'number' && actual <= value;
    case '>':
      return numeric && typeof value === 'number' && actual > value;
    case '>=':
      return numeric && typeof value === 'number' && actual >= value;
    case 'in':
      return Array.isArray(value) && (value as Array<string | number>).includes(actual as string | number);
    case 'includesAny':
      return Array.isArray(actual) && Array.isArray(value) && value.some((v) => (actual as Array<string | number>).includes(v));
  }
};

export const ruleSetApplies = (ruleSet: RuleSet, profile: { ageBand?: string; sex?: string }) =>
  Object.entries(ruleSet.appliesTo ?? {}).every(([key, values]) => (values as string[]).includes((profile as Record<string, string>)[key] ?? 'unknown'));

export const evaluateRuleSet = (ruleSet: RuleSet, facts: Facts, profile: { ageBand?: string; sex?: string } = {}, language = 'en'): Evaluation => {
  const ref = `${ruleSet.kind}/${ruleSet.id}@${ruleSet.version}`;
  if (!ruleSetApplies(ruleSet, profile)) return { ruleSet: ref, applies: false, level: 'information', matched: [] };
  const matched = ruleSet.rules
    .filter((r) => holds(r.when, facts))
    .map((r) => ({ id: r.id, level: r.level as TriageLevel, advice: (language === 'rw' && r.advice.rw) || r.advice.en }));
  const level = matched.reduce<TriageLevel>((acc, r) => higher(acc, r.level), 'information');
  return { ruleSet: ref, applies: true, level, matched };
};

const cache = new Map<string, RuleSet>();

/** Loads 'kind/id@version'. Returns null (and logs) when it cannot be used. Never throws. */
export const loadRuleSet = (ref: string, opts: { allowDraft?: boolean } = {}): RuleSet | null => {
  const match = /^([a-z0-9-]+)\/([a-z0-9-]+)@(\d+\.\d+\.\d+)$/.exec(ref);
  if (!match) {
    logger.error(`Rule set reference ${ref} is malformed`);
    return null;
  }
  let ruleSet = cache.get(ref);
  if (!ruleSet) {
    const [, kind, id, version] = match;
    const file = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'rules', kind, id, `${version}.json`);
    try {
      const parsed = ruleSetSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (parsed.id !== id || parsed.version !== version || parsed.kind !== kind) throw new Error('id, kind or version does not match the file name');
      ruleSet = parsed;
      cache.set(ref, ruleSet);
    } catch (error) {
      logger.error(`Rule set ${ref} could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
  const allowDraft = opts.allowDraft ?? config.clinicalContent.allowDraft;
  if (!releaseCheck(ruleSet, allowDraft).usable) {
    logger.warn(`Rule set ${ref} is ${ruleSet.status} and not allowed here`);
    return null;
  }
  return ruleSet;
};

export const clearRuleCache = () => cache.clear();

/**
 * Evaluates the configured rule set for a kind of signal. When the rule set cannot be used, returns
 * 'information' with ruleSet null; callers that must fail safe add their own floor (see emergency.service).
 */
export const evaluate = (which: 'redFlags' | 'vitalSigns', facts: Facts, profile: { ageBand?: string; sex?: string } = {}, language = 'en'): Evaluation => {
  const ref = which === 'redFlags' ? config.clinicalContent.redFlagRules : config.clinicalContent.vitalSignRules;
  const ruleSet = loadRuleSet(ref);
  if (!ruleSet) return { ruleSet: null, applies: false, level: 'information', matched: [] };
  return evaluateRuleSet(ruleSet, facts, profile, language);
};
