import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { auditLogs } from '../db/schemas';
import { logger } from '../config/logger';
import { AuthorizationError } from '../utils/errors';
import { withContextApp } from '../utils/request-context';
import { hasVerifiedLicence, professionalStatus } from './professional.service';

// ---------------------------------------------------------------------------------------------------
// The permission engine (PF12, PF13; physician demo ACC-1..6): ONE place that decides who may see or
// change what about a patient, "like in a real hospital". Every module asks it; none repeats the rules.
//
//   can(actor, action, patientUserId, { facilityId })    -> Decision (no side effects)
//   assertCan(actor, action, patientUserId, options)      -> throws 403 and logs the refusal (ACC-3);
//                                                            logs the access too when options.log is set
//   identityFieldsFor(decision)                           -> which identification fields the actor may see
//
// The engine first works out the actor's RELATIONS to the patient (self, guardian, treating doctor,
// nurse at a facility where the patient is cared for, pharmacist of a pharmacy holding the patient's
// prescription, ...), each read from the database on every call so that a suspended membership, an
// expired licence or an ended guardianship applies at once. Then the fixed MATRIX says which relations
// allow which action. Unlicensed or unapproved clinicians have no clinical relation at all (DOC-3/DOC-4).
// Platform administrators see identification, bookings and payments, never the clinical file.
// ---------------------------------------------------------------------------------------------------

export interface PermissionActor {
  userId: string;
  userType: string;
}

export const ACTIONS = [
  'identity.view', // name, date of birth, sex, ID, phone (field set narrowed per relation)
  'identity.edit', // the patient (or their guardian) edits their identification
  'clinical.view', // the clinical file: consultations, history, allergies, medicines, results
  'clinical.write', // consultations, diagnoses, history, prescriptions, orders (the treating doctor)
  'clinical.vitals.write', // vital signs
  'clinical.nursing.write', // nursing notes and tasks
  'patient_reported.view', // readings, Isano sessions, screening answers, check-ins ("reported by the patient")
  'patient_reported.write', // the patient adds their own readings and check-ins
  'dispensing.view', // pharmacist: signed prescriptions sent to their pharmacy, allergies and weight
  'lab_order.view', // lab or radiology: orders sent to their facility and the note the order carries
  'lab_result.write', // lab or radiology adds results to those orders
  'booking.view',
  'booking.act', // book, move or cancel for the patient
  'billing.view',
  'billing.pay',
  'billing.record_payer', // the treating doctor records who pays and how (PAY-1, PAY-5)
] as const;
export type Action = (typeof ACTIONS)[number];

export const RELATIONS = [
  'self',
  'guardian', // parent or guardian of a child, or a caregiver with full delegation (PD10)
  'guardian_booking', // caregiver allowed to book and pay only
  'treating_doctor', // licensed doctor with a booking, past consultation, claimed request or care-team place
  'care_team_nurse', // licensed nurse on the patient's care team (case, referral, task)
  'facility_nurse', // licensed nurse at a facility where the patient is booked or was seen
  'pharmacist', // licensed pharmacist of a pharmacy holding a prescription for the patient
  'lab', // licensed lab/radiology staff of a facility holding an order for the patient
  'reception', // reception / clinic billing at a facility where the patient is booked
  'facility_admin', // administrator of a facility where the patient is booked
  'platform_admin',
] as const;
export type Relation = (typeof RELATIONS)[number];

const CLINICAL_READERS: Relation[] = ['self', 'guardian', 'treating_doctor', 'care_team_nurse', 'facility_nurse'];
const PATIENT_SIDE: Relation[] = ['self', 'guardian', 'guardian_booking'];

/** Which relations allow each action. Platform admins are deliberately absent from every clinical row. */
export const MATRIX: Record<Action, readonly Relation[]> = {
  'identity.view': ['self', 'guardian', 'guardian_booking', 'treating_doctor', 'care_team_nurse', 'facility_nurse', 'pharmacist', 'lab', 'reception', 'facility_admin', 'platform_admin'],
  'identity.edit': ['self', 'guardian'],
  'clinical.view': CLINICAL_READERS,
  'clinical.write': ['treating_doctor'],
  'clinical.vitals.write': ['treating_doctor', 'care_team_nurse', 'facility_nurse'],
  'clinical.nursing.write': ['care_team_nurse', 'facility_nurse'],
  'patient_reported.view': CLINICAL_READERS,
  'patient_reported.write': ['self', 'guardian'],
  'dispensing.view': ['pharmacist', 'treating_doctor'],
  'lab_order.view': ['lab', 'treating_doctor'],
  'lab_result.write': ['lab'],
  'booking.view': [...PATIENT_SIDE, 'treating_doctor', 'reception', 'facility_admin', 'platform_admin'],
  'booking.act': PATIENT_SIDE,
  'billing.view': [...PATIENT_SIDE, 'treating_doctor', 'reception', 'facility_admin', 'platform_admin'],
  'billing.pay': PATIENT_SIDE,
  'billing.record_payer': ['treating_doctor'],
};

