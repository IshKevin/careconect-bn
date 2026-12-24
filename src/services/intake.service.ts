import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { appointments } from '../db/schemas/appointments';
import { userProfiles } from '../db/schemas/user-profiles';
import {
  aiFeedback,
  aiRuns,
  intakeAnswers,
  intakeSessions,
  type AiFeedbackAction,
  type IntakeAnswer,
  type IntakeProfile,
  type IntakeSession,
} from '../db/schemas/intake';
import { NotFoundError, RateLimitError, ValidationError } from '../utils/errors';
import { hasConsent } from './consent.service';
import { EMERGENCY_ADVICE } from './symptom.service';
import { evaluate } from './rules-engine.service';
import { patientProfile, raiseSignal } from './emergency.service';
import { openCaseForIntakeSafely } from './clinical-case.service';
import {
  AnswerError,
  ageBandFor,
  applies,
  emergencyOptionsChosen,
  loadGraph,
  loadIntakeGraph,
  normalizeAnswer,
  questionById,
  remainingOptional,
  remainingRequired,
  textFor,
  warningRecheckMap,
  type AnswerMap,
  type GraphQuestion,
  type QuestionGraph,
} from './clinical-content.service';
import { callAi, type ExtractResult, type SummaryResult } from './ai-client.service';

// Section 6.2 intake workflow.
//  1. The patient describes a concern.
//  2. The warning question comes first. Choosing an emergency option ends the intake with
//     emergency advice; nothing is sent to the AI service (deterministic rule, section 7.3).
//  3. With AI consent and AI available, the AI service structures the description. If it reports a
//     symptom that maps to a warning option, the warning question is asked once more. The
//     patient's answer decides; the AI can only cause a re-check, never lower urgency.
//  4. Required questions from the approved graph, in order.
//  5. Optional questions: the AI picks the most useful from the graph's applicable ones (at most two
//     rounds); without AI they are shown together and may be skipped.
//  6. Review and submit. With AI, a structured summary with sources is prepared for the clinician.
//  Any AI failure switches the intake to fixed form (AI12). The patient never sees AI output.

const INTERVIEW_MAX_QUESTIONS = 3;
const INTERVIEW_MAX_ROUNDS = 2;
const RECHECK_SUFFIX = '_recheck';
// Errors after which further calls in the same intake would only make the patient wait.
const SWITCH_TO_FIXED_FORM = new Set(['TIMEOUT', 'UNREACHABLE', 'MODEL_UNAVAILABLE', 'RATE_LIMITED', 'CAPABILITY_DISABLED', 'UNAUTHORIZED', 'NOT_RECORDED', 'DEGRADED']);

const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

// An intake keeps the graph version it started with. If that version is withdrawn (or drafts are
// switched off), open intakes stop with a clear message rather than mixing versions.
const graphFor = (s: IntakeSession) => loadGraph(s.graphId, s.graphVersion);

const answerMap = (rows: IntakeAnswer[]): AnswerMap => Object.fromEntries(rows.map((r) => [r.questionId, r.answer]));

const loadAnswers = (intakeId: string) =>
  db.select().from(intakeAnswers).where(eq(intakeAnswers.intakeId, intakeId)).orderBy(intakeAnswers.answeredAt);

const ownSession = async (patientUserId: string, intakeId: string) => {
  const [s] = await db
    .select()
    .from(intakeSessions)
    .where(and(eq(intakeSessions.intakeId, intakeId), eq(intakeSessions.patientUserId, patientUserId)))
    .limit(1);
  if (!s) throw new NotFoundError('Intake');
  return s;
};

// ---------------------------------------------------------------------------------------------
// What the AI service receives: the description, the answers, age band and sex. Nothing else.

const buildContext = (s: IntakeSession, rows: IntakeAnswer[]) => ({
  language: s.language === 'rw' ? 'rw' : 'en',
  concern: { sourceId: 'concern', text: s.concern },
  answers: rows.map((r) => ({
    sourceId: `answer:${r.questionId}`,
    questionId: r.questionId,
    questionText: r.questionText.slice(0, 300),
    answerText: r.answerText.slice(0, 1000),
  })),
  profile: { ageBand: s.profile.ageBand, sex: s.profile.sex },
});

