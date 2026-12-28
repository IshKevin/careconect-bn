import { randomUUID } from 'crypto';
import { and, asc, count, desc, eq, gt, inArray, lt, or, sql } from 'drizzle-orm';
import * as jwt from 'jsonwebtoken';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import {
  clinicalTasks,
  isanoMessages,
  isanoSessions,
  OPEN_VISIT_STATUSES,
  screeningVisits,
  userProfiles,
  type IsanoLanguage,
  type ScreeningOutcome,
  type ScreeningVisitRow,
} from '../db/schemas';
import { AuthenticationError, AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import type { Actor } from './clinical-case.service';
import { ageBandFor } from './clinical-content.service';
import { ConsentRequiredError, hasConsent } from './consent.service';
import { assessmentOf, proposeTreatment } from './engine.service';
import { raiseSignal } from './emergency.service';
import { activeMedicines, allergiesOf, presentMessage, recentReadings } from './isano.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { notify } from './notify.service';
import { addToCareTeam, assertVerified, nameOf } from './professional.service';
import { siteBaseUrl } from './site-url';
import { requestFromScreening, wordsOf } from './treatment-request.service';
import { videoService } from './video.service';

// Live video screening ("See a doctor now"). The patient joins a queue and sees their place in it; a
// doctor clicks "Take next" (urgent engine assessments first, then the longest wait); a video room
// opens for both through the existing WebRTC signalling (src/realtime/video-signaling.ts, a screening
// room instead of an appointment room). During the call the doctor sees the engine's assessment,
// readings, medicines and allergies, then records the outcome. The patient never sees the engine's
// assessment. Phones without WebRTC (Expo Go) open the patient web page with a short-lived join link.

const DAY = 86_400_000;
const LINK_AUDIENCE = 'careconnect-screening-link';
const LINK_MINUTES = 15;
const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';

/** The patient web page for a visit (the UI provides it; it also handles ?link=). */
export const visitPagePath = (visitId: string) => `/patient/screening/visits/${visitId}`;

const PATIENT_MESSAGE: Record<ScreeningOutcome, string> = {
  no_action: 'The doctor did not find anything that needs treatment now. Book a doctor if you feel worse.',
  advice: 'The doctor gave you advice during the call.',
  treatment_request: 'The doctor is preparing your treatment. You will be told when it is ready.',
  book_visit: 'The doctor asks you to book an in-person visit.',
  refer: 'The doctor is referring you to another service. You will be told where to go.',
  emergency: 'The doctor says you need emergency care now. Call the emergency number or go to the nearest hospital.',
};

const visitOr404 = async (visitId: string) => {
  const [v] = await db.select().from(screeningVisits).where(eq(screeningVisits.visitId, visitId)).limit(1);
  if (!v) throw new NotFoundError('Screening visit');
  return v;
};

export const visitPatient = async (visitId: string) => (await visitOr404(visitId)).patientUserId;

/** Place in the queue (1 = next), urgent visits first like "take next". */
const placeOf = async (v: ScreeningVisitRow) => {
  if (v.status !== 'waiting') return null;
  const urgent = v.assessment?.level === 'urgent';
  const [row] = await db
    .select({ n: count() })
    .from(screeningVisits)
    .where(
      and(
        eq(screeningVisits.status, 'waiting'),
        urgent
          ? and(sql`${screeningVisits.assessment}->>'level' = 'urgent'`, lt(screeningVisits.createdAt, v.createdAt))
          : or(sql`${screeningVisits.assessment}->>'level' = 'urgent'`, lt(screeningVisits.createdAt, v.createdAt)),
      ),
    );
  return Number(row?.n ?? 0) + 1;
};

/** Patient view: no engine assessment. */
export const presentVisitForPatient = async (v: ScreeningVisitRow) => {
  const position = await placeOf(v);
  return {
    visitId: v.visitId,
    status: v.status,
    reason: v.reason,
    createdAt: v.createdAt,
    position,
    waitingAhead: position === null ? null : position - 1,
    doctor: v.doctorUserId && v.status !== 'waiting' ? { name: (await nameOf(v.doctorUserId)) ?? 'Your doctor' } : null,
    takenAt: v.takenAt,
    completedAt: v.completedAt,
    leftAt: v.leftAt,
    canJoin: v.status === 'in_call',
    videoPath: visitPagePath(v.visitId),
    outcome: v.outcome ? { kind: v.outcome, message: v.patientMessage ?? PATIENT_MESSAGE[v.outcome], treatmentRequestId: v.treatmentRequestId, emergencyCaseId: v.emergencyCaseId } : null,
  };
};

// ---------------------------------------------------------------------------------------------
// Patient
// ---------------------------------------------------------------------------------------------

/** Joins the queue, or returns the open visit if there already is one. Needs video consent. */
export const joinQueue = async (patientUserId: string, input: { reason?: string; sessionId?: string; language?: IsanoLanguage }) => {
  const [open] = await db.select().from(screeningVisits).where(and(eq(screeningVisits.patientUserId, patientUserId), inArray(screeningVisits.status, OPEN_VISIT_STATUSES))).limit(1);
  if (open) return presentVisitForPatient(open);
  if (!(await hasConsent(patientUserId, 'telemedicine'))) {
    throw new ConsentRequiredError('telemedicine', 'Please agree to video consultations before you join the queue.');
  }
  let sessionId: string | null = null;
  let words = { texts: [input.reason ?? ''], answers: {} as Record<string, unknown>, redFlag: false };
  if (input.sessionId) {
    const [s] = await db.select().from(isanoSessions).where(and(eq(isanoSessions.sessionId, input.sessionId), eq(isanoSessions.patientUserId, patientUserId))).limit(1);
    if (!s) throw new NotFoundError('Session');
    sessionId = s.sessionId;
    const rows = await db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, s.sessionId)).orderBy(asc(isanoMessages.seq));
    words = wordsOf(rows, [input.reason ?? ''], s.redFlag);
  } else {
    // The latest session of the last 24 hours, if any, tells the doctor more.
    const [recent] = await db
      .select()
      .from(isanoSessions)
      .where(and(eq(isanoSessions.patientUserId, patientUserId), gt(isanoSessions.startedAt, new Date(Date.now() - DAY))))
      .orderBy(desc(isanoSessions.startedAt))
      .limit(1);
    if (recent) {
      sessionId = recent.sessionId;
      const rows = await db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, recent.sessionId)).orderBy(asc(isanoMessages.seq));
      words = wordsOf(rows, [input.reason ?? ''], recent.redFlag);
    }
  }
  let assessment = null;
  try {
    assessment = assessmentOf(await proposeTreatment(patientUserId, words, 'en'));
  } catch (error) {
    logger.error('The engine could not assess a screening visit', { error: error instanceof Error ? error.message : String(error) });
  }
  try {
    const [row] = await db
      .insert(screeningVisits)
      .values({ patientUserId, reason: input.reason?.trim() || null, language: input.language ?? 'en', sessionId, assessment })
      .returning();
    return presentVisitForPatient(row);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      const [again] = await db.select().from(screeningVisits).where(and(eq(screeningVisits.patientUserId, patientUserId), inArray(screeningVisits.status, OPEN_VISIT_STATUSES))).limit(1);
      if (again) return presentVisitForPatient(again);
    }
    throw error;
  }
};

