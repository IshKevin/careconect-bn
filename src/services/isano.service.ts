import { and, asc, desc, eq, gte, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  careTeam,
  doctors,
  appointments,
  isanoMessages,
  isanoSessions,
  labOrderItems,
  labOrders,
  labResults,
  patientConsents,
  patientMeasurements,
  treatmentRequests,
  ISANO_ACTIONS,
  type IsanoAction,
  type IsanoLanguage,
  type IsanoMessageRow,
  type IsanoQuestion,
  type IsanoSessionRow,
  type IsanoReference,
  type IsanoSource,
  type IsanoSummary,
  type IsanoSymptom,
} from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { aiCapabilityAvailable, breakerOpen, callAi, type CompanionResult, type CompanionSummaryResult, type InsightsResult } from './ai-client.service';
import { applies, loadGraph, parseGraphRef, textFor, type GraphQuestion, type QuestionGraph } from './clinical-content.service';
import { adviceFor, patientProfile, raiseSignal } from './emergency.service';
import { companionContent, contentRef, matchSafety, ownMedicineWords, screenPatientText, textOf, type CompanionContent } from './isano-content.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { medicineSchedule } from './medicines.service';
import { allergyLabel, currentAllergies, currentMedications, medicationLabel } from './emr/current-history';
import { notify } from './notify.service';
import { evaluateCrisis } from './patient-support-content.service';
import { evaluate } from './rules-engine.service';
import { getSettings } from './settings.service';

// Isano, the patient's AI health companion: sessions ("free chat, guided").
//
// Every patient message goes through the deterministic checks FIRST (isano-content.service: the
// warning-sign and crisis phrases from isanomed-clinical, and the approved warning-sign question). A
// match gets the fixed safety reply with the emergency number, opens or joins an emergency case like a
// symptom check-in does, marks the session and tells the care team. The AI is not called for that
// message. Otherwise, with the patient's ai_assistance consent and the companion AI available, the AI
// replies; its text is checked again here (no medicine names, doses or diagnosis wording) and any
// problem gives the fixed fallback. Without consent or AI, Isano asks the approved questions only and
// says so. The AI's own "possible danger" flag can only add a caution, never remove one.

const SAFETY_QUESTION = 'warning_signs';
const MAX_CONTEXT_MESSAGES = 40;

// ---------------------------------------------------------------------------------------------
// Labels (DRAFT rw/fr written by developers, AI-assisted)
// ---------------------------------------------------------------------------------------------

const ACTION_LABELS: Record<IsanoAction, Record<IsanoLanguage, string>> = {
  add_reading: { en: 'Add a reading', fr: 'Ajouter une mesure', rw: 'Ongeraho igipimo' },
  view_readings: { en: 'See my readings', fr: 'Voir mes mesures', rw: 'Reba ibipimo byanjye' },
  book_doctor: { en: 'Book a doctor', fr: 'Prendre rendez-vous', rw: 'Fata gahunda na muganga' },
  request_treatment: { en: 'Ask a doctor for treatment', fr: 'Demander un traitement', rw: 'Saba muganga ubuvuzi' },
  sos: { en: 'Get help now (SOS)', fr: "Obtenir de l'aide (SOS)", rw: 'Saba ubutabazi ubu (SOS)' },
  end_session: { en: 'End the session', fr: 'Terminer la session', rw: 'Soza ikiganiro' },
};
export const suggestion = (action: IsanoAction, language: IsanoLanguage) => ({ action, label: ACTION_LABELS[action][language] });

const NEXT_STEPS: Record<IsanoLanguage, string[]> = {
  en: ['Keep tracking your readings.', 'Ask a doctor for treatment if you want a doctor to look at this.', 'Call {emergencyNumber} if you feel much worse.'],
  fr: ['Continuez à suivre vos mesures.', 'Demandez un traitement si vous voulez qu’un médecin examine cela.', 'Appelez le {emergencyNumber} si vous vous sentez beaucoup plus mal.'],
  rw: ['Komeza gupima no kubika ibipimo byawe.', 'Saba muganga ubuvuzi niba ushaka ko muganga abireba.', 'Hamagara {emergencyNumber} niba wumva urushijeho kumererwa nabi.'],
};

const DRAFT_NOTICE: Record<IsanoLanguage, string> = {
  en: "Isano's rules are a draft that clinicians have not approved yet.",
  fr: "Les règles d'Isano sont un brouillon que les soignants n'ont pas encore approuvé.",
  rw: "Amategeko ya Isano ni umushinga abaganga bataremeza.",
};

// ---------------------------------------------------------------------------------------------
// Consent and availability
// ---------------------------------------------------------------------------------------------

export type ConsentView = 'granted' | 'withdrawn' | 'never';

export const aiConsent = async (patientUserId: string): Promise<ConsentView> => {
  const [row] = await db
    .select({ status: patientConsents.status })
    .from(patientConsents)
    .where(and(eq(patientConsents.patientUserId, patientUserId), eq(patientConsents.purpose, 'ai_assistance')))
    .orderBy(desc(patientConsents.recordedAt))
    .limit(1);
  return row ? (row.status === 'granted' ? 'granted' : 'withdrawn') : 'never';
};

/** AI is used only with consent, the companion switch on, the service configured and not failing. */
export const companionAiAvailable = async (consent: ConsentView) =>
  consent === 'granted' && Boolean(companionContent()) && (await aiCapabilityAvailable('companion')) && !breakerOpen('companion');

// ---------------------------------------------------------------------------------------------
// Approved questions
// ---------------------------------------------------------------------------------------------

interface ApprovedQuestion {
  graph: QuestionGraph;
  q: GraphQuestion;
}

const approvedQuestions = (content: CompanionContent | null): ApprovedQuestion[] => {
  if (!content) return [];
  const out: ApprovedQuestion[] = [];
  for (const list of content.questionLists) {
    const { id, version } = parseGraphRef(list.graph);
    let graph: QuestionGraph;
    try {
      graph = loadGraph(id, version);
    } catch {
      continue;
    }
    for (const qid of list.questionIds) {
      const q = graph.questions.find((x) => x.id === qid);
      if (q) out.push({ graph, q });
    }
  }
  return out;
};