const sourcesOf = (rows: IntakeAnswer[]) => new Set(['concern', 'profile', ...rows.map((r) => `answer:${r.questionId}`)]);

/** Step 11: keep only items whose sources exist. */
export const checkExtraction = (sources: Set<string>) => (result: ExtractResult) => {
  const symptoms = result.symptoms.filter((s) => s.sourceIds.every((id) => sources.has(id)));
  const conflicts = result.conflicts.filter((c) => c.sourceIds.every((id) => sources.has(id)));
  const removed = result.symptoms.length - symptoms.length + result.conflicts.length - conflicts.length;
  return { result: { ...result, symptoms, conflicts }, removed };
};

export const checkSummary = (sources: Set<string>) => (result: SummaryResult) => {
  const statements = result.statements.filter((s) => s.sourceIds.length > 0 && s.sourceIds.every((id) => sources.has(id)));
  const uncertainties = result.uncertainties.filter((u) => u.sourceIds.every((id) => sources.has(id)));
  if (statements.length === 0) return null;
  const removed = result.statements.length - statements.length + result.uncertainties.length - uncertainties.length;
  return { result: { ...result, statements, uncertainties }, removed };
};

const aiAllowed = async (s: IntakeSession) => s.mode === 'ai' && (await hasConsent(s.patientUserId, 'ai_assistance'));

const toFixedForm = (reason: string) => ({ mode: 'fixed_form' as const, fallbackReason: reason.slice(0, 50) });

// ---------------------------------------------------------------------------------------------
// Views

const renderQuestion = (q: GraphQuestion, language: string, idOverride?: string) => ({
  id: idOverride ?? q.id,
  type: q.type,
  required: q.required,
  text: textFor(q.text, language),
  options: q.options?.map((o) => ({ id: o.id, text: textFor(o.text, language), exclusive: !!o.exclusive })) ?? [],
  min: q.min ?? null,
  max: q.max ?? null,
  maxLength: q.type === 'text' ? q.maxLength ?? 1000 : null,
});

const pendingQuestion = (graph: QuestionGraph, pendingId: string): GraphQuestion | undefined =>
  questionById(graph, pendingId.endsWith(RECHECK_SUFFIX) ? pendingId.slice(0, -RECHECK_SUFFIX.length) : pendingId);

const patientView = (s: IntakeSession, rows: IntakeAnswer[]) => {
  let questions: ReturnType<typeof renderQuestion>[] = [];
  let contentNotice: string | null = null;
  try {
    const graph = graphFor(s);
    questions = s.pendingQuestionIds.flatMap((id) => {
      const q = pendingQuestion(graph, id);
      return q ? [renderQuestion(q, s.language, id)] : [];
    });
    if (graph.status === 'draft') contentNotice = 'Test questions: not yet approved by clinicians.';
  } catch (error) {
    if (s.status === 'in_progress') throw error;
  }
  return {
    intakeId: s.intakeId,
    status: s.status,
    stage: s.stage,
    aiAssisted: s.mode === 'ai',
    concern: s.concern,
    language: s.language,
    questions,
    note: s.pendingNote,
    answers: rows.map((r) => ({ questionId: r.questionId, questionText: r.questionText, answerText: r.answerText })),
    emergency: s.status === 'emergency' ? { advice: EMERGENCY_ADVICE, phone: '912' } : null,
    contentNotice,
    appointmentId: s.appointmentId,
    createdAt: s.createdAt.toISOString(),
    submittedAt: s.submittedAt?.toISOString() ?? null,
  };
};
export type IntakeView = ReturnType<typeof patientView>;

// ---------------------------------------------------------------------------------------------
// Patient actions

export interface StartIntakeInput {
  concern: string;
  language?: 'en' | 'rw';
  appointmentId?: string;
}

