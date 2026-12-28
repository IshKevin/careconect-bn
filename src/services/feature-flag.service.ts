import { and, asc, desc, eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import { db } from '../config/database';
import { logger } from '../config/logger';
import { featureFlagChanges, featureFlags, type FeatureFlag } from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { assertStepUp } from './settings.service';

// AD14: feature flags. A flag switches an approved feature on or off for everyone or for some
// account types. Changes need the admin's password and a reason, are numbered versions, are
// audited, and any change can be reverted (which is itself a new version).

export const FEATURE_KEYS = [
  'facility_booking', 'pharmacy_orders', 'pharmacy_delivery', 'lab_ordering', 'patient_messaging', 'support_tickets',
  // 0036: the feature catalogue (owner decision 4). See feature-catalogue.service.ts for what each covers.
  'doctor_booking', 'doctor_search', 'facility_directory', 'video_visits', 'isano_companion', 'treatment_requests',
  'symptom_intake', 'screening_programmes', 'health_readings', 'symptom_diary', 'device_readings', 'patient_documents',
  'medicine_reminders', 'medicine_refills', 'care_plans', 'health_timeline', 'health_education', 'wellbeing_checkins',
  'record_corrections', 'insurance_cover', 'lab_results_view', 'data_export', 'emergency_help', 'online_payments',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];
export const AUDIENCE_TYPES = ['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin'] as const;

const CACHE_MS = 15_000;
let cache: { flags: Map<string, FeatureFlag>; at: number } | null = null;

const loadFlags = async () => {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.flags;
  try {
    const rows = await db.select().from(featureFlags);
    cache = { flags: new Map(rows.map((r) => [r.key, r])), at: Date.now() };
  } catch (error) {
    // Without the table (migration not run yet) every feature stays on, as before flags existed.
    logger.error(`Feature flags could not be read: ${error instanceof Error ? error.message : String(error)}`);
    cache = { flags: new Map(), at: Date.now() };
  }
  return cache.flags;
};

/** 0036: a feature can be limited to dates (available from / until). Locked features are always on. */
export const withinAvailability = (flag: Pick<FeatureFlag, 'availableFrom' | 'availableUntil'>, at: Date = new Date()) =>
  (!flag.availableFrom || flag.availableFrom.getTime() <= at.getTime()) && (!flag.availableUntil || at.getTime() < flag.availableUntil.getTime());

/** Forgets the cached flags (after a catalogue change made elsewhere). */
export const clearFlagCache = () => {
  cache = null;
};

/** On unless a flag switches it off for everyone, or limits it to account types this user is not. */
export const isFeatureEnabled = async (key: FeatureKey, userType?: string) => {
  const flag = (await loadFlags()).get(key);
  if (!flag) return true;
  if (flag.locked) return true;
  if (!flag.enabled || !withinAvailability(flag)) return false;
  return !flag.audience || (userType ? flag.audience.includes(userType) : false);
};

export class FeatureDisabledError extends AuthorizationError {}

export const assertFeature = async (key: FeatureKey, userType?: string) => {
  if (!(await isFeatureEnabled(key, userType))) throw new FeatureDisabledError('This feature is switched off at the moment');
};

/** Route guard: refuses the request when the feature is off for this user. */
export const requireFeature = (key: FeatureKey) => (req: Request, _res: Response, next: NextFunction) => {
  assertFeature(key, req.user?.userType).then(() => next(), next);
};

/** What the apps need to show or hide features for the signed-in user. */
export const featuresFor = async (userType?: string) => {
  const result: Record<string, boolean> = {};
  for (const key of FEATURE_KEYS) result[key] = await isFeatureEnabled(key, userType);
  return result;
};

export const listFlags = async () => {
  const flags = await db.select().from(featureFlags).orderBy(asc(featureFlags.key));
  return flags;
};

export const flagHistory = async (key: string) =>
  db.select().from(featureFlagChanges).where(eq(featureFlagChanges.key, key)).orderBy(desc(featureFlagChanges.version)).limit(200);

const write = async (
  actor: { userId: string },
  key: string,
  next: { enabled: boolean; audience: string[] | null },
  reason: string,
  revertsChangeId: string | null,
  expectedVersion?: number,
) =>
  db.transaction(async (tx) => {
    const [flag] = await tx.select().from(featureFlags).where(eq(featureFlags.key, key)).for('update');
    if (!flag) throw new NotFoundError('Feature flag');
    if (flag.locked && (!next.enabled || next.audience)) throw new ValidationError(flag.lockedReason ?? 'This feature cannot be switched off');
    if (expectedVersion !== undefined && flag.version !== expectedVersion) {
      throw new ConflictError(`Someone else changed this flag (now version ${flag.version}). Refresh and try again`);
    }
    const sameAudience = JSON.stringify(flag.audience ?? null) === JSON.stringify(next.audience ?? null);
    if (flag.enabled === next.enabled && sameAudience) throw new ValidationError('Nothing would change');
    const version = flag.version + 1;
    const now = new Date();
    const [updated] = await tx
      .update(featureFlags)
      .set({ enabled: next.enabled, audience: next.audience, version, updatedBy: actor.userId, updatedAt: now })
      .where(and(eq(featureFlags.key, key), eq(featureFlags.version, flag.version)))
      .returning();
    const [change] = await tx
      .insert(featureFlagChanges)
      .values({
        key,
        version,
        enabled: next.enabled,
        audience: next.audience,
        previousEnabled: flag.enabled,
        previousAudience: flag.audience ?? null,
        reason,
        revertsChangeId,
        changedBy: actor.userId,
        changedAt: now,
      })
      .returning();
    cache = null;
    return { flag: updated, change, changes: { enabled: { from: flag.enabled, to: next.enabled }, audience: { from: flag.audience ?? null, to: next.audience } } };
  });

const normaliseAudience = (audience: string[] | null | undefined) => {
  if (!audience || !audience.length) return null;
  const unique = [...new Set(audience)];
  if (unique.some((a) => !(AUDIENCE_TYPES as readonly string[]).includes(a))) throw new ValidationError('Unknown account type in the audience');
  return unique.sort();
};

export const setFlag = async (
  actor: { userId: string; userType: string },
  key: string,
  input: { enabled: boolean; audience?: string[] | null; reason: string; password?: string; expectedVersion?: number },
) => {
  if (!input.reason?.trim()) throw new ValidationError('Give a reason for the change');
  await assertStepUp(actor.userId, input.password);
  return write(actor, key, { enabled: input.enabled, audience: normaliseAudience(input.audience) }, input.reason.trim(), null, input.expectedVersion);
};

/** Puts the flag back to how it was before that change, as a new version. */
export const revertFlagChange = async (actor: { userId: string; userType: string }, changeId: string, input: { reason: string; password?: string }) => {
  if (!input.reason?.trim()) throw new ValidationError('Give a reason for reverting');
  await assertStepUp(actor.userId, input.password);
  const [change] = await db.select().from(featureFlagChanges).where(eq(featureFlagChanges.changeId, changeId)).limit(1);
  if (!change) throw new NotFoundError('Change');
  if (change.previousEnabled === null) throw new ValidationError('This change has nothing to go back to');
  return write(actor, change.key, { enabled: change.previousEnabled, audience: change.previousAudience ?? null }, input.reason.trim(), change.changeId);
};
