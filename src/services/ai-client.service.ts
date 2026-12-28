import { randomUUID } from 'crypto';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { recordAiCall, setAiBreaker } from './metrics.service';
import { logger } from '../config/logger';
import { aiRuns, type AiCapability } from '../db/schemas/intake';
import { getSettings } from './settings.service';

// Calls the AI service (isanomed-ai) under the contract in
// isanomed-contracts/schemas/ai/ai-service.v1.schema.json.
// Every call is recorded in ai_runs with its trace (AI13). Any failure returns { ok: false } so the
// caller carries on without AI (AI12); nothing here throws for an AI problem.

const sourceId = z.string().regex(/^(concern|profile|answer:[a-z0-9_]{1,64})$/);

const traceSchema = z.object({
  capability: z.enum(['extract', 'interview', 'summary', 'explain', 'documents', 'companion', 'companion_summary', 'insights', 'reading_photo']),
  requestId: z.string(),
  model: z.string(),
  promptVersion: z.string(),
  schemaVersion: z.string(),
  configVersion: z.string(),
  latencyMs: z.number().int().nonnegative(),
  rejectedItems: z.number().int().nonnegative(),
});

export const extractResultSchema = z.object({
  symptoms: z
    .array(
      z.object({
        code: z.string().nullable(),
        label: z.string().max(120),
        status: z.enum(['reported', 'denied', 'uncertain']),
        onset: z.string().max(120).nullable().optional(),
        severity: z.enum(['mild', 'moderate', 'severe']).nullable().optional(),
        sourceIds: z.array(sourceId).min(1),
        quote: z.string().max(300),
      }),
    )
    .max(30),
  missingInformation: z.array(z.string().max(200)).max(10),
  conflicts: z.array(z.object({ description: z.string().max(300), sourceIds: z.array(sourceId).min(2) })).max(10),
});
export type ExtractResult = z.infer<typeof extractResultSchema>;

export const interviewResultSchema = z.object({
  questionIds: z.array(z.string()).max(5),
  done: z.boolean(),
});
export type InterviewResult = z.infer<typeof interviewResultSchema>;

export const summaryResultSchema = z.object({
  statements: z
    .array(z.object({ text: z.string().max(400), sourceIds: z.array(sourceId).min(1), certainty: z.enum(['supported', 'uncertain']) }))
    .max(20),
  uncertainties: z.array(z.object({ text: z.string().max(300), sourceIds: z.array(sourceId) })).max(10),
  notice: z.string().min(1),
});
export type SummaryResult = z.infer<typeof summaryResultSchema>;

// AI08: an approved text rewritten in plainer words. Every sentence quotes the passage it rests on.
export const explainResultSchema = z.object({
  sentences: z.array(z.object({ text: z.string().min(1).max(400), sourceQuote: z.string().min(1).max(400) })).min(1).max(40),
  notice: z.string().min(1),
});
export type ExplainResult = z.infer<typeof explainResultSchema>;

// AI11: candidate items read from one document, each with its page and an exact quote.
export const documentsResultSchema = z.object({
  items: z
    .array(
      z.object({
        kind: z.string().regex(/^[a-z_]{1,40}$/),
        text: z.string().min(1).max(200),
        detail: z.string().max(200).nullable().optional(),
        page: z.number().int().min(1),
        sourceQuote: z.string().min(1).max(300),
        quoteChecked: z.boolean(),
      }),
    )
    .max(50),
  pages: z.number().int().min(1),
  textLayer: z.boolean(),
  notice: z.string().min(1),
});
export type DocumentsResult = z.infer<typeof documentsResultSchema>;

// Isano (the patient's companion). Patient-facing text is checked again by the backend
// (isano-safety.ts) before anyone sees it.
const companionSourceId = z.string().regex(/^(message|reading|trend|medicine|allergy|result):[a-z0-9_]{1,64}$/);
const companionSymptom = z.object({ label: z.string().min(1).max(80), sourceIds: z.array(z.string().regex(/^message:[0-9]{1,3}$/)).min(1).max(40) });
// Optional: reference passages a health answer cites, rebuilt by the AI service from its library.
const companionReference = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,80}#[0-9]{1,4}$/),
  sourceId: z.string().max(80),
  title: z.string().min(1).max(200),
  publisher: z.string().min(1).max(120),
  url: z.string().regex(/^https:\/\//).max(500),
  heading: z.string().max(120),
  quote: z.string().min(1).max(700),
  publishedOn: z.string().max(10).nullable(),
  fetchedAt: z.string().max(40),
  licence: z.string().min(1).max(80),
  attribution: z.string().min(1).max(400),
  permission: z.enum(['pending', 'granted']),
});
export const companionResultSchema = z.object({
  reply: z.string().min(1).max(1200),
  questionId: z.string().regex(/^[a-z0-9_]{1,64}$/).nullable(),
  suggestions: z.array(z.enum(['add_reading', 'view_readings', 'book_doctor', 'request_treatment', 'sos', 'end_session'])).max(4),
  sources: z.array(z.object({ id: companionSourceId })).max(10),
  possibleDanger: z.boolean(),
  symptoms: z.array(companionSymptom).max(10),
  notice: z.string().min(1).max(300),
  references: z.array(companionReference).max(5).optional(),
});
export type CompanionResult = z.infer<typeof companionResultSchema>;