export const startIntake = async (patientUserId: string, input: StartIntakeInput): Promise<IntakeView> => {
  const concern = input.concern.trim();
  if (!concern) throw new ValidationError('Describe your concern');
  if (concern.length > 2000) throw new ValidationError('Keep the description under 2000 characters');

  // Availability first: when the questions are not approved, say so rather than count attempts.
  const graph = loadIntakeGraph();

  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(intakeSessions)
    .where(and(eq(intakeSessions.patientUserId, patientUserId), gte(intakeSessions.createdAt, new Date(Date.now() - 24 * 3600_000))));
  if (count >= config.clinicalContent.intakesPerPatientPerDay) {
    throw new RateLimitError('You have started the most intakes allowed in a day. Please book an appointment, or call 912 in an emergency.');
  }

  if (input.appointmentId) {
    const [appt] = await db
      .select({ status: appointments.appointmentStatus })
      .from(appointments)
      .where(and(eq(appointments.appointmentId, input.appointmentId), eq(appointments.patientId, patientUserId)))
      .limit(1);
    if (!appt || ['cancelled', 'completed', 'no_show'].includes(appt.status)) {
      throw new ValidationError('Choose one of your upcoming appointments');
    }
  }

  const [profileRow] = await db
    .select({ dateOfBirth: userProfiles.dateOfBirth, gender: userProfiles.gender })
    .from(userProfiles)
    .where(eq(userProfiles.userId, patientUserId))
    .limit(1);
  const gender = profileRow?.gender;
  const profile: IntakeProfile = {
    ageBand: ageBandFor(profileRow?.dateOfBirth, kigaliToday()),
    sex: gender === 'female' || gender === 'male' || gender === 'other' ? gender : 'unknown',
  };

  const consent = await hasConsent(patientUserId, 'ai_assistance');
  const configured = !!config.ai.serviceUrl;
  const [created] = await db
    .insert(intakeSessions)
    .values({
      patientUserId,
      mode: consent && configured ? 'ai' : 'fixed_form',
      fallbackReason: !configured ? 'not_configured' : !consent ? 'no_consent' : null,
      language: input.language ?? 'en',
      graphId: graph.id,
      graphVersion: graph.version,
      graphStatus: graph.status,
      profile,
      concern,
      stage: 'warning',
      pendingQuestionIds: [graph.warningQuestionId],
      appointmentId: input.appointmentId ?? null,
    })
    .returning();
  return patientView(created, []);
};

export const listIntakes = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(intakeSessions)
    .where(eq(intakeSessions.patientUserId, patientUserId))
    .orderBy(desc(intakeSessions.createdAt))
    .limit(50);
  return rows.map((s) => ({
    intakeId: s.intakeId,
    status: s.status,
    stage: s.stage,
    concern: s.concern.length > 140 ? `${s.concern.slice(0, 140)}…` : s.concern,
    createdAt: s.createdAt.toISOString(),
    submittedAt: s.submittedAt?.toISOString() ?? null,
  }));
};

export const getIntake = async (patientUserId: string, intakeId: string) => {
  const s = await ownSession(patientUserId, intakeId);
  return patientView(s, await loadAnswers(intakeId));
};

/**
 * Saves answers to the questions on screen, then works out the next step.
 * answers: { questionId: value }. Optional questions left out are recorded as skipped.
 */
