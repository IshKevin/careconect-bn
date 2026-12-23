import { and, asc, desc, eq, gte, inArray } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { patientMeasurements, trendFindings, userProfiles, type TrendFinding } from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';
import { canReadMedicalRecord, type AccessRequester } from './access.service';
import { patientProfile } from './emergency.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { evaluateRuleSet, loadRuleSet, type Condition, type RuleSet } from './rules-engine.service';
import type { SeriesPoint, TrendTest } from '../triage/engine';

// EM17: "Identify possible deterioration across readings. Clinically validated before release."
// After a reading is saved, the patient's recent readings of that type are evaluated against the trend
// rule set (isanomed-clinical/rules/trends, TREND_RULES) by the shared triage engine. A match becomes a
// review item for the care team: never an emergency, never shown to the patient as a diagnosis. Draft
// trend rules are refused where drafts are not allowed (production), so nothing is detected there until
// clinicians approve a validated version.

const WINDOW_DAYS = 30;
const MAX_READINGS = 60;

export const trendRuleSet = (): RuleSet | null => loadRuleSet(config.clinicalContent.trendRules);

const fieldsOf = (type: string): Array<'value' | 'value2'> => (MEASUREMENT_TYPES[type]?.second ? ['value', 'value2'] : ['value']);

/** The first trend test in a rule's condition, to know which readings made the finding. */
const trendTestOf = (cond: Condition): TrendTest | null => {
  if ('trend' in cond) return cond.trend;
  if ('all' in cond || 'any' in cond) {
    for (const c of 'all' in cond ? cond.all : cond.any) {
      const t = trendTestOf(c);
      if (t) return t;
    }
  }
  return null;
};

type Row = typeof patientMeasurements.$inferSelect;
const canonical = (row: Row, field: 'value' | 'value2') => {
  const raw = Number(field === 'value' ? row.value : row.value2);
  const convert = field === 'value' ? MEASUREMENT_TYPES[row.type]?.toCanonical?.[row.unit] : undefined;
  return convert ? Math.round(convert(raw) * 100) / 100 : raw;
};

/** Readings that make up the run the test looked at (same window and count as the engine). */
const runOf = (rows: Row[], test: TrendTest): Row[] => {
  const sorted = [...rows].sort((a, b) => a.measuredAt.getTime() - b.measuredAt.getTime());
  if (!sorted.length) return [];
  const end = sorted[sorted.length - 1].measuredAt.getTime();
  return sorted.filter((r) => r.measuredAt.getTime() >= end - test.withinHours * 3_600_000).slice(-test.minReadings);
};

/** Evaluates the trend rules for these measurement types. Returns the findings opened or updated. */
export const checkTrends = async (patientUserId: string, types: string[]) => {
  const ruleSet = trendRuleSet();
  if (!ruleSet) return [];
  const profile = await patientProfile(patientUserId);
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  const touched: TrendFinding[] = [];
  for (const type of [...new Set(types)].filter((t) => MEASUREMENT_TYPES[t])) {
    const rows = await db
      .select()
      .from(patientMeasurements)
      .where(and(eq(patientMeasurements.patientUserId, patientUserId), eq(patientMeasurements.type, type), gte(patientMeasurements.measuredAt, since)))
      .orderBy(desc(patientMeasurements.measuredAt))
      .limit(MAX_READINGS);
    if (rows.length < 2) continue;
    const facts: Record<string, string | SeriesPoint[]> = { 'measurement.type': type };
    for (const field of fieldsOf(type)) {
      facts[`series.${type}.${field}`] = rows
        .filter((r) => (field === 'value' ? r.value : r.value2) !== null)
        .map((r) => ({ at: r.measuredAt.toISOString(), value: canonical(r, field) }));
    }
    const evaluation = evaluateRuleSet(ruleSet, facts, profile);
    for (const match of evaluation.matched) {
      const rule = ruleSet.rules.find((r) => r.id === match.id);
      const test = rule ? trendTestOf(rule.when) : null;
      const run = test ? runOf(rows, test) : rows.slice(0, 2);
      if (!run.length) continue;
      const values = {
        measurementIds: run.map((r) => r.measurementId),
        firstMeasuredAt: run[0].measuredAt,
        lastMeasuredAt: run[run.length - 1].measuredAt,
        summary: match.advice.slice(0, 500),
        ruleSet: evaluation.ruleSet ?? '',
        measurementType: type,
      };
      const [created] = await db
        .insert(trendFindings)
        .values({ patientUserId, ruleId: match.id, ...values })
        .onConflictDoNothing()
        .returning();
      if (created) {
        touched.push(created);
        continue;
      }
      // Already open for this rule: the later readings extend it rather than adding another item.
      const [updated] = await db
        .update(trendFindings)
        .set({ ...values, updatedAt: new Date() })
        .where(and(eq(trendFindings.patientUserId, patientUserId), eq(trendFindings.ruleId, match.id), eq(trendFindings.status, 'open')))
        .returning();
      if (updated) touched.push(updated);
    }
  }
  return touched;
};

