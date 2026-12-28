import { eq, inArray } from 'drizzle-orm';
import { db } from '../config/database';
import { facilityAppointmentRules } from '../db/schemas';
import { ValidationError } from '../utils/errors';
import { assertCanManageFacility, assertCanViewFacility, type FacilityActor } from './facility-access.service';
import { getSettings } from './settings.service';

// PC03: per-facility appointment change rules. A facility admin may set the facility's own cut-off for patients
// moving or cancelling an appointment (0-72 hours before the start, the same bounds as the platform setting).
// Clearing it returns the facility to the platform default. Staff of the facility can always change appointments
// themselves; the rule is only about what patients (and their guardians) can do in the apps.

export const MAX_CUTOFF_HOURS = 72;

export interface AppointmentRules {
  facilityId: string;
  /** The facility's own cut-off, or null when it follows the platform default. */
  patientChangeCutoffHours: number | null;
  platformDefaultHours: number;
  effectiveHours: number;
  updatedAt: string | null;
}

const rulesRow = async (facilityId: string) =>
  (await db.select().from(facilityAppointmentRules).where(eq(facilityAppointmentRules.facilityId, facilityId)).limit(1))[0] ?? null;

const present = async (facilityId: string): Promise<AppointmentRules> => {
  const [row, settings] = await Promise.all([rulesRow(facilityId), getSettings()]);
  return {
    facilityId,
    patientChangeCutoffHours: row?.patientChangeCutoffHours ?? null,
    platformDefaultHours: settings.patientChangeCutoffHours,
    effectiveHours: row?.patientChangeCutoffHours ?? settings.patientChangeCutoffHours,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
};

export const getAppointmentRules = async (actor: FacilityActor, facilityId: string): Promise<AppointmentRules> => {
  await assertCanViewFacility(actor, facilityId);
  return present(facilityId);
};

/** Facility admins (or platform admins). Returns the rules and the change, for the audit record. */
export const setAppointmentRules = async (actor: FacilityActor, facilityId: string, input: { patientChangeCutoffHours: number | null }) => {
  await assertCanManageFacility(actor, facilityId);
  const hours = input.patientChangeCutoffHours;
  if (hours !== null && (!Number.isInteger(hours) || hours < 0 || hours > MAX_CUTOFF_HOURS)) {
    throw new ValidationError(`Use a whole number of hours from 0 to ${MAX_CUTOFF_HOURS}`);
  }
  const before = await rulesRow(facilityId);
  if (hours === null) {
    await db.delete(facilityAppointmentRules).where(eq(facilityAppointmentRules.facilityId, facilityId));
  } else {
    const now = new Date();
    await db
      .insert(facilityAppointmentRules)
      .values({ facilityId, patientChangeCutoffHours: hours, updatedBy: actor.userId, updatedAt: now })
      .onConflictDoUpdate({ target: facilityAppointmentRules.facilityId, set: { patientChangeCutoffHours: hours, updatedBy: actor.userId, updatedAt: now } });
  }
  const from = before?.patientChangeCutoffHours ?? null;
  return { rules: await present(facilityId), changes: from === hours ? {} : { patientChangeCutoffHours: { from, to: hours } } };
};

/** The cut-off that applies to a patient's appointment at this facility (no facility: the platform default). */
export const patientChangeCutoffFor = async (facilityId: string | null): Promise<{ hours: number; source: 'facility' | 'platform' }> => {
  const row = facilityId ? await rulesRow(facilityId) : null;
  if (row) return { hours: row.patientChangeCutoffHours, source: 'facility' };
  return { hours: (await getSettings()).patientChangeCutoffHours, source: 'platform' };
};

/** Batch form for lists: the cut-off for each facility id (the platform default for null or no rule). */
export const patientChangeCutoffs = async (facilityIds: (string | null)[]) => {
  const ids = [...new Set(facilityIds.filter((f): f is string => Boolean(f)))];
  const rows = ids.length ? await db.select().from(facilityAppointmentRules).where(inArray(facilityAppointmentRules.facilityId, ids)) : [];
  const byFacility = new Map(rows.map((r) => [r.facilityId, r.patientChangeCutoffHours]));
  const platform = (await getSettings()).patientChangeCutoffHours;
  return (facilityId: string | null) => (facilityId ? byFacility.get(facilityId) ?? platform : platform);
};