const ownVisit = async (patientUserId: string, visitId: string) => {
  const v = await visitOr404(visitId);
  if (v.patientUserId !== patientUserId) throw new NotFoundError('Screening visit');
  return v;
};

/** The patient's open visit (waiting or in a call), or null. Finished and left visits are in myVisits. */
export const currentVisit = async (patientUserId: string) => {
  const [v] = await db
    .select()
    .from(screeningVisits)
    .where(and(eq(screeningVisits.patientUserId, patientUserId), inArray(screeningVisits.status, OPEN_VISIT_STATUSES)))
    .orderBy(desc(screeningVisits.createdAt))
    .limit(1);
  return v ? presentVisitForPatient(v) : null;
};

export const myVisits = async (patientUserId: string) =>
  Promise.all((await db.select().from(screeningVisits).where(eq(screeningVisits.patientUserId, patientUserId)).orderBy(desc(screeningVisits.createdAt)).limit(50)).map(presentVisitForPatient));

export const myVisit = async (patientUserId: string, visitId: string) => presentVisitForPatient(await ownVisit(patientUserId, visitId));

/** Leaves the queue (only while waiting: once a doctor has taken it, the call is open). */
export const leaveQueue = async (patientUserId: string, visitId: string) => {
  const v = await ownVisit(patientUserId, visitId);
  if (v.status !== 'waiting') throw new ConflictError(v.status === 'in_call' ? 'A doctor has already started your call. Join it, or tell the doctor in the call.' : `This visit is ${v.status.replace(/_/g, ' ')}`);
  const [row] = await db
    .update(screeningVisits)
    .set({ status: 'left', leftAt: new Date(), updatedAt: new Date() })
    .where(and(eq(screeningVisits.visitId, visitId), eq(screeningVisits.status, 'waiting')))
    .returning();
  if (!row) throw new ConflictError('A doctor has just taken your visit. Join the call.');
  return presentVisitForPatient(row);
};