export const answerIntake = async (patientUserId: string, intakeId: string, submitted: Record<string, unknown>) => {
  const outcome = await db.transaction(async (tx) => {
    const [s] = await tx
      .select()
      .from(intakeSessions)
      .where(and(eq(intakeSessions.intakeId, intakeId), eq(intakeSessions.patientUserId, patientUserId)))
      .for('update')
      .limit(1);
    if (!s) throw new NotFoundError('Intake');
    if (s.status !== 'in_progress') throw new ValidationError('This intake is closed');
    if (s.pendingQuestionIds.length === 0) throw new ValidationError('There are no questions to answer. Review and submit your answers.');

    const unknown = Object.keys(submitted).filter((id) => !s.pendingQuestionIds.includes(id));
    if (unknown.length) throw new ValidationError('Those questions are not on screen any more. Please reload.');

    const graph = graphFor(s);
    const errors: Array<{ field: string; message: string }> = [];
    const toStore: Array<typeof intakeAnswers.$inferInsert> = [];
    const skipped: string[] = [];
    for (const id of s.pendingQuestionIds) {
      const q = pendingQuestion(graph, id)!;
      try {
        const normalized = normalizeAnswer(q, submitted[id], s.language);
        if (normalized) {
          toStore.push({ intakeId, questionId: id, questionText: textFor(q.text, s.language).slice(0, 300), ...normalized, answeredAt: new Date() });
        } else {
          skipped.push(id);
        }
      } catch (error) {
        if (error instanceof AnswerError) errors.push({ field: id, message: error.message });
        else throw error;
      }
    }
    if (errors.length) throw new ValidationError('Please check your answers', errors);

    for (const row of toStore) {
      await tx
        .insert(intakeAnswers)
        .values(row)
        .onConflictDoUpdate({
          target: [intakeAnswers.intakeId, intakeAnswers.questionId],
          set: { questionText: row.questionText, answer: row.answer, answerText: row.answerText, answeredAt: row.answeredAt! },
        });
    }

    const rows = await tx.select().from(intakeAnswers).where(eq(intakeAnswers.intakeId, intakeId)).orderBy(intakeAnswers.answeredAt);
    const answers = answerMap(rows);

    // Deterministic emergency rule: checked on every save, before anything else.
    const warningId = graph.warningQuestionId;
    const chosen = [
      ...emergencyOptionsChosen(graph, answers),
      ...emergencyOptionsChosen(graph, { [warningId]: answers[warningId + RECHECK_SUFFIX] ?? [] }),
    ];
    if (chosen.length) {
      const [updated] = await tx
        .update(intakeSessions)
        .set({ status: 'emergency', stage: 'done', emergencyOptions: [...new Set(chosen)].sort(), pendingQuestionIds: [], pendingNote: null, closedAt: new Date(), updatedAt: new Date() })
        .where(eq(intakeSessions.intakeId, intakeId))
        .returning();
      logger.warn(`Intake ${intakeId}: emergency warning option chosen`);
      const facts = {
        'intake.warningSigns': (answers[warningId] as string[] | undefined) ?? [],
        'intake.warningSignsRecheck': (answers[warningId + RECHECK_SUFFIX] as string[] | undefined) ?? [],
      };
      return { session: updated, rows, done: true as const, facts };
    }

    const [updated] = await tx
      .update(intakeSessions)
      .set({
        skippedQuestionIds: [...new Set([...s.skippedQuestionIds, ...skipped])],
        pendingQuestionIds: [],
        pendingNote: null,
        updatedAt: new Date(),
      })
      .where(eq(intakeSessions.intakeId, intakeId))
      .returning();
    return { session: updated, rows, done: false as const };
  });

  if (outcome.done) {
    // Section 7: the case is raised after the intake is saved. The graph's emergency options are
    // the floor, so an unloadable or disagreeing rule set can never lower the level (section 7.3).
    try {
      const evaluation = evaluate('redFlags', outcome.facts, await patientProfile(patientUserId));
      await raiseSignal({ patientUserId, source: 'intake', sourceRef: intakeId, idempotencyKey: `intake-${intakeId}`, facts: outcome.facts, evaluation, floor: 'emergency' });
    } catch (error) {
      logger.error(`Intake ${intakeId}: could not raise an emergency signal`, { error: error instanceof Error ? error.message : String(error) });
    }
    return patientView(outcome.session, outcome.rows);
  }
  const next = await advance(outcome.session, outcome.rows);
  return patientView(next, outcome.rows);
};

