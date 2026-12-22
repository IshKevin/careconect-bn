/**
 * Background workers call beat() after each run so monitoring (AD13) can tell a stopped worker
 * from a quiet one. Kept in memory: one API process, one set of workers.
 */
interface Heartbeat {
  intervalMs: number;
  lastRunAt: number | null;
  lastOk: boolean | null;
  lastError: string | null;
  registeredAt: number;
}

const workers = new Map<string, Heartbeat>();

export const registerWorker = (name: string, intervalMs: number) => {
  workers.set(name, { intervalMs, lastRunAt: null, lastOk: null, lastError: null, registeredAt: Date.now() });
};

export const beat = (name: string, ok: boolean, error?: string) => {
  const worker = workers.get(name);
  if (!worker) return;
  worker.lastRunAt = Date.now();
  worker.lastOk = ok;
  worker.lastError = ok ? null : (error ?? 'failed').slice(0, 200);
};

export const workerHeartbeats = () =>
  [...workers.entries()].map(([name, w]) => ({ name, ...w }));