/** Video credentials for the patient (the visit must be in a call). */
export const patientJoin = async (patientUserId: string, visitId: string) => {
  const v = await ownVisit(patientUserId, visitId);
  if (v.status !== 'in_call' || !v.takenAt) throw new ConflictError(v.status === 'waiting' ? 'A doctor has not taken your visit yet' : `This visit is ${v.status.replace(/_/g, ' ')}`);
  const [p] = await db.select({ first: userProfiles.firstName }).from(userProfiles).where(eq(userProfiles.userId, patientUserId)).limit(1);
  return videoService.issueScreeningJoin(v.visitId, { userId: patientUserId, userType: 'patient' }, 'patient', p?.first ?? 'Patient', v.takenAt);
};

/**
 * A short-lived link to the patient web page for this visit (for phones without WebRTC). The link
 * works for LINK_MINUTES and only for this visit; making a new link stops the old one.
 */
export const joinLink = async (patientUserId: string, visitId: string) => {
  const v = await ownVisit(patientUserId, visitId);
  if (!OPEN_VISIT_STATUSES.includes(v.status)) throw new ConflictError(`This visit is ${v.status.replace(/_/g, ' ')}`);
  const jti = randomUUID();
  const expUnix = Math.floor(Date.now() / 1000) + LINK_MINUTES * 60;
  const linkToken = jwt.sign({ typ: 'screening-link', visitId, userId: patientUserId, jti, exp: expUnix }, config.jwt.secret, { algorithm: 'HS256', issuer: config.jwt.issuer, audience: LINK_AUDIENCE });
  await db.update(screeningVisits).set({ joinLinkJti: jti, updatedAt: new Date() }).where(eq(screeningVisits.visitId, visitId));
  const path = `${visitPagePath(visitId)}?link=${encodeURIComponent(linkToken)}`;
  return { url: `${siteBaseUrl('app')}${path}`, path, linkToken, expiresAt: new Date(expUnix * 1000).toISOString() };
};

/** Checks a join link and returns the visit it is for (the link must be the latest one made). */
const visitForLink = async (linkToken: string) => {
  let claims: { typ?: string; visitId?: string; userId?: string; jti?: string };
  try {
    claims = jwt.verify(linkToken, config.jwt.secret, { algorithms: ['HS256'], issuer: config.jwt.issuer, audience: LINK_AUDIENCE }) as typeof claims;
  } catch {
    throw new AuthenticationError('This link has expired. Open the visit from the app again.');
  }
  if (claims.typ !== 'screening-link' || !claims.visitId || !claims.userId) throw new AuthenticationError('This link is not valid');
  const v = await visitOr404(claims.visitId);
  if (v.patientUserId !== claims.userId || v.joinLinkJti !== claims.jti) throw new AuthenticationError('This link has been replaced. Open the visit from the app again.');
  return v;
};

/** The web page exchanges the link for the visit (and the call, once a doctor has taken it). */
export const exchangeJoinLink = async (linkToken: string) => {
  const v = await visitForLink(linkToken);
  return { visit: await presentVisitForPatient(v), join: v.status === 'in_call' ? await patientJoin(v.patientUserId, v.visitId) : null };
};

/** Leaves the queue from the web page opened with a join link (same rules as leaveQueue). */
export const leaveByJoinLink = async (linkToken: string) => {
  const v = await visitForLink(linkToken);
  return leaveQueue(v.patientUserId, v.visitId);
};

// ---------------------------------------------------------------------------------------------
// Doctors
// ---------------------------------------------------------------------------------------------

