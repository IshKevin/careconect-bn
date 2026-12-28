import { and, asc, count, desc, eq, gte, inArray, isNotNull, lte } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  appointments,
  patientMeasurements,
  screeningEnrolments,
  screeningProgrammes,
  screeningReviews,
  userProfiles,
  users,
  type EngineAssessment,
  type EnrolmentReading,
  type IsanoLanguage,
  type ScreeningEnrolmentRow,
  type ScreeningProgrammeRow,
} from '../db/schemas';
import { AuthorizationError, BaseError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import type { Actor } from './clinical-case.service';
import { ageBandFor } from './clinical-content.service';
import { ageOf, programmeContent, readingKeys, templateById } from './engine.service';
import { assertCanViewFacility } from './facility-access.service';
import { MEASUREMENT_TYPES, saveMeasurement } from './measurement.service';
import { patientProfile, raiseSignal } from './emergency.service';
import { evaluate } from './rules-engine.service';
import { getSettings } from './settings.service';
import { createReview, presentReviewForPatient } from './screening-review.service';
import { assertVerified, nameOf } from './professional.service';
import { checkProgrammeAnswers, inAudience, localize, scoreProgramme, type AnswerValue, type ProgrammeTemplate } from '../triage/protocols';

// Screening programmes. Doctors or admins make a programme from a DRAFT template (questions, readings
// to ask for, scoring rules, what to flag), with dates and an audience (all patients, or the patients
// of one facility). Patients see open programmes, answer, add readings, and get the engine's result at
// once (normal / see a doctor / urgent). Flagged results go to the doctors' review queue. Readings are
// saved like any reading, so an urgent one opens the emergency path through the vital-sign rules;
// warning-sign answers are judged by the red-flag rules like a check-in (source 'screening').

export class ScreeningUnavailableError extends BaseError {
  constructor() {
    super('Screening programmes are not available here until a clinician approves the templates', 503, 'SCREENING_UNAVAILABLE');
  }
}

const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const DRAFT_NOTICE = 'This screening uses draft rules that clinicians have not approved yet.';

/** The template of a programme, or 503 when the content cannot be used here. */
const templateOf = (p: Pick<ScreeningProgrammeRow, 'templateId'>) => {
  const t = templateById(p.templateId);
  if (!t) throw new ScreeningUnavailableError();
  return t;
};

// ---------------------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------------------

export const listTemplates = () => {
  const c = programmeContent();
  if (!c) throw new ScreeningUnavailableError();
  return c.doc.templates.map((t) => ({
    templateId: t.id,
    content: `${c.doc.id}@${c.doc.version}`,
    draft: c.draft,
    title: t.title,
    description: t.description,
    audience: t.audience,
    sources: t.sources,
    questions: t.questions,
    readings: t.readings,
    flagForDoctor: t.flagForDoctor,
  }));
};

// ---------------------------------------------------------------------------------------------
// Programmes (doctors and admins)
// ---------------------------------------------------------------------------------------------

export interface ProgrammeInput {
  templateId: string;
  title?: string;
  description?: string;
  audience: { kind: 'all' } | { kind: 'facility'; facilityId: string };
  startsOn: string;
  endsOn: string;
}

const assertCanManage = async (actor: Actor, facilityId: string | null) => {
  if (isAdmin(actor)) return;
  await assertVerified(actor, ['doctor']);
  if (facilityId) await assertCanViewFacility(actor, facilityId);
};

const statsFor = async (programmeIds: string[]) => {
  const out = new Map<string, { joined: number; completed: number; flagged: number; reviewed: number; pendingReview: number; results: { normal: number; see_doctor: number; urgent: number } }>();
  for (const id of programmeIds) out.set(id, { joined: 0, completed: 0, flagged: 0, reviewed: 0, pendingReview: 0, results: { normal: 0, see_doctor: 0, urgent: 0 } });
  if (!programmeIds.length) return out;
  const rows = await db
    .select({ programmeId: screeningEnrolments.programmeId, status: screeningEnrolments.status, level: screeningEnrolments.resultLevel, flagged: screeningEnrolments.flagged, n: count() })
    .from(screeningEnrolments)
    .where(inArray(screeningEnrolments.programmeId, programmeIds))
    .groupBy(screeningEnrolments.programmeId, screeningEnrolments.status, screeningEnrolments.resultLevel, screeningEnrolments.flagged);
  for (const r of rows) {
    const s = out.get(r.programmeId)!;
    const n = Number(r.n);
    s.joined += n;
    if (r.status === 'completed') s.completed += n;
    if (r.flagged) s.flagged += n;
    if (r.level) s.results[r.level] += n;
  }
  const reviews = await db
    .select({ programmeId: screeningReviews.programmeId, status: screeningReviews.status, n: count() })
    .from(screeningReviews)
    .where(inArray(screeningReviews.programmeId, programmeIds))
    .groupBy(screeningReviews.programmeId, screeningReviews.status);
  for (const r of reviews) {
    const s = out.get(r.programmeId!);
    if (!s) continue;
    if (r.status === 'confirmed' || r.status === 'corrected') s.reviewed += Number(r.n);
    else s.pendingReview += Number(r.n);
  }
  return out;
};

const openNow = (p: Pick<ScreeningProgrammeRow, 'status' | 'startsOn' | 'endsOn'>, today = kigaliToday()) => p.status === 'active' && p.startsOn <= today && today <= p.endsOn;

const presentProgramme = async (p: ScreeningProgrammeRow, stats?: Awaited<ReturnType<typeof statsFor>>) => {
  const t = templateById(p.templateId);
  return {
    programmeId: p.programmeId,
    templateId: p.templateId,
    content: p.contentVersion,
    draft: t ? t.draft : true,
    title: p.title,
    description: p.description,
    audience: p.audience === 'facility' ? { kind: 'facility' as const, facilityId: p.facilityId! } : { kind: 'all' as const },
    startsOn: p.startsOn,
    endsOn: p.endsOn,
    status: p.status,
    open: openNow(p),
    createdBy: { userId: p.createdBy, name: await nameOf(p.createdBy) },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    closedAt: p.closedAt,
    counts: (stats ?? (await statsFor([p.programmeId]))).get(p.programmeId)!,
  };
};

const programmeOr404 = async (programmeId: string) => {
  const [p] = await db.select().from(screeningProgrammes).where(eq(screeningProgrammes.programmeId, programmeId)).limit(1);
  if (!p) throw new NotFoundError('Programme');
  return p;
};

export const createProgramme = async (actor: Actor, input: ProgrammeInput) => {
  const facilityId = input.audience.kind === 'facility' ? input.audience.facilityId : null;
  await assertCanManage(actor, facilityId);
  const t = templateById(input.templateId);
  if (!t) {
    if (!programmeContent()) throw new ScreeningUnavailableError();
    throw new ValidationError('Unknown screening template', [{ field: 'templateId', message: 'Choose one of the templates' }]);
  }
  if (input.endsOn < input.startsOn) throw new ValidationError('The end date must be on or after the start date', [{ field: 'endsOn', message: 'On or after the start date' }]);
  if (input.endsOn < kigaliToday()) throw new ValidationError('The end date has already passed', [{ field: 'endsOn', message: 'Today or later' }]);
  const [row] = await db
    .insert(screeningProgrammes)
    .values({
      templateId: t.template.id,
      contentVersion: t.ref,
      title: input.title?.trim() || localize(t.template.title, 'en'),
      description: input.description?.trim() || localize(t.template.description, 'en'),
      audience: input.audience.kind,
      facilityId,
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      createdBy: actor.userId,
    })
    .returning();
  return presentProgramme(row);
};

export const listProgrammes = async (actor: Actor, filter: 'all' | 'active' | 'closed' | 'open' = 'all') => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const today = kigaliToday();
  const rows = await db
    .select()
    .from(screeningProgrammes)
    .where(
      filter === 'all'
        ? undefined
        : filter === 'open'
          ? and(eq(screeningProgrammes.status, 'active'), lte(screeningProgrammes.startsOn, today), gte(screeningProgrammes.endsOn, today))
          : eq(screeningProgrammes.status, filter),
    )
    .orderBy(desc(screeningProgrammes.createdAt))
    .limit(200);
  const stats = await statsFor(rows.map((r) => r.programmeId));
  return Promise.all(rows.map((r) => presentProgramme(r, stats)));
};

