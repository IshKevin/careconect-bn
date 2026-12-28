import { and, asc, count, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  appointments,
  clinicalAssessments,
  clinicalCaseEvents,
  clinicalCases,
  clinicalTasks,
  doctors,
  intakeSessions,
  messageThreads,
  messages,
  prescriptions,
  referrals,
  userProfiles,
  type ClinicalCase,
  type Urgency,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import { assertRecordInScope, can, clinicianFacility, recordInScope } from './permission.service';
import { publishEvent } from './events.service';
import { ageBandFor } from './clinical-content.service';
import { addToCareTeam, assertVerified, nameOf, professionalStatus } from './professional.service';

// CL04-CL07, CL19: clinical cases.
//
// A case is a piece of clinical work about one patient: a submitted intake, an accepted referral,
// or one a doctor opens. Cases are never deleted (CL05: they cannot silently disappear); every
// change is an event. Assignment uses conditional updates, so two doctors claiming the same case at
// once get one success and one clear refusal (CL06).

export interface Actor {
  userId: string;
  userType: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

type Tx = Pick<typeof db, 'insert' | 'execute'>;

// Section 16.2: shared events, recorded in the same transaction as the case change.
const caseSubmitted = (tx: Tx, c: { caseId: string; patientUserId: string; source: 'intake' | 'referral' | 'clinician'; urgency: Urgency }) =>
  publishEvent({ type: 'case.submitted', subjectId: c.caseId, data: { patientId: c.patientUserId, source: c.source, urgency: c.urgency } }, tx);
const caseAssigned = (tx: Tx, caseId: string, patientUserId: string, assigneeUserId: string) =>
  publishEvent(
    { type: 'case.assigned', subjectId: caseId, dedupeKey: `case.assigned:${caseId}:${randomUUID()}`, data: { patientId: patientUserId, assigneeUserId } },
    tx,
  );
const event = (tx: Tx, caseId: string, type: string, actorUserId: string | null, data: Record<string, unknown> = {}) =>
  tx.insert(clinicalCaseEvents).values({ caseId, type, actorUserId, data });

const caseOr404 = async (caseId: string) => {
  const [c] = await db.select().from(clinicalCases).where(eq(clinicalCases.caseId, caseId)).limit(1);
  if (!c) throw new NotFoundError('Case');
  return c;
};

const requireOpen = (c: ClinicalCase) => {
  if (c.status === 'closed') throw new ConflictError('This case is closed');
};

/** The holder of the case (platform admins hold no clinical access). */
const requireHolder = (c: ClinicalCase, actor: Actor) => {
  if (c.assignedTo !== actor.userId) throw new AuthorizationError('Only the clinician holding this case can do this');
};

// ---------------------------------------------------------------------------
// Creating cases
// ---------------------------------------------------------------------------

/**
 * Called when a patient submits an intake. An intake linked to an appointment goes to that
 * appointment's doctor; any other intake waits in the queue. Repeating the call changes nothing.
 */
export const openCaseForIntake = async (intakeId: string) => {
  const [s] = await db
    .select({ patientUserId: intakeSessions.patientUserId, appointmentId: intakeSessions.appointmentId })
    .from(intakeSessions)
    .where(eq(intakeSessions.intakeId, intakeId))
    .limit(1);
  if (!s) return null;
  let doctorUserId: string | null = null;
  // PF13: an intake tied to a visit belongs to that visit's clinic; any other intake has no facility.
  let facilityId: string | null = null;
  if (s.appointmentId) {
    const [row] = await db
      .select({ userId: doctors.userId, facilityId: sql<string | null>`COALESCE(${appointments.facilityId}, ${doctors.facilityId})` })
      .from(appointments)
      .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
      .where(eq(appointments.appointmentId, s.appointmentId))
      .limit(1);
    doctorUserId = row?.userId ?? null;
    facilityId = row?.facilityId ?? null;
  }
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(clinicalCases)
      .values({
        patientUserId: s.patientUserId,
        source: 'intake',
        sourceRef: intakeId,
        facilityId,
        title: 'Patient intake',
        status: doctorUserId ? 'assigned' : 'new',
        assignedTo: doctorUserId,
        assignedAt: doctorUserId ? new Date() : null,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) return null;
    await event(tx, created.caseId, 'opened', null, { source: 'intake', intakeId });
    await caseSubmitted(tx, created);
    if (doctorUserId) {
      await event(tx, created.caseId, 'assigned', null, { to: doctorUserId, reason: 'appointment_doctor' });
      await caseAssigned(tx, created.caseId, s.patientUserId, doctorUserId);
      await addToCareTeam(tx, s.patientUserId, doctorUserId, 'case', created.caseId);
    }
    return created;
  });
};

/** Safe wrapper used by the intake service: a case failure never fails the patient's submission. */
export const openCaseForIntakeSafely = (intakeId: string) =>
  openCaseForIntake(intakeId).catch((error: unknown) => {
    logger.error(`Could not open a case for intake ${intakeId}`, { error: error instanceof Error ? error.message : String(error) });
    return null;
  });

/** A doctor opens a case for a patient they already care for; it is assigned to them. */
export const createCase = async (actor: Actor, input: { patientUserId: string; title: string; urgency?: Urgency }) => {
  await assertVerified(actor, ['doctor']);
  if (!(await canReadMedicalRecord(actor, input.patientUserId))) throw new AuthorizationError('You do not care for this patient');
  const facilityId = await clinicianFacility(actor.userId);
  const created = await db.transaction(async (tx) => {
    const [c] = await tx
      .insert(clinicalCases)
      .values({
        patientUserId: input.patientUserId,
        source: 'clinician',
        facilityId,
        title: input.title,
        urgency: input.urgency ?? 'routine',
        status: 'assigned',
        assignedTo: actor.userId,
        assignedAt: new Date(),
        createdBy: actor.userId,
      })
      .returning();
    await event(tx, c.caseId, 'opened', actor.userId, { source: 'clinician' });
    await caseSubmitted(tx, c);
    await caseAssigned(tx, c.caseId, input.patientUserId, actor.userId);
    await addToCareTeam(tx, input.patientUserId, actor.userId, 'case', c.caseId);
    return c;
  });
  return getCase(actor, created.caseId);
};

/** Used when a doctor accepts a referral (CL14). */
export const openCaseForReferral = async (
  tx: Tx,
  input: { patientUserId: string; referralId: string; doctorUserId: string; urgency: Urgency; toFacilityId?: string | null },
) => {
  // PF13: the facility the referral was sent to, else the accepting doctor's.
  const facilityId = input.toFacilityId ?? (await clinicianFacility(input.doctorUserId));
  const [c] = await tx
    .insert(clinicalCases)
    .values({
      patientUserId: input.patientUserId,
      source: 'referral',
      sourceRef: input.referralId,
      facilityId,
      title: 'Referral',
      urgency: input.urgency,
      status: 'assigned',
      assignedTo: input.doctorUserId,
      assignedAt: new Date(),
      createdBy: input.doctorUserId,
    })
    .returning();
  await event(tx, c.caseId, 'opened', input.doctorUserId, { source: 'referral', referralId: input.referralId });
  await caseSubmitted(tx, c);
  await caseAssigned(tx, c.caseId, input.patientUserId, input.doctorUserId);
  await addToCareTeam(tx, input.patientUserId, input.doctorUserId, 'case', c.caseId);
  return c;
};

// ---------------------------------------------------------------------------
// Queue (CL05) and assignment (CL06, CL19)
// ---------------------------------------------------------------------------

const URGENCY_ORDER = sql`case ${clinicalCases.urgency} when 'urgent' then 0 when 'soon' then 1 else 2 end`;

/**
 * 'mine': cases the clinician holds. 'unassigned': the shared queue, without health details, so
 * doctors can pick a case before they have access to the record. 'all' (admins): everything open.
 */
export const listCases = async (actor: Actor, filter: { scope: 'mine' | 'unassigned' | 'all'; includeClosed?: boolean }) => {
  if (filter.scope === 'all' && !isAdmin(actor)) throw new AuthorizationError('Only admins see every case');
  if (filter.scope === 'unassigned') await assertVerified(actor, ['doctor']);
  const where = and(
    filter.scope === 'mine' ? eq(clinicalCases.assignedTo, actor.userId) : undefined,
    filter.scope === 'unassigned' ? eq(clinicalCases.status, 'new') : undefined,
    filter.includeClosed ? undefined : ne(clinicalCases.status, 'closed'),
  );
  const rows = await db
    .select({
      c: clinicalCases,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      dateOfBirth: userProfiles.dateOfBirth,
      gender: userProfiles.gender,
    })
    .from(clinicalCases)
    .leftJoin(userProfiles, eq(userProfiles.userId, clinicalCases.patientUserId))
    .where(where)
    .orderBy(URGENCY_ORDER, asc(clinicalCases.createdAt))
    .limit(200);
  const holderIds = [...new Set(rows.map((r) => r.c.assignedTo).filter((id): id is string => Boolean(id)))];
  const holders = new Map<string, string | null>();
  for (const id of holderIds) holders.set(id, await nameOf(id));
  return rows.map(({ c, firstName, lastName, dateOfBirth, gender }) => ({
    caseId: c.caseId,
    // Platform admins coordinate the queue without clinical content (the title describes the problem).
    title: isAdmin(actor) ? null : c.title,
    source: c.source,
    urgency: c.urgency,
    status: c.status,
    // The unassigned queue shows age band and sex, not the name, until a doctor takes the case.
    patient:
      filter.scope === 'unassigned'
        ? { name: null, ageBand: ageBandFor(dateOfBirth, kigaliToday()), sex: gender ?? null }
        : { name: [firstName, lastName].filter(Boolean).join(' '), ageBand: ageBandFor(dateOfBirth, kigaliToday()), sex: gender ?? null },
    patientUserId: filter.scope === 'unassigned' ? null : c.patientUserId,
    assignedTo: c.assignedTo ? { userId: c.assignedTo, name: holders.get(c.assignedTo) ?? null } : null,
    escalated: c.escalatedAt !== null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }));
};

export const claimCase = async (actor: Actor, caseId: string) => {
  await assertVerified(actor, ['doctor']);
  const c = await caseOr404(caseId);
  requireOpen(c);
  if (c.assignedTo === actor.userId) return getCase(actor, caseId);
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(clinicalCases)
      .set({ status: 'assigned', assignedTo: actor.userId, assignedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(clinicalCases.caseId, caseId), eq(clinicalCases.status, 'new'), isNull(clinicalCases.assignedTo)))
      .returning();
    if (!row) return null;
    await event(tx, caseId, 'claimed', actor.userId);
    await caseAssigned(tx, caseId, row.patientUserId, actor.userId);
    await addToCareTeam(tx, row.patientUserId, actor.userId, 'case', caseId);
    return row;
  });
  if (!updated) {
    const now = await caseOr404(caseId);
    throw new ConflictError(`${(await nameOf(now.assignedTo)) ?? 'Another clinician'} has already taken this case`);
  }
  return getCase(actor, caseId);
};