/** Decides the next questions. May call the AI service; the result is saved only if nothing else moved the intake meanwhile. */
const advance = async (s: IntakeSession, rows: IntakeAnswer[]): Promise<IntakeSession> => {
  const graph = graphFor(s);
  const answers = answerMap(rows);
  const answered = { ...answers, ...Object.fromEntries(s.skippedQuestionIds.map((id) => [id, '__skipped'])) };
  const ctx = { intakeId: s.intakeId, patientUserId: s.patientUserId, contentVersion: `${s.graphId}@${s.graphVersion}` };
  let change: Partial<typeof intakeSessions.$inferInsert> = {};
  let stage = s.stage;

  if (stage === 'warning') {
    // After the first warning answer, structure the description and re-check once if needed.
    if (!s.warningRechecked && (await aiAllowed(s))) {
      const sources = sourcesOf(rows);
      const extraction = await callAi('extract', { context: buildContext(s, rows) }, ctx, checkExtraction(sources));
      if (extraction.ok) {
        const recheck = warningRecheckMap();
        const alreadyChosen = new Set(Array.isArray(answers[graph.warningQuestionId]) ? (answers[graph.warningQuestionId] as string[]) : []);
        const flagged = extraction.result.symptoms.filter(
          (sym) => sym.status === 'reported' && sym.code && recheck.has(sym.code) && !alreadyChosen.has(recheck.get(sym.code)!),
        );
        if (flagged.length) {
          const labels = [...new Set(flagged.map((f) => f.label.toLowerCase()))].slice(0, 3).join(', ');
          change = {
            pendingQuestionIds: [graph.warningQuestionId + RECHECK_SUFFIX],
            pendingNote: `You mentioned ${labels}. Please check again: do you have any of these right now?`.slice(0, 300),
            warningRechecked: true,
          };
          return save(s, change);
        }
      } else if (SWITCH_TO_FIXED_FORM.has(extraction.code)) {
        change = toFixedForm(extraction.code);
      }
    }
    stage = 'required';
  }

  if (stage === 'required') {
    const next = remainingRequired(graph, answered, s.profile);
    if (next.length) return save(s, { ...change, stage: 'required', pendingQuestionIds: [next[0].id] });
    stage = 'optional';
  }

  if (stage === 'optional') {
    const candidates = remainingOptional(graph, answered, s.profile);
    if (candidates.length === 0) return save(s, { ...change, stage: 'review', pendingQuestionIds: [] });

    const mode = change.mode ?? s.mode;
    if (mode === 'ai' && (await aiAllowed({ ...s, mode }))) {
      if (s.interviewRounds >= INTERVIEW_MAX_ROUNDS) return save(s, { ...change, stage: 'review', pendingQuestionIds: [] });
      const interview = await callAi(
        'interview',
        {
          context: buildContext(s, rows),
          graph: { id: s.graphId, version: s.graphVersion },
          candidates: candidates.slice(0, 30).map((q) => ({ questionId: q.id, text: textFor(q.text, s.language).slice(0, 300) })),
          maxQuestions: INTERVIEW_MAX_QUESTIONS,
        },
        ctx,
        (result) => {
          const allowed = new Set(candidates.map((q) => q.id));
          const ids = [...new Set(result.questionIds)].filter((id) => allowed.has(id)).slice(0, INTERVIEW_MAX_QUESTIONS);
          if (!result.done && ids.length === 0) return null;
          return { result: { ...result, questionIds: ids }, removed: result.questionIds.length - ids.length };
        },
      );
      if (interview.ok) {
        if (interview.result.done || interview.result.questionIds.length === 0) {
          return save(s, { ...change, stage: 'review', pendingQuestionIds: [] });
        }
        return save(s, {
          ...change,
          stage: 'optional',
          pendingQuestionIds: interview.result.questionIds,
          interviewRounds: s.interviewRounds + 1,
        });
      }
      change = toFixedForm(interview.code);
    }
    // Fixed form: every applicable optional question not yet answered or skipped, on one screen;
    // any may be skipped. Once that screen is answered, go to review.
    const fixedFormPageDone = s.stage === 'optional' && s.mode === 'fixed_form';
    if (fixedFormPageDone) return save(s, { ...change, stage: 'review', pendingQuestionIds: [] });
    return save(s, { ...change, stage: 'optional', pendingQuestionIds: candidates.map((q) => q.id) });
  }

  return save(s, { ...change, stage: 'review', pendingQuestionIds: [] });
};