export const renderQuestion = (q: GraphQuestion, language: IsanoLanguage): IsanoQuestion => ({
  id: q.id,
  text: textFor(q.text, language),
  type: q.type,
  ...(q.options ? { options: q.options.map((o) => ({ id: o.id, text: textFor(o.text, language) })) } : {}),
  ...(q.min !== undefined ? { min: q.min } : {}),
  ...(q.max !== undefined ? { max: q.max } : {}),
});

type Answers = Record<string, string | string[] | number>;

const answersOf = (rows: IsanoMessageRow[]): Answers =>
  Object.fromEntries(rows.filter((m) => m.answer).map((m) => [m.answer!.questionId, m.answer!.value as string | string[] | number]));

/** The approved questions still to ask, in order: the warning-sign question always first. Pure. */
export const remainingQuestions = (all: ApprovedQuestion[], asked: string[], answers: Answers, profile: { ageBand?: string; sex?: string }) =>
  all.filter(({ q }) => !asked.includes(q.id) && applies(q, answers as never, profile as never));

/** Checks a structured answer against its question. Returns the stored value. Pure. */
export const checkAnswer = (q: GraphQuestion, value: unknown): string | string[] | number => {
  const ids = new Set((q.options ?? []).map((o) => o.id));
  if (q.type === 'single') {
    if (typeof value !== 'string' || !ids.has(value)) throw new ValidationError('Choose one of the options');
    return value;
  }
  if (q.type === 'multi') {
    if (!Array.isArray(value) || !value.length || value.some((v) => typeof v !== 'string' || !ids.has(v))) throw new ValidationError('Choose from the options');
    const exclusive = (q.options ?? []).filter((o) => o.exclusive).map((o) => o.id);
    if (value.length > 1 && value.some((v) => exclusive.includes(v as string))) throw new ValidationError('"None of these" cannot be chosen with other options');
    return [...new Set(value as string[])];
  }
  if ((q.type as string) === 'number') {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (!Number.isFinite(n) || (q.min !== undefined && n < q.min) || (q.max !== undefined && n > q.max)) {
      throw new ValidationError(q.min !== undefined && q.max !== undefined ? `Enter a number from ${q.min} to ${q.max}` : 'Enter a number');
    }
    return n;
  }
  if (q.type === 'scale') {
    const n = Number(value);
    if (!Number.isInteger(n) || n < (q.min ?? 0) || n > (q.max ?? 10)) throw new ValidationError(`Choose a number from ${q.min ?? 0} to ${q.max ?? 10}`);
    return n;
  }
  if (typeof value !== 'string' || !value.trim() || value.length > (q.maxLength ?? 1000)) throw new ValidationError('Write a short answer');
  return value.trim();
};

// ---------------------------------------------------------------------------------------------
// The patient's own context, reduced to short facts (sent to the AI; shown to doctors)
// ---------------------------------------------------------------------------------------------

const DAY = 86_400_000;
const isoDay = (d: Date) => new Date(d.getTime() + 2 * 3600_000).toISOString().slice(0, 10);
const fmt = (n: number) => String(Math.round(n * 10) / 10);
const valueText = (type: string, v: number, v2: number | null, unit: string) => `${fmt(v)}${v2 !== null ? `/${fmt(v2)}` : ''} ${unit}`.trim();

export interface ReadingSummary {
  type: string;
  label: string;
  count: number;
  latest: { value: number; value2: number | null; unit: string; at: Date };
  from: Date;
  to: Date;
  summary: string;
}

/** One line per reading type over the last `days` (pure over rows, newest first). */
export const summariseReadings = (
  rows: { type: string; value: string; value2: string | null; unit: string; measuredAt: Date }[],
  days: number,
): ReadingSummary[] => {
  const byType = new Map<string, typeof rows>();
  for (const r of rows) byType.set(r.type, [...(byType.get(r.type) ?? []), r]);
  return [...byType.entries()].map(([type, list]) => {
    const latest = list[0];
    const label = MEASUREMENT_TYPES[type]?.label ?? type;
    const avg = list.reduce((s, r) => s + Number(r.value), 0) / list.length;
    const avg2 = latest.value2 !== null ? list.reduce((s, r) => s + Number(r.value2 ?? 0), 0) / list.length : null;
    const summary =
      `${list.length} reading(s) in the last ${days} days; latest ${valueText(type, Number(latest.value), latest.value2 === null ? null : Number(latest.value2), latest.unit)} on ${isoDay(latest.measuredAt)}` +
      (list.length > 1 ? `; average ${valueText(type, avg, avg2, latest.unit)}` : '');
    return {
      type,
      label,
      count: list.length,
      latest: { value: Number(latest.value), value2: latest.value2 === null ? null : Number(latest.value2), unit: latest.unit, at: latest.measuredAt },
      from: list[list.length - 1].measuredAt,
      to: latest.measuredAt,
      summary,
    };
  });
};

export const recentReadings = async (patientUserId: string, days: number) =>
  db
    .select()
    .from(patientMeasurements)
    .where(and(eq(patientMeasurements.patientUserId, patientUserId), gte(patientMeasurements.measuredAt, new Date(Date.now() - days * DAY))))
    .orderBy(desc(patientMeasurements.measuredAt))
    .limit(500);

/**
 * Medicines the patient is on now: signed prescriptions still running, plus the one source of truth
 * (emr/current-history.ts: the doctor's recorded medicines and earlier records not superseded).
 */
export const activeMedicines = async (patientUserId: string) => {
  const [schedule, current] = await Promise.all([medicineSchedule(patientUserId), currentMedications(patientUserId)]);
  // Doctor-recorded and own-list medicines come from current-history below (once each).
  const fromRx = schedule.filter((m) => m.active && m.source === 'prescription').map((m) => [m.name, m.strength, m.form].filter(Boolean).join(' '));
  return [...fromRx, ...current.map(medicationLabel)];
};

