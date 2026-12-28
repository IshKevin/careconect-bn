import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { db } from '../config/database';
import {
  clinicalTasks,
  isanoMessages,
  isanoSessions,
  OPEN_REVIEW_STATUSES,
  screeningEnrolments,
  screeningProgrammes,
  screeningReviews,
  userProfiles,
  type EngineAssessment,
  type ProgrammeResultLevel,
  type ReviewStatus,
  type ScreeningReviewRow,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import type { Actor } from './clinical-case.service';
import { ageBandFor } from './clinical-content.service';
import { localize, type ProgrammeTemplate } from '../triage/protocols';
import { templateById } from './engine.service';
import { activeMedicines, allergiesOf, careTeamDoctors, presentMessage, recentReadings } from './isano.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { notify } from './notify.service';
import { addToCareTeam, assertVerified, nameOf } from './professional.service';

// The doctors' review queue (no call). Engine results that need a doctor arrive here: flagged
// screening-programme answers, and Isano sessions the engine marked "doctor review". A doctor claims
// one (which puts them on the patient's care team with a review task), then confirms the result or
// corrects it with a note; the patient is notified and sees the doctor's answer in the app.

export type ReviewFilter = 'open' | 'all' | ReviewStatus;

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

const reviewOr404 = async (reviewId: string) => {
  const [r] = await db.select().from(screeningReviews).where(eq(screeningReviews.reviewId, reviewId)).limit(1);
  if (!r) throw new NotFoundError('Review');
  return r;
};

export const reviewPatient = async (reviewId: string) => (await reviewOr404(reviewId)).patientUserId;

/** Where the patient sees the outcome. */
export const patientLinkOf = (r: Pick<ScreeningReviewRow, 'source' | 'programmeId' | 'reviewId'>) =>
  r.source === 'programme' && r.programmeId ? `/patient/screening/programmes/${r.programmeId}` : `/patient/screening/reviews/${r.reviewId}`;

/**
 * Puts an engine result in the review queue (one per enrolment or session; a repeat returns the
 * existing one). Tells the doctors who should know: the programme's creator, or the care team.
 */
export const createReview = async (input: {
  patientUserId: string;
  source: 'programme' | 'isano';
  programmeId?: string | null;
  enrolmentId?: string | null;
  sessionId?: string | null;
  urgent: boolean;
  engineResult: EngineAssessment;
  notifyUserIds?: string[];
}): Promise<ScreeningReviewRow> => {
  const [row] = await db
    .insert(screeningReviews)
    .values({
      patientUserId: input.patientUserId,
      source: input.source,
      programmeId: input.programmeId ?? null,
      enrolmentId: input.enrolmentId ?? null,
      sessionId: input.sessionId ?? null,
      urgent: input.urgent,
      engineResult: input.engineResult,
    })
    .onConflictDoNothing()
    .returning();
  const review =
    row ??
    (
      await db
        .select()
        .from(screeningReviews)
        .where(input.enrolmentId ? eq(screeningReviews.enrolmentId, input.enrolmentId) : and(eq(screeningReviews.source, 'isano'), eq(screeningReviews.sessionId, input.sessionId!)))
        .limit(1)
    )[0];
  if (row) {
    const recipients = new Set([...(input.notifyUserIds ?? []), ...(await careTeamDoctors(input.patientUserId).catch(() => [] as string[]))]);
    for (const userId of recipients) {
      void notify({ userId, template: 'screening-review-new', data: {}, link: `/clinical/screening-reviews/${row.reviewId}`, dedupeKey: `screening-review-new:${row.reviewId}:${userId}` });
    }
  }
  return review;
};

/** Patient view: the result and, once decided, the doctor's answer. Never the engine's reasons. */
export const presentReviewForPatient = async (r: ScreeningReviewRow) => {
  const [programme] = r.programmeId ? await db.select({ title: screeningProgrammes.title }).from(screeningProgrammes).where(eq(screeningProgrammes.programmeId, r.programmeId)).limit(1) : [];
  const decided = r.status === 'confirmed' || r.status === 'corrected';
  return {
    reviewId: r.reviewId,
    source: r.source,
    programme: r.programmeId ? { programmeId: r.programmeId, title: programme?.title ?? null } : null,
    sessionId: r.sessionId,
    status: r.status,
    engineLevel: r.engineResult.level,
    createdAt: r.createdAt,
    decision: decided
      ? { kind: r.status as 'confirmed' | 'corrected', result: r.finalResult!, note: r.note, nextStep: r.nextStep ?? 'none', at: r.decidedAt!, doctor: { name: (await nameOf(r.decidedBy)) ?? 'Your doctor' } }
      : null,
    notice: decided ? null : 'A doctor will look at this and tell you the result.',
  };
};

export const myReviews = async (patientUserId: string) =>
  Promise.all((await db.select().from(screeningReviews).where(eq(screeningReviews.patientUserId, patientUserId)).orderBy(desc(screeningReviews.createdAt)).limit(100)).map(presentReviewForPatient));

export const myReview = async (patientUserId: string, reviewId: string) => {
  const r = await reviewOr404(reviewId);
  if (r.patientUserId !== patientUserId) throw new NotFoundError('Review');
  return presentReviewForPatient(r);
};

// ---------------------------------------------------------------------------------------------
// Doctors
// ---------------------------------------------------------------------------------------------

/** Held reviews and the shared queue of unclaimed ones (admins: all). Urgent first, then oldest. */
export const reviewQueue = async (actor: Actor, status: ReviewFilter = 'open') => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const statuses = status === 'open' ? OPEN_REVIEW_STATUSES : status === 'all' ? null : [status];
  const rows = await db
    .select({ r: screeningReviews, firstName: userProfiles.firstName, lastName: userProfiles.lastName, dob: userProfiles.dateOfBirth, gender: userProfiles.gender, title: screeningProgrammes.title })
    .from(screeningReviews)
    .leftJoin(userProfiles, eq(userProfiles.userId, screeningReviews.patientUserId))
    .leftJoin(screeningProgrammes, eq(screeningProgrammes.programmeId, screeningReviews.programmeId))
    .where(
      and(
        statuses ? inArray(screeningReviews.status, statuses) : undefined,
        isAdmin(actor) ? undefined : or(eq(screeningReviews.assignedTo, actor.userId), and(isNull(screeningReviews.assignedTo), eq(screeningReviews.status, 'pending'))),
      ),
    )
    .orderBy(desc(screeningReviews.urgent), asc(screeningReviews.createdAt))
    .limit(300);
  const out = [];
  for (const { r, firstName, lastName, dob, gender, title } of rows) {
    const known = r.assignedTo === actor.userId || (await canReadMedicalRecord(actor, r.patientUserId));
    out.push({
      reviewId: r.reviewId,
      source: r.source,
      status: r.status,
      urgent: r.urgent,
      engineLevel: r.engineResult.level,
      // Platform admins oversee the queue without clinical content.
      summary: isAdmin(actor) ? null : r.engineResult.summary,
      programme: r.programmeId ? { programmeId: r.programmeId, title } : null,
      createdAt: r.createdAt,
      patient: {
        userId: known ? r.patientUserId : null,
        name: known ? [firstName, lastName].filter(Boolean).join(' ') || null : null,
        ageBand: ageBandFor(dob, kigaliToday()),
        sex: gender ?? null,
      },
      doctor: r.assignedTo ? { userId: r.assignedTo, name: await nameOf(r.assignedTo) } : null,
      finalResult: r.finalResult,
    });
  }
  return out;
};