/** Admins give a case to a verified doctor; the change is checked against what the admin saw. */
export const assignCase = async (actor: Actor, caseId: string, input: { toUserId: string; reason: string; expectedAssignedTo: string | null }) => {
  if (!isAdmin(actor)) throw new AuthorizationError('Only admins assign cases');
  const target = await professionalStatus({ userId: input.toUserId, userType: 'doctor' });
  const [targetUser] = await db.select({ userId: doctors.userId }).from(doctors).where(eq(doctors.userId, input.toUserId)).limit(1);
  if (!targetUser || !target.verified) throw new ValidationError('Cases can only be given to verified doctors');
  const c = await caseOr404(caseId);
  requireOpen(c);
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(clinicalCases)
      .set({ status: c.status === 'new' ? 'assigned' : c.status, assignedTo: input.toUserId, assignedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(clinicalCases.caseId, caseId),
          ne(clinicalCases.status, 'closed'),
          input.expectedAssignedTo ? eq(clinicalCases.assignedTo, input.expectedAssignedTo) : isNull(clinicalCases.assignedTo),
        ),
      )
      .returning();
    if (!row) return null;
    await event(tx, caseId, 'assigned', actor.userId, { from: c.assignedTo, to: input.toUserId, reason: input.reason });
    await caseAssigned(tx, caseId, row.patientUserId, input.toUserId);
    await addToCareTeam(tx, row.patientUserId, input.toUserId, 'case', caseId);
    return row;
  });
  if (!updated) throw new ConflictError('The case changed since you opened it. Refresh and try again');
  // The admin who assigned it does not see the clinical details.
  return { caseId, status: updated.status, assignedTo: { userId: input.toUserId, name: await nameOf(input.toUserId) } };
};

