/* Generated from isanomed-triage/src/engine.ts by scripts/generate.mjs. Do not edit this copy:
 * change the engine in isanomed-triage, run `npm run build` there, then copy
 * generated/typescript/engine.ts here again. A drift test fails when the copy differs. */
// IsanoMed triage rules engine (project plan section 7, EM01; section 7.3).
//
// Evaluates an approved rule set from isanomed-clinical (rules/<kind>/<id>/<version>.json) against
// the facts of one signal (a check-in, an intake, a reading, an SOS) and gives a triage level:
// information < watch < urgent < emergency. The same code runs on the server (careconect-bn) and in
// the app (isanomed-mobile, offline), so both give the same answer. It must also agree with the
// reference evaluator in isanomed-clinical/scripts/validate.py: every shared test case in
// isanomed-clinical/test-cases/ runs against this file.
//
// Rules for this file:
// - No imports and no I/O. Reading rule files is the app's job (the app cannot use fs), so is
//   checking that a rule set is approved before it is used.
// - No network and no AI: emergency guidance must work offline. Nothing here asks the AI service,
//   so the AI cannot lower a level; callers that combine levels use `higher`, which never lowers.
// - Clinical rules, thresholds and advice text are never written here. They come from the rule set.

export const TRIAGE_LEVELS = ['information', 'watch', 'urgent', 'emergency'] as const;
export type TriageLevel = (typeof TRIAGE_LEVELS)[number];
/** The levels a rule can give; 'information' is what you get when no rule matches. */
export type RuleLevel = Exclude<TriageLevel, 'information'>;

export const OPERATORS = ['=', '!=', '<', '<=', '>', '>=', 'in', 'includesAny'] as const;
export type Operator = (typeof OPERATORS)[number];

export const TREND_DIRECTIONS = ['rising', 'falling'] as const;
export type TrendDirection = (typeof TREND_DIRECTIONS)[number];

/**
 * EM17: a sustained change across a patient's readings. Holds when, among the readings of the
 * series that fall within `withinHours` before the latest one, the last `minReadings` readings move
 * only in `direction` (equal steps allowed) and change by at least `minChange` from the first to the
 * last. The window ends at the latest reading, not at "now", so the result never depends on a clock.
 */
export interface TrendTest {
  series: string;
  direction: TrendDirection;
  minReadings: number;
  withinHours: number;
  minChange: number;
}

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { fact: string; op: Operator; value: string | number | boolean | Array<string | number> }
  | { trend: TrendTest };

/** One reading of a series fact: when it was measured (ISO 8601 with Z or an offset) and its value. */
export interface SeriesPoint {
  at: string;
  value: number;
}

export interface Rule {
  id: string;
  level: RuleLevel;
  advice: { en: string; rw?: string | null };
  when: Condition;
}

export interface RuleSet {
  id: string;
  version: string;
  kind: string;
  status: 'draft' | 'approved' | 'retired';
  /** Who the rule set is for. A key missing from the profile counts as 'unknown'. */
  appliesTo?: { ageBand?: string[]; sex?: string[] };
  rules: Rule[];
}

export type Facts = Record<string, string | number | boolean | string[] | SeriesPoint[] | null | undefined>;

export interface Profile {
  ageBand?: string;
  sex?: string;
}

export interface MatchedRule {
  id: string;
  level: TriageLevel;
  advice: string;
}

export interface Evaluation {
  /** 'kind/id@version' of the rule set that was evaluated. */
  ruleSet: string;
  /** False when the rule set is not meant for this profile; the level is then 'information'. */
  applies: boolean;
  /** The highest level of any matched rule, or 'information' when none matched. */
  level: TriageLevel;
  /** Matched rules in rule-set order, with advice in the requested language (English if missing). */
  matched: MatchedRule[];
}

const rank = (level: TriageLevel): number => TRIAGE_LEVELS.indexOf(level);

/** The higher of two levels. Combining levels with this can only raise them, never lower them. */
export const higher = (a: TriageLevel, b: TriageLevel): TriageLevel => (rank(b) > rank(a) ? b : a);

