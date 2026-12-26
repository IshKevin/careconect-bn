import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  clinicalTasks,
  isanoMessages,
  isanoSessions,
  OPEN_TREATMENT_REQUEST_STATUSES,
  prescriptions,
  treatmentRequestMessages,
  treatmentRequests,
  userProfiles,
  type TreatmentRequestRow,
  type TreatmentRequestStatus,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import type { Actor } from './clinical-case.service';
import { ageBandFor } from './clinical-content.service';
import { medicineCatalog } from './clinical-orders.service';
import { activeMedicines, allergiesOf, careTeamDoctors, presentMessage, recentReadings, recentResults, summarise } from './isano.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { notify } from './notify.service';
import { addToCareTeam, assertVerified, nameOf } from './professional.service';

// Isano treatment requests: "the AI prepares, the doctor chooses".
// The patient asks from a session; the request carries the session summary (AI-made only when the
// patient allowed AI, otherwise their own words), never a medicine. Doctors see it in a shared queue
// (age band and sex only, like unassigned cases) or, when they already care for the patient, with
// the name. A doctor claims it (which puts them on the care team, with a review task) and then:
//   prescribe   -> an UNSIGNED draft prescription for the patient with no items; the doctor chooses
//                  the medicines and signs it in the existing prescription flow. Signing marks the
//                  request prescribed (see markPrescribedForSignedDraft, called inside the signing
//                  transaction like refill approval).
//   book-visit  -> visit_booked; the patient is asked to book.
//   ask         -> waiting_for_patient until the patient replies.
//   decline     -> declined, with the reason the patient sees.

type Action = 'claim' | 'prescribe' | 'signed' | 'book_visit' | 'ask' | 'reply' | 'decline' | 'withdraw';

const ALLOWED: Record<Action, TreatmentRequestStatus[]> = {
  claim: ['pending'],
  prescribe: ['in_review', 'waiting_for_patient'],
  signed: ['in_review', 'waiting_for_patient'],
  book_visit: ['in_review', 'waiting_for_patient'],
  ask: ['in_review', 'waiting_for_patient'],
  reply: ['waiting_for_patient'],
  decline: ['in_review', 'waiting_for_patient'],
  withdraw: ['pending', 'in_review', 'waiting_for_patient'],
};
const RESULT: Record<Action, TreatmentRequestStatus | null> = {
  claim: 'in_review',
  prescribe: null,
  signed: 'prescribed',
  book_visit: 'visit_booked',
  ask: 'waiting_for_patient',
  reply: 'in_review',
  decline: 'declined',
  withdraw: 'withdrawn',
};

/** The status after an action, or a conflict. Pure (tests cover every transition). */
export const nextStatus = (current: TreatmentRequestStatus, action: Action): TreatmentRequestStatus => {
  if (!ALLOWED[action].includes(current)) {
    throw new ConflictError(current === 'pending' ? 'Claim this request first' : `This request is ${current.replace(/_/g, ' ')}`);
  }
  return RESULT[action] ?? current;
};

// ---------------------------------------------------------------------------------------------
// Presenting
// ---------------------------------------------------------------------------------------------

const threadOf = async (requestId: string) =>
  (await db.select().from(treatmentRequestMessages).where(eq(treatmentRequestMessages.requestId, requestId)).orderBy(asc(treatmentRequestMessages.createdAt))).map((m) => ({
    from: m.fromRole,
    text: m.text,
    at: m.createdAt,
  }));

export const presentRequest = async (r: TreatmentRequestRow) => ({
  requestId: r.requestId,
  sessionId: r.sessionId,
  status: r.status,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  patientNote: r.patientNote,
  summary: r.summary,
  doctor: r.assignedTo ? { userId: r.assignedTo, name: (await nameOf(r.assignedTo)) ?? 'Your doctor' } : null,
  decision: r.decisionKind
    ? { kind: r.decisionKind, note: r.decisionNote, at: r.decidedAt, prescriptionId: r.decisionKind === 'prescribed' ? r.prescriptionId : null }
    : null,
  thread: await threadOf(r.requestId),
});

const requestOr404 = async (requestId: string) => {
  const [r] = await db.select().from(treatmentRequests).where(eq(treatmentRequests.requestId, requestId)).limit(1);
  if (!r) throw new NotFoundError('Treatment request');
  return r;
};