/** The holder hands the case back to the queue, with a reason. */
export const releaseCase = async (actor: Actor, caseId: string, input: { reason: string }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  requireHolder(c, actor);
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(clinicalCases)
      .set({ status: 'new', assignedTo: null, assignedAt: null, updatedAt: new Date() })
      .where(and(eq(clinicalCases.caseId, caseId), eq(clinicalCases.assignedTo, c.assignedTo!)))
      .returning();
    if (!row) return null;
    await event(tx, caseId, 'released', actor.userId, { reason: input.reason });
    return row;
  });
  if (!updated) throw new ConflictError('The case changed since you opened it. Refresh and try again');
  return { caseId, status: 'new' as const };
};

/**
 * CL19: the holder, or a nurse on the patient's care team, passes the case to a verified doctor.
 * The new holder, the time and the reason are on the case for everyone to see.
 */
export const escalateCase = async (actor: Actor, caseId: string, input: { toUserId: string; reason: string }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  if (c.assignedTo !== actor.userId) {
    if (actor.userType !== 'nurse' || !recordInScope(await can(actor, 'clinical.view', c.patientUserId), c.facilityId)) {
      throw new AuthorizationError('Only the clinician holding this case, or a nurse caring for the patient, can escalate it');
    }
    await assertVerified(actor, ['nurse']);
  }
  if (input.toUserId === c.assignedTo) throw new ValidationError('That doctor already holds this case');
  const target = await professionalStatus({ userId: input.toUserId, userType: 'doctor' });
  const [targetDoctor] = await db.select({ userId: doctors.userId }).from(doctors).where(eq(doctors.userId, input.toUserId)).limit(1);
  if (!targetDoctor || !target.verified) throw new ValidationError('Cases can only be escalated to verified doctors');
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(clinicalCases)
      .set({
        status: c.status === 'new' ? 'assigned' : c.status,
        assignedTo: input.toUserId,
        assignedAt: new Date(),
        escalatedFrom: actor.userId,
        escalatedAt: new Date(),
        escalationReason: input.reason,
        updatedAt: new Date(),
      })
      .where(and(eq(clinicalCases.caseId, caseId), ne(clinicalCases.status, 'closed'), c.assignedTo ? eq(clinicalCases.assignedTo, c.assignedTo) : isNull(clinicalCases.assignedTo)))
      .returning();
    if (!row) return null;
    await event(tx, caseId, 'escalated', actor.userId, { from: c.assignedTo, to: input.toUserId, reason: input.reason });
    await caseAssigned(tx, caseId, row.patientUserId, input.toUserId);
    await addToCareTeam(tx, row.patientUserId, input.toUserId, 'case', caseId);
    return row;
  });
  if (!updated) throw new ConflictError('The case changed since you opened it. Refresh and try again');
  return getCase(actor, caseId);
};