/** Recorded allergies from the one source of truth (doctor's consultation history + earlier records). */
export const allergiesOf = async (patientUserId: string) => (await currentAllergies(patientUserId)).slice(0, 20).map(allergyLabel);

export const recentResults = async (patientUserId: string, limit = 5) =>
  (
    await db
      .select({ test: labOrderItems.testName, value: labResults.value, unit: labResults.unit, at: labResults.releasedAt })
      .from(labResults)
      .innerJoin(labOrderItems, eq(labOrderItems.itemId, labResults.itemId))
      .innerJoin(labOrders, eq(labOrders.orderId, labOrderItems.orderId))
      .where(and(eq(labOrders.patientUserId, patientUserId), eq(labResults.status, 'released')))
      .orderBy(desc(labResults.releasedAt))
      .limit(limit)
  ).map((r) => `${r.test}: ${r.value ?? ''} ${r.unit ?? ''}`.trim() + (r.at ? ` (${isoDay(r.at)})` : ''));

interface CompanionContextBuilt {
  body: {
    ageBand: string;
    sex: string | null;
    readings: { id: string; label: string; summary: string }[];
    trends: { id: string; text: string }[];
    medicines: { id: string; text: string }[];
    allergies: { id: string; text: string }[];
    results: { id: string; text: string }[];
  };
  medicineWords: string[];
  labels: Map<string, IsanoSource>;
}

/**
 * EM17 trend findings are review items for the care team and are never shown to the patient, so they
 * are not given to the patient's companion either (trends: []).
 */
export const buildContext = async (patientUserId: string): Promise<CompanionContextBuilt> => {
  const [profile, rows, meds, allergies, results] = await Promise.all([
    patientProfile(patientUserId),
    recentReadings(patientUserId, 30),
    activeMedicines(patientUserId).catch(() => [] as string[]),
    allergiesOf(patientUserId).catch(() => [] as string[]),
    recentResults(patientUserId).catch(() => [] as string[]),
  ]);
  const labels = new Map<string, IsanoSource>();
  const readings = summariseReadings(rows, 30).slice(0, 20).map((r) => {
    labels.set(`reading:${r.type}`, { kind: 'reading', ref: r.type, label: r.label });
    return { id: `reading:${r.type}`, label: r.label, summary: r.summary.slice(0, 300) };
  });
  const list = (prefix: 'medicine' | 'allergy' | 'result', items: string[], max: number, kind: IsanoSource['kind'] | null) =>
    items.slice(0, max).map((text, i) => {
      if (kind) labels.set(`${prefix}:${i + 1}`, { kind, ref: `${prefix}:${i + 1}`, label: prefix === 'medicine' ? 'Your medicines list' : text.slice(0, 120) });
      return { id: `${prefix}:${i + 1}`, text: text.slice(0, prefix === 'result' ? 300 : 200) };
    });
  return {
    body: {
      ageBand: profile.ageBand,
      sex: profile.sex === 'unknown' ? null : profile.sex,
      readings,
      trends: [],
      medicines: list('medicine', meds, 20, 'medicine'),
      allergies: list('allergy', allergies, 20, null),
      results: list('result', results, 10, 'result'),
    },
    medicineWords: ownMedicineWords(meds),
    labels,
  };
};

// ---------------------------------------------------------------------------------------------
// Presenting
// ---------------------------------------------------------------------------------------------

export const presentMessage = (m: IsanoMessageRow) => ({
  messageId: m.messageId,
  role: m.role,
  text: m.text,
  createdAt: m.createdAt,
  ai: m.ai,
  ...(m.question ? { question: m.question } : {}),
  ...(m.suggestions?.length ? { suggestions: m.suggestions } : {}),
  ...(m.sources?.length ? { sources: m.sources } : {}),
  ...(m.references?.length ? { references: m.references } : {}),
  ...(m.safety ? { safety: m.safety } : {}),
});

const messagesOf = (sessionId: string) => db.select().from(isanoMessages).where(eq(isanoMessages.sessionId, sessionId)).orderBy(asc(isanoMessages.seq));

export const presentSession = async (s: IsanoSessionRow, rows?: IsanoMessageRow[], opts: { consent?: ConsentView } = {}) => {
  const consent = opts.consent ?? (await aiConsent(s.patientUserId));
  const content = companionContent();
  return {
    sessionId: s.sessionId,
    status: s.status,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    language: s.language,
    aiAvailable: await companionAiAvailable(consent),
    consent,
    redFlag: s.redFlag,
    messages: (rows ?? (await messagesOf(s.sessionId))).map(presentMessage),
    summary: s.summary ?? null,
    treatmentRequestId: s.treatmentRequestId,
    contentNotice: content && content.status === 'draft' ? DRAFT_NOTICE[s.language] : null,
  };
};

const ownSession = async (patientUserId: string, sessionId: string) => {
  const [s] = await db.select().from(isanoSessions).where(and(eq(isanoSessions.sessionId, sessionId), eq(isanoSessions.patientUserId, patientUserId))).limit(1);
  if (!s) throw new NotFoundError('Session');
  return s;
};

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

type NewMessage = Omit<typeof isanoMessages.$inferInsert, 'sessionId' | 'patientUserId' | 'seq'>;