const assertCanOpen = async (actor: Actor, r: ScreeningReviewRow) => {
  if (r.assignedTo === actor.userId && !isAdmin(actor)) return;
  if (actor.userType === 'doctor' && (await canReadMedicalRecord(actor, r.patientUserId))) return;
  throw new AuthorizationError(r.status === 'pending' ? 'Claim this review to open it' : 'This review is held by another doctor');
};

const questionsOf = (template: ProgrammeTemplate | undefined, answers: Record<string, unknown> | null | undefined) =>
  template
    ? template.questions.map((q) => {
        const v = answers?.[q.id];
        const label = (id: unknown) => localize(q.options?.find((o) => o.id === id)?.text, 'en') || String(id);
        return {
          questionId: q.id,
          text: localize(q.text, 'en'),
          answer: v === undefined ? null : Array.isArray(v) ? v.map(label).join(', ') : q.type === 'number' ? `${v}${q.unit ? ` ${q.unit}` : ''}` : label(v),
          value: v ?? null,
        };
      })
    : [];

export const reviewDetail = async (actor: Actor, reviewId: string) => {
  const r = await reviewOr404(reviewId);
  await assertCanOpen(actor, r);
  const [profile] = await db.select().from(userProfiles).where(eq(userProfiles.userId, r.patientUserId)).limit(1);
  const [enrolment] = r.enrolmentId ? await db.select().from(screeningEnrolments).where(eq(screeningEnrolments.enrolmentId, r.enrolmentId)).limit(1) : [];
  const [programme] = r.programmeId ? await db.select().from(screeningProgrammes).where(eq(screeningProgrammes.programmeId, r.programmeId)).limit(1) : [];
  const [session] = r.sessionId ? await db.select().from(isanoSessions).where(eq(isanoSessions.sessionId, r.sessionId)).limit(1) : [];
  const [readings, medicines, allergies, transcript] = await Promise.all([
    recentReadings(r.patientUserId, 7),
    activeMedicines(r.patientUserId).then((m) => [...new Set(m)], () => [] as string[]),
    allergiesOf(r.patientUserId).catch(() => [] as string[]),
    r.sessionId ? db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, r.sessionId)).orderBy(asc(isanoMessages.seq)) : Promise.resolve([]),
  ]);
  const template = programme ? templateById(programme.templateId)?.template : undefined;
  return {
    reviewId: r.reviewId,
    source: r.source,
    status: r.status,
    urgent: r.urgent,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    engineResult: r.engineResult,
    doctor: r.assignedTo ? { userId: r.assignedTo, name: await nameOf(r.assignedTo) } : null,
    decision: r.decidedAt ? { kind: r.status, result: r.finalResult, note: r.note, nextStep: r.nextStep, at: r.decidedAt, by: { userId: r.decidedBy, name: await nameOf(r.decidedBy) } } : null,
    patient: {
      userId: r.patientUserId,
      name: profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ') : null,
      ageBand: ageBandFor(profile?.dateOfBirth, kigaliToday()),
      sex: profile?.gender ?? null,
    },
    programme: programme ? { programmeId: programme.programmeId, title: programme.title, templateId: programme.templateId } : null,
    answers: enrolment ? questionsOf(template, enrolment.answers) : [],
    programmeReadings: enrolment?.readings ?? [],
    programmeResult: enrolment?.result ?? null,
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
  };
};