export const setUrgency = async (actor: Actor, caseId: string, input: { urgency: Urgency; reason: string }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  requireHolder(c, actor);
  if (c.urgency === input.urgency) return getCase(actor, caseId);
  await db.transaction(async (tx) => {
    await tx.update(clinicalCases).set({ urgency: input.urgency, updatedAt: new Date() }).where(eq(clinicalCases.caseId, caseId));
    await event(tx, caseId, 'urgency_changed', actor.userId, { from: c.urgency, to: input.urgency, reason: input.reason });
  });
  return getCase(actor, caseId);
};

/** Closing needs a note, and no open tasks may be left behind. */
export const closeCase = async (actor: Actor, caseId: string, input: { note: string }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  requireHolder(c, actor);
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const [open] = await db
    .select({ n: count() })
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.caseId, caseId), eq(clinicalTasks.status, 'open')));
  if (open.n > 0) throw new ConflictError(`Finish or cancel the ${open.n} open task(s) on this case first`);
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(clinicalCases)
      .set({ status: 'closed', closeNote: input.note, closedBy: actor.userId, closedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(clinicalCases.caseId, caseId), ne(clinicalCases.status, 'closed')))
      .returning();
    if (!row) return null;
    await event(tx, caseId, 'closed', actor.userId, { note: input.note });
    return row;
  });
  if (!updated) throw new ConflictError('This case is closed');
  return getCase(actor, caseId);
};