/** Appends messages with the next sequence numbers. Concurrent sends to one session are serialised by the unique (session, seq). */
const append = async (s: IsanoSessionRow, items: NewMessage[]): Promise<IsanoMessageRow[]> => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${isanoMessages.seq}), 0) + 1` }).from(isanoMessages).where(eq(isanoMessages.sessionId, s.sessionId));
        const rows = await tx
          .insert(isanoMessages)
          .values(items.map((m, i) => ({ ...m, sessionId: s.sessionId, patientUserId: s.patientUserId, seq: Number(next) + i })))
          .returning();
        await tx.update(isanoSessions).set({ updatedAt: new Date() }).where(eq(isanoSessions.sessionId, s.sessionId));
        return rows;
      });
    } catch (error) {
      if ((error as { code?: string }).code !== '23505' || attempt === 2) throw error;
    }
  }
  throw new ConflictError('Please send your message again');
};

export const startSession = async (patientUserId: string, input: { language?: IsanoLanguage }) => {
  const content = companionContent();
  const language: IsanoLanguage = input.language ?? 'en';
  const consent = await aiConsent(patientUserId);
  const aiOn = await companionAiAvailable(consent);
  const [s] = await db
    .insert(isanoSessions)
    .values({ patientUserId, language, contentVersion: content ? contentRef(content) : 'none' })
    .returning();
  const welcome: NewMessage[] = [
    {
      role: 'isano',
      text: textOf(content?.texts.welcome ?? { en: 'Hello, I am Isano. I am not a doctor, but I can help you prepare for one.' }, language),
      ai: false,
      suggestions: [suggestion('add_reading', language), suggestion('view_readings', language), suggestion('request_treatment', language)],
    },
  ];
  if (!aiOn) {
    welcome.push({ role: 'system', text: textOf(content?.texts[consent === 'granted' ? 'noAi' : 'noAiNoConsent'], language) || 'AI assistance is off.', ai: false });
    // Guided mode starts with the approved warning-sign question, as the intake does.
    const first = approvedQuestions(content).find(({ q }) => q.id === SAFETY_QUESTION);
    if (first) {
      welcome.push({ role: 'isano', text: textFor(first.q.text, language), ai: false, question: renderQuestion(first.q, language) });
      await db.update(isanoSessions).set({ askedQuestionIds: [first.q.id], pendingQuestionId: first.q.id }).where(eq(isanoSessions.sessionId, s.sessionId));
      s.askedQuestionIds = [first.q.id];
      s.pendingQuestionId = first.q.id;
    }
  }
  const rows = await append(s, welcome);
  return presentSession(s, rows, { consent });
};

export const listSessions = async (patientUserId: string) => {
  const rows = await db.select().from(isanoSessions).where(eq(isanoSessions.patientUserId, patientUserId)).orderBy(desc(isanoSessions.startedAt)).limit(100);
  const previews = rows.length
    ? await db.execute(sql`
        SELECT DISTINCT ON (session_id) session_id, text FROM isano_messages
        WHERE session_id IN (${sql.join(rows.map((r) => sql`${r.sessionId}::uuid`), sql`, `)}) AND role = 'patient'
        ORDER BY session_id, seq DESC`)
    : [];
  const preview = new Map(((previews as unknown as { session_id: string; text: string }[]) ?? []).map((p) => [p.session_id, p.text]));
  return rows.map((s) => ({
    sessionId: s.sessionId,
    status: s.status,
    startedAt: s.startedAt,
    endedAt: s.endedAt,
    preview: (s.summary?.text ?? preview.get(s.sessionId) ?? '').slice(0, 140),
    redFlag: s.redFlag,
    treatmentRequestId: s.treatmentRequestId,
  }));
};

export const getSession = async (patientUserId: string, sessionId: string) => presentSession(await ownSession(patientUserId, sessionId));

// ---------------------------------------------------------------------------------------------
// Red flags: deterministic, before the AI
// ---------------------------------------------------------------------------------------------

/** Doctors who care for the patient: the care team plus doctors they have seen. */
export const careTeamDoctors = async (patientUserId: string): Promise<string[]> => {
  const team = await db
    .selectDistinct({ userId: careTeam.clinicianUserId })
    .from(careTeam)
    .innerJoin(doctors, eq(doctors.userId, careTeam.clinicianUserId))
    .where(and(eq(careTeam.patientUserId, patientUserId), isNull(careTeam.endedAt)));
  const seen = await db
    .selectDistinct({ userId: doctors.userId })
    .from(appointments)
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .where(eq(appointments.patientId, patientUserId));
  return [...new Set([...team, ...seen].map((r) => r.userId))].slice(0, 10);
};

const handleRedFlag = async (s: IsanoSessionRow, patientMessage: IsanoMessageRow, match: { warningSigns: string[]; crisis: boolean }, content: CompanionContent | null) => {
  const language = s.language;
  const { emergencyNumber } = await getSettings();
  const profile = await patientProfile(s.patientUserId);
  let ruleId = match.crisis ? 'isano-crisis-phrase' : 'isano-warning-sign';
  let guidance = '';
  try {
    if (match.crisis) {
      const facts = { 'wellbeing.flags': ['self_harm_thoughts'], 'isano.crisisPhrase': true };
      const evaluation = evaluateCrisis(facts as never, profile);
      await raiseSignal({ patientUserId: s.patientUserId, source: 'isano', sourceRef: patientMessage.messageId, idempotencyKey: `isano-${patientMessage.messageId}`, facts: facts as never, evaluation, floor: 'emergency' });
      ruleId = evaluation.matched[0]?.id ?? ruleId;
      guidance = adviceFor(evaluation, 'emergency', emergencyNumber) ?? '';
    } else {
      // The approved red-flag rules judge the warning signs (the check-in rule names the same signs).
      const facts = { 'checkin.warningSigns': match.warningSigns, 'isano.warningSigns': match.warningSigns };
      const evaluation = evaluate('redFlags', facts, profile, language);
      await raiseSignal({ patientUserId: s.patientUserId, source: 'isano', sourceRef: patientMessage.messageId, idempotencyKey: `isano-${patientMessage.messageId}`, facts, evaluation, floor: 'emergency' });
      ruleId = evaluation.matched[0]?.id ?? ruleId;
      guidance = adviceFor(evaluation, 'emergency', emergencyNumber) ?? '';
    }
  } catch (error) {
    // The patient still gets the safety reply; the failure is logged for follow-up.
    logger.error('Could not raise an emergency signal for an Isano message', { error: error instanceof Error ? error.message : String(error) });
  }
  const text = textOf(content?.texts[match.crisis ? 'crisis' : 'redFlag'], language, { emergencyNumber }) ||
    `This can be a sign of an emergency. Call ${emergencyNumber} now or go to the nearest hospital.`;
  await db.update(isanoSessions).set({ redFlag: true, pendingQuestionId: null, updatedAt: new Date() }).where(eq(isanoSessions.sessionId, s.sessionId));
  s.redFlag = true;
  s.pendingQuestionId = null;
  const [reply] = await append(s, [
    {
      role: 'safety',
      text,
      ai: false,
      safety: { redFlag: true, ruleId, guidance: (guidance || text).slice(0, 500) },
      suggestions: [suggestion('sos', language), suggestion('book_doctor', language)],
    },
  ]);
  for (const doctorId of await careTeamDoctors(s.patientUserId)) {
    void notify({ userId: doctorId, template: 'isano-red-flag', data: {}, link: `/doctor/patients/${s.patientUserId}`, dedupeKey: `isano-red-flag:${patientMessage.messageId}:${doctorId}` });
  }
  return reply;
};

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

const toAiMessages = (rows: IsanoMessageRow[]) => {
  const kept = rows.filter((m) => m.role === 'patient' || m.role === 'isano').slice(-MAX_CONTEXT_MESSAGES);
  return { kept, body: kept.map((m) => ({ role: m.role === 'patient' ? 'patient' : 'isano', text: m.text.slice(0, 2000) })) };
};

/** A cited passage as stored on the message and shown to the patient (contract IsanoReference). */
export const toIsanoReference = (r: NonNullable<CompanionResult['references']>[number]): IsanoReference => ({
  id: r.id,
  title: r.title,
  publisher: r.publisher,
  url: r.url,
  heading: r.heading,
  quote: r.quote,
  publishedOn: r.publishedOn,
  fetchedAt: r.fetchedAt,
  licence: r.licence,
  attribution: r.attribution,
  permission: r.permission,
});

/** Backend check of a companion reply on top of the AI service's (pure, for tests). */
export const checkCompanionResult = (
  result: CompanionResult,
  opts: { candidateIds: string[]; askedIds: string[]; knownSourceIds: Set<string>; medicineWords: string[] },
): { result: CompanionResult; removed: number } | null => {
  if (screenPatientText(result.reply, opts.medicineWords)) return null;
  let removed = 0;
  let questionId = result.questionId;
  if (questionId && (!opts.candidateIds.includes(questionId) || opts.askedIds.includes(questionId))) {
    questionId = null;
    removed++;
  }
  const sources = result.sources.filter((x) => opts.knownSourceIds.has(x.id));
  const symptoms = result.symptoms.filter((x) => !screenPatientText(x.label, opts.medicineWords) && x.sourceIds.every((id) => opts.knownSourceIds.has(id)));
  const suggestions = [...new Set(result.suggestions)].filter((a) => (ISANO_ACTIONS as readonly string[]).includes(a));
  // Reference links must be https and each passage cited once; the AI service built them from its library.
  const references = (result.references ?? []).filter((r, i, all) => /^https:\/\//.test(r.url) && all.findIndex((x) => x.id === r.id) === i).slice(0, 5);
  removed += result.sources.length - sources.length + result.symptoms.length - symptoms.length + result.suggestions.length - suggestions.length;
  removed += (result.references?.length ?? 0) - references.length;
  return { result: { ...result, questionId, sources, symptoms, suggestions, references }, removed };
};

export const postMessage = async (patientUserId: string, sessionId: string, input: { text: string; answer?: { questionId: string; value: unknown } }) => {
  const s = await ownSession(patientUserId, sessionId);
  if (s.status !== 'active') throw new ConflictError('This session has ended. Start a new one');
  const content = companionContent();
  const language = s.language;
  const profile = await patientProfile(patientUserId);
  const approved = approvedQuestions(content);

  // A structured answer must be to an approved question Isano asked in this session.
  let answer: { questionId: string; value: string | string[] | number } | null = null;
  let answered: ApprovedQuestion | undefined;
  if (input.answer) {
    answered = approved.find(({ q }) => q.id === input.answer!.questionId);
    if (!answered || !s.askedQuestionIds.includes(answered.q.id)) throw new ValidationError('Answer the question Isano asked');
    answer = { questionId: answered.q.id, value: checkAnswer(answered.q, input.answer.value) };
  }
  const [mine] = await append(s, [{ role: 'patient', text: input.text.trim(), ai: false, ...(answer ? { answer } : {}) }]);
  if (answer && s.pendingQuestionId === answer.questionId) {
    await db.update(isanoSessions).set({ pendingQuestionId: null }).where(eq(isanoSessions.sessionId, s.sessionId));
    s.pendingQuestionId = null;
  }

  // 1. Deterministic safety checks, before and independent of the AI.
  const match = matchSafety(input.text);
  if (answered && answered.q.id === answered.graph.warningQuestionId && Array.isArray(answer!.value)) {
    const emergency = new Set((answered.q.options ?? []).filter((o) => o.emergency).map((o) => o.id));
    match.warningSigns = [...new Set([...match.warningSigns, ...(answer!.value as string[]).filter((v) => emergency.has(v))])];
  }
  if (match.crisis || match.warningSigns.length) {
    const reply = await handleRedFlag(s, mine, match, content);
    return { session: await presentSession(s), added: [presentMessage(mine), presentMessage(reply)] };
  }

  // 2. The AI, when allowed; 3. otherwise (or if it fails) the approved questions only.
  const consent = await aiConsent(patientUserId);
  const rows = await messagesOf(s.sessionId);
  const answers = answersOf(rows);
  const remaining = remainingQuestions(approved, s.askedQuestionIds, answers, profile);
  const added: IsanoMessageRow[] = [];
  let aiFailed = false;

  if (await companionAiAvailable(consent)) {
    const ctx = await buildContext(patientUserId);
    const { kept, body } = toAiMessages(rows);
    const known = new Set([...kept.map((_, i) => `message:${i + 1}`), ...ctx.labels.keys(), ...ctx.body.allergies.map((a) => a.id)]);
    const candidates = remaining.filter(({ q }) => q.id !== SAFETY_QUESTION || !s.askedQuestionIds.includes(q.id)).slice(0, 30);
    const outcome = await callAi(
      'companion',
      {
        language,
        messages: body,
        context: ctx.body,
        questions: candidates.map(({ q }) => ({ id: q.id, text: textFor(q.text, 'en').slice(0, 300), type: q.type })),
        askedQuestionIds: s.askedQuestionIds.slice(0, 60),
        content: { id: content!.id, version: content!.version },
      },
      { intakeId: null, patientUserId, contentVersion: contentRef(content!) },
      (r: CompanionResult) =>
        checkCompanionResult(r, { candidateIds: candidates.map(({ q }) => q.id), askedIds: s.askedQuestionIds, knownSourceIds: known, medicineWords: ctx.medicineWords }),
    );
    if (outcome.ok) {
      const r = outcome.result;
      const question = r.questionId ? approved.find(({ q }) => q.id === r.questionId) : undefined;
      const sources: IsanoSource[] = r.sources.map(({ id }) => {
        if (id.startsWith('message:')) {
          const m = kept[Number(id.slice(8)) - 1];
          return { kind: 'message', ref: m?.messageId, label: (m?.text ?? '').slice(0, 80) };
        }
        return ctx.labels.get(id) ?? { kind: 'reading', label: id };
      });
      const symptoms: IsanoSymptom[] = r.symptoms.map((x) => ({ label: x.label, source: `message:${kept[Number(x.sourceIds[0].slice(8)) - 1]?.messageId ?? mine.messageId}` }));
      const actions = new Set<IsanoAction>(r.suggestions);
      if (r.possibleDanger) actions.add('sos');
      added.push(
        ...(await append(s, [
          {
            role: 'isano',
            text: r.reply,
            ai: true,
            runId: outcome.runId,
            ...(question ? { question: renderQuestion(question.q, language) } : {}),
            suggestions: [...actions].slice(0, 5).map((a) => suggestion(a, language)),
            sources,
            symptoms,
            ...(r.references?.length ? { references: r.references.map(toIsanoReference) } : {}),
          },
          // The AI's danger flag only ever adds this fixed caution (never from the AI).
          ...(r.possibleDanger
            ? [{ role: 'system' as const, text: textOf(content!.texts.possibleDanger, language, { emergencyNumber: (await getSettings()).emergencyNumber }), ai: false }]
            : []),
        ])),
      );
      await db
        .update(isanoSessions)
        .set({ aiUsed: true, ...(question ? { askedQuestionIds: [...s.askedQuestionIds, question.q.id], pendingQuestionId: question.q.id } : {}) })
        .where(eq(isanoSessions.sessionId, s.sessionId));
      if (question) s.askedQuestionIds = [...s.askedQuestionIds, question.q.id];
      s.aiUsed = true;
      return { session: await presentSession(s, undefined, { consent }), added: [mine, ...added].map(presentMessage) };
    }
    aiFailed = true;
  }

  // Guided mode: the next approved question, or the closing options.
  const next = remaining[0];
  const lead = textOf(content?.texts[aiFailed ? 'aiFallback' : next ? 'guidedAck' : 'guidedDone'], language) || 'Thank you. I have saved this for your doctor.';
  const reply: NewMessage = next
    ? { role: 'isano', text: `${lead} ${textFor(next.q.text, language)}`, ai: false, question: renderQuestion(next.q, language), suggestions: [suggestion('request_treatment', language), suggestion('end_session', language)] }
    : { role: 'isano', text: lead, ai: false, suggestions: [suggestion('add_reading', language), suggestion('request_treatment', language), suggestion('book_doctor', language), suggestion('end_session', language)] };
  added.push(...(await append(s, [reply])));
  if (next) {
    await db.update(isanoSessions).set({ askedQuestionIds: [...s.askedQuestionIds, next.q.id], pendingQuestionId: next.q.id }).where(eq(isanoSessions.sessionId, s.sessionId));
    s.askedQuestionIds = [...s.askedQuestionIds, next.q.id];
  }
  return { session: await presentSession(s, undefined, { consent }), added: [mine, ...added].map(presentMessage) };
};

// ---------------------------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------------------------

/** The session summary: AI-written when allowed (and checked), otherwise the patient's own words. */
export const summarise = async (s: IsanoSessionRow, rows: IsanoMessageRow[]): Promise<{ summary: IsanoSummary; runId: string | null }> => {
  const content = companionContent();
  const language = s.language;
  const { emergencyNumber } = await getSettings();
  const patientRows = rows.filter((m) => m.role === 'patient');
  const steps = NEXT_STEPS[language].map((x) => x.replace('{emergencyNumber}', emergencyNumber));
  const fromMessages: IsanoSymptom[] = [];
  for (const m of rows) for (const sym of m.symptoms ?? []) if (!fromMessages.some((x) => x.label.toLowerCase() === sym.label.toLowerCase())) fromMessages.push(sym);

  if (patientRows.length && (await companionAiAvailable(await aiConsent(s.patientUserId)))) {
    const ctx = await buildContext(s.patientUserId);
    const { kept, body } = toAiMessages(rows);
    const known = new Set(kept.map((_, i) => `message:${i + 1}`));
    const outcome = await callAi(
      'companion_summary',
      { language, messages: body, context: ctx.body, content: { id: content!.id, version: content!.version } },
      { intakeId: null, patientUserId: s.patientUserId, contentVersion: contentRef(content!) },
      (r: CompanionSummaryResult) => {
        if (screenPatientText(r.text, ctx.medicineWords) || r.nextSteps.some((x) => screenPatientText(x, ctx.medicineWords))) return null;
        const symptoms = r.symptoms.filter((x) => !screenPatientText(x.label, ctx.medicineWords) && x.sourceIds.every((id) => known.has(id)));
        return { result: { ...r, symptoms }, removed: r.symptoms.length - symptoms.length };
      },
    );
    if (outcome.ok) {
      return {
        summary: {
          text: outcome.result.text,
          symptoms: outcome.result.symptoms.map((x) => ({ label: x.label, source: `message:${kept[Number(x.sourceIds[0].slice(8)) - 1]?.messageId ?? ''}` })),
          nextSteps: outcome.result.nextSteps.length ? outcome.result.nextSteps : steps,
          ai: true,
        },
        runId: outcome.runId,
      };
    }
  }
  const words = patientRows.map((m) => m.text).filter(Boolean);
  const head = textOf(content?.texts.summaryNoAi, language, { count: patientRows.length }) || `Session with Isano: ${patientRows.length} message(s).`;
  return {
    summary: {
      text: `${head}${words.length ? ` “${words.join(' / ').slice(0, 1200)}”` : ''}`.slice(0, 1500),
      symptoms: fromMessages.slice(0, 10),
      nextSteps: steps,
      ai: false,
    },
    runId: null,
  };
};

export const endSession = async (patientUserId: string, sessionId: string) => {
  const s = await ownSession(patientUserId, sessionId);
  if (s.status === 'ended') return presentSession(s);
  const rows = await messagesOf(s.sessionId);
  const { summary, runId } = await summarise(s, rows);
  const [ended] = await db
    .update(isanoSessions)
    .set({ status: 'ended', endedAt: new Date(), summary, summaryRunId: runId, pendingQuestionId: null, updatedAt: new Date() })
    .where(and(eq(isanoSessions.sessionId, sessionId), eq(isanoSessions.status, 'active')))
    .returning();
  if (ended) void reviewIfEngineFlags(ended, rows);
  return presentSession(ended ?? (await ownSession(patientUserId, sessionId)));
};

/**
 * When a session ends without a red flag (those take the emergency path) and without a treatment
 * request (a doctor sees those anyway), the engine looks at what the patient said. If it would send
 * them to a doctor because something rules a protocol out, or it finds an emergency pattern, the
 * session goes to the doctors' review queue. Never fails the patient's request.
 */
const reviewIfEngineFlags = async (s: IsanoSessionRow, rows: IsanoMessageRow[]) => {
  try {
    if (s.redFlag || !rows.some((m) => m.role === 'patient')) return;
    const [req] = await db.select({ id: treatmentRequests.requestId }).from(treatmentRequests).where(eq(treatmentRequests.sessionId, s.sessionId)).limit(1);
    if (req) return;
    // Imported here: these services import this one.
    const { wordsOf } = await import('./treatment-request.service');
    const { proposeTreatment, assessmentOf } = await import('./engine.service');
    const { createReview } = await import('./screening-review.service');
    const proposal = await proposeTreatment(s.patientUserId, wordsOf(rows, [], false), s.language);
    if (!proposal || !proposal.facts.symptoms.length) return;
    const excluded = proposal.outcome === 'visit' && proposal.exclusionsChecked.some((c) => c.hit);
    if (proposal.outcome !== 'emergency' && !excluded) return;
    await createReview({ patientUserId: s.patientUserId, source: 'isano', sessionId: s.sessionId, urgent: proposal.outcome === 'emergency', engineResult: assessmentOf(proposal) });
  } catch (err) {
    logger.warn('Isano: engine review check failed', { sessionId: s.sessionId, error: err instanceof Error ? err.message : String(err) });
  }
};

// ---------------------------------------------------------------------------------------------
// Doctors: the patient's sessions (care relationship checked by the route, audited)
// ---------------------------------------------------------------------------------------------

export const sessionsForCareTeam = async (patientUserId: string) => {
  const rows = await db.select().from(isanoSessions).where(eq(isanoSessions.patientUserId, patientUserId)).orderBy(desc(isanoSessions.startedAt)).limit(30);
  if (!rows.length) return [];
  const all = await db.select().from(isanoMessages).where(inArray(isanoMessages.sessionId, rows.map((r) => r.sessionId))).orderBy(asc(isanoMessages.seq));
  const consent = await aiConsent(patientUserId);
  return Promise.all(rows.map((s) => presentSession(s, all.filter((m) => m.sessionId === s.sessionId), { consent })));
};

// ---------------------------------------------------------------------------------------------
// Insights: plain facts from the patient's own readings, AI-worded when allowed
// ---------------------------------------------------------------------------------------------

export interface InsightFact {
  id: string;
  kind: string;
  level: 'info' | 'watch';
  title: string;
  text: string;
  basedOn: { type: string; from: Date; to: Date; count: number }[];
  action?: 'view_readings' | 'add_reading' | 'talk_to_isano' | 'book_doctor';
}

const INSIGHT_TEXT: Record<string, Record<IsanoLanguage, string>> = {
  latest: { en: 'You added {count} {label} reading(s) in the last 7 days. The latest was {value} on {date}.', fr: 'Vous avez ajouté {count} mesure(s) ({label}) ces 7 derniers jours. La dernière était {value} le {date}.', rw: 'Wongeyeho ibipimo {count} ({label}) mu minsi 7 ishize. Icya nyuma cyari {value} ku itariki {date}.' },
  change: { en: 'Your average {label} was {now} in the last 7 days and {before} in the 7 days before.', fr: 'Votre moyenne ({label}) était de {now} ces 7 derniers jours et de {before} les 7 jours précédents.', rw: 'Impuzandengo ya {label} yawe yari {now} mu minsi 7 ishize, na {before} mu minsi 7 yabanje.' },
  flagged: { en: '{flagged} of your last {count} {label} reading(s) were marked outside the usual range. Your care team can see them.', fr: '{flagged} de vos {count} dernières mesures ({label}) étaient hors de la plage habituelle. Votre équipe de soins peut les voir.', rw: 'Ibipimo {flagged} muri {count} bya nyuma ({label}) byagaragaye ko biri hanze y’urugero rusanzwe. Abaganga bawe barabibona.' },
  steps: { en: 'You walked about {avg} steps a day over the last {days} day(s).', fr: 'Vous avez marché environ {avg} pas par jour sur les {days} dernier(s) jour(s).', rw: 'Wagenze intambwe zigera kuri {avg} ku munsi mu minsi {days} ishize.' },
  start: { en: 'You have no readings yet. Add one, or connect a device, so Isano can show you how you are doing.', fr: "Vous n'avez pas encore de mesures. Ajoutez-en une, ou connectez un appareil, pour qu'Isano vous montre votre évolution.", rw: 'Nta bipimo urabika. Ongeraho kimwe, cyangwa uhuze igikoresho, kugira ngo Isano ikwereke uko umeze.' },
};
const ACTION_TEXT: Record<string, Record<IsanoLanguage, string>> = {
  view_readings: ACTION_LABELS.view_readings,
  add_reading: ACTION_LABELS.add_reading,
  talk_to_isano: { en: 'Talk to Isano', fr: 'Parler à Isano', rw: 'Vugana na Isano' },
  book_doctor: ACTION_LABELS.book_doctor,
};
const fill = (t: string, f: Record<string, string | number>) => t.replace(/\{(\w+)\}/g, (_, k: string) => String(f[k] ?? ''));

/** Facts from readings, newest first (pure, for tests). Only existing flags mark anything as 'watch'. */
export const insightFacts = (
  rows: { type: string; value: string; value2: string | null; unit: string; flag: string; measuredAt: Date }[],
  language: IsanoLanguage,
  now = Date.now(),
): InsightFact[] => {
  if (!rows.length) return [{ id: 'start', kind: 'start', level: 'info', title: ACTION_LABELS.add_reading[language], text: INSIGHT_TEXT.start[language], basedOn: [], action: 'add_reading' }];
  const facts: InsightFact[] = [];
  const types = [...new Set(rows.map((r) => r.type))];
  for (const type of types) {
    const label = MEASUREMENT_TYPES[type]?.label ?? type;
    const all = rows.filter((r) => r.type === type);
    const week = all.filter((r) => r.measuredAt.getTime() >= now - 7 * DAY);
    const before = all.filter((r) => r.measuredAt.getTime() < now - 7 * DAY && r.measuredAt.getTime() >= now - 14 * DAY);
    const basedOn = (list: typeof all) => (list.length ? [{ type, from: list[list.length - 1].measuredAt, to: list[0].measuredAt, count: list.length }] : []);
    const avg = (list: typeof all) => list.reduce((s, r) => s + Number(r.value), 0) / list.length;
    const avg2 = (list: typeof all) => list.reduce((s, r) => s + Number(r.value2 ?? 0), 0) / list.length;
    const two = all[0].value2 !== null;
    const show = (list: typeof all) => `${fmt(avg(list))}${two ? `/${fmt(avg2(list))}` : ''} ${all[0].unit}`;
    if (type === 'steps') {
      if (week.length) facts.push({ id: 'steps_7d', kind: 'steps', level: 'info', title: label, text: fill(INSIGHT_TEXT.steps[language], { avg: Math.round(avg(week)), days: week.length }), basedOn: basedOn(week), action: 'view_readings' });
      continue;
    }
    if (week.length) {
      const l = week[0];
      facts.push({
        id: `${type}_latest`,
        kind: type,
        level: 'info',
        title: label,
        text: fill(INSIGHT_TEXT.latest[language], { count: week.length, label: label.toLowerCase(), value: valueText(type, Number(l.value), l.value2 === null ? null : Number(l.value2), l.unit), date: isoDay(l.measuredAt) }),
        basedOn: basedOn(week),
        action: 'view_readings',
      });
    }
    if (week.length >= 2 && before.length >= 2) {
      facts.push({ id: `${type}_change`, kind: type, level: 'info', title: label, text: fill(INSIGHT_TEXT.change[language], { label: label.toLowerCase(), now: show(week), before: show(before) }), basedOn: [...basedOn(week), ...basedOn(before)], action: 'view_readings' });
    }
    const recent = all.slice(0, 5);
    const flagged = recent.filter((r) => ['low', 'high', 'urgent'].includes(r.flag)).length;
    if (flagged) {
      facts.push({ id: `${type}_flagged`, kind: type, level: 'watch', title: label, text: fill(INSIGHT_TEXT.flagged[language], { flagged, count: recent.length, label: label.toLowerCase() }), basedOn: basedOn(recent), action: 'talk_to_isano' });
    }
  }
  return facts.slice(0, 20);
};

/** Every number in the AI's wording must appear in the fact it words. Pure. */
export const numbersGrounded = (worded: string, fact: string) => {
  const nums = (t: string) => (t.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));
  const have = new Set(nums(fact));
  return nums(worded).every((n) => have.has(n));
};

export const insightsFor = async (patientUserId: string, language: IsanoLanguage = 'en') => {
  const rows = await recentReadings(patientUserId, 30);
  const facts = insightFacts(rows, language);
  const worded = new Map<string, { title: string; text: string }>();
  const content = companionContent();
  if (content && (await aiConsent(patientUserId)) === 'granted' && (await aiCapabilityAvailable('insights')) && !breakerOpen('insights')) {
    const outcome = await callAi(
      'insights',
      { language, facts: facts.map((f) => ({ id: f.id, kind: f.kind.slice(0, 40), level: f.level, text: f.text.slice(0, 400) })), content: { id: content.id, version: content.version } },
      { intakeId: null, patientUserId, contentVersion: contentRef(content) },
      (r: InsightsResult) => {
        const byId = new Map(facts.map((f) => [f.id, f]));
        const insights = r.insights.filter((i) => {
          const f = byId.get(i.factId);
          return f && !screenPatientText(`${i.title} ${i.text}`) && numbersGrounded(`${i.title} ${i.text}`, f.text);
        });
        return insights.length ? { result: { ...r, insights }, removed: r.insights.length - insights.length } : null;
      },
    );
    if (outcome.ok) for (const i of outcome.result.insights) if (!worded.has(i.factId)) worded.set(i.factId, { title: i.title, text: i.text });
  }
  return facts.map((f) => {
    const w = worded.get(f.id);
    return {
      id: f.id,
      title: w?.title ?? f.title,
      text: w?.text ?? f.text,
      ai: Boolean(w),
      level: f.level,
      basedOn: f.basedOn.map((b) => ({ type: b.type, from: b.from.toISOString(), to: b.to.toISOString(), count: b.count })),
      ...(f.action ? { action: { kind: f.action, label: ACTION_TEXT[f.action][language] } } : {}),
    };
  });
};
