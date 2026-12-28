import { Queue, Worker, type Job, type JobType } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { beat, registerWorker } from './worker-heartbeat';
import { finishAuditEvent, recordAuditEvent } from './audit.service';
import { NotFoundError, ValidationError } from '../utils/errors';

/**
 * PF21: background jobs. With REDIS_URL set they run on BullMQ: one queue, retries with back-off,
 * one run per schedule even with several API instances, and failed jobs kept for an admin to see
 * and retry. Without Redis (development only; production refuses to start without it) the same
 * jobs run on in-process timers, with failures kept in memory.
 *
 * Every job must be safe to run twice: a retry, or a run after a crash, repeats it.
 */

type Handler = (data: Record<string, unknown>) => Promise<unknown>;
interface JobDefinition {
  handler: Handler;
  attempts: number;
  backoffMs: number;
  /** Recurring jobs report to the worker heartbeat (AD13 monitoring). */
  heartbeat?: string;
}
interface Recurring {
  name: string;
  everyMs: number;
  firstDelayMs: number;
}

const QUEUE = 'jobs';
const definitions = new Map<string, JobDefinition>();
const recurringJobs = new Map<string, Recurring>();
let started = false;
let connection: IORedis | null = null;
let queue: Queue | null = null;
let worker: Worker | null = null;
const timers: NodeJS.Timeout[] = [];

export const usingRedis = () => Boolean(config.jobs.redisUrl);

/** Registers what a named job does. Call at module load, before startJobs(). */
export const defineJob = (name: string, handler: Handler, opts: { attempts?: number; backoffMs?: number } = {}) => {
  definitions.set(name, { handler, attempts: opts.attempts ?? 5, backoffMs: opts.backoffMs ?? 15_000 });
};

/** A job that runs every `everyMs`. A failed run is not retried: the next run comes soon enough. */
export const defineRecurring = (name: string, everyMs: number, run: () => Promise<unknown>, opts: { firstDelayMs?: number } = {}) => {
  if (everyMs <= 0) return;
  registerWorker(name, everyMs);
  definitions.set(name, {
    attempts: 1,
    backoffMs: 0,
    heartbeat: name,
    handler: () => run(),
  });
  recurringJobs.set(name, { name, everyMs, firstDelayMs: opts.firstDelayMs ?? Math.min(everyMs, 30_000) });
  if (started) void scheduleRecurring(recurringJobs.get(name)!);
};

// Owner oversight: a failed job is written to the audit trail (job name only; the error text can quote
// data, so it stays in the logs). At most one row per job per JOB_FAILURE_AUDIT_GAP_MS.
const JOB_FAILURE_AUDIT_GAP_MS = 10 * 60_000;
const lastJobFailureAudit = new Map<string, number>();
const auditJobFailure = (name: string) => {
  const now = Date.now();
  if (now - (lastJobFailureAudit.get(name) ?? 0) < JOB_FAILURE_AUDIT_GAP_MS) return;
  lastJobFailureAudit.set(name, now);
  setImmediate(() => {
    recordAuditEvent({ action: 'job.failed', details: { actorRole: 'system', app: 'system', job: name.slice(0, 60) } })
      .then((id) => finishAuditEvent(id, 500))
      .catch(() => undefined);
  });
};

const runDefinition = async (name: string, data: Record<string, unknown>) => {
  const def = definitions.get(name);
  if (!def) throw new Error(`No job named ${name}`);
  try {
    const result = await def.handler(data);
    if (def.heartbeat) beat(def.heartbeat, true);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (def.heartbeat) beat(def.heartbeat, false, message);
    auditJobFailure(name);
    throw error;
  }
};

// ---------------------------------------------------------------- in-process fallback (development)

interface LocalFailure { id: string; name: string; data: Record<string, unknown>; error: string; attempts: number; failedAt: string }
const localFailures = new Map<string, LocalFailure>();
let localCounter = 0;

const runLocal = (name: string, data: Record<string, unknown>, id: string, attempt = 1) => {
  const def = definitions.get(name);
  runDefinition(name, data).then(
    () => localFailures.delete(id),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (def && attempt < def.attempts) {
        setTimeout(() => runLocal(name, data, id, attempt + 1), def.backoffMs * 2 ** (attempt - 1)).unref();
        return;
      }
      localFailures.set(id, { id, name, data, error: message.slice(0, 500), attempts: attempt, failedAt: new Date().toISOString() });
      logger.error(`Job ${name} failed`, { jobId: id, error: message });
    },
  );
};

// ---------------------------------------------------------------- BullMQ

const scheduleRecurring = async (r: Recurring) => {
  if (queue) {
    await queue.upsertJobScheduler(r.name, { every: r.everyMs }, { name: r.name, data: {}, opts: { attempts: 1, removeOnComplete: 50, removeOnFail: 50 } });
    return;
  }
  const tick = () => {
    runDefinition(r.name, {}).catch((error: unknown) => logger.error(`Job ${r.name} failed`, { error: error instanceof Error ? error.message : String(error) }));
  };
  timers.push(setInterval(tick, r.everyMs));
  timers.push(setTimeout(tick, r.firstDelayMs));
  timers.forEach((t) => t.unref());
};