/**
 * Saves the next step unless the intake changed since it was read (another request got there first).
 * updatedAt is always written from JavaScript (millisecond precision) before advance() runs, so the
 * equality check is exact.
 */
const save = async (s: IntakeSession, change: Partial<typeof intakeSessions.$inferInsert>): Promise<IntakeSession> => {
  const [updated] = await db
    .update(intakeSessions)
    .set({ ...change, updatedAt: new Date() })
    .where(and(eq(intakeSessions.intakeId, s.intakeId), eq(intakeSessions.updatedAt, s.updatedAt), eq(intakeSessions.status, 'in_progress')))
    .returning();
  if (updated) return updated;
  const [current] = await db.select().from(intakeSessions).where(eq(intakeSessions.intakeId, s.intakeId)).limit(1);
  return current;
};

export const submitIntake = async (patientUserId: string, intakeId: string) => {
  const s = await ownSession(patientUserId, intakeId);
  if (s.status !== 'in_progress') throw new ValidationError('This intake is closed');
  if (s.stage !== 'review') throw new ValidationError('Answer the remaining questions first');
  const rows = await loadAnswers(intakeId);

  if (await aiAllowed(s)) {
    const sources = sourcesOf(rows);
    const context = buildContext(s, rows);
    const ctx = { intakeId, patientUserId, contentVersion: `${s.graphId}@${s.graphVersion}` };
    // Both run on the complete answers; neither blocks submission when it fails.
    await Promise.all([
      callAi('extract', { context }, ctx, checkExtraction(sources)),
      callAi('summary', { context }, ctx, checkSummary(sources)),
    ]);
  }

  const [updated] = await db
    .update(intakeSessions)
    .set({ status: 'submitted', stage: 'done', submittedAt: new Date(), closedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(intakeSessions.intakeId, intakeId), eq(intakeSessions.status, 'in_progress'), eq(intakeSessions.stage, 'review')))
    .returning();
  if (!updated) throw new ValidationError('This intake is closed');
  // Section 8: the submitted intake becomes a clinical case (CL05).
  await openCaseForIntakeSafely(intakeId);
  return patientView(updated, rows);
};

export const cancelIntake = async (patientUserId: string, intakeId: string) => {
  const s = await ownSession(patientUserId, intakeId);
  if (s.status !== 'in_progress') throw new ValidationError('This intake is already closed');
  const [updated] = await db
    .update(intakeSessions)
    .set({ status: 'cancelled', stage: 'done', pendingQuestionIds: [], closedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(intakeSessions.intakeId, intakeId), eq(intakeSessions.status, 'in_progress')))
    .returning();
  if (!updated) throw new ValidationError('This intake is already closed');
  return patientView(updated, await loadAnswers(intakeId));
};

// ---------------------------------------------------------------------------------------------
// Clinician side (step 12-13). The original answers always come first; AI output is labelled.

export const listIntakesForClinician = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(intakeSessions)
    .where(and(eq(intakeSessions.patientUserId, patientUserId), inArray(intakeSessions.status, ['submitted', 'emergency'])))
    .orderBy(desc(intakeSessions.createdAt))
    .limit(50);
  return rows.map((s) => ({
    intakeId: s.intakeId,
    status: s.status,
    concern: s.concern,
    aiAssisted: s.mode === 'ai',
    createdAt: s.createdAt.toISOString(),
    submittedAt: s.submittedAt?.toISOString() ?? null,
  }));
};