const tellPatient = (r: TreatmentRequestRow, kind: string) =>
  notify({ userId: r.patientUserId, template: 'isano-request-update', data: {}, link: '/patient/isano', dedupeKey: `isano-request:${r.requestId}:${kind}:${r.updatedAt.getTime()}` });

// ---------------------------------------------------------------------------------------------
// Patient
// ---------------------------------------------------------------------------------------------

export const requestTreatment = async (patientUserId: string, sessionId: string, input: { note?: string; readingsDays?: 7 | 30 }) => {
  const [s] = await db.select().from(isanoSessions).where(and(eq(isanoSessions.sessionId, sessionId), eq(isanoSessions.patientUserId, patientUserId))).limit(1);
  if (!s) throw new NotFoundError('Session');
  const [open] = await db
    .select({ id: treatmentRequests.requestId })
    .from(treatmentRequests)
    .where(and(eq(treatmentRequests.sessionId, sessionId), inArray(treatmentRequests.status, OPEN_TREATMENT_REQUEST_STATUSES)))
    .limit(1);
  if (open) throw new ConflictError('A treatment request from this session is already waiting for a doctor');
  const rows = await db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, sessionId)).orderBy(asc(isanoMessages.seq));
  const hasWords = rows.some((m) => m.role === 'patient') || Boolean(input.note?.trim());
  if (!hasWords) throw new ValidationError('Tell Isano how you feel, or add a note for the doctor, before asking for treatment');
  const summary = s.summary ?? (await summarise(s, rows)).summary;
  let row: TreatmentRequestRow;
  try {
    [row] = await db
      .insert(treatmentRequests)
      .values({
        patientUserId,
        sessionId,
        patientNote: input.note?.trim() || null,
        summary: { text: summary.text, symptoms: summary.symptoms, ai: summary.ai },
        readingsDays: input.readingsDays ?? 7,
        urgent: s.redFlag,
      })
      .returning();
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('A treatment request from this session is already waiting for a doctor');
    throw error;
  }
  await db.update(isanoSessions).set({ treatmentRequestId: row.requestId, updatedAt: new Date() }).where(eq(isanoSessions.sessionId, sessionId));
  for (const doctorId of await careTeamDoctors(patientUserId)) {
    void notify({ userId: doctorId, template: 'isano-request-new', data: {}, link: `/clinical/treatment-requests/${row.requestId}`, dedupeKey: `isano-request-new:${row.requestId}:${doctorId}` });
  }
  return presentRequest(row);
};

export const myRequests = async (patientUserId: string) =>
  Promise.all(
    (await db.select().from(treatmentRequests).where(eq(treatmentRequests.patientUserId, patientUserId)).orderBy(desc(treatmentRequests.createdAt)).limit(100)).map(presentRequest),
  );

const ownRequest = async (patientUserId: string, requestId: string) => {
  const r = await requestOr404(requestId);
  if (r.patientUserId !== patientUserId) throw new NotFoundError('Treatment request');
  return r;
};

export const myRequest = async (patientUserId: string, requestId: string) => presentRequest(await ownRequest(patientUserId, requestId));

const closeTask = (exec: Pick<typeof db, 'update'>, taskId: string | null, actorUserId: string, outcome: 'done' | 'cancelled', note: string) =>
  taskId
    ? exec
        .update(clinicalTasks)
        .set({ status: outcome, completedBy: actorUserId, completedAt: new Date(), details: sql`left(concat_ws(E'\n', ${clinicalTasks.details}, ${note}::text), 2000)`, updatedAt: new Date() })
        .where(and(eq(clinicalTasks.taskId, taskId), eq(clinicalTasks.status, 'open')))
    : Promise.resolve();

/** A conditional move: only from the status read, so two people acting at once get one success. */
const move = async (r: TreatmentRequestRow, action: Action, set: Partial<typeof treatmentRequests.$inferInsert>, extra?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], row: TreatmentRequestRow) => Promise<unknown>) => {
  const status = nextStatus(r.status, action);
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(treatmentRequests)
      .set({ ...set, status, updatedAt: new Date() })
      .where(and(eq(treatmentRequests.requestId, r.requestId), eq(treatmentRequests.status, r.status)))
      .returning();
    if (updated && extra) await extra(tx, updated);
    return updated;
  });
  if (!row) throw new ConflictError('This request changed meanwhile. Refresh and try again');
  return row;
};

