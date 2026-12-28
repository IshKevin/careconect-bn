import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { db } from '../config/database';
import {
  aiFeedback,
  aiRuns,
  clinicalAssessments,
  clinicalCaseEvents,
  emergencyCases,
  prescriptions,
  referrals,
  safetyReviews,
  intakeSessions,
  type SafetyEventType,
} from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { nameOf } from './professional.service';

// CL20: safety events and clinical overrides, for review by authorized staff (admins). Events are
// read from the records where they happen, so none can be missed; a review is stored once per event.
// Owner decision (28 Dec 2026): the platform admin sees actions, never health content. A summary therefore
// says what happened (kind of event, who, when, record id) and never copies the clinical free text (cancel
// reasons, amendment reasons, AI feedback comments, escalation reasons, referral notes, emergency outcome or
// level). That text stays in the clinical record for the clinicians who may read it.

export interface SafetyEvent {
  eventType: SafetyEventType;
  eventRef: string;
  patientUserId: string | null;
  at: Date;
  summary: string;
  actorUserId: string | null;
}

const LIMIT = 200;

export const collectEvents = async (): Promise<SafetyEvent[]> => {
  const out: SafetyEvent[] = [];
  for (const c of await db.select().from(emergencyCases).where(isNotNull(emergencyCases.closedAt)).orderBy(desc(emergencyCases.closedAt)).limit(LIMIT)) {
    out.push({
      eventType: 'emergency_case',
      eventRef: c.caseId,
      patientUserId: c.patientUserId,
      at: c.closedAt!,
      summary: c.status === 'cancelled' ? 'Emergency cancelled by the patient' : 'Emergency closed',
      actorUserId: c.closedBy,
    });
  }
  const feedback = await db
    .select({ f: aiFeedback, patientUserId: intakeSessions.patientUserId, capability: aiRuns.capability })
    .from(aiFeedback)
    .innerJoin(aiRuns, eq(aiRuns.runId, aiFeedback.runId))
    .innerJoin(intakeSessions, eq(intakeSessions.intakeId, aiRuns.intakeId))
    .where(inArray(aiFeedback.action, ['rejected', 'edited']))
    .orderBy(desc(aiFeedback.createdAt))
    .limit(LIMIT);
  for (const { f, patientUserId, capability } of feedback) {
    out.push({
      eventType: f.action === 'rejected' ? 'ai_summary_rejected' : 'ai_summary_edited',
      eventRef: f.feedbackId,
      patientUserId,
      at: f.createdAt,
      summary: `AI ${String(capability).replace(/_/g, ' ')} ${f.action} by a clinician${f.comment ? ' (with a comment in the clinical record)' : ''}`,
      actorUserId: f.clinicianUserId,
    });
  }
  for (const a of await db.select().from(clinicalAssessments).where(isNotNull(clinicalAssessments.supersedes)).orderBy(desc(clinicalAssessments.createdAt)).limit(LIMIT)) {
    out.push({ eventType: 'assessment_amended', eventRef: a.assessmentId, patientUserId: a.patientUserId, at: a.createdAt, summary: 'Assessment amended (reason kept in the clinical record)', actorUserId: a.authorUserId });
  }
  for (const p of await db.select().from(prescriptions).where(and(eq(prescriptions.status, 'cancelled'), isNotNull(prescriptions.signedAt))).orderBy(desc(prescriptions.cancelledAt)).limit(LIMIT)) {
    out.push({ eventType: 'prescription_cancelled', eventRef: p.prescriptionId, patientUserId: p.patientUserId, at: p.cancelledAt!, summary: 'Signed prescription cancelled (reason kept in the clinical record)', actorUserId: p.cancelledBy });
  }
  for (const e of await db.select().from(clinicalCaseEvents).where(eq(clinicalCaseEvents.type, 'escalated')).orderBy(desc(clinicalCaseEvents.createdAt)).limit(LIMIT)) {
    out.push({ eventType: 'case_escalated', eventRef: e.eventId, patientUserId: null, at: e.createdAt, summary: 'Case escalated (reason kept in the clinical record)', actorUserId: e.actorUserId });
  }
  for (const r of await db.select().from(referrals).where(eq(referrals.status, 'declined')).orderBy(desc(referrals.respondedAt)).limit(LIMIT)) {
    out.push({ eventType: 'referral_declined', eventRef: r.referralId, patientUserId: r.patientUserId, at: r.respondedAt ?? r.updatedAt, summary: 'Referral declined (note kept in the clinical record)', actorUserId: r.respondedBy });
  }
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
};

export const listSafetyEvents = async (filter: { reviewed?: 'yes' | 'no' | 'all' }) => {
  const events = await collectEvents();
  const reviews = await db.select().from(safetyReviews);
  const byKey = new Map(reviews.map((r) => [`${r.eventType}:${r.eventRef}`, r]));
  const names = new Map<string, string | null>();
  const name = async (id: string | null) => {
    if (!id) return null;
    if (!names.has(id)) names.set(id, await nameOf(id));
    return names.get(id) ?? null;
  };
  const rows = [];
  for (const e of events) {
    const review = byKey.get(`${e.eventType}:${e.eventRef}`) ?? null;
    if (filter.reviewed === 'yes' && !review) continue;
    if ((filter.reviewed ?? 'no') === 'no' && review) continue;
    rows.push({
      ...e,
      actorName: await name(e.actorUserId),
      review: review ? { outcome: review.outcome, notes: review.notes, reviewer: await name(review.reviewerUserId), at: review.createdAt } : null,
    });
  }
  return rows;
};

export const reviewSafetyEvent = async (
  reviewerUserId: string,
  input: { eventType: SafetyEventType; eventRef: string; outcome: 'no_issue' | 'action_needed' | 'incident_raised'; notes?: string },
) => {
  const event = (await collectEvents()).find((e) => e.eventType === input.eventType && e.eventRef === input.eventRef);
  if (!event) throw new NotFoundError('Safety event');
  if (event.actorUserId === reviewerUserId) throw new ValidationError('Someone else must review your own actions');
  if (input.outcome !== 'no_issue' && !input.notes) throw new ValidationError('Describe the action needed');
  const [row] = await db
    .insert(safetyReviews)
    .values({ eventType: input.eventType, eventRef: input.eventRef, reviewerUserId, outcome: input.outcome, notes: input.notes ?? null })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new ConflictError('This event has already been reviewed');
  return row;
};