export const getIntakeForClinician = async (patientUserId: string, intakeId: string) => {
  const [s] = await db
    .select()
    .from(intakeSessions)
    .where(and(eq(intakeSessions.intakeId, intakeId), eq(intakeSessions.patientUserId, patientUserId), inArray(intakeSessions.status, ['submitted', 'emergency'])))
    .limit(1);
  if (!s) throw new NotFoundError('Intake');
  const rows = await loadAnswers(intakeId);
  const runs = await db.select().from(aiRuns).where(eq(aiRuns.intakeId, intakeId)).orderBy(desc(aiRuns.createdAt));
  const latest = (capability: 'extract' | 'summary') => runs.find((r) => r.capability === capability && r.status === 'succeeded') ?? null;
  const shown = [latest('extract'), latest('summary')].filter((r): r is NonNullable<typeof r> => !!r);
  const feedback = shown.length
    ? await db.select().from(aiFeedback).where(inArray(aiFeedback.runId, shown.map((r) => r.runId))).orderBy(aiFeedback.createdAt)
    : [];
  const runView = (r: (typeof runs)[number] | null) =>
    r && {
      runId: r.runId,
      createdAt: r.createdAt.toISOString(),
      output: r.output,
      trace: {
        model: r.model,
        promptVersion: r.promptVersion,
        schemaVersion: r.schemaVersion,
        configVersion: r.configVersion,
        contentVersion: r.contentVersion,
        requestId: r.requestId,
        rejectedItems: r.rejectedItems,
      },
      feedback: feedback
        .filter((f) => f.runId === r.runId)
        .map((f) => ({ action: f.action, comment: f.comment, editedOutput: f.editedOutput, clinicianUserId: f.clinicianUserId, createdAt: f.createdAt.toISOString() })),
    };

  return {
    intakeId: s.intakeId,
    status: s.status,
    concern: s.concern,
    language: s.language,
    profile: s.profile,
    emergencyOptions: s.emergencyOptions ?? [],
    graph: { id: s.graphId, version: s.graphVersion, status: s.graphStatus },
    mode: s.mode,
    fallbackReason: s.fallbackReason,
    answers: rows.map((r) => ({ sourceId: `answer:${r.questionId}`, questionId: r.questionId, questionText: r.questionText, answerText: r.answerText, answeredAt: r.answeredAt.toISOString() })),
    skippedQuestionIds: s.skippedQuestionIds,
    ai: {
      notice: 'AI-generated. Check every statement against the patient’s own answers above. The AI does not diagnose or decide urgency.',
      extraction: runView(latest('extract')),
      summary: runView(latest('summary')),
      failedCalls: runs.filter((r) => r.status === 'failed').length,
    },
    createdAt: s.createdAt.toISOString(),
    submittedAt: s.submittedAt?.toISOString() ?? null,
  };
};

export interface FeedbackInput {
  action: AiFeedbackAction;
  comment?: string;
  /** For 'edited': the clinician's corrected statements. */
  editedStatements?: string[];
}

/** AI14. A quality record only; it gives no permission to train models on patient data. */
export const recordAiFeedback = async (clinicianUserId: string, patientUserId: string, intakeId: string, runId: string, input: FeedbackInput) => {
  const [run] = await db
    .select({ runId: aiRuns.runId, capability: aiRuns.capability, status: aiRuns.status })
    .from(aiRuns)
    .innerJoin(intakeSessions, eq(intakeSessions.intakeId, aiRuns.intakeId))
    .where(and(eq(aiRuns.runId, runId), eq(aiRuns.intakeId, intakeId), eq(intakeSessions.patientUserId, patientUserId)))
    .limit(1);
  if (!run || run.status !== 'succeeded' || run.capability === 'interview') throw new NotFoundError('AI result');
  if (input.action === 'edited' && !input.editedStatements?.length) throw new ValidationError('Add the corrected statements');
  if (input.action !== 'edited' && input.editedStatements?.length) throw new ValidationError('Corrected statements go with "edited" only');
  // CL08: rejecting or correcting a summary needs a reason.
  if (input.action !== 'approved' && !input.comment?.trim()) throw new ValidationError('Say why');

  const [row] = await db
    .insert(aiFeedback)
    .values({
      runId,
      clinicianUserId,
      action: input.action,
      editedOutput: input.action === 'edited' ? { statements: input.editedStatements } : null,
      comment: input.comment?.trim() || null,
    })
    .returning();
  return { feedbackId: row.feedbackId, action: row.action, createdAt: row.createdAt.toISOString() };
};

// ---------------------------------------------------------------------------------------------
// Admin monitoring (AI01): counts only, no patient content.