export const companionSummaryResultSchema = z.object({
  text: z.string().min(1).max(1500),
  symptoms: z.array(companionSymptom).max(10),
  nextSteps: z.array(z.string().min(1).max(200)).max(5),
  notice: z.string().min(1).max(300),
});
export type CompanionSummaryResult = z.infer<typeof companionSummaryResultSchema>;

export const insightsResultSchema = z.object({
  insights: z.array(z.object({ factId: z.string().regex(/^[a-z0-9_:-]{1,64}$/), title: z.string().min(1).max(80), text: z.string().min(1).max(400) })).min(1).max(20),
  notice: z.string().min(1).max(300),
});
export type InsightsResult = z.infer<typeof insightsResultSchema>;

export const readingPhotoResultSchema = z.object({
  isDevice: z.boolean(),
  reading: z
    .object({
      type: z.string().regex(/^[a-z_]{1,40}$/),
      value: z.number().finite(),
      value2: z.number().finite().nullable(),
      unit: z.string().min(1).max(20),
      takenAt: z.string().max(40).nullable(),
      confidence: z.enum(['high', 'medium', 'low']),
    })
    .nullable(),
  note: z.string().max(300),
});
export type ReadingPhotoResult = z.infer<typeof readingPhotoResultSchema>;

const resultSchemas = {
  extract: extractResultSchema,
  interview: interviewResultSchema,
  summary: summaryResultSchema,
  explain: explainResultSchema,
  documents: documentsResultSchema,
  companion: companionResultSchema,
  companion_summary: companionSummaryResultSchema,
  insights: insightsResultSchema,
  reading_photo: readingPhotoResultSchema,
} as const;

const paths: Record<AiCapability, string> = {
  extract: '/v1/extract',
  interview: '/v1/interview/next',
  summary: '/v1/summary',
  explain: '/v1/explain',
  documents: '/v1/documents/extract',
  companion: '/v1/companion/reply',
  companion_summary: '/v1/companion/summary',
  insights: '/v1/insights',
  reading_photo: '/v1/readings/photo',
};

type KillSwitch = 'aiExtractEnabled' | 'aiInterviewEnabled' | 'aiSummaryEnabled' | 'aiExplainEnabled' | 'aiDocumentsEnabled' | 'aiCompanionEnabled' | 'aiInsightsEnabled' | 'aiReadingPhotoEnabled';
const killSwitch: Record<AiCapability, KillSwitch> = {
  extract: 'aiExtractEnabled',
  interview: 'aiInterviewEnabled',
  summary: 'aiSummaryEnabled',
  explain: 'aiExplainEnabled',
  documents: 'aiDocumentsEnabled',
  companion: 'aiCompanionEnabled',
  companion_summary: 'aiCompanionEnabled',
  insights: 'aiInsightsEnabled',
  reading_photo: 'aiReadingPhotoEnabled',
};

type ResultOf<C extends AiCapability> = z.infer<(typeof resultSchemas)[C]>;

export type AiCallOutcome<C extends AiCapability> =
  | { ok: true; runId: string; result: ResultOf<C>; trace: z.infer<typeof traceSchema>; code?: undefined }
  | { ok: false; runId: string | null; code: string; result?: undefined };

// ---------------------------------------------------------------- circuit breaker (IN08)
// When most recent calls to a capability fail, stop calling it for a while so patients are not kept
// waiting: the intake switches to the fixed form, as for any AI failure (AI12). In memory, per process.
const recent = new Map<string, { at: number; ok: boolean }[]>();
const openUntil = new Map<string, number>();

const noteResult = (capability: string, ok: boolean) => {
  const { minCalls, failureRate, windowMs, openMs } = config.aiBreaker;
  if (minCalls === 0) return;
  const now = Date.now();
  const calls = (recent.get(capability) ?? []).filter((c) => now - c.at <= windowMs);
  calls.push({ at: now, ok });
  recent.set(capability, calls.slice(-200));
  const failed = calls.filter((c) => !c.ok).length;
  if (calls.length >= minCalls && failed / calls.length >= failureRate && !breakerOpen(capability)) {
    openUntil.set(capability, now + openMs);
    recent.set(capability, []);
    setAiBreaker(capability, true);
    logger.error(`AI ${capability}: ${failed} of the last ${calls.length} calls failed. Skipping AI for ${Math.round(openMs / 1000)} s (fixed form).`);
  }
};