export type IdentityField = 'name' | 'dateOfBirth' | 'age' | 'sex' | 'idDocument' | 'phone' | 'email' | 'address' | 'guardian';
const ALL_IDENTITY: IdentityField[] = ['name', 'dateOfBirth', 'age', 'sex', 'idDocument', 'phone', 'email', 'address', 'guardian'];
const IDENTITY_FIELDS: Record<Relation, IdentityField[]> = {
  self: ALL_IDENTITY,
  guardian: ALL_IDENTITY,
  guardian_booking: ['name', 'phone'],
  treating_doctor: ALL_IDENTITY,
  care_team_nurse: ALL_IDENTITY,
  facility_nurse: ALL_IDENTITY,
  pharmacist: ['name', 'age', 'sex'],
  lab: ['name', 'age', 'sex'],
  reception: ['name', 'phone'],
  facility_admin: ['name'],
  platform_admin: ALL_IDENTITY,
};

export interface Decision {
  allowed: boolean;
  action: Action;
  patientUserId: string;
  /** Every relation the actor holds to the patient (only the ones checked for this action). */
  relations: Relation[];
  /** For facility-scoped relations: the facilities where the relation holds. */
  facilityIds: string[];
  reason: string | null;
}

/** Pure part of the engine: does any of these relations allow the action? */
export const decide = (action: Action, relations: readonly Relation[]): boolean => relations.some((r) => MATRIX[action].includes(r));

/** Union of identification fields the relations allow (empty when none). */
export const identityFieldsFor = (relations: readonly Relation[]): IdentityField[] => {
  const fields = new Set<IdentityField>();
  for (const r of relations) for (const f of IDENTITY_FIELDS[r]) fields.add(f);
  return ALL_IDENTITY.filter((f) => fields.has(f));
};

/** Keeps only the identification fields the relations allow. */
export const filterIdentity = <T extends Partial<Record<IdentityField, unknown>>>(record: T, relations: readonly Relation[]): Partial<T> => {
  const allowed = new Set<string>(identityFieldsFor(relations));
  return Object.fromEntries(Object.entries(record).filter(([k]) => allowed.has(k))) as Partial<T>;
};

export const isPlatformAdminType = (userType: string) => userType === 'admin' || userType === 'super_admin';

// ---------------------------------------------------------------------------------------------------
// Relation probes. Each one is a single query; they run only when the action needs them.
// ---------------------------------------------------------------------------------------------------

type Rows<T> = T[];
const rows = async <T>(query: ReturnType<typeof sql>): Promise<Rows<T>> => (await db.execute(query)) as unknown as Rows<T>;

/** Facilities where the user is an active member in one of the roles (membership, facility, org and account in good standing). */
const memberFacilities = async (userId: string, roles: string[]): Promise<string[]> => {
  const result = await rows<{ facility_id: string }>(sql`
    SELECT m.facility_id FROM facility_memberships m
    JOIN facilities f ON f.facility_id = m.facility_id
    JOIN organizations o ON o.organization_id = f.organization_id
    JOIN users u ON u.user_id = m.user_id
    WHERE m.user_id = ${userId} AND m.status = 'active' AND f.verification_status = 'verified'
      AND o.status = 'active' AND u.account_status = 'active'
      AND m.role::text IN (${sql.join(roles.map((r) => sql`${r}`), sql`, `)})`);
  return result.map((r) => r.facility_id);
};

/** Facilities where the patient is booked or was seen (the appointment's facility, or its doctor's). */
const patientFacilities = async (patientUserId: string): Promise<string[]> => {
  const result = await rows<{ facility_id: string }>(sql`
    SELECT DISTINCT COALESCE(a.facility_id, d.facility_id) AS facility_id
    FROM appointments a JOIN doctors d ON d.doctor_id = a.doctor_id
    WHERE a.patient_id = ${patientUserId} AND a.appointment_status <> 'cancelled' AND COALESCE(a.facility_id, d.facility_id) IS NOT NULL`);
  return result.map((r) => r.facility_id);
};