export const withdrawRequest = async (patientUserId: string, requestId: string) => {
  const r = await ownRequest(patientUserId, requestId);
  const row = await move(r, 'withdraw', {}, (tx, u) => closeTask(tx, u.taskId, patientUserId, 'cancelled', 'The patient withdrew the treatment request.'));
  if (row.assignedTo) void notify({ userId: row.assignedTo, template: 'work-update', data: { title: 'Treatment request withdrawn', body: 'The patient withdrew their treatment request.' }, link: `/clinical/treatment-requests/${row.requestId}`, dedupeKey: `isano-request-withdrawn:${row.requestId}` });
  return presentRequest(row);
};

export const replyToDoctor = async (patientUserId: string, requestId: string, text: string) => {
  const r = await ownRequest(patientUserId, requestId);
  const row = await move(r, 'reply', {}, (tx) => tx.insert(treatmentRequestMessages).values({ requestId, fromRole: 'patient', authorUserId: patientUserId, text }));
  if (row.assignedTo) void notify({ userId: row.assignedTo, template: 'isano-request-new', data: {}, link: `/clinical/treatment-requests/${row.requestId}`, dedupeKey: `isano-request-reply:${row.requestId}:${row.updatedAt.getTime()}` });
  return presentRequest(row);
};

// ---------------------------------------------------------------------------------------------
// Clinicians
// ---------------------------------------------------------------------------------------------

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
const ageOf = (dob: string | null | undefined) => {
  if (!dob) return null;
  const d = new Date(dob);
  const t = new Date(kigaliToday());
  return t.getUTCFullYear() - d.getUTCFullYear() - (t.getUTCMonth() < d.getUTCMonth() || (t.getUTCMonth() === d.getUTCMonth() && t.getUTCDate() < d.getUTCDate()) ? 1 : 0);
};

export type QueueFilter = 'open' | 'all' | TreatmentRequestStatus;

/**
 * Doctors: requests they hold, and the shared queue of unclaimed ones. A patient's name and age are
 * shown only to a doctor who already cares for them; others see the age band and sex until they claim.
 */
export const clinicianQueue = async (actor: Actor, status: QueueFilter = 'open') => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const statuses = status === 'open' ? OPEN_TREATMENT_REQUEST_STATUSES : status === 'all' ? null : [status];
  const rows = await db
    .select({ r: treatmentRequests, firstName: userProfiles.firstName, lastName: userProfiles.lastName, dob: userProfiles.dateOfBirth, gender: userProfiles.gender })
    .from(treatmentRequests)
    .leftJoin(userProfiles, eq(userProfiles.userId, treatmentRequests.patientUserId))
    .where(
      and(
        statuses ? inArray(treatmentRequests.status, statuses) : undefined,
        isAdmin(actor) ? undefined : or(eq(treatmentRequests.assignedTo, actor.userId), and(isNull(treatmentRequests.assignedTo), eq(treatmentRequests.status, 'pending'))),
        ne(treatmentRequests.status, 'withdrawn'),
      ),
    )
    .orderBy(desc(treatmentRequests.urgent), asc(treatmentRequests.createdAt))
    .limit(300);
  const out = [];
  for (const { r, firstName, lastName, dob, gender } of rows) {
    const known = r.assignedTo === actor.userId || (await canReadMedicalRecord(actor, r.patientUserId));
    out.push({
      requestId: r.requestId,
      status: r.status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      urgent: r.urgent,
      patient: {
        userId: known ? r.patientUserId : null,
        name: known ? [firstName, lastName].filter(Boolean).join(' ') || null : null,
        age: known ? ageOf(dob) : null,
        ageBand: ageBandFor(dob, kigaliToday()),
        sex: gender ?? null,
      },
      doctor: r.assignedTo ? { userId: r.assignedTo, name: await nameOf(r.assignedTo) } : null,
      aiSummary: r.summary.ai,
    });
  }
  return out;
};

/** Who may open a request: the doctor holding it, a doctor who already cares for the patient, admins. */
const assertCanOpen = async (actor: Actor, r: TreatmentRequestRow) => {
  if (isAdmin(actor) || r.assignedTo === actor.userId) return;
  if (actor.userType === 'doctor' && (await canReadMedicalRecord(actor, r.patientUserId))) return;
  throw new AuthorizationError(r.status === 'pending' ? 'Claim this request to open it' : 'This request is held by another doctor');
};