/** Request-info tasks move the case to awaiting_info and back (CL15). */
export const syncAwaitingInfo = async (caseId: string | null) => {
  if (!caseId) return;
  const [waiting] = await db
    .select({ n: count() })
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.caseId, caseId), eq(clinicalTasks.kind, 'request_info'), eq(clinicalTasks.status, 'open'), isNull(clinicalTasks.respondedAt)));
  const target = waiting.n > 0 ? 'awaiting_info' : 'assigned';
  const from = target === 'awaiting_info' ? 'assigned' : 'awaiting_info';
  const [row] = await db
    .update(clinicalCases)
    .set({ status: target, updatedAt: new Date() })
    .where(and(eq(clinicalCases.caseId, caseId), eq(clinicalCases.status, from)))
    .returning({ caseId: clinicalCases.caseId });
  if (row) await event(db, caseId, target === 'awaiting_info' ? 'awaiting_info' : 'info_received', null);
};

// ---------------------------------------------------------------------------
// Case details (CL07) and dashboard (CL04)
// ---------------------------------------------------------------------------

export const casePatient = async (caseId: string) => (await caseOr404(caseId)).patientUserId;

export const getCase = async (actor: Actor, caseId: string) => {
  const c = await caseOr404(caseId);
  const decision = await can(actor, 'clinical.view', c.patientUserId);
  if (!decision.allowed) {
    throw new AuthorizationError(c.status === 'new' ? 'Take the case to see the patient’s details' : 'You do not care for this patient');
  }
  // PF13: facility-only staff open the cases of their own facilities only.
  await assertRecordInScope(actor, decision, c.facilityId, { caseId });
  const [person] = await db
    .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName, dateOfBirth: userProfiles.dateOfBirth, gender: userProfiles.gender })
    .from(userProfiles)
    .where(eq(userProfiles.userId, c.patientUserId))
    .limit(1);
  const events = await db.select().from(clinicalCaseEvents).where(eq(clinicalCaseEvents.caseId, caseId)).orderBy(asc(clinicalCaseEvents.createdAt));
  const ids = new Set<string>();
  for (const e of events) {
    if (e.actorUserId) ids.add(e.actorUserId);
    // from/to hold user ids on assignment events and urgency levels on urgency events.
    for (const k of ['from', 'to'] as const) if (typeof e.data[k] === 'string' && UUID.test(e.data[k] as string)) ids.add(e.data[k] as string);
  }
  if (c.assignedTo) ids.add(c.assignedTo);
  if (c.escalatedFrom) ids.add(c.escalatedFrom);
  const names = new Map<string, string | null>();
  for (const id of ids) names.set(id, id === c.patientUserId ? 'Patient' : await nameOf(id));

  const tasks = await db.select().from(clinicalTasks).where(eq(clinicalTasks.caseId, caseId)).orderBy(asc(clinicalTasks.dueAt));
  const caseAssessments = await db.select().from(clinicalAssessments).where(eq(clinicalAssessments.caseId, caseId)).orderBy(asc(clinicalAssessments.createdAt));
  const casePrescriptions = await db
    .select({ prescriptionId: prescriptions.prescriptionId, status: prescriptions.status, items: prescriptions.items, signedAt: prescriptions.signedAt, createdAt: prescriptions.createdAt })
    .from(prescriptions)
    .where(eq(prescriptions.caseId, caseId));
  const caseReferrals = await db
    .select({ referralId: referrals.referralId, status: referrals.status, toSpecialty: referrals.toSpecialty, urgency: referrals.urgency, createdAt: referrals.createdAt })
    .from(referrals)
    .where(eq(referrals.caseId, caseId));

  return {
    caseId: c.caseId,
    patientUserId: c.patientUserId,
    patient: {
      name: [person?.firstName, person?.lastName].filter(Boolean).join(' '),
      dateOfBirth: person?.dateOfBirth ?? null,
      ageBand: ageBandFor(person?.dateOfBirth, kigaliToday()),
      sex: person?.gender ?? null,
    },
    title: c.title,
    source: c.source,
    // For intake cases the clinician opens the intake (answers and AI summary) with this id.
    intakeId: c.source === 'intake' ? c.sourceRef : null,
    referralId: c.source === 'referral' ? c.sourceRef : null,
    urgency: c.urgency,
    status: c.status,
    assignedTo: c.assignedTo ? { userId: c.assignedTo, name: names.get(c.assignedTo) ?? null } : null,
    assignedAt: c.assignedAt,
    escalation: c.escalatedAt
      ? { from: { userId: c.escalatedFrom, name: names.get(c.escalatedFrom!) ?? null }, at: c.escalatedAt, reason: c.escalationReason }
      : null,
    closeNote: c.closeNote,
    closedAt: c.closedAt,
    createdAt: c.createdAt,
    events: events.map((e) => ({ type: e.type, actor: e.actorUserId ? names.get(e.actorUserId) ?? null : 'System', data: e.data, createdAt: e.createdAt })),
    tasks,
    assessments: caseAssessments,
    prescriptions: casePrescriptions,
    referrals: caseReferrals,
    youHoldIt: c.assignedTo === actor.userId,
  };
};