/** The waiting queue (urgent first, then oldest) and the visits this doctor holds. */
export const visitQueue = async (actor: Actor, filter: 'open' | 'all' = 'open') => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const rows = await db
    .select({ v: screeningVisits, firstName: userProfiles.firstName, lastName: userProfiles.lastName, dob: userProfiles.dateOfBirth, gender: userProfiles.gender })
    .from(screeningVisits)
    .leftJoin(userProfiles, eq(userProfiles.userId, screeningVisits.patientUserId))
    .where(
      filter === 'all'
        ? isAdmin(actor)
          ? undefined
          : sql`(${screeningVisits.status} = 'waiting' OR ${screeningVisits.doctorUserId} = ${actor.userId})`
        : isAdmin(actor)
          ? inArray(screeningVisits.status, OPEN_VISIT_STATUSES)
          : sql`(${screeningVisits.status} = 'waiting' OR (${screeningVisits.status} = 'in_call' AND ${screeningVisits.doctorUserId} = ${actor.userId}))`,
    )
    .orderBy(sql`(${screeningVisits.assessment}->>'level' = 'urgent') DESC NULLS LAST`, asc(screeningVisits.createdAt))
    .limit(200);
  const now = Date.now();
  const out = [];
  let place = 0;
  for (const { v, firstName, lastName, dob, gender } of rows) {
    const known = v.doctorUserId === actor.userId || (await canReadMedicalRecord(actor, v.patientUserId));
    if (v.status === 'waiting') place += 1;
    out.push({
      visitId: v.visitId,
      status: v.status,
      position: v.status === 'waiting' ? place : null,
      createdAt: v.createdAt,
      waitedMinutes: Math.max(0, Math.round(((v.takenAt?.getTime() ?? now) - v.createdAt.getTime()) / 60_000)),
      urgent: v.assessment?.level === 'urgent',
      engineLevel: v.assessment?.level ?? null,
      // Platform admins oversee the queue without clinical content.
      reason: v.reason && !isAdmin(actor) ? v.reason.slice(0, 160) : null,
      patient: {
        userId: known ? v.patientUserId : null,
        name: known ? [firstName, lastName].filter(Boolean).join(' ') || null : null,
        ageBand: ageBandFor(dob, kigaliToday()),
        sex: gender ?? null,
      },
      doctor: v.doctorUserId ? { userId: v.doctorUserId, name: await nameOf(v.doctorUserId) } : null,
      outcome: v.outcome,
    });
  }
  return out;
};

// Only the doctor holding the visit opens it (platform admins hold no clinical access).
const assertHolderOrAdmin = (actor: Actor, v: ScreeningVisitRow) => {
  if (v.doctorUserId === actor.userId && !isAdmin(actor)) return;
  throw new AuthorizationError(v.status === 'waiting' ? 'Take this visit to open it' : 'This visit is held by another doctor');
};

export const visitDetail = async (actor: Actor, visitId: string) => {
  const v = await visitOr404(visitId);
  assertHolderOrAdmin(actor, v);
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, v.patientUserId)).limit(1);
  const [session] = v.sessionId ? await db.select().from(isanoSessions).where(eq(isanoSessions.sessionId, v.sessionId)).limit(1) : [];
  const [readings, medicines, allergies, transcript, previous] = await Promise.all([
    recentReadings(v.patientUserId, 7),
    activeMedicines(v.patientUserId).then((m) => [...new Set(m)], () => [] as string[]),
    allergiesOf(v.patientUserId).catch(() => [] as string[]),
    v.sessionId ? db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, v.sessionId)).orderBy(asc(isanoMessages.seq)) : Promise.resolve([]),
    db.select().from(screeningVisits).where(and(eq(screeningVisits.patientUserId, v.patientUserId), eq(screeningVisits.status, 'completed'))).orderBy(desc(screeningVisits.completedAt)).limit(10),
  ]);
  const dob = profile?.dateOfBirth;
  return {
    visitId: v.visitId,
    status: v.status,
    reason: v.reason,
    language: v.language,
    createdAt: v.createdAt,
    takenAt: v.takenAt,
    completedAt: v.completedAt,
    doctor: v.doctorUserId ? { userId: v.doctorUserId, name: await nameOf(v.doctorUserId) } : null,
    patient: {
      userId: v.patientUserId,
      name: profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ') : null,
      ageBand: ageBandFor(dob, kigaliToday()),
      sex: profile?.gender ?? null,
      dateOfBirth: dob ?? null,
    },
    // The engine's assessment (shown as AI; DRAFT protocols). The doctor decides.
    assessment: v.assessment,
    assessmentNotice: v.assessment?.draft ? 'Made by the engine from DRAFT protocols that no clinician has approved. You decide.' : 'Made by the engine. You decide.',
    session: session ? { sessionId: session.sessionId, startedAt: session.startedAt, endedAt: session.endedAt, redFlag: session.redFlag, summary: session.summary } : null,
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
    })),
    medicines,
    allergies,
    previousVisits: previous.filter((p) => p.visitId !== v.visitId).map((p) => ({ visitId: p.visitId, completedAt: p.completedAt, outcome: p.outcome })),
    outcome: v.outcome
      ? { kind: v.outcome, note: v.outcomeNote, patientMessage: v.patientMessage ?? PATIENT_MESSAGE[v.outcome], treatmentRequestId: v.treatmentRequestId, emergencyCaseId: v.emergencyCaseId }
      : null,
    videoPath: `/clinical/screening/visits/${v.visitId}`,
  };
};