export const claimReview = async (actor: Actor, reviewId: string) => {
  await assertVerified(actor, ['doctor']);
  const r = await reviewOr404(reviewId);
  if (r.assignedTo === actor.userId) return reviewDetail(actor, reviewId);
  if (r.assignedTo) throw new ConflictError(`${(await nameOf(r.assignedTo)) ?? 'Another doctor'} has already taken this review`);
  if (r.status !== 'pending') throw new ConflictError(`This review is ${r.status.replace(/_/g, ' ')}`);
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(screeningReviews)
      .set({ status: 'in_review', assignedTo: actor.userId, updatedAt: new Date() })
      .where(and(eq(screeningReviews.reviewId, reviewId), eq(screeningReviews.status, 'pending'), isNull(screeningReviews.assignedTo)))
      .returning();
    if (!row) return null;
    const [task] = await tx
      .insert(clinicalTasks)
      .values({
        patientUserId: row.patientUserId,
        kind: 'review',
        title: row.urgent ? 'Review screening result (urgent)' : 'Review screening result',
        details: row.engineResult.summary.slice(0, 2000),
        ownerUserId: actor.userId,
        dueAt: new Date(Date.now() + (row.urgent ? 4 : 72) * 3600_000),
        createdBy: actor.userId,
      })
      .returning();
    await addToCareTeam(tx, row.patientUserId, actor.userId, 'task', task.taskId);
    await tx.update(screeningReviews).set({ taskId: task.taskId }).where(eq(screeningReviews.reviewId, reviewId));
    return row;
  });
  if (!claimed) throw new ConflictError('Another doctor has already taken this review');
  return reviewDetail(actor, reviewId);
};

/** Confirms the engine's result, or corrects it. Only the doctor holding the review. */
export const decideReview = async (actor: Actor, reviewId: string, input: { kind: 'confirmed' | 'corrected'; result?: ProgrammeResultLevel; note?: string; nextStep?: 'none' | 'book_visit' }) => {
  await assertVerified(actor, ['doctor']);
  const r = await reviewOr404(reviewId);
  if (r.assignedTo !== actor.userId) throw new AuthorizationError(r.assignedTo ? 'This review is held by another doctor' : 'Claim this review first');
  if (r.status !== 'in_review') throw new ConflictError(`This review is ${r.status.replace(/_/g, ' ')}`);
  const finalResult = input.kind === 'confirmed' ? r.engineResult.level : input.result!;
  if (input.kind === 'corrected' && finalResult === r.engineResult.level && !input.note) throw new ConflictError('A correction needs a different result or a note');
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const [u] = await tx
      .update(screeningReviews)
      .set({ status: input.kind, finalResult, note: input.note ?? null, nextStep: input.nextStep ?? (finalResult === 'normal' ? 'none' : 'book_visit'), decidedBy: actor.userId, decidedAt: now, updatedAt: now })
      .where(and(eq(screeningReviews.reviewId, reviewId), eq(screeningReviews.status, 'in_review'), eq(screeningReviews.assignedTo, actor.userId)))
      .returning();
    if (u?.taskId) {
      await tx
        .update(clinicalTasks)
        .set({ status: 'done', completedBy: actor.userId, completedAt: now, updatedAt: now })
        .where(and(eq(clinicalTasks.taskId, u.taskId), eq(clinicalTasks.status, 'open')));
    }
    return u;
  });
  if (!row) throw new ConflictError('This review changed meanwhile. Refresh and try again');
  void notify({ userId: row.patientUserId, template: 'screening-review-outcome', data: {}, link: patientLinkOf(row), dedupeKey: `screening-review-outcome:${row.reviewId}` });
  return reviewDetail(actor, reviewId);
};
