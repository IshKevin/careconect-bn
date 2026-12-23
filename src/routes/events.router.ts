import { Router, type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { pruneEvents, readEvents } from '../services/events.service';

// Section 16.2: consumers read domain events in order with a cursor (`after` = the last sequence
// they processed). Only a configured consumer's token works; no user token does. Contracts:
// isanomed-contracts/events.

const router = Router();

const consumerFor = (given: string | undefined) => {
  if (!given) return null;
  const a = Buffer.from(given);
  return config.events.consumers.find((c) => {
    const b = Buffer.from(c.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }) ?? null;
};

const requireConsumer = (req: Request, res: Response, next: NextFunction) => {
  if (!config.events.consumers.length) return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  const header = req.headers.authorization ?? '';
  const consumer = consumerFor(header.startsWith('Bearer ') ? header.slice(7) : undefined);
  if (!consumer) {
    logger.warn('Event read refused: bad token', { ip: req.ip });
    return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized' } });
  }
  res.locals.consumer = consumer.name;
  return next();
};

const query = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  types: z
    .string()
    .optional()
    .transform((v) => (v ? v.split(',').map((t) => t.trim()).filter(Boolean) : undefined))
    .refine((v) => !v || v.every((t) => /^[a-z]+(\.[a-z]+)+$/.test(t)), 'types must be event type names'),
});

router.get('/', requireConsumer, async (req, res, next) => {
  try {
    const parsed = query.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? 'Invalid query' } });
    const data = await readEvents(parsed.data as { after: number; limit: number; types?: string[] });
    logger.info('Events read', { consumer: res.locals.consumer, after: parsed.data.after, count: data.events.length });
    void pruneEvents().catch((error) => logger.error('Domain event prune failed', { error: error instanceof Error ? error.message : String(error) }));
    return res.json({ success: true, data });
  } catch (error) {
    return next(error);
  }
});

export default router;