/** ACC-2: a booking or past consultation with this doctor, a request or screening they claimed, or a care-team place. */
export const hasTreatingRelationship = async (doctorUserId: string, patientUserId: string): Promise<boolean> => {
  const [row] = await rows<{ ok: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM appointments a JOIN doctors d ON d.doctor_id = a.doctor_id
              WHERE d.user_id = ${doctorUserId} AND a.patient_id = ${patientUserId} AND a.appointment_status <> 'cancelled')
      OR EXISTS (SELECT 1 FROM consultations c JOIN doctors d ON d.doctor_id = c.doctor_id
              WHERE d.user_id = ${doctorUserId} AND c.patient_id = ${patientUserId})
      OR EXISTS (SELECT 1 FROM care_team t
              WHERE t.clinician_user_id = ${doctorUserId} AND t.patient_user_id = ${patientUserId} AND t.ended_at IS NULL)
      OR EXISTS (SELECT 1 FROM treatment_requests r
              WHERE r.assigned_to = ${doctorUserId} AND r.patient_user_id = ${patientUserId})
      OR EXISTS (SELECT 1 FROM screening_visits v
              WHERE v.doctor_user_id = ${doctorUserId} AND v.patient_user_id = ${patientUserId})
      OR EXISTS (SELECT 1 FROM screening_reviews s
              WHERE s.assigned_to = ${doctorUserId} AND s.patient_user_id = ${patientUserId})
    ) AS ok`);
  return Boolean(row?.ok);
};

const onCareTeam = async (userId: string, patientUserId: string): Promise<boolean> => {
  const [row] = await rows<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM care_team t WHERE t.clinician_user_id = ${userId}
                   AND t.patient_user_id = ${patientUserId} AND t.ended_at IS NULL) AS ok`);
  return Boolean(row?.ok);
};

/** PD10: active guardianship or caregiver delegation, with its scope. */
export const guardianScope = async (guardianUserId: string, patientUserId: string): Promise<'full' | 'booking' | null> => {
  const [row] = await rows<{ scope: 'full' | 'booking' }>(sql`
    SELECT g.scope FROM patient_guardians g JOIN users u ON u.user_id = g.guardian_user_id
    WHERE g.guardian_user_id = ${guardianUserId} AND g.patient_user_id = ${patientUserId}
      AND g.status = 'active' AND u.account_status = 'active'
    ORDER BY CASE g.scope WHEN 'full' THEN 0 ELSE 1 END LIMIT 1`);
  return row?.scope ?? null;
};

const facilitiesWithOrders = async (table: 'pharmacy_orders' | 'lab_orders', patientUserId: string, facilityIds: string[]): Promise<string[]> => {
  if (!facilityIds.length) return [];
  const t = sql.raw(table);
  const result = await rows<{ facility_id: string }>(sql`
    SELECT DISTINCT facility_id FROM ${t} WHERE patient_user_id = ${patientUserId}
      AND status <> 'cancelled' AND facility_id IN (${sql.join(facilityIds.map((f) => sql`${f}`), sql`, `)})`);
  return result.map((r) => r.facility_id);
};

// ---------------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------------

export interface CanOptions {
  /** Limit facility-scoped relations to this facility (for example an invoice's clinic). */
  facilityId?: string | null;
}

/** Which relations could possibly grant this action, so only those are probed. */
const candidates = (action: Action) => new Set<Relation>(MATRIX[action]);