export const breakerOpen = (capability: string) => {
  const until = openUntil.get(capability);
  if (!until) return false;
  if (Date.now() < until) return true;
  openUntil.delete(capability);
  setAiBreaker(capability, false);
  return false;
};

/** For tests. */
export const resetAiBreaker = () => {
  recent.clear();
  openUntil.clear();
};

/** Whether the backend may call this capability at all (configured and not switched off). */
export const aiCapabilityAvailable = async (capability: AiCapability): Promise<boolean> => {
  if (!config.ai.serviceUrl || !config.ai.serviceToken) return false;
  const settings = await getSettings();
  return settings[killSwitch[capability]];
};

/** Called only with information the intake service has already reduced to an IntakeContext. */
export const callAi = async <C extends AiCapability>(
  capability: C,
  body: Record<string, unknown>,
  meta: { intakeId: string | null; patientUserId: string; contentVersion: string },
  /**
   * Backend-side checks on top of the schema (e.g. source ids must exist). Returns the result to
   * store, with items it removed counted; or null when nothing usable is left.
   */
  check?: (result: ResultOf<C>) => { result: ResultOf<C>; removed: number } | null,
): Promise<AiCallOutcome<C>> => {
  if (!(await aiCapabilityAvailable(capability))) {
    recordAiCall(capability, 'disabled');
    return { ok: false, runId: null, code: 'DISABLED' };
  }
  if (breakerOpen(capability)) {
    recordAiCall(capability, 'degraded');
    return { ok: false, runId: null, code: 'DEGRADED' };
  }

  const requestId = randomUUID();
  const started = Date.now();
  const record = async (row: Partial<typeof aiRuns.$inferInsert> & { status: 'succeeded' | 'failed' }) => {
    try {
      const [run] = await db
        .insert(aiRuns)
        .values({
          intakeId: meta.intakeId,
          patientUserId: meta.patientUserId,
          capability,
          requestId,
          contentVersion: meta.contentVersion,
          latencyMs: Date.now() - started,
          ...row,
        })
        .returning({ runId: aiRuns.runId });
      return run.runId;
    } catch (error) {
      logger.error(`AI run could not be recorded (${capability}, ${requestId}): ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
  const fail = async (code: string, extra: Partial<typeof aiRuns.$inferInsert> = {}): Promise<AiCallOutcome<C>> => {
    logger.warn(`AI ${capability} call failed: ${code} (request ${requestId})`);
    const outcome = code === 'TIMEOUT' ? 'timeout' : code === 'CONTRACT_MISMATCH' || code === 'INVALID_OUTPUT' ? 'invalid_output' : 'error';
    recordAiCall(capability, outcome, code === 'UNREACHABLE' ? undefined : (Date.now() - started) / 1000);
    noteResult(capability, false);
    return { ok: false, runId: await record({ status: 'failed', errorCode: code, ...extra }), code };
  };

  let response: Response;
  try {
    response = await fetch(`${config.ai.serviceUrl}${paths[capability]}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.ai.serviceToken}`,
        'x-request-id': requestId,
        'x-caller': 'careconect-bn',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.ai.timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return fail(timedOut ? 'TIMEOUT' : 'UNREACHABLE');
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fail(`HTTP_${response.status}`);
  }
  if (!response.ok) {
    const code = z.object({ error: z.object({ code: z.string().max(40) }) }).safeParse(payload);
    return fail(code.success ? code.data.error.code : `HTTP_${response.status}`);
  }

  const parsed = z.object({ result: resultSchemas[capability], trace: traceSchema }).safeParse(payload);
  if (!parsed.success || parsed.data.trace.capability !== capability) return fail('CONTRACT_MISMATCH');
  const { trace } = parsed.data;
  const traceColumns = {
    model: trace.model.slice(0, 100),
    promptVersion: trace.promptVersion.slice(0, 100),
    schemaVersion: trace.schemaVersion.slice(0, 50),
    configVersion: trace.configVersion.slice(0, 50),
  };

  let result = parsed.data.result as ResultOf<C>;
  let removed = 0;
  if (check) {
    const checked = check(result);
    if (!checked) return fail('INVALID_OUTPUT', { ...traceColumns, rejectedItems: trace.rejectedItems });
    result = checked.result;
    removed = checked.removed;
  }

  const runId = await record({
    status: 'succeeded',
    ...traceColumns,
    rejectedItems: trace.rejectedItems + removed,
    output: result,
  });
  recordAiCall(capability, 'ok', (Date.now() - started) / 1000);
  noteResult(capability, true);
  if (!runId) return { ok: false, runId: null, code: 'NOT_RECORDED' };
  return { ok: true, runId, result, trace };
};