const holderOnly = async (actor: Actor, requestId: string) => {
  await assertVerified(actor, ['doctor']);
  const r = await requestOr404(requestId);
  if (r.assignedTo !== actor.userId) throw new AuthorizationError(r.assignedTo ? 'This request is held by another doctor' : 'Claim this request first');
  return r;
};

export const requestPatient = async (requestId: string) => (await requestOr404(requestId)).patientUserId;

export const requestDetail = async (actor: Actor, requestId: string) => {
  const r = await requestOr404(requestId);
  await assertCanOpen(actor, r);
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, r.patientUserId)).limit(1);
  const [readings, medicines, allergies, results, past, transcript] = await Promise.all([
    recentReadings(r.patientUserId, r.readingsDays),
    activeMedicines(r.patientUserId).catch(() => [] as string[]),
    allergiesOf(r.patientUserId).catch(() => [] as string[]),
    recentResults(r.patientUserId, 10).catch(() => [] as string[]),
    db.select().from(treatmentRequests).where(and(eq(treatmentRequests.patientUserId, r.patientUserId), ne(treatmentRequests.requestId, r.requestId))).orderBy(desc(treatmentRequests.createdAt)).limit(20),
    r.sessionId ? db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, r.sessionId)).orderBy(asc(isanoMessages.seq)) : Promise.resolve([]),
  ]);
  const [session] = r.sessionId ? await db.select().from(isanoSessions).where(eq(isanoSessions.sessionId, r.sessionId)).limit(1) : [];
  return {
    ...(await presentRequest(r)),
    urgent: r.urgent,
    readingsDays: r.readingsDays,
    draftPrescriptionId: r.draftPrescriptionId,
    patient: {
      userId: r.patientUserId,
      name: profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ') : null,
      age: ageOf(profile?.dateOfBirth),
      ageBand: ageBandFor(profile?.dateOfBirth, kigaliToday()),
      sex: profile?.gender ?? null,
    },
    // The AI-prepared summary (or the patient's own words) with where each symptom came from.
    preparedSummary: {
      ...r.summary,
      sources: r.summary.symptoms.map((s) => {
        const m = transcript.find((x) => `message:${x.messageId}` === s.source);
        return { label: s.label, messageId: m?.messageId ?? null, quote: m?.text.slice(0, 200) ?? null };
      }),
      notice: r.summary.ai ? 'Made with AI — check it against the transcript.' : null,
    },
    session: session ? { sessionId: session.sessionId, startedAt: session.startedAt, endedAt: session.endedAt, redFlag: session.redFlag, language: session.language } : null,
    transcript: transcript.map(presentMessage),
    readings: readings.map((m) => ({
      measurementId: m.measurementId,
      type: m.type,
      label: MEASUREMENT_TYPES[m.type]?.label ?? m.type,
      value: Number(m.value),
      value2: m.value2 === null ? null : Number(m.value2),
      unit: m.unit,
      flag: m.flag,
      measuredAt: m.measuredAt,
      captureMethod: m.captureMethod,
    })),
    medicines,
    allergies,
    results,
    pastRequests: past.map((p) => ({ requestId: p.requestId, status: p.status, createdAt: p.createdAt, decisionKind: p.decisionKind })),
  };
};

const reviewTask = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], r: TreatmentRequestRow, ownerUserId: string) => {
  const [task] = await tx
    .insert(clinicalTasks)
    .values({
      patientUserId: r.patientUserId,
      kind: 'review',
      title: r.urgent ? 'Review treatment request (warning sign in session)' : 'Review treatment request',
      details: `Treatment request from an Isano session.${r.patientNote ? ` Patient's note: ${r.patientNote}` : ''}`.slice(0, 2000),
      ownerUserId,
      dueAt: new Date(Date.now() + (r.urgent ? 4 : 48) * 3600_000),
      createdBy: r.patientUserId,
    })
    .returning();
  await addToCareTeam(tx, r.patientUserId, ownerUserId, 'task', task.taskId);
  return task;
};

