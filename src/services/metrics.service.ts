/**
 * Section 15 (IN07, IN08, IN09): Prometheus metrics, served at GET /metrics to a scraper holding
 * METRICS_TOKEN. Labels never carry ids, names or anything about a patient: routes are the matched
 * pattern (/patients/:patientUserId), not the URL.
 */
import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import client from 'prom-client';
import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { workerHeartbeats } from './worker-heartbeat';
import { failedJobCount } from './jobs.service';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'API request duration by matched route.',
  labelNames: ['method', 'route', 'status_class'] as const,
  buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
const httpTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'API requests by matched route.',
  labelNames: ['method', 'route', 'status_class'] as const,
  registers: [registry],
});

export type AiOutcome = 'ok' | 'error' | 'timeout' | 'invalid_output' | 'disabled' | 'degraded';
const aiTotal = new client.Counter({
  name: 'isanomed_ai_requests_total',
  help: 'Calls to the AI service by outcome. degraded: skipped because the circuit breaker is open.',
  labelNames: ['capability', 'outcome'] as const,
  registers: [registry],
});
const aiDuration = new client.Histogram({
  name: 'isanomed_ai_request_duration_seconds',
  help: 'Time for calls that reached the AI service.',
  labelNames: ['capability'] as const,
  buckets: [0.25, 0.5, 1, 2, 4, 8, 15, 30],
  registers: [registry],
});
const aiBreakerOpen = new client.Gauge({
  name: 'isanomed_ai_breaker_open',
  help: '1 while the AI circuit breaker is open (AI skipped, fixed-form fallback), else 0.',
  labelNames: ['capability'] as const,
  registers: [registry],
});

const securityEvents = new client.Counter({
  name: 'isanomed_security_events_total',
  help: 'Suspicious access patterns detected (IN09).',
  labelNames: ['kind', 'severity'] as const,
  registers: [registry],
});

// Read at scrape time.
const dbUp = new client.Gauge({ name: 'isanomed_db_up', help: '1 when the database answers, else 0.', registers: [registry] });
const queueDepth = new client.Gauge({
  name: 'isanomed_notification_queue_depth',
  help: 'Notification deliveries waiting or failed, by channel and status.',
  labelNames: ['channel', 'status'] as const,
  registers: [registry],
});
const workerAge = new client.Gauge({
  name: 'isanomed_worker_last_run_age_seconds',
  help: 'Seconds since each background worker last ran (-1: not run yet).',
  labelNames: ['worker'] as const,
  registers: [registry],
});
const workerInterval = new client.Gauge({
  name: 'isanomed_worker_interval_seconds',
  help: 'How often each background worker is meant to run.',
  labelNames: ['worker'] as const,
  registers: [registry],
});
const checkState = new client.Gauge({
  name: 'isanomed_monitor_check_state',
  help: 'Last monitoring check result: 0 ok, 1 degraded, 2 down, -1 not configured or off.',
  labelNames: ['check'] as const,
  registers: [registry],
});

// PF18 / PF21.
const filesByScan = new client.Gauge({
  name: 'isanomed_files_scan_status',
  help: 'Stored files (not deleted) by malware scan status. pending/error files cannot be downloaded yet.',
  labelNames: ['status'] as const,
  registers: [registry],
});
const jobsFailed = new client.Gauge({ name: 'isanomed_jobs_failed', help: 'Background jobs that failed for good and wait for an admin.', registers: [registry] });

export const recordAiCall = (capability: string, outcome: AiOutcome, seconds?: number) => {
  aiTotal.inc({ capability, outcome });
  if (seconds !== undefined) aiDuration.observe({ capability }, seconds);
};
export const setAiBreaker = (capability: string, open: boolean) => aiBreakerOpen.set({ capability }, open ? 1 : 0);
export const recordSecurityEvent = (kind: string, severity: string) => securityEvents.inc({ kind, severity });

const STATE_VALUE: Record<string, number> = { ok: 0, degraded: 1, down: 2, not_configured: -1, off: -1 };
export const recordCheckStates = (checks: { name: string; state: string }[]) => {
  for (const c of checks) checkState.set({ check: c.name }, STATE_VALUE[c.state] ?? 2);
};

const statusClass = (status: number) => `${Math.floor(status / 100)}xx`;

/** Times every request. Unmatched paths share one label so random URLs cannot grow the series. */
export const httpMetrics = (req: Request, res: Response, next: NextFunction) => {
  const end = httpDuration.startTimer();
  res.on('finish', () => {
    const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
    const labels = { method: req.method, route, status_class: statusClass(res.statusCode) };
    end(labels);
    httpTotal.inc(labels);
  });
  next();
};

const collectLive = async () => {
  try {
    await db.execute(sql`SELECT 1`);
    dbUp.set(1);
    const rows = (await db.execute(sql`
      SELECT channel, status, count(*)::int AS n FROM notification_deliveries
      WHERE status IN ('queued', 'sending', 'failed') GROUP BY channel, status`)) as unknown as { channel: string; status: string; n: number }[];
    queueDepth.reset();
    for (const ch of ['email', 'sms', 'push']) for (const st of ['queued', 'sending', 'failed']) queueDepth.set({ channel: ch, status: st }, 0);
    for (const r of rows) queueDepth.set({ channel: r.channel, status: r.status }, r.n);
    const files = (await db.execute(sql`
      SELECT scan_status AS status, count(*)::int AS n FROM stored_files WHERE deleted_at IS NULL GROUP BY scan_status`)) as unknown as { status: string; n: number }[];
    for (const st of ['pending', 'clean', 'infected', 'error', 'not_scanned']) filesByScan.set({ status: st }, 0);
    for (const r of files) filesByScan.set({ status: r.status }, r.n);
  } catch (error) {
    dbUp.set(0);
    logger.warn(`Metrics: database check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  jobsFailed.set(await failedJobCount().catch(() => 0));
  const now = Date.now();
  for (const w of workerHeartbeats()) {
    workerAge.set({ worker: w.name }, w.lastRunAt ? Math.round((now - w.lastRunAt) / 1000) : -1);
    workerInterval.set({ worker: w.name }, Math.round(w.intervalMs / 1000));
  }
};

const tokenMatches = (header: string | undefined) => {
  const expected = config.metrics.token;
  if (!expected || !header?.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
};

/** GET /metrics. 404 when METRICS_TOKEN is not set, 401 without the token. */
export const metricsEndpoint = async (req: Request, res: Response) => {
  if (!config.metrics.token) return res.status(404).end();
  if (!tokenMatches(req.headers.authorization)) return res.status(401).end();
  await collectLive();
  res.setHeader('Content-Type', registry.contentType);
  return res.send(await registry.metrics());
};
