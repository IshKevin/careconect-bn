import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { emergencyNotifications, serviceAlerts, users } from '../db/schemas';
import { releaseOverview } from './clinical-release.service';
import { emailSendStats, emailService } from './email.service';
import { workerHeartbeats } from './worker-heartbeat';
import { recordCheckStates } from './metrics.service';
import { breakerOpen } from './ai-client.service';
import { webLink } from './site-url';
import { defineRecurring } from './jobs.service';
import { checkObjectStore } from './storage/object-store';
import { pingScanner } from './storage/malware-scan';
import { checkJobBackend, failedJobCount, usingRedis } from './jobs.service';

/**
 * AD13: service health. Each check answers ok / degraded / down, or says it is not set up
 * (not_configured) or switched off (off), which are not faults. The alert worker opens one
 * service_alerts row per failing check, emails the admins once, and closes it when the check
 * passes again.
 */

export type CheckState = 'ok' | 'degraded' | 'down' | 'not_configured' | 'off';

export interface CheckResult {
  key: string;
  label: string;
  state: CheckState;
  detail: string;
  latencyMs?: number;
  data?: Record<string, unknown>;
}

const FAULTS: CheckState[] = ['degraded', 'down'];

// Draft thresholds; change them here once operations agrees real ones.
const EMAIL_WINDOW_MINUTES = 60;
const EMAIL_MIN_ATTEMPTS = 5;
const EMAIL_FAILURE_SHARE = 0.5;
const AI_TIMEOUT_MS = 5000;

const timed = async <T>(fn: () => Promise<T>): Promise<{ value?: T; error?: string; ms: number }> => {
  const started = Date.now();
  try {
    return { value: await fn(), ms: Date.now() - started };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ms: Date.now() - started };
  }
};

const checkDatabase = async (): Promise<CheckResult> => {
  const r = await timed(() => db.execute(sql`select 1`));
  if (r.error) return { key: 'database', label: 'Database', state: 'down', detail: 'The database did not answer', latencyMs: r.ms };
  return { key: 'database', label: 'Database', state: r.ms > 1000 ? 'degraded' : 'ok', detail: r.ms > 1000 ? 'The database is slow' : 'Answering', latencyMs: r.ms };
};

