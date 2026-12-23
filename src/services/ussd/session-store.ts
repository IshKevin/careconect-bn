import IORedis from 'ioredis';
import { config } from '../../config/env';
import { logger } from '../../config/logger';

// USSD sessions live a few minutes on the server: in Redis when REDIS_URL is set (several API
// processes share them), otherwise in this process's memory (development, a single process).

export interface UssdKeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Sets the key only if it is absent; true when it was set (used for rate limits). */
  setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<void>;
}

export const createMemoryStore = (now: () => number = () => Date.now()): UssdKeyValueStore => {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return null;
    }
    return entry;
  };
  const sweep = () => {
    if (entries.size < 5000) return;
    for (const key of [...entries.keys()]) live(key);
  };
  return {
    async get(key) {
      return live(key)?.value ?? null;
    },
    async set(key, value, ttlSeconds) {
      sweep();
      entries.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
    async setIfAbsent(key, value, ttlSeconds) {
      if (live(key)) return false;
      entries.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
      return true;
    },
    async del(key) {
      entries.delete(key);
    },
  };
};

const createRedisStore = (url: string): UssdKeyValueStore => {
  const redis = new IORedis(url, { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on('error', (error) => logger.error('USSD session store (Redis) error', { error: error.message }));
  return {
    async get(key) {
      return redis.get(key);
    },
    async set(key, value, ttlSeconds) {
      await redis.set(key, value, 'EX', ttlSeconds);
    },
    async setIfAbsent(key, value, ttlSeconds) {
      return (await redis.set(key, value, 'EX', ttlSeconds, 'NX')) === 'OK';
    },
    async del(key) {
      await redis.del(key);
    },
  };
};

let shared: UssdKeyValueStore | null = null;
export const ussdStore = (): UssdKeyValueStore => {
  shared ??= config.jobs.redisUrl ? createRedisStore(config.jobs.redisUrl) : createMemoryStore();
  return shared;
};