export const resolveRelations = async (
  actor: PermissionActor,
  patientUserId: string,
  action: Action,
  options: CanOptions = {},
): Promise<{ relations: Relation[]; facilityIds: string[]; reason: string | null }> => {
  const wanted = candidates(action);
  const relations: Relation[] = [];
  const facilityIds = new Set<string>();
  let reason: string | null = null;
  const inScope = (ids: string[]) => (options.facilityId ? ids.filter((id) => id === options.facilityId) : ids);

  if (actor.userType === 'patient') {
    if (actor.userId === patientUserId) {
      relations.push('self');
    } else if (wanted.has('guardian') || wanted.has('guardian_booking')) {
      const scope = await guardianScope(actor.userId, patientUserId);
      if (scope === 'full') relations.push('guardian');
      else if (scope === 'booking') relations.push('guardian_booking');
    }
  } else if (isPlatformAdminType(actor.userType)) {
    relations.push('platform_admin');
  } else if (actor.userType === 'doctor') {
    const wantsDoctor = wanted.has('treating_doctor');
    if (wantsDoctor) {
      const status = await professionalStatus(actor);
      if (!status.verified) reason = `Your licence is not approved or has expired: ${status.reason}`;
      else if (await hasTreatingRelationship(actor.userId, patientUserId)) relations.push('treating_doctor');
      else reason = 'You have no booking, consultation or request with this patient';
    }
  } else if (actor.userType === 'nurse') {
    if (wanted.has('care_team_nurse') || wanted.has('facility_nurse')) {
      const status = await professionalStatus(actor);
      if (!status.verified) {
        reason = `Your licence is not approved or has expired: ${status.reason}`;
      } else {
        if (await onCareTeam(actor.userId, patientUserId)) relations.push('care_team_nurse');
        const mine = inScope(await memberFacilities(actor.userId, ['nurse']));
        if (mine.length) {
          const shared = (await patientFacilities(patientUserId)).filter((f) => mine.includes(f));
          if (shared.length) {
            relations.push('facility_nurse');
            shared.forEach((f) => facilityIds.add(f));
          }
        }
        if (!relations.length) reason = 'This patient is not cared for by your team or at your facility';
      }
    }
  } else if (actor.userType === 'staff') {
    if (wanted.has('pharmacist')) {
      const mine = inScope(await memberFacilities(actor.userId, ['pharmacist']));
      if (mine.length && (await hasVerifiedLicence(actor.userId, 'pharmacy_licence'))) {
        const held = await facilitiesWithOrders('pharmacy_orders', patientUserId, mine);
        if (held.length) {
          relations.push('pharmacist');
          held.forEach((f) => facilityIds.add(f));
        }
      }
    }
    if (wanted.has('lab')) {
      const mine = inScope(await memberFacilities(actor.userId, ['lab_technician']));
      if (mine.length && (await hasVerifiedLicence(actor.userId, 'laboratory_licence'))) {
        const held = await facilitiesWithOrders('lab_orders', patientUserId, mine);
        if (held.length) {
          relations.push('lab');
          held.forEach((f) => facilityIds.add(f));
        }
      }
    }
    if (wanted.has('reception') || wanted.has('facility_admin')) {
      const booked = await patientFacilities(patientUserId);
      if (booked.length) {
        if (wanted.has('reception')) {
          const desk = inScope(await memberFacilities(actor.userId, ['receptionist', 'staff'])).filter((f) => booked.includes(f));
          if (desk.length) {
            relations.push('reception');
            desk.forEach((f) => facilityIds.add(f));
          }
        }
        if (wanted.has('facility_admin')) {
          const managed = inScope(await memberFacilities(actor.userId, ['facility_admin'])).filter((f) => booked.includes(f));
          if (managed.length) {
            relations.push('facility_admin');
            managed.forEach((f) => facilityIds.add(f));
          }
        }
      }
    }
  }
  return { relations, facilityIds: [...facilityIds], reason };
};

const REFUSALS: Partial<Record<Action, string>> = {
  'clinical.view': 'You do not have permission to view this patient’s medical records',
  'clinical.write': 'Only the patient’s treating doctor can change the clinical file',
  'identity.edit': 'Only the patient or their guardian can change identification',
  'booking.act': 'You do not have permission to act for this patient',
  'billing.view': 'You can only view invoices you are allowed to see',
  'billing.pay': 'You can only pay invoices for yourself or a patient you are guardian for',
};

/** Decides; no side effects. */
export const can = async (actor: PermissionActor, action: Action, patientUserId: string, options: CanOptions = {}): Promise<Decision> => {
  const { relations, facilityIds, reason } = await resolveRelations(actor, patientUserId, action, options);
  const allowed = decide(action, relations);
  return {
    allowed,
    action,
    patientUserId,
    relations,
    facilityIds,
    reason: allowed ? null : reason ?? REFUSALS[action] ?? 'You do not have permission for this',
  };
};

/** ACC-3: one access_log row (audit_logs with the patient as subject). Never fails the request. */
export const logAccess = async (actor: PermissionActor, decision: Decision, extra: Record<string, unknown> = {}) => {
  try {
    await db.insert(auditLogs).values({
      userId: actor.userId,
      action: decision.allowed ? `access.${decision.action}` : 'access.denied',
      details: withContextApp({
        actorRole: actor.userType,
        subjectUserId: decision.patientUserId,
        permission: decision.action,
        relations: decision.relations,
        outcome: decision.allowed ? 'success' : 'denied',
        ...(decision.allowed ? {} : { reason: decision.reason }),
        ...extra,
      }),
    });
  } catch (error) {
    logger.error('Failed to write access log', { error: error instanceof Error ? error.message : String(error) });
  }
};