export const aiUsageSummary = async (days = 7) => {
  const since = new Date(Date.now() - days * 24 * 3600_000);
  const byCapability = await db
    .select({
      capability: aiRuns.capability,
      status: aiRuns.status,
      count: sql<number>`count(*)::int`,
      avgLatencyMs: sql<number>`coalesce(round(avg(${aiRuns.latencyMs}))::int, 0)`,
      rejectedItems: sql<number>`coalesce(sum(${aiRuns.rejectedItems})::int, 0)`,
    })
    .from(aiRuns)
    .where(gte(aiRuns.createdAt, since))
    .groupBy(aiRuns.capability, aiRuns.status);
  const errors = await db
    .select({ capability: aiRuns.capability, errorCode: aiRuns.errorCode, count: sql<number>`count(*)::int` })
    .from(aiRuns)
    .where(and(gte(aiRuns.createdAt, since), eq(aiRuns.status, 'failed')))
    .groupBy(aiRuns.capability, aiRuns.errorCode);
  const intakes = await db
    .select({ status: intakeSessions.status, mode: intakeSessions.mode, count: sql<number>`count(*)::int` })
    .from(intakeSessions)
    .where(gte(intakeSessions.createdAt, since))
    .groupBy(intakeSessions.status, intakeSessions.mode);
  return { days, configured: !!config.ai.serviceUrl, byCapability, errors, intakes, ...(await aiUsageExtras(days)) };
};

/**
 * Redesign dashboards: runs per day (UTC calendar days, today and the days - 1 before it, zeros
 * included), patients' current ai_assistance consent, and clinicians' feedback on AI results in
 * the window (the real action names: approved, edited, rejected). Counts only.
 */
export const aiUsageExtras = async (days = 7) => {
  type Row = Record<string, unknown>;
  const run = async (query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as Row[];
  const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
  const since = new Date(Date.now() - days * 24 * 3600_000);

  const perDay = await run(sql`
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
      count(r.run_id)::int AS runs,
      count(r.run_id) FILTER (WHERE r.status = 'failed')::int AS failed,
      round(avg(r.latency_ms))::int AS avg_latency_ms
    FROM generate_series((now() AT TIME ZONE 'UTC')::date - ${days - 1}::int, (now() AT TIME ZONE 'UTC')::date, interval '1 day') AS d(day)
    LEFT JOIN ai_runs r ON (r.created_at AT TIME ZONE 'UTC')::date = d.day::date
    GROUP BY d.day ORDER BY d.day`);

  // A patient's current choice is their newest consent row for the purpose; "never" = no row.
  const [consent] = await run(sql`
    WITH latest AS (
      SELECT DISTINCT ON (patient_user_id) patient_user_id, status
      FROM patient_consents WHERE purpose = 'ai_assistance'
      ORDER BY patient_user_id, recorded_at DESC
    )
    SELECT
      count(*) FILTER (WHERE l.status = 'granted')::int AS granted,
      count(*) FILTER (WHERE l.status = 'withdrawn')::int AS withdrawn,
      count(*) FILTER (WHERE l.status IS NULL)::int AS never
    FROM users u LEFT JOIN latest l ON l.patient_user_id = u.user_id
    WHERE u.user_type = 'patient'`);

  const [feedback] = await run(sql`
    SELECT
      count(*) FILTER (WHERE action = 'approved')::int AS approved,
      count(*) FILTER (WHERE action = 'edited')::int AS edited,
      count(*) FILTER (WHERE action = 'rejected')::int AS rejected
    FROM ai_feedback WHERE created_at >= ${since.toISOString()}::timestamptz`);

  return {
    perDay: perDay.map((r) => ({
      day: String(r.day),
      runs: n(r.runs),
      failed: n(r.failed),
      avgLatencyMs: r.avg_latency_ms === null || r.avg_latency_ms === undefined ? null : Number(r.avg_latency_ms),
    })),
    consent: { granted: n(consent?.granted), withdrawn: n(consent?.withdrawn), never: n(consent?.never) },
    feedback: { approved: n(feedback?.approved), edited: n(feedback?.edited), rejected: n(feedback?.rejected) },
  };
};

// Exported for tests.
export const __test = { applies, buildContext, sourcesOf };
