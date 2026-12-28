import { Router, Request, Response, NextFunction } from 'express';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';
import { timingSafeEqual } from 'crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { recordExport } from '../services/data-collection.service';

// Section 12 (DP01, DP02): the data platform reads the minimized analytics events here, in order,
// with a cursor. Only the data platform's token is accepted; no user token works. The events
// themselves are written by database triggers (migration 0018).

const router = Router();

const tokenMatches = (given: string | undefined) => {
  const expected = config.analytics.exportToken;
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const requireDataPlatform = (req: Request, res: Response, next: NextFunction) => {
  if (!config.analytics.exportToken) {
    return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  }
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : undefined;
  if (!tokenMatches(token)) {
    logger.warn('Analytics export refused: bad token', { ip: req.ip });
    return res.status(401).json({ success: false, error: { code: 'UNAUTHORIZED', message: 'Not authorized' } });
  }
  return next();
};

const query = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
});

let lastPrune = 0;
const prune = async () => {
  if (Date.now() - lastPrune < 60 * 60_000) return;
  lastPrune = Date.now();
  const result = await db.execute(sql`DELETE FROM analytics_events WHERE occurred_at < now() - make_interval(days => ${config.analytics.outboxRetentionDays})`);
  const count = (result as unknown as { count?: number }).count ?? 0;
  if (count) logger.info(`Analytics outbox: ${count} expired events removed`);
};

router.get('/events', requireDataPlatform, async (req, res, next) => {
  try {
    const parsed = query.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid cursor or limit' } });
    const { after, limit } = parsed.data;
    const rows = (await db.execute(sql`
      SELECT seq::text AS seq, event_id, entity, entity_id, op, occurred_at, payload
      FROM analytics_events WHERE analytics_events.seq > ${after} ORDER BY analytics_events.seq LIMIT ${limit}`)) as unknown as {
      seq: string; event_id: string; entity: string; entity_id: string; op: string; occurred_at: Date | string; payload: unknown;
    }[];
    const [oldest] = (await db.execute(sql`SELECT coalesce(min(seq), 0)::text AS seq FROM analytics_events`)) as unknown as { seq: string }[];
    const nextCursor = rows.length ? Number(rows[rows.length - 1].seq) : after;
    // The admin "Data collection" page shows how far the platform got. Never fails the export.
    await recordExport(nextCursor, rows.length).catch((error) => logger.error('Analytics export progress not recorded', { error: error instanceof Error ? error.message : String(error) }));
    // Owner oversight: each batch that leaves the clinical database is in the audit trail (counts only).
    if (rows.length) {
      void recordAuditEvent({ action: 'GET /api/v1/analytics/events', ipAddress: req.ip, details: { actorRole: 'data_platform', app: 'system', requestId: (req as { requestId?: string }).requestId } })
        .then((id) => finishAuditEvent(id, 200, { changes: { events: { from: after, to: rows.length } } }))
        .catch(() => undefined);
    }
    void prune().catch((error) => logger.error('Analytics outbox prune failed', { error: error instanceof Error ? error.message : String(error) }));
    res.json({
      success: true,
      data: {
        events: rows.map((r) => ({
          seq: Number(r.seq),
          eventId: r.event_id,
          entity: r.entity,
          entityId: r.entity_id,
          op: r.op,
          occurredAt: new Date(r.occurred_at).toISOString(),
          payload: r.payload,
        })),
        nextCursor,
        // Lets the platform notice that events it has not read yet were already removed here.
        oldestAvailable: Number(oldest?.seq ?? 0),
        retentionDays: config.analytics.outboxRetentionDays,
      },
    });
  } catch (error) {
    next(error);
  }
});

export default router;