/** Never fails the caller: a reading is saved whether or not trends could be checked. */
export const checkTrendsSafely = async (patientUserId: string, types: string[]) => {
  try {
    return await checkTrends(patientUserId, types);
  } catch (error) {
    logger.error('Trend check failed', { error: error instanceof Error ? error.message : String(error) });
    return [];
  }
};

// ------------------------------------------------------------------ care team review

const isClinician = (u: AccessRequester) => u.userType === 'doctor' || u.userType === 'nurse';

const findingView = async (f: TrendFinding, patientName?: string) => {
  const readings = f.measurementIds.length
    ? await db.select().from(patientMeasurements).where(inArray(patientMeasurements.measurementId, f.measurementIds)).orderBy(asc(patientMeasurements.measuredAt))
    : [];
  return {
    findingId: f.findingId,
    patientUserId: f.patientUserId,
    ...(patientName !== undefined ? { patientName } : {}),
    ruleSet: f.ruleSet,
    ruleId: f.ruleId,
    measurementType: f.measurementType,
    label: MEASUREMENT_TYPES[f.measurementType]?.label ?? f.measurementType,
    summary: f.summary,
    readings: readings.map((r) => ({
      measurementId: r.measurementId,
      value: Number(r.value),
      value2: r.value2 === null ? null : Number(r.value2),
      unit: r.unit,
      measuredAt: r.measuredAt,
      source: r.source,
    })),
    firstMeasuredAt: f.firstMeasuredAt,
    lastMeasuredAt: f.lastMeasuredAt,
    status: f.status,
    reviewedBy: f.reviewedBy,
    reviewedAt: f.reviewedAt,
    reviewNote: f.reviewNote,
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
};

const availability = () => {
  const ruleSet = trendRuleSet();
  return {
    available: Boolean(ruleSet),
    ruleSet: ruleSet ? `${ruleSet.kind}/${ruleSet.id}@${ruleSet.version}` : null,
    draft: ruleSet?.status === 'draft',
    message: ruleSet
      ? ruleSet.status === 'draft'
        ? 'Trend detection uses DRAFT rules that have not been clinically validated. Use findings for testing only.'
        : null
      : 'Trend detection is not available yet: its rules have not been clinically approved.',
  };
};

/** Open (or reviewed) findings for every patient the clinician may read. */
export const listFindingsForClinician = async (user: AccessRequester, status: 'open' | 'closed' = 'open') => {
  if (!isClinician(user)) throw new AuthorizationError('Only clinicians review trend findings');
  const rows = await db
    .select({ f: trendFindings, first: userProfiles.firstName, last: userProfiles.lastName })
    .from(trendFindings)
    .leftJoin(userProfiles, eq(userProfiles.userId, trendFindings.patientUserId))
    .where(status === 'open' ? eq(trendFindings.status, 'open') : inArray(trendFindings.status, ['reviewed', 'dismissed']))
    .orderBy(status === 'open' ? asc(trendFindings.createdAt) : desc(trendFindings.reviewedAt))
    .limit(300);
  const allowed = new Map<string, boolean>();
  const findings = [];
  for (const { f, first, last } of rows) {
    if (!allowed.has(f.patientUserId)) allowed.set(f.patientUserId, await canReadMedicalRecord(user, f.patientUserId));
    if (!allowed.get(f.patientUserId)) continue;
    findings.push(await findingView(f, [first, last].filter(Boolean).join(' ') || 'Patient'));
    if (findings.length >= 100) break;
  }
  return { ...availability(), findings };
};

/** One patient's findings, for the care team (route middleware checked access). */
export const listPatientFindings = async (patientUserId: string) => {
  const rows = await db.select().from(trendFindings).where(eq(trendFindings.patientUserId, patientUserId)).orderBy(desc(trendFindings.createdAt)).limit(100);
  return { ...availability(), findings: await Promise.all(rows.map((f) => findingView(f))) };
};

export const reviewFinding = async (user: AccessRequester, findingId: string, input: { outcome: 'reviewed' | 'dismissed'; note?: string }) => {
  if (!isClinician(user)) throw new AuthorizationError('Only clinicians review trend findings');
  const [f] = await db.select().from(trendFindings).where(eq(trendFindings.findingId, findingId)).limit(1);
  if (!f || !(await canReadMedicalRecord(user, f.patientUserId))) throw new NotFoundError('Trend finding');
  if (f.status !== 'open') throw new ConflictError('This finding has already been reviewed');
  const [updated] = await db
    .update(trendFindings)
    .set({ status: input.outcome, reviewedBy: user.userId, reviewedAt: new Date(), reviewNote: input.note?.trim() || null, updatedAt: new Date() })
    .where(and(eq(trendFindings.findingId, findingId), eq(trendFindings.status, 'open')))
    .returning();
  if (!updated) throw new ConflictError('This finding has already been reviewed');
  return findingView(updated);
};

export const findingPatient = async (findingId: string) => {
  const [f] = await db.select({ p: trendFindings.patientUserId }).from(trendFindings).where(eq(trendFindings.findingId, findingId)).limit(1);
  return f?.p ?? null;
};