const takeWith = async (actor: Actor, pick: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<ScreeningVisitRow | undefined>) => {
  const row = await db.transaction(async (tx) => {
    const v = await pick(tx);
    if (!v) return null;
    const now = new Date();
    const [taken] = await tx
      .update(screeningVisits)
      .set({ status: 'in_call', doctorUserId: actor.userId, takenAt: now, updatedAt: now })
      .where(and(eq(screeningVisits.visitId, v.visitId), eq(screeningVisits.status, 'waiting')))
      .returning();
    if (!taken) return null;
    const [task] = await tx
      .insert(clinicalTasks)
      .values({
        patientUserId: taken.patientUserId,
        kind: 'review',
        title: 'Video screening call',
        details: (taken.reason ? `Patient's reason: ${taken.reason}` : 'Video screening call').slice(0, 2000),
        ownerUserId: actor.userId,
        dueAt: new Date(now.getTime() + 2 * 3600_000),
        createdBy: actor.userId,
      })
      .returning();
    // Taking the call puts the doctor on the care team, so they can see the record and prescribe.
    await addToCareTeam(tx, taken.patientUserId, actor.userId, 'task', task.taskId);
    const [withTask] = await tx.update(screeningVisits).set({ taskId: task.taskId }).where(eq(screeningVisits.visitId, taken.visitId)).returning();
    return withTask;
  });
  if (row) {
    void notify({ userId: row.patientUserId, template: 'screening-visit-ready', data: {}, link: visitPagePath(row.visitId), dedupeKey: `screening-visit-ready:${row.visitId}:${row.takenAt?.getTime()}` });
  }
  return row;
};

/** Takes the next waiting visit (urgent first, then the longest wait). A doctor holds one call at a time. */
export const takeNext = async (actor: Actor) => {
  await assertVerified(actor, ['doctor']);
  const [mine] = await db.select().from(screeningVisits).where(and(eq(screeningVisits.doctorUserId, actor.userId), eq(screeningVisits.status, 'in_call'))).limit(1);
  if (mine) throw new ConflictError('Finish your current screening call first');
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await takeWith(actor, async (tx) =>
      (
        await tx
          .select()
          .from(screeningVisits)
          .where(eq(screeningVisits.status, 'waiting'))
          .orderBy(sql`(${screeningVisits.assessment}->>'level' = 'urgent') DESC NULLS LAST`, asc(screeningVisits.createdAt))
          .limit(1)
          .for('update', { skipLocked: true })
      )[0],
    );
    if (row) return visitDetail(actor, row.visitId);
    const [anyone] = await db.select({ id: screeningVisits.visitId }).from(screeningVisits).where(eq(screeningVisits.status, 'waiting')).limit(1);
    if (!anyone) break;
  }
  throw new NotFoundError('Waiting patient');
};

/** Takes one particular waiting visit. */
export const takeVisit = async (actor: Actor, visitId: string) => {
  await assertVerified(actor, ['doctor']);
  const v = await visitOr404(visitId);
  if (v.doctorUserId === actor.userId && v.status === 'in_call') return visitDetail(actor, visitId);
  if (v.status !== 'waiting') throw new ConflictError(v.status === 'in_call' ? `${(await nameOf(v.doctorUserId)) ?? 'Another doctor'} has already taken this visit` : `This visit is ${v.status.replace(/_/g, ' ')}`);
  const [mine] = await db.select().from(screeningVisits).where(and(eq(screeningVisits.doctorUserId, actor.userId), eq(screeningVisits.status, 'in_call'))).limit(1);
  if (mine) throw new ConflictError('Finish your current screening call first');
  const row = await takeWith(actor, async (tx) => (await tx.select().from(screeningVisits).where(and(eq(screeningVisits.visitId, visitId), eq(screeningVisits.status, 'waiting'))).limit(1).for('update'))[0]);
  if (!row) throw new ConflictError('Another doctor has just taken this visit');
  return visitDetail(actor, visitId);
};

