import fs from 'fs';
import { releaseCheck } from './clinical-release.service';
import path from 'path';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { OPERATORS, TREND_DIRECTIONS, evaluateRuleSet as evaluateWithEngine, type Condition, type Evaluation as EngineEvaluation, type Facts, type Profile, type RuleSet } from '../triage/engine';

// EM01: deterministic, versioned clinical rules read from isanomed-clinical/rules/<kind>/<id>/<version>.json.
// The evaluation itself is the shared triage engine in ../triage/engine.ts, a copy of
// isanomed-triage/generated/typescript/engine.ts (do not edit it here; see ../triage/README.md). The
// app runs the same engine offline. This file loads and checks rule files and keeps the API the rest
// of the backend uses. The shared test cases (isanomed-clinical/test-cases/<rule set id>/) run
// against it in emergency.test.ts. The AI service is never consulted here, so AI cannot lower a
// level (section 7.3).

export { higher, holds, ruleSetApplies } from '../triage/engine';
export type { Condition, Facts, Profile, RuleSet } from '../triage/engine';

// Cast: with strictNullChecks off, Zod infers every key as optional.
const condition: z.ZodType<Condition> = z.lazy((): z.ZodTypeAny =>
  z.union([
    z.object({ all: z.array(condition).min(1) }).strict(),
    z.object({ any: z.array(condition).min(1) }).strict(),
    z
      .object({
        fact: z.string().min(1),
        op: z.enum(OPERATORS),
        value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
      })
      .strict(),
    // EM17: a sustained change across a series of readings.
    z
      .object({
        trend: z
          .object({
            series: z.string().min(1),
            direction: z.enum(TREND_DIRECTIONS),
            minReadings: z.number().int().min(2),
            withinHours: z.number().positive(),
            minChange: z.number().min(0),
          })
          .strict(),
      })
      .strict(),
  ]),
) as unknown as z.ZodType<Condition>;

// Checks a rule file before the engine sees it. Unknown keys are dropped (appliesTo keeps only
// ageBand and sex, the keys isanomed-clinical/scripts/validate.py allows).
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

export interface Evaluation extends Omit<EngineEvaluation, 'ruleSet'> {
  /** 'kind/id@version', or null when no rule set could be used. */
  ruleSet: string | null;
}

export const evaluateRuleSet = (ruleSet: RuleSet, facts: Facts, profile: Profile = {}, language = 'en'): Evaluation =>
  evaluateWithEngine(ruleSet, facts, profile, language);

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
      const parsed = ruleSetSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) as RuleSet;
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
