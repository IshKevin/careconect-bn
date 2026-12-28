import { and, desc, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { db } from '../config/database';
import { auditLogs } from '../db/schemas/audit-logs';
import { withContextApp } from '../utils/request-context';

export interface AuditLogQuery {
  page?: unknown;
  limit?: unknown;
  startDate?: unknown;
  endDate?: unknown;
  /** AD09 filters. */
  actorId?: unknown;
  subjectId?: unknown;
  action?: unknown;
  outcome?: unknown;
  actorRole?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrUndefined = (value: unknown) => (typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined);

const positiveInteger = (value: unknown, fallback: number): number => {
  const parsed = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const dateOnly = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? undefined : date;
};

// PF17: every event names the actor (userId, actorRole), the action, the target, the time and the outcome.
export interface AuditEventInput {
  userId?: string;
  action: string;
  ipAddress?: string;
  details?: {
    actorRole?: string;
    target?: Record<string, string>;
    requestId?: string;
    [key: string]: unknown;
  };
}

export const recordAuditEvent = async (input: AuditEventInput) => {
  const [record] = await db
    .insert(auditLogs)
    .values({
      userId: input.userId,
      action: input.action,
      ipAddress: input.ipAddress,
      details: withContextApp({ ...input.details, outcome: 'in_progress' }),
    })
    .returning({ logId: auditLogs.logId });

  if (!record) throw new Error('Audit event could not be recorded');
  return record.logId;
};

/**
 * Owner oversight: a request refused by a role check (403 before the route's own audit runs).
 * One finished row; never throws, never delays the response.
 */
export const recordRefusal = (input: { userId?: string; actorRole?: string; action: string; ipAddress?: string; requestId?: string; app?: string; facilityId?: string }) => {
  db.insert(auditLogs)
    .values({
      userId: input.userId,
      action: input.action.slice(0, 255),
      ipAddress: input.ipAddress,
      details: {
        actorRole: input.actorRole,
        requestId: input.requestId,
        ...(input.app ? { app: input.app } : {}),
        ...(input.facilityId ? { facilityId: input.facilityId } : {}),
        refusal: 'Your role does not allow this',
        outcome: 'denied',
        statusCode: 403,
      },
    })
    .then(
      () => undefined,
      () => undefined,
    );
};

export const finishAuditEvent = async (logId: string, statusCode: number, extra?: Record<string, unknown>) => {
  await db
    .update(auditLogs)
    // Merged into what was recorded at the start, so the actor and target are kept.
    .set({
      details: sql`${auditLogs.details} || ${JSON.stringify({
        ...extra,
        outcome: statusCode < 400 ? 'success' : 'failed',
        statusCode,
      })}::jsonb`,
    })
    .where(eq(auditLogs.logId, logId));
};

export const listAuditEvents = async (query: AuditLogQuery) => {
  const page = positiveInteger(query.page, 1);
  const limit = Math.min(positiveInteger(query.limit, 10), 100);
  const startDate = dateOnly(query.startDate);
  const endDate = dateOnly(query.endDate);
  const conditions: SQL[] = [];

  if (startDate) conditions.push(gte(auditLogs.timestamp, startDate));
  if (endDate) {
    const endExclusive = new Date(endDate);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
    conditions.push(lt(auditLogs.timestamp, endExclusive));
  }

  const actorId = uuidOrUndefined(query.actorId);
  if (actorId) conditions.push(eq(auditLogs.userId, actorId));
  const subjectId = uuidOrUndefined(query.subjectId);
  if (subjectId) {
    // The person the action was about: recorded as subjectUserId, or any id in the target.
    conditions.push(
      sql`(${auditLogs.details}->>'subjectUserId' = ${subjectId} OR EXISTS (SELECT 1 FROM jsonb_each_text(coalesce(${auditLogs.details}->'target', '{}'::jsonb)) t WHERE lower(t.value) = ${subjectId}))`,
    );
  }
  if (typeof query.action === 'string' && query.action.trim()) {
    const term = query.action.trim().slice(0, 100).replace(/[\\%_]/g, (c) => `\\${c}`);
    conditions.push(sql`${auditLogs.action} ILIKE ${`%${term}%`}`);
  }
  if (query.outcome === 'success' || query.outcome === 'failed' || query.outcome === 'in_progress') {
    conditions.push(sql`${auditLogs.details}->>'outcome' = ${query.outcome}`);
  }
  if (typeof query.actorRole === 'string' && /^[a-z_]{2,30}$/.test(query.actorRole)) {
    conditions.push(sql`${auditLogs.details}->>'actorRole' = ${query.actorRole}`);
  }

  const where = conditions.length ? and(...conditions) : undefined;
  const [rows, countRows] = await Promise.all([
    db
      .select()
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.timestamp))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ count: sql<number>`count(*)` }).from(auditLogs).where(where),
  ]);

  return {
    logs: rows.map((row) => ({
      id: row.logId,
      action: row.action,
      timestamp: row.timestamp.toISOString(),
      userId: row.userId ?? undefined,
      details: row.details,
      ipAddress: row.ipAddress,
    })),
    pagination: { page, limit, count: Number(countRows[0].count) },
  };
};