export interface AssertOptions extends CanOptions {
  /** Also log a successful access (refusals are always logged). Use for views/changes not already audited by the route. */
  log?: boolean;
  /** Extra details for the log (what was opened). */
  details?: Record<string, unknown>;
  /** Replace the refusal message. */
  message?: string;
}

export const assertCan = async (actor: PermissionActor, action: Action, patientUserId: string, options: AssertOptions = {}): Promise<Decision> => {
  const decision = await can(actor, action, patientUserId, options);
  if (!decision.allowed) {
    await logAccess(actor, decision, options.details);
    throw new AuthorizationError(options.message ?? decision.reason ?? 'Access denied');
  }
  if (options.log) await logAccess(actor, decision, options.details);
  return decision;
};

/** Summary for the UI: every action and whether the actor may do it for this patient. */
export const permissionsFor = async (actor: PermissionActor, patientUserId: string) => {
  const all = await Promise.all(ACTIONS.map((a) => can(actor, a, patientUserId)));
  const relations = [...new Set(all.flatMap((d) => d.relations))];
  return {
    patientUserId,
    relations,
    allowed: all.filter((d) => d.allowed).map((d) => d.action),
    identityFields: identityFieldsFor(relations),
  };
};

// ---------------------------------------------------------------------------------------------------
// PF13: facility isolation of clinical records (migration 0040). Consultations, cases, assessments,
// prescriptions and clinical tasks carry the facility where they were written (NULL = none). A relation that
// exists only because of a facility (a nurse at a facility where the patient is booked; pharmacist, lab,
// reception and facility admin are facility-bound too) reaches only the records of the facilities in
// decision.facilityIds. Personal relations (self, guardian, treating doctor, care-team nurse) follow the patient
// across facilities, so continuity of care is kept. Records with no facility are not shown to facility-only staff.
// ---------------------------------------------------------------------------------------------------

export const FACILITY_SCOPED_RELATIONS: readonly Relation[] = ['facility_nurse', 'pharmacist', 'lab', 'reception', 'facility_admin'];

/** Does an allowed decision reach a record written at `recordFacilityId`? */
export const recordInScope = (decision: Decision, recordFacilityId: string | null | undefined): boolean => {
  if (!decision.allowed) return false;
  const granting = decision.relations.filter((r) => MATRIX[decision.action].includes(r));
  if (granting.some((r) => !FACILITY_SCOPED_RELATIONS.includes(r))) return true;
  return Boolean(recordFacilityId) && decision.facilityIds.includes(recordFacilityId as string);
};

/** Keeps only the records the decision reaches. */
export const recordsInScope = <T>(decision: Decision, records: T[], facilityOf: (record: T) => string | null | undefined): T[] =>
  records.filter((r) => recordInScope(decision, facilityOf(r)));

export const OTHER_FACILITY_MESSAGE =
  'This record belongs to another facility. Only staff of that facility, or the patient’s treating doctor or care team, can open it';

/** Throws 403 (and logs the refusal) when the record is outside the decision's facilities. */
export const assertRecordInScope = async (
  actor: PermissionActor,
  decision: Decision,
  recordFacilityId: string | null | undefined,
  details: Record<string, unknown> = {},
): Promise<void> => {
  if (recordInScope(decision, recordFacilityId)) return;
  await logAccess(actor, { ...decision, allowed: false, reason: 'record of another facility' }, { ...details, recordFacilityId: recordFacilityId ?? null });
  throw new AuthorizationError(OTHER_FACILITY_MESSAGE);
};

/** The facility a clinician writes records for: their doctor profile's facility (NULL for independent doctors). */
export const clinicianFacility = async (userId: string): Promise<string | null> => {
  const [row] = await rows<{ facility_id: string | null }>(sql`SELECT facility_id FROM doctors WHERE user_id = ${userId} LIMIT 1`);
  return row?.facility_id ?? null;
};

/** The facilities a decision is limited to, or null when a personal relation reaches every record. */
export const scopeFacilities = (decision: Decision): string[] | null => {
  const granting = decision.relations.filter((r) => MATRIX[decision.action].includes(r));
  return granting.some((r) => !FACILITY_SCOPED_RELATIONS.includes(r)) ? null : decision.facilityIds;
};