// Times must carry Z or an offset, so every client reads them the same way; others are ignored.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const HOUR_MS = 3_600_000;

/** True when the series fact shows the sustained change the test describes (see TrendTest). */
export const trendHolds = (test: TrendTest, facts: Facts): boolean => {
  const raw = facts[test.series];
  if (!Array.isArray(raw) || !Number.isInteger(test.minReadings) || test.minReadings < 2) return false;
  const points: Array<{ t: number; v: number }> = [];
  for (const p of raw as unknown[]) {
    if (typeof p !== 'object' || p === null) continue;
    const { at, value } = p as { at?: unknown; value?: unknown };
    if (typeof at !== 'string' || !ISO_INSTANT.test(at) || typeof value !== 'number' || !Number.isFinite(value)) continue;
    const t = Date.parse(at);
    if (Number.isFinite(t)) points.push({ t, v: value });
  }
  points.sort((a, b) => a.t - b.t); // stable: readings at the same time keep their order
  if (points.length < test.minReadings) return false;
  const end = points[points.length - 1].t;
  const run = points.filter((p) => p.t >= end - test.withinHours * HOUR_MS).slice(-test.minReadings);
  if (run.length < test.minReadings) return false;
  for (let i = 1; i < run.length; i++) {
    if (test.direction === 'rising' ? run[i].v < run[i - 1].v : run[i].v > run[i - 1].v) return false;
  }
  const change = test.direction === 'rising' ? run[run.length - 1].v - run[0].v : run[0].v - run[run.length - 1].v;
  return change >= test.minChange;
};

/** True when the condition holds for the facts. A missing (undefined or null) fact never matches. */
export const holds = (cond: Condition, facts: Facts): boolean => {
  if ('all' in cond) return cond.all.every((c) => holds(c, facts));
  if ('any' in cond) return cond.any.some((c) => holds(c, facts));
  if ('trend' in cond) return trendHolds(cond.trend, facts);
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
      return numeric && typeof value === 'number' && (actual as number) < value;
    case '<=':
      return numeric && typeof value === 'number' && (actual as number) <= value;
    case '>':
      return numeric && typeof value === 'number' && (actual as number) > value;
    case '>=':
      return numeric && typeof value === 'number' && (actual as number) >= value;
    case 'in':
      return Array.isArray(value) && (value as Array<string | number>).includes(actual as string | number);
    case 'includesAny':
      return Array.isArray(actual) && Array.isArray(value) && value.some((v) => (actual as Array<string | number>).includes(v));
    default:
      return false; // an unknown operator never matches (rule files are validated before release)
  }
};

/** True when the rule set is meant for this profile. A key missing from the profile counts as 'unknown'. */
export const ruleSetApplies = (ruleSet: Pick<RuleSet, 'appliesTo'>, profile: Profile): boolean =>
  Object.entries(ruleSet.appliesTo ?? {}).every(([key, values]) =>
    (values as string[]).includes((profile as Record<string, string | undefined>)[key] ?? 'unknown'),
  );

export const ruleSetRef = (ruleSet: Pick<RuleSet, 'kind' | 'id' | 'version'>): string => `${ruleSet.kind}/${ruleSet.id}@${ruleSet.version}`;

/**
 * Evaluates every rule of the rule set against the facts. The level is the highest level of the
 * matched rules ("higher level wins"); when the rule set does not apply to the profile, nothing
 * matches and the level is 'information'. `language` picks the advice text ('rw' falls back to 'en').
 */
export const evaluateRuleSet = (ruleSet: RuleSet, facts: Facts, profile: Profile = {}, language = 'en'): Evaluation => {
  const ref = ruleSetRef(ruleSet);
  if (!ruleSetApplies(ruleSet, profile)) return { ruleSet: ref, applies: false, level: 'information', matched: [] };
  const matched = ruleSet.rules
    .filter((r) => holds(r.when, facts))
    .map((r) => ({ id: r.id, level: r.level as TriageLevel, advice: (language === 'rw' && r.advice.rw) || r.advice.en }));
  const level = matched.reduce<TriageLevel>((acc, r) => higher(acc, r.level), 'information');
  return { ruleSet: ref, applies: true, level, matched };
};