/** CL04: every number is a count over the same records the lists show. */
export const dashboard = async (actor: Actor) => {
  const status = await professionalStatus(actor);
  const mine = await db
    .select({ urgency: clinicalCases.urgency, status: clinicalCases.status, n: count() })
    .from(clinicalCases)
    .where(and(eq(clinicalCases.assignedTo, actor.userId), ne(clinicalCases.status, 'closed')))
    .groupBy(clinicalCases.urgency, clinicalCases.status);
  const [queue] = await db.select({ n: count() }).from(clinicalCases).where(eq(clinicalCases.status, 'new'));
  const [tasksOpen] = await db
    .select({ n: count() })
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.ownerUserId, actor.userId), eq(clinicalTasks.status, 'open')));
  const [tasksOverdue] = await db
    .select({ n: count() })
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.ownerUserId, actor.userId), eq(clinicalTasks.status, 'open'), lt(clinicalTasks.dueAt, new Date())));
  const [unread] = await db
    .select({ n: count() })
    .from(messages)
    .innerJoin(messageThreads, eq(messageThreads.threadId, messages.threadId))
    .where(and(eq(messageThreads.clinicianUserId, actor.userId), ne(messages.senderUserId, actor.userId), isNull(messages.readAt)));
  const [drafts] = await db
    .select({ n: count() })
    .from(prescriptions)
    .where(and(eq(prescriptions.prescriberUserId, actor.userId), eq(prescriptions.status, 'draft')));
  const [incoming] = await db
    .select({ n: count() })
    .from(referrals)
    .where(and(eq(referrals.toUserId, actor.userId), eq(referrals.status, 'sent')));
  const sum = (pred: (r: (typeof mine)[number]) => boolean) => mine.filter(pred).reduce((a, r) => a + r.n, 0);
  return {
    professional: status,
    cases: {
      mine: sum(() => true),
      urgent: sum((r) => r.urgency === 'urgent'),
      soon: sum((r) => r.urgency === 'soon'),
      routine: sum((r) => r.urgency === 'routine'),
      awaitingInfo: sum((r) => r.status === 'awaiting_info'),
      unassignedQueue: status.profession === 'doctor' ? queue.n : null,
    },
    tasks: { open: tasksOpen.n, overdue: tasksOverdue.n },
    unreadMessages: unread.n,
    draftPrescriptions: drafts.n,
    incomingReferrals: incoming.n,
  };
};