/** Starts the worker and the schedules. Call once, after the server is listening. */
export const startJobs = async () => {
  if (started) return;
  started = true;
  if (usingRedis()) {
    connection = new IORedis(config.jobs.redisUrl!, { maxRetriesPerRequest: null });
    connection.on('error', (error) => logger.error('Redis connection error', { error: error.message }));
    queue = new Queue(QUEUE, { connection, prefix: config.jobs.prefix });
    worker = new Worker(QUEUE, async (job: Job) => runDefinition(job.name, (job.data ?? {}) as Record<string, unknown>), {
      connection,
      prefix: config.jobs.prefix,
      concurrency: 4,
      // A malware scan of a large file can take a while; the lock must outlast it.
      lockDuration: 120_000,
    });
    worker.on('failed', (job, error) => {
      if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) logger.error(`Job ${job.name} failed for good`, { jobId: job.id, error: error.message });
    });
    // Schedules from an earlier version that are no longer defined are removed.
    for (const s of await queue.getJobSchedulers()) {
      if (s.key && !recurringJobs.has(s.key) && s.name && !recurringJobs.has(s.name)) await queue.removeJobScheduler(s.key);
    }
    logger.info(`Background jobs: BullMQ on Redis (${recurringJobs.size} schedules)`);
  } else {
    logger.info(`Background jobs: in-process timers (${recurringJobs.size} schedules). Set REDIS_URL for retries and the failed-job view`);
  }
  for (const r of recurringJobs.values()) await scheduleRecurring(r);
};

export const stopJobs = async () => {
  timers.forEach((t) => clearTimeout(t));
  await worker?.close().catch(() => undefined);
  await queue?.close().catch(() => undefined);
  connection?.disconnect();
  worker = null;
  queue = null;
  connection = null;
  started = false;
};

/**
 * Queues a one-off job. `jobId` makes it idempotent: the same id is not queued twice while the
 * first is waiting, running or kept.
 */
export const enqueue = async (name: string, data: Record<string, unknown>, opts: { jobId?: string; delayMs?: number } = {}) => {
  const def = definitions.get(name);
  if (!def) throw new Error(`No job named ${name}`);
  if (queue) {
    await queue.add(name, data, {
      jobId: opts.jobId,
      delay: opts.delayMs,
      attempts: def.attempts,
      backoff: { type: 'exponential', delay: def.backoffMs },
      removeOnComplete: 200,
      removeOnFail: false,
    });
    return;
  }
  const id = opts.jobId ?? `local-${++localCounter}`;
  setTimeout(() => runLocal(name, data, id), opts.delayMs ?? 0).unref();
};

// ---------------------------------------------------------------- admin view (PF21)

const STATES: JobType[] = ['waiting', 'active', 'delayed', 'failed', 'completed'];

export const jobOverview = async () => {
  const schedules = [...recurringJobs.values()].map((r) => ({ name: r.name, everySeconds: Math.round(r.everyMs / 1000) }));
  if (!queue) {
    return { backend: 'in-process', counts: { failed: localFailures.size }, schedules };
  }
  const counts = await queue.getJobCounts(...STATES);
  return { backend: 'redis', counts, schedules };
};

const present = (job: Job) => ({
  id: job.id,
  name: job.name,
  attemptsMade: job.attemptsMade,
  attempts: job.opts.attempts ?? 1,
  failedReason: job.failedReason ? job.failedReason.slice(0, 500) : null,
  createdAt: new Date(job.timestamp).toISOString(),
  finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
  // Job data holds ids only (never health details); shown so an admin can tell jobs apart.
  data: job.data,
});

export const listJobs = async (state: 'failed' | 'waiting' | 'active' | 'delayed' | 'completed', limit = 50) => {
  if (!STATES.includes(state)) throw new ValidationError('Unknown job state');
  if (!queue) {
    return state === 'failed'
      ? [...localFailures.values()].slice(-limit).reverse().map((f) => ({ id: f.id, name: f.name, attemptsMade: f.attempts, attempts: f.attempts, failedReason: f.error, createdAt: f.failedAt, finishedAt: f.failedAt, data: f.data }))
      : [];
  }
  const jobs = await queue.getJobs([state], 0, Math.min(Math.max(limit, 1), 200) - 1, false);
  return jobs.filter(Boolean).map(present);
};

/** Runs a failed job again. Safe because every job may run twice. */
export const retryJob = async (id: string) => {
  if (!queue) {
    const failure = localFailures.get(id);
    if (!failure) throw new NotFoundError('Failed job');
    localFailures.delete(id);
    runLocal(failure.name, failure.data, id);
    return { id, name: failure.name, retried: true };
  }
  const job = await queue.getJob(id);
  if (!job) throw new NotFoundError('Job');
  if (!(await job.isFailed())) throw new ValidationError('Only a failed job can be retried');
  await job.retry('failed');
  return { id, name: job.name, retried: true };
};

/** For the service checks and /metrics: is Redis answering? */
export const checkJobBackend = async (): Promise<{ ok: boolean; detail?: string }> => {
  if (!connection) return { ok: true, detail: usingRedis() ? 'not started' : 'in-process' };
  try {
    return (await connection.ping()) === 'PONG' ? { ok: true } : { ok: false, detail: 'no PONG' };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * One-off jobs (scans) that failed for good. Scheduled jobs are left out: their next run tries again,
 * and the worker heartbeat (monitoring, IsanoMedWorkerStalled) already reports them.
 */
export const failedJobCount = async (): Promise<number> => {
  if (!queue) return [...localFailures.values()].filter((f) => !recurringJobs.has(f.name)).length;
  const failed = await queue.getFailed(0, 999);
  return failed.filter((job) => job && !recurringJobs.has(job.name)).length;
};