const holderInCall = async (actor: Actor, visitId: string) => {
  await assertVerified(actor, ['doctor']);
  const v = await visitOr404(visitId);
  if (v.doctorUserId !== actor.userId) throw new AuthorizationError(v.status === 'waiting' ? 'Take this visit first' : 'This visit is held by another doctor');
  if (v.status !== 'in_call') throw new ConflictError(`This visit is ${v.status.replace(/_/g, ' ')}`);
  return v;
};

export const doctorJoin = async (actor: Actor, visitId: string) => {
  const v = await holderInCall(actor, visitId);
  return videoService.issueScreeningJoin(v.visitId, actor, 'doctor', 'Doctor', v.takenAt!);
};

/** Puts the visit back in the queue (the doctor cannot continue). Keeps its place. */
export const releaseVisit = async (actor: Actor, visitId: string) => {
  const v = await holderInCall(actor, visitId);
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(screeningVisits).set({ status: 'waiting', doctorUserId: null, takenAt: null, taskId: null, updatedAt: now }).where(and(eq(screeningVisits.visitId, visitId), eq(screeningVisits.status, 'in_call')));
    if (v.taskId) await tx.update(clinicalTasks).set({ status: 'cancelled', completedBy: actor.userId, completedAt: now, updatedAt: now }).where(and(eq(clinicalTasks.taskId, v.taskId), eq(clinicalTasks.status, 'open')));
  });
  return presentVisitForPatient(await visitOr404(visitId));
};

export interface OutcomeInput {
  outcome: ScreeningOutcome;
  /** The doctor's clinical note (not shown to the patient). */
  note: string;
  /** What the patient reads; a plain default per outcome when left out. */
  patientMessage?: string;
}

/** Records the outcome and ends the visit. "treatment_request" opens a request held by this doctor. */
export const recordOutcome = async (actor: Actor, visitId: string, input: OutcomeInput) => {
  const v = await holderInCall(actor, visitId);
  if (input.outcome === 'advice' && !input.patientMessage?.trim()) {
    throw new ValidationError('Write the advice for the patient', [{ field: 'patientMessage', message: 'Required when the outcome is advice' }]);
  }
  let treatmentRequestId: string | null = null;
  let emergencyCaseId: string | null = null;
  if (input.outcome === 'treatment_request') {
    const rows = v.sessionId ? await db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, v.sessionId)).orderBy(asc(isanoMessages.seq)) : [];
    const request = await requestFromScreening(actor, {
      patientUserId: v.patientUserId,
      note: input.note,
      words: wordsOf(rows, [v.reason ?? '', input.note], false),
      symptoms: v.assessment?.symptoms ?? [],
    });
    treatmentRequestId = request.requestId;
  }
  if (input.outcome === 'emergency') {
    try {
      const raised = await raiseSignal({
        patientUserId: v.patientUserId,
        source: 'screening',
        sourceRef: v.visitId,
        idempotencyKey: `screening-visit-${v.visitId}`,
        facts: { 'screening.doctorEmergency': true },
        evaluation: { ruleSet: null, applies: true, level: 'emergency', matched: [] },
        floor: 'emergency',
      });
      emergencyCaseId = raised.caseId;
    } catch (error) {
      logger.error('Could not raise an emergency signal for a screening call', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [done] = await tx
      .update(screeningVisits)
      .set({
        status: 'completed',
        outcome: input.outcome,
        outcomeNote: input.note,
        patientMessage: input.patientMessage?.trim() || null,
        treatmentRequestId,
        emergencyCaseId,
        completedAt: now,
        updatedAt: now,
      })
      .where(and(eq(screeningVisits.visitId, visitId), eq(screeningVisits.status, 'in_call'), eq(screeningVisits.doctorUserId, actor.userId)))
      .returning();
    if (done?.taskId) {
      await tx
        .update(clinicalTasks)
        .set({ status: 'done', completedBy: actor.userId, completedAt: now, details: `Outcome: ${input.outcome}. ${input.note}`.slice(0, 2000), updatedAt: now })
        .where(and(eq(clinicalTasks.taskId, done.taskId), eq(clinicalTasks.status, 'open')));
    }
    return done;
  });
  if (!row) throw new ConflictError('This visit changed meanwhile. Refresh and try again');
  void notify({ userId: row.patientUserId, template: 'screening-visit-outcome', data: {}, link: visitPagePath(row.visitId), dedupeKey: `screening-visit-outcome:${row.visitId}` });
  return visitDetail(actor, visitId);
};