export const programmeDetail = async (actor: Actor, programmeId: string) => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  const p = await programmeOr404(programmeId);
  const t = templateById(p.templateId);
  return { ...(await presentProgramme(p)), template: t ? { title: t.template.title, questions: t.template.questions, readings: t.template.readings, sources: t.template.sources, flagForDoctor: t.template.flagForDoctor } : null };
};

export const updateProgramme = async (actor: Actor, programmeId: string, input: { title?: string; description?: string; endsOn?: string; status?: 'closed' }) => {
  const p = await programmeOr404(programmeId);
  if (!isAdmin(actor)) {
    await assertVerified(actor, ['doctor']);
    if (p.createdBy !== actor.userId) throw new AuthorizationError('Only the doctor who made this programme, or an admin, can change it');
  }
  if (p.status === 'closed') throw new ConflictError('This programme is closed');
  if (input.endsOn && input.endsOn < p.startsOn) throw new ValidationError('The end date must be on or after the start date', [{ field: 'endsOn', message: 'On or after the start date' }]);
  const now = new Date();
  const [row] = await db
    .update(screeningProgrammes)
    .set({
      ...(input.title ? { title: input.title.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
      ...(input.endsOn ? { endsOn: input.endsOn } : {}),
      ...(input.status === 'closed' ? { status: 'closed' as const, closedAt: now } : {}),
      updatedAt: now,
    })
    .where(and(eq(screeningProgrammes.programmeId, programmeId), eq(screeningProgrammes.status, 'active')))
    .returning();
  if (!row) throw new ConflictError('This programme changed meanwhile. Refresh and try again');
  return presentProgramme(row);
};

/** Who took part and their results. Names only for patients the doctor already cares for. */
export const programmeEnrolments = async (actor: Actor, programmeId: string) => {
  if (!isAdmin(actor)) await assertVerified(actor, ['doctor']);
  await programmeOr404(programmeId);
  const rows = await db
    .select({ e: screeningEnrolments, firstName: userProfiles.firstName, lastName: userProfiles.lastName, dob: userProfiles.dateOfBirth, gender: userProfiles.gender, review: screeningReviews })
    .from(screeningEnrolments)
    .leftJoin(userProfiles, eq(userProfiles.userId, screeningEnrolments.patientUserId))
    .leftJoin(screeningReviews, eq(screeningReviews.reviewId, screeningEnrolments.reviewId))
    .where(eq(screeningEnrolments.programmeId, programmeId))
    .orderBy(desc(screeningEnrolments.flagged), asc(screeningEnrolments.enrolledAt))
    .limit(1000);
  const out = [];
  for (const { e, firstName, lastName, dob, gender, review } of rows) {
    const known = await canReadMedicalRecord(actor, e.patientUserId);
    out.push({
      enrolmentId: e.enrolmentId,
      status: e.status,
      resultLevel: e.resultLevel,
      flagged: e.flagged,
      enrolledAt: e.enrolledAt,
      completedAt: e.completedAt,
      patient: { userId: known ? e.patientUserId : null, name: known ? [firstName, lastName].filter(Boolean).join(' ') || null : null, ageBand: ageBandFor(dob, kigaliToday()), sex: gender ?? null },
      review: review ? { reviewId: review.reviewId, status: review.status, finalResult: review.finalResult } : null,
    });
  }
  return out;
};

// ---------------------------------------------------------------------------------------------
// Patients
// ---------------------------------------------------------------------------------------------

const patientFacts = async (patientUserId: string) => {
  const [p] = await db.select({ dob: userProfiles.dateOfBirth, gender: userProfiles.gender }).from(userProfiles).where(eq(userProfiles.userId, patientUserId)).limit(1);
  const sex = p?.gender === 'female' || p?.gender === 'male' || p?.gender === 'other' ? p.gender : 'unknown';
  return { ageYears: ageOf(p?.dob ?? null).years, sex };
};

/** Facilities where the patient has had an appointment ("a facility's patients"). */
const patientFacilities = async (patientUserId: string) =>
  (await db.selectDistinct({ id: appointments.facilityId }).from(appointments).where(and(eq(appointments.patientId, patientUserId), isNotNull(appointments.facilityId)))).map((r) => r.id!);

const canSee = (p: ScreeningProgrammeRow, facilities: string[]) => p.audience === 'all' || (p.facilityId !== null && facilities.includes(p.facilityId));

const enrolmentOf = async (programmeId: string, patientUserId: string) =>
  (await db.select().from(screeningEnrolments).where(and(eq(screeningEnrolments.programmeId, programmeId), eq(screeningEnrolments.patientUserId, patientUserId))).limit(1))[0] ?? null;

const fill = (text: string, emergencyNumber: string) => text.replace(/\{emergencyNumber\}/g, emergencyNumber);

const presentEnrolment = async (e: ScreeningEnrolmentRow | null, template: ProgrammeTemplate | null, language: IsanoLanguage) => {
  if (!e) return null;
  const result = e.result as { result?: string; matched?: { reason: string }[]; score?: number | null; advice?: string; emergencyCaseId?: string | null } | null;
  const [review] = e.reviewId ? await db.select().from(screeningReviews).where(eq(screeningReviews.reviewId, e.reviewId)).limit(1) : [];
  const { emergencyNumber } = await getSettings();
  return {
    enrolmentId: e.enrolmentId,
    status: e.status,
    enrolledAt: e.enrolledAt,
    completedAt: e.completedAt,
    result: e.resultLevel
      ? {
          level: e.resultLevel,
          advice: template ? fill(localize(template.advice[e.resultLevel], language), emergencyNumber) : (result?.advice ?? ''),
          reasons: (result?.matched ?? []).map((m) => m.reason),
          score: result?.score ?? null,
          flagged: e.flagged,
          emergencyCaseId: e.emergencyCaseId,
        }
      : null,
    review: review ? await presentReviewForPatient(review) : null,
  };
};

const localizedTemplate = (t: ProgrammeTemplate, language: IsanoLanguage) => ({
  questions: t.questions.map((q) => ({
    id: q.id,
    type: q.type,
    required: q.required,
    text: localize(q.text, language),
    ...(q.options ? { options: q.options.map((o) => ({ id: o.id, text: localize(o.text, language), ...(o.exclusive ? { exclusive: true } : {}) })) } : {}),
    ...(q.min !== undefined ? { min: q.min } : {}),
    ...(q.max !== undefined ? { max: q.max } : {}),
    ...(q.unit ? { unit: q.unit } : {}),
  })),
  readings: t.readings.map((r) => ({ type: r.type, required: r.required, label: localize(r.label, language), units: MEASUREMENT_TYPES[r.type]?.units ?? [] })),
});

/** Open programmes the patient may join, plus every programme they joined. */
export const programmesForPatient = async (patientUserId: string, language: IsanoLanguage = 'en') => {
  const content = programmeContent();
  if (!content) return [];
  const [facilities, profile, mine] = await Promise.all([
    patientFacilities(patientUserId),
    patientFacts(patientUserId),
    db.select().from(screeningEnrolments).where(eq(screeningEnrolments.patientUserId, patientUserId)),
  ]);
  const today = kigaliToday();
  const enrolled = new Map(mine.map((e) => [e.programmeId, e]));
  const rows = await db.select().from(screeningProgrammes).orderBy(desc(screeningProgrammes.startsOn)).limit(200);
  const out = [];
  for (const p of rows) {
    const e = enrolled.get(p.programmeId) ?? null;
    const t = templateById(p.templateId);
    if (!t) continue;
    const available = openNow(p, today) && canSee(p, facilities) && inAudience(t.template.audience, profile);
    if (!e && !available) continue;
    out.push({
      programmeId: p.programmeId,
      templateId: p.templateId,
      title: p.title,
      description: p.description,
      startsOn: p.startsOn,
      endsOn: p.endsOn,
      open: openNow(p, today),
      draft: t.draft,
      enrolment: e ? { enrolmentId: e.enrolmentId, status: e.status, resultLevel: e.resultLevel, completedAt: e.completedAt } : null,
    });
  }
  return out;
};

const visibleProgramme = async (patientUserId: string, programmeId: string) => {
  const p = await programmeOr404(programmeId);
  const e = await enrolmentOf(programmeId, patientUserId);
  if (!e && !canSee(p, await patientFacilities(patientUserId))) throw new NotFoundError('Programme');
  return { p, e };
};

export const programmeForPatient = async (patientUserId: string, programmeId: string, language: IsanoLanguage = 'en') => {
  const { p, e } = await visibleProgramme(patientUserId, programmeId);
  const t = templateOf(p);
  return {
    programmeId: p.programmeId,
    templateId: p.templateId,
    title: p.title,
    description: p.description,
    startsOn: p.startsOn,
    endsOn: p.endsOn,
    open: openNow(p),
    draft: t.draft,
    notice: t.draft ? DRAFT_NOTICE : null,
    eligible: inAudience(t.template.audience, await patientFacts(patientUserId)),
    ...localizedTemplate(t.template, language),
    enrolment: await presentEnrolment(e, t.template, language),
  };
};

export const enrol = async (patientUserId: string, programmeId: string, language: IsanoLanguage = 'en') => {
  const { p, e } = await visibleProgramme(patientUserId, programmeId);
  if (e) return programmeForPatient(patientUserId, programmeId, language);
  const t = templateOf(p);
  if (!openNow(p)) throw new ConflictError('This programme is not open');
  if (!inAudience(t.template.audience, await patientFacts(patientUserId))) throw new AuthorizationError('This programme is not for you');
  await db.insert(screeningEnrolments).values({ programmeId, patientUserId, language }).onConflictDoNothing();
  return programmeForPatient(patientUserId, programmeId, language);
};

export interface ReadingAnswer {
  type: string;
  value?: number;
  value2?: number;
  unit?: string;
  measuredAt?: string;
  /** Use a reading already saved in the last 24 hours instead of a new one. */
  measurementId?: string;
}

const DAY = 86_400_000;

/** Saves (or picks) the readings and returns them with their keys and the highest vital-sign flag. */
const collectReadings = async (patientUserId: string, template: ProgrammeTemplate, input: ReadingAnswer[]) => {
  const allowed = new Set(template.readings.map((r) => r.type));
  const seen = new Set<string>();
  const saved: EnrolmentReading[] = [];
  for (const [i, r] of input.entries()) {
    if (!allowed.has(r.type)) throw new ValidationError('This programme does not ask for that reading', [{ field: `readings.${i}.type`, message: `Use one of: ${[...allowed].join(', ')}` }]);
    if (seen.has(r.type)) throw new ValidationError('Each reading once', [{ field: `readings.${i}.type`, message: 'Send each reading type once' }]);
    seen.add(r.type);
    if (r.measurementId) {
      const [m] = await db.select().from(patientMeasurements).where(and(eq(patientMeasurements.measurementId, r.measurementId), eq(patientMeasurements.patientUserId, patientUserId))).limit(1);
      if (!m || m.type !== r.type || m.measuredAt.getTime() < Date.now() - DAY) {
        throw new ValidationError('Use one of your readings from the last 24 hours', [{ field: `readings.${i}.measurementId`, message: 'Not one of your readings of the last 24 hours' }]);
      }
      saved.push({ type: m.type, value: Number(m.value), value2: m.value2 === null ? null : Number(m.value2), unit: m.unit, measurementId: m.measurementId, flag: m.flag, measuredAt: m.measuredAt.toISOString() });
      continue;
    }
    if (typeof r.value !== 'number') throw new ValidationError('Enter the reading', [{ field: `readings.${i}.value`, message: 'Enter a number' }]);
    const unit = r.unit ?? MEASUREMENT_TYPES[r.type]?.units[0];
    const { reading } = await saveMeasurement(
      patientUserId,
      { type: r.type, value: r.value, ...(r.value2 !== undefined ? { value2: r.value2 } : {}), unit, measuredAt: r.measuredAt ?? new Date().toISOString(), captureMethod: 'manual', notes: 'Screening programme' },
      { userId: patientUserId, source: 'patient' },
    );
    saved.push({ type: reading.type, value: reading.value, value2: reading.value2, unit: reading.unit, measurementId: reading.measurementId, flag: reading.flag, measuredAt: new Date(reading.measuredAt).toISOString() });
  }
  const keys: Record<string, number> = {};
  for (const r of saved) {
    const convert = MEASUREMENT_TYPES[r.type]?.toCanonical?.[r.unit];
    Object.assign(keys, readingKeys(r.type, convert ? Math.round(convert(r.value) * 10) / 10 : r.value, r.value2));
  }
  const triageLevel = saved.some((r) => r.flag === 'urgent') ? 'urgent' : 'information';
  return { saved, keys, triageLevel };
};

/**
 * The patient's answers and readings: checked, scored at once by the engine, saved. A flagged result
 * goes to the review queue; warning signs are judged by the red-flag rules (emergency path).
 */
export const answerProgramme = async (
  patientUserId: string,
  programmeId: string,
  input: { answers: Record<string, AnswerValue>; readings: ReadingAnswer[]; language?: IsanoLanguage },
) => {
  const language = input.language ?? 'en';
  const { p } = await visibleProgramme(patientUserId, programmeId);
  const t = templateOf(p);
  let e = await enrolmentOf(programmeId, patientUserId);
  if (e?.status === 'completed') throw new ConflictError('You have already answered this programme');
  if (!openNow(p)) throw new ConflictError('This programme is not open');
  const profile = await patientFacts(patientUserId);
  if (!inAudience(t.template.audience, profile)) throw new AuthorizationError('This programme is not for you');

  // Check the answers and that every required reading is there before saving anything.
  const planned: Record<string, number> = {};
  for (const r of input.readings) {
    if (r.type === 'blood_pressure') Object.assign(planned, { bp_systolic: r.value ?? 0, bp_diastolic: r.value2 ?? (r.measurementId ? 0 : undefined) });
    else planned[r.type] = r.value ?? 0;
  }
  for (const k of Object.keys(planned)) if (planned[k] === undefined) delete planned[k];
  const problems = checkProgrammeAnswers(t.template, input.answers, planned);
  if (problems.length) throw new ValidationError('Check your answers', problems);

  if (!e) {
    await db.insert(screeningEnrolments).values({ programmeId, patientUserId, language }).onConflictDoNothing();
    e = await enrolmentOf(programmeId, patientUserId);
  }
  const readings = await collectReadings(patientUserId, t.template, input.readings);
  const result = scoreProgramme(t.template, { answers: input.answers, readings: readings.keys, profile, triageLevel: readings.triageLevel, language });

  // Warning signs: the red-flag rules decide (like a ticked warning sign in a check-in).
  let emergencyCaseId: string | null = null;
  if (result.warningSigns.length) {
    try {
      const facts = { 'checkin.warningSigns': result.warningSigns, 'screening.warningSigns': result.warningSigns };
      const evaluation = evaluate('redFlags', facts, await patientProfile(patientUserId), language);
      const raised = await raiseSignal({ patientUserId, source: 'screening', sourceRef: e!.enrolmentId, idempotencyKey: `screening-${e!.enrolmentId}`, facts, evaluation, floor: 'emergency' });
      emergencyCaseId = raised.caseId;
    } catch (error) {
      logger.error('Could not raise an emergency signal for screening answers', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  // An urgent reading already opened (or joined) a case through the vital-sign rules when it was saved.
  const now = new Date();
  const [done] = await db
    .update(screeningEnrolments)
    .set({
      status: 'completed',
      language,
      answers: input.answers,
      readings: readings.saved,
      result: { ...result, content: t.ref, draft: t.draft, emergencyCaseId } as unknown as Record<string, unknown>,
      resultLevel: result.result,
      flagged: result.flagged,
      emergencyCaseId,
      completedAt: now,
      updatedAt: now,
    })
    .where(and(eq(screeningEnrolments.enrolmentId, e!.enrolmentId), eq(screeningEnrolments.status, 'enrolled')))
    .returning();
  if (!done) throw new ConflictError('You have already answered this programme');

  if (result.flagged) {
    const assessment: EngineAssessment = {
      content: `${t.ref}#${t.template.id}`,
      level: result.result,
      summary: `${p.title}: ${result.result === 'urgent' ? 'urgent' : 'see a doctor'}${result.score !== null ? ` (score ${result.score})` : ''}.`,
      reasons: result.matched.map((m) => m.reason),
      symptoms: [],
      protocolId: null,
      draft: t.draft,
      at: now.toISOString(),
    };
    try {
      const review = await createReview({
        patientUserId,
        source: 'programme',
        programmeId,
        enrolmentId: done.enrolmentId,
        urgent: result.result === 'urgent',
        engineResult: assessment,
        notifyUserIds: (await isDoctor(p.createdBy)) ? [p.createdBy] : [],
      });
      await db.update(screeningEnrolments).set({ reviewId: review.reviewId }).where(eq(screeningEnrolments.enrolmentId, done.enrolmentId));
    } catch (error) {
      logger.error('Could not put a screening result in the review queue', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return programmeForPatient(patientUserId, programmeId, language);
};

const isDoctor = async (userId: string) => (await db.select({ type: users.userType }).from(users).where(eq(users.userId, userId)).limit(1))[0]?.type === 'doctor';