/** GET /v1/capabilities on the AI service, which also proves the shared token works. */
export const aiServiceStatus = async () => {
  if (!config.ai.serviceUrl || !config.ai.serviceToken) return { reachable: false, configured: false as const };
  const r = await timed(async () => {
    const response = await fetch(`${config.ai.serviceUrl}/v1/capabilities`, {
      headers: { authorization: `Bearer ${config.ai.serviceToken}`, 'x-caller': 'careconect-bn' },
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as {
      capabilities?: Record<string, { enabled?: boolean; promptVersion?: string }>;
      model?: string;
      schemaVersion?: string;
      configVersion?: string;
      symptomVocabulary?: { version?: string; status?: string; loaded?: boolean };
    };
  });
  if (r.error) return { configured: true as const, reachable: false, error: r.error, latencyMs: r.ms };
  return { configured: true as const, reachable: true, latencyMs: r.ms, service: r.value };
};

const checkAi = async (): Promise<CheckResult> => {
  const status = await aiServiceStatus();
  if (!status.configured) return { key: 'ai_service', label: 'AI service', state: 'not_configured', detail: 'AI_SERVICE_URL is not set; intake runs without AI' };
  if (!status.reachable) return { key: 'ai_service', label: 'AI service', state: 'down', detail: `Not reachable (${status.error})`, latencyMs: status.latencyMs };
  const off = Object.entries(status.service?.capabilities ?? {}).filter(([, c]) => c.enabled === false).map(([name]) => name);
  return {
    key: 'ai_service',
    label: 'AI service',
    state: 'ok',
    detail: off.length ? `Answering; switched off on the AI service: ${off.join(', ')}` : 'Answering',
    latencyMs: status.latencyMs,
    data: { model: status.service?.model, schemaVersion: status.service?.schemaVersion },
  };
};

const checkEmail = async (): Promise<CheckResult> => {
  const stats = emailSendStats(EMAIL_WINDOW_MINUTES);
  if (!stats.configured) return { key: 'email', label: 'Email sending', state: 'not_configured', detail: 'RESEND_API_KEY is not set; no email is sent', data: stats };
  // Emergency alerts that failed after being sent (bounces reported by the provider's webhook).
  const since = new Date(Date.now() - EMAIL_WINDOW_MINUTES * 60_000);
  const [emergency] = await db
    .select({ failed: sql<number>`count(*) filter (where ${emergencyNotifications.status} = 'failed')::int`, total: sql<number>`count(*)::int` })
    .from(emergencyNotifications)
    .where(gte(emergencyNotifications.createdAt, since));
  const data = { ...stats, emergencyAlertsFailed: emergency?.failed ?? 0, emergencyAlerts: emergency?.total ?? 0 };
  const failing = stats.attempted >= EMAIL_MIN_ATTEMPTS && stats.failed / stats.attempted >= EMAIL_FAILURE_SHARE;
  if (failing) return { key: 'email', label: 'Email sending', state: 'down', detail: `${stats.failed} of ${stats.attempted} sends failed in the last hour`, data };
  if (stats.failed > 0 || data.emergencyAlertsFailed > 0)
    return { key: 'email', label: 'Email sending', state: 'degraded', detail: `${stats.failed} send(s) and ${data.emergencyAlertsFailed} emergency alert(s) failed in the last hour`, data };
  return { key: 'email', label: 'Email sending', state: 'ok', detail: stats.attempted ? `${stats.attempted} sent in the last hour` : 'Nothing sent in the last hour', data };
};

const checkClinicalContent = async (): Promise<CheckResult> => {
  const overview = releaseOverview();
  const unusable = overview.content.filter((c) => !c.inUse).map((c) => c.label);
  const drafts = overview.content.filter((c) => c.state === 'draft_allowed').map((c) => c.label);
  if (unusable.length)
    return { key: 'clinical_content', label: 'Clinical content', state: 'degraded', detail: `Not in use: ${unusable.join(', ')}`, data: { warnings: overview.warnings } };
  return {
    key: 'clinical_content',
    label: 'Clinical content',
    state: 'ok',
    detail: drafts.length ? `In use, including unapproved drafts: ${drafts.join(', ')}` : 'All approved and in use',
    data: { warnings: overview.warnings },
  };
};

const checkWorkers = (): CheckResult[] =>
  workerHeartbeats().map((w) => {
    const key = `worker:${w.name}`.slice(0, 40);
    const label = `Background job: ${w.name}`;
    // A run should happen at least once per interval; allow two missed runs and a minute of slack.
    const deadline = (w.lastRunAt ?? w.registeredAt + 60_000) + w.intervalMs * 3 + 60_000;
    if (Date.now() > deadline) return { key, label, state: 'down' as CheckState, detail: w.lastRunAt ? 'Has not run on schedule' : 'Has not run since the server started' };
    if (w.lastOk === false) return { key, label, state: 'degraded' as CheckState, detail: `Last run failed: ${w.lastError}` };
    return { key, label, state: 'ok' as CheckState, detail: w.lastRunAt ? `Last ran ${new Date(w.lastRunAt).toISOString()}` : 'Waiting for its first run' };
  });

// NT06: urgent messages (emergency alerts, phone codes excluded) that failed and nobody has dealt with.
const checkNotifications = async (): Promise<CheckResult> => {
  const [r] = (await db.execute(sql`SELECT
      count(*) FILTER (WHERE status = 'failed' AND urgency = 'urgent' AND resolved_at IS NULL)::int AS urgent,
      count(*) FILTER (WHERE status = 'failed' AND resolved_at IS NULL AND failed_at > now() - interval '1 hour')::int AS recent,
      count(*) FILTER (WHERE status = 'queued' AND next_attempt_at < now() - interval '10 minutes')::int AS stuck
    FROM notification_deliveries`)) as unknown as { urgent: number; recent: number; stuck: number }[];
  const data = { urgentUnresolved: r.urgent, failedLastHour: r.recent, overdue: r.stuck };
  if (r.urgent > 0) return { key: 'notifications', label: 'Message delivery', state: 'down', detail: `${r.urgent} urgent message(s) not delivered and not yet followed up`, data };
  if (r.stuck > 0 || r.recent > 0) return { key: 'notifications', label: 'Message delivery', state: 'degraded', detail: `${r.recent} failed in the last hour, ${r.stuck} overdue`, data };
  return { key: 'notifications', label: 'Message delivery', state: 'ok', detail: 'No undelivered urgent messages', data };
};

// PF18 / PF21: file storage, the malware scanner and the job queue.
const checkFileStorage = async (): Promise<CheckResult> => {
  if (config.storage.driver !== 's3') return { key: 'file_storage', label: 'File storage', state: 'not_configured', detail: 'STORAGE_DRIVER is not s3; uploads are refused' };
  const store = await checkObjectStore();
  if (!store.ok) return { key: 'file_storage', label: 'File storage', state: 'down', detail: `Object storage not reachable (${store.detail})` };
  if (config.storage.scan !== 'clamav') return { key: 'file_storage', label: 'File storage', state: 'degraded', detail: 'Uploads are not scanned for malware (FILE_SCAN=none)' };
  const scanner = await pingScanner();
  if (!scanner.ok) return { key: 'file_storage', label: 'File storage', state: 'degraded', detail: `Malware scanner not answering (${scanner.detail}); new uploads wait to be checked` };
  return { key: 'file_storage', label: 'File storage', state: 'ok', detail: 'Storage and malware scanner answering' };
};

const checkJobs = async (): Promise<CheckResult> => {
  if (!usingRedis()) return { key: 'background_jobs', label: 'Background jobs', state: 'not_configured', detail: 'REDIS_URL is not set; jobs run on in-process timers' };
  const backend = await checkJobBackend();
  if (!backend.ok) return { key: 'background_jobs', label: 'Background jobs', state: 'down', detail: `Redis not answering (${backend.detail})` };
  const failed = await failedJobCount();
  if (failed > 0) return { key: 'background_jobs', label: 'Background jobs', state: 'degraded', detail: `${failed} failed job(s) waiting for an admin to retry or dismiss`, data: { failed } };
  return { key: 'background_jobs', label: 'Background jobs', state: 'ok', detail: 'Queue answering, no failed jobs' };
};

export const runChecks = async (): Promise<CheckResult[]> => {
  const settled = await Promise.all([
    checkDatabase(),
    checkAi(),
    checkEmail().catch((e): CheckResult => ({ key: 'email', label: 'Email sending', state: 'degraded', detail: `Check failed: ${e instanceof Error ? e.message : e}` })),
    checkClinicalContent().catch((e): CheckResult => ({ key: 'clinical_content', label: 'Clinical content', state: 'degraded', detail: `Check failed: ${e instanceof Error ? e.message : e}` })),
    checkNotifications().catch((e): CheckResult => ({ key: 'notifications', label: 'Message delivery', state: 'degraded', detail: `Check failed: ${e instanceof Error ? e.message : e}` })),
    checkFileStorage().catch((e): CheckResult => ({ key: 'file_storage', label: 'File storage', state: 'degraded', detail: `Check failed: ${e instanceof Error ? e.message : e}` })),
    checkJobs().catch((e): CheckResult => ({ key: 'background_jobs', label: 'Background jobs', state: 'degraded', detail: `Check failed: ${e instanceof Error ? e.message : e}` })),
  ]);
  const all = [...settled, ...checkWorkers(), ...aiBreakerChecks()];
  recordCheckStates(all.map((c) => ({ name: c.key, state: c.state })));
  return all;
};

// IN08: while the AI circuit breaker is open, intakes run as fixed forms; show it as degraded.
const aiBreakerChecks = (): CheckResult[] =>
  (['extract', 'interview', 'summary'] as const)
    .filter((capability) => breakerOpen(capability))
    .map((capability) => ({ key: `ai_breaker_${capability}`, label: `AI ${capability}`, state: 'degraded' as const, detail: 'Most recent calls failed; AI is skipped for now and intakes use the fixed form' }));

export const listAlerts = async (status?: 'firing' | 'resolved', limit = 50) =>
  db
    .select()
    .from(serviceAlerts)
    .where(status ? eq(serviceAlerts.status, status) : undefined)
    .orderBy(desc(serviceAlerts.startedAt))
    .limit(Math.min(Math.max(limit, 1), 200));

export const monitoringOverview = async () => {
  const checks = await runChecks();
  const firing = await listAlerts('firing');
  const overall: CheckState = checks.some((c) => c.state === 'down') ? 'down' : checks.some((c) => c.state === 'degraded') ? 'degraded' : 'ok';
  return { overall, checkedAt: new Date().toISOString(), checks, firing, alertWorker: { intervalSeconds: config.monitoring.intervalSeconds } };
};

const emailAdmins = async (check: CheckResult, state: string) => {
  const admins = await db
    .select({ email: users.email })
    .from(users)
    .where(and(inArray(users.userType, ['admin', 'super_admin']), eq(users.accountStatus, 'active')));
  const link = webLink('/admin/monitoring');
  await Promise.all(
    admins.map((a) => emailService.sendTemplate({ to: a.email, template: 'service-alert', data: { check: check.label, state, detail: check.detail, link } })),
  );
  return admins.length;
};

/** One pass of the alert worker: open alerts for new faults, close alerts for recovered checks. */
export const evaluateAlerts = async () => {
  const checks = await runChecks();
  const firing = await listAlerts('firing', 200);
  const firingByKey = new Map(firing.map((a) => [a.checkKey, a]));
  let opened = 0;
  let resolved = 0;
  for (const check of checks) {
    const open = firingByKey.get(check.key);
    if (FAULTS.includes(check.state) && !open) {
      const [alert] = await db
        .insert(serviceAlerts)
        .values({ checkKey: check.key, detail: `${check.label}: ${check.detail}`.slice(0, 1000) })
        .onConflictDoNothing()
        .returning();
      if (alert) {
        opened++;
        const notified = await emailAdmins(check, check.state).catch(() => 0);
        await db.update(serviceAlerts).set({ notifiedCount: notified }).where(eq(serviceAlerts.alertId, alert.alertId));
        logger.warn(`Service alert opened: ${check.key} (${check.state}) ${check.detail}`);
      }
    } else if (!FAULTS.includes(check.state) && open) {
      const [closed] = await db
        .update(serviceAlerts)
        .set({ status: 'resolved', resolvedAt: new Date() })
        .where(and(eq(serviceAlerts.alertId, open.alertId), eq(serviceAlerts.status, 'firing')))
        .returning();
      if (closed) {
        resolved++;
        await emailAdmins(check, 'recovered').catch(() => 0);
        logger.info(`Service alert resolved: ${check.key}`);
      }
    }
  }
  // A worker that no longer exists (e.g. switched off) cannot recover; close its alert.
  const known = new Set(checks.map((c) => c.key));
  for (const alert of firing) {
    if (!known.has(alert.checkKey)) {
      await db.update(serviceAlerts).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(serviceAlerts.alertId, alert.alertId));
      resolved++;
    }
  }
  return { opened, resolved, checks: checks.length };
};


/** Started from index.ts. MONITOR_INTERVAL_SECONDS=0 turns the alert worker off. */
export const startMonitorWorker = (intervalSeconds: number) => {
  // PF21: runs as a background job.
  defineRecurring('service-monitor', intervalSeconds * 1000, async () => {
    const r = await evaluateAlerts();
    if (r.opened || r.resolved) logger.info('Monitoring run', r);
    return r;
  }, { firstDelayMs: 15_000 });
};