export const claimRequest = async (actor: Actor, requestId: string) => {
  await assertVerified(actor, ['doctor']);
  const r = await requestOr404(requestId);
  if (r.assignedTo === actor.userId) return requestDetail(actor, requestId);
  if (r.assignedTo) throw new ConflictError(`${(await nameOf(r.assignedTo)) ?? 'Another doctor'} has already taken this request`);
  nextStatus(r.status, 'claim');
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(treatmentRequests)
      .set({ status: 'in_review', assignedTo: actor.userId, updatedAt: new Date() })
      .where(and(eq(treatmentRequests.requestId, requestId), eq(treatmentRequests.status, 'pending'), isNull(treatmentRequests.assignedTo)))
      .returning();
    if (!row) return null;
    const task = await reviewTask(tx, row, actor.userId);
    await tx.update(treatmentRequests).set({ taskId: task.taskId }).where(eq(treatmentRequests.requestId, requestId));
    return row;
  });
  if (!claimed) throw new ConflictError('Another doctor has already taken this request');
  return requestDetail(actor, requestId);
};

/** Starts an unsigned draft prescription with no medicines: the doctor chooses them and signs. */
export const prescribeForRequest = async (actor: Actor, requestId: string) => {
  const r = await holderOnly(actor, requestId);
  nextStatus(r.status, 'prescribe');
  if (!(await canReadMedicalRecord(actor, r.patientUserId))) throw new AuthorizationError('You do not care for this patient');
  if (r.draftPrescriptionId) {
    const [draft] = await db.select({ status: prescriptions.status }).from(prescriptions).where(eq(prescriptions.prescriptionId, r.draftPrescriptionId)).limit(1);
    if (draft?.status === 'draft') return { prescriptionId: r.draftPrescriptionId };
  }
  const catalog = medicineCatalog(); // prescribing must be available
  const prescriptionId = await db.transaction(async (tx) => {
    const [p] = await tx
      .insert(prescriptions)
      .values({ patientUserId: r.patientUserId, prescriberUserId: actor.userId, items: [], notes: 'From a treatment request (Isano).', catalogVersion: `${catalog.id}@${catalog.version}` })
      .returning({ id: prescriptions.prescriptionId });
    const [u] = await tx
      .update(treatmentRequests)
      .set({ draftPrescriptionId: p.id, updatedAt: new Date() })
      .where(and(eq(treatmentRequests.requestId, requestId), eq(treatmentRequests.status, r.status), eq(treatmentRequests.assignedTo, actor.userId)))
      .returning({ id: treatmentRequests.requestId });
    if (!u) throw new ConflictError('This request changed meanwhile. Refresh and try again');
    return p.id;
  });
  return { prescriptionId };
};

/** Inside the signing transaction: a signed draft started from a request marks it prescribed. */
export const markPrescribedForSignedDraft = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], prescriptionId: string, actorUserId: string) => {
  const [row] = await tx
    .update(treatmentRequests)
    .set({ status: 'prescribed', prescriptionId, decisionKind: 'prescribed', decidedBy: actorUserId, decidedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(treatmentRequests.draftPrescriptionId, prescriptionId), inArray(treatmentRequests.status, ALLOWED.signed)))
    .returning();
  if (!row) return null;
  await closeTask(tx, row.taskId, actorUserId, 'done', 'Prescription signed.');
  return row;
};

export const afterRequestPrescribed = (r: TreatmentRequestRow) => tellPatient(r, 'prescribed').catch(() => undefined);

export const bookVisit = async (actor: Actor, requestId: string, note: string) => {
  const r = await holderOnly(actor, requestId);
  const row = await move(r, 'book_visit', { decisionKind: 'visit_booked', decisionNote: note, decidedBy: actor.userId, decidedAt: new Date() }, (tx, u) =>
    closeTask(tx, u.taskId, actor.userId, 'done', `Visit needed: ${note}`),
  );
  void tellPatient(row, 'visit');
  return presentRequest(row);
};

export const askPatient = async (actor: Actor, requestId: string, text: string) => {
  const r = await holderOnly(actor, requestId);
  const row = await move(r, 'ask', {}, (tx) => tx.insert(treatmentRequestMessages).values({ requestId, fromRole: 'doctor', authorUserId: actor.userId, text }));
  void tellPatient(row, 'ask');
  return presentRequest(row);
};

export const declineRequest = async (actor: Actor, requestId: string, reason: string) => {
  const r = await holderOnly(actor, requestId);
  const row = await move(r, 'decline', { decisionKind: 'declined', decisionNote: reason, decidedBy: actor.userId, decidedAt: new Date() }, (tx, u) =>
    closeTask(tx, u.taskId, actor.userId, 'done', `Declined: ${reason}`),
  );
  void tellPatient(row, 'declined');
  return presentRequest(row);
};
