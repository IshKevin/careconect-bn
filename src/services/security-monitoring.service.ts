/**
 * Section 15 (IN09): looks for suspicious access and sign-in patterns in the audit log, records each
 * as a security event, and escalates new ones to every active admin (in-app, email, push) and to
 * metrics. A pattern that continues within REPEAT_WINDOW is counted on the same event, not re-alerted.
 *
 * DRAFT thresholds: to be agreed with the security owner. They are deliberately in one place.
 */
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { securityEvents, users } from '../db/schemas';
import { recordSecurityEvent } from './metrics.service';
import { notify } from './notify.service';
import { beat, registerWorker } from './worker-heartbeat';
import { ConflictError, NotFoundError } from '../utils/errors';

export const THRESHOLDS = {
  /** Failed sign-ins from one IP in WINDOW, across at least GUESS_ACCOUNTS different accounts. */
  guessFailures: 10,
  guessAccounts: 3,
  /** Accounts locked at the same time (each lock follows repeated wrong passwords). */
  lockedAccounts: 3,
  /** Refused requests (403) by one signed-in user in WINDOW. */
  deniedRequests: 10,
  /** Different patients' records opened by one staff user in BULK_WINDOW. */
  bulkPatients: 50,
};
const WINDOW = '15 minutes';
const BULK_WINDOW = '60 minutes';
const REPEAT_WINDOW_MS = 60 * 60_000;

type Severity = 'medium' | 'high';
interface Finding {
  kind: string;
  severity: Severity;
  subjectKey: string;
  userId?: string | null;
  ipAddress?: string | null;
  detail: string;
}

const rows = async <T>(query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as T[];

export const detect = async (): Promise<Finding[]> => {
  const findings: Finding[] = [];

  const guessing = await rows<{ ip: string; failures: number; accounts: number }>(sql`
    SELECT ip_address AS ip, count(*)::int AS failures,
           count(DISTINCT coalesce(user_id::text, details->>'attemptedEmailKey', details->>'attemptedEmail'))::int AS accounts
    FROM audit_logs
    WHERE action = 'POST /api/v1/auth/login' AND details->>'outcome' = 'failed'
      AND timestamp > now() - ${WINDOW}::interval AND ip_address IS NOT NULL
    GROUP BY ip_address
    HAVING count(*) >= ${THRESHOLDS.guessFailures}
       AND count(DISTINCT coalesce(user_id::text, details->>'attemptedEmailKey', details->>'attemptedEmail')) >= ${THRESHOLDS.guessAccounts}`);
  for (const g of guessing) {
    findings.push({
      kind: 'password_guessing',
      severity: 'high',
      subjectKey: `ip:${g.ip}`,
      ipAddress: g.ip,
      detail: `${g.failures} failed sign-ins for ${g.accounts} accounts from one address in 15 minutes`,
    });
  }

  const [locked] = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM users WHERE account_locked_until > now()`);
  if (locked && locked.n >= THRESHOLDS.lockedAccounts) {
    findings.push({ kind: 'many_lockouts', severity: 'medium', subjectKey: 'all', detail: `${locked.n} accounts are locked after repeated wrong passwords` });
  }

  const denied = await rows<{ user_id: string; n: number }>(sql`
    SELECT user_id, count(*)::int AS n FROM audit_logs
    WHERE user_id IS NOT NULL AND (details->>'statusCode')::int = 403 AND timestamp > now() - ${WINDOW}::interval
    GROUP BY user_id HAVING count(*) >= ${THRESHOLDS.deniedRequests}`);
  for (const d of denied) {
    findings.push({
      kind: 'repeated_access_denied',
      severity: 'high',
      subjectKey: `user:${d.user_id}`,
      userId: d.user_id,
      detail: `One account was refused ${d.n} times in 15 minutes`,
    });
  }

  const bulk = await rows<{ user_id: string; n: number }>(sql`
    SELECT a.user_id, count(DISTINCT a.details->>'subjectUserId')::int AS n
    FROM audit_logs a JOIN users u ON u.user_id = a.user_id
    WHERE u.user_type::text NOT IN ('patient', 'sponsor') AND a.details->>'subjectUserId' IS NOT NULL
      AND a.details->>'outcome' = 'success' AND a.timestamp > now() - ${BULK_WINDOW}::interval
    GROUP BY a.user_id HAVING count(DISTINCT a.details->>'subjectUserId') >= ${THRESHOLDS.bulkPatients}`);
  for (const b of bulk) {
    findings.push({
      kind: 'bulk_record_access',
      severity: 'medium',
      subjectKey: `user:${b.user_id}`,
      userId: b.user_id,
      detail: `One staff account opened ${b.n} patients' records in an hour`,
    });
  }
  return findings;
};

const escalate = async (eventId: string, finding: Finding) => {
  const admins = await db
    .select({ userId: users.userId })
    .from(users)
    .where(and(inArray(users.userType, ['admin', 'super_admin']), eq(users.accountStatus, 'active')));
  const link = `${config.frontendUrl}/admin/security`;
  await Promise.all(
    admins.map((a) =>
      notify({
        userId: a.userId,
        template: 'security-alert',
        data: { detail: finding.detail, check: 'Security monitoring', state: finding.severity, link },
        link: '/admin/security',
        dedupeKey: `security:${eventId}:${a.userId}`,
      }),
    ),
  );
  return admins.length;
};

/** Records findings: a new pattern opens an event and alerts admins; a continuing one is counted. */
export const recordFindings = async (findings: Finding[]) => {
  let opened = 0;
  for (const f of findings) {
    const [existing] = await db
      .select()
      .from(securityEvents)
      .where(and(eq(securityEvents.kind, f.kind), eq(securityEvents.subjectKey, f.subjectKey), gt(securityEvents.lastSeenAt, new Date(Date.now() - REPEAT_WINDOW_MS))))
      .orderBy(desc(securityEvents.lastSeenAt))
      .limit(1);
    if (existing) {
      await db
        .update(securityEvents)
        .set({ observations: sql`${securityEvents.observations} + 1`, lastSeenAt: new Date(), detail: f.detail })
        .where(eq(securityEvents.eventId, existing.eventId));
      continue;
    }
    const [created] = await db
      .insert(securityEvents)
      .values({ kind: f.kind, severity: f.severity, subjectKey: f.subjectKey, userId: f.userId ?? null, ipAddress: f.ipAddress ?? null, detail: f.detail })
      .returning();
    opened++;
    recordSecurityEvent(f.kind, f.severity);
    logger.warn(`Security event ${created.eventId}: ${f.kind} (${f.severity}) ${f.detail}`);
    const notified = await escalate(created.eventId, f).catch((error) => {
      logger.error(`Security event ${created.eventId} could not be escalated: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    });
    await db.update(securityEvents).set({ notifiedCount: notified }).where(eq(securityEvents.eventId, created.eventId));
  }
  return opened;
};

export const runSecurityChecks = async () => recordFindings(await detect());

export const listSecurityEvents = async (status?: 'open' | 'acknowledged', limit = 100) => {
  const rowsOut = await db
    .select()
    .from(securityEvents)
    .where(status ? eq(securityEvents.status, status) : undefined)
    .orderBy(desc(securityEvents.firstSeenAt))
    .limit(Math.min(Math.max(limit, 1), 500));
  return { events: rowsOut, thresholds: THRESHOLDS };
};

export const acknowledgeSecurityEvent = async (adminUserId: string, eventId: string, note: string) => {
  const [row] = await db
    .update(securityEvents)
    .set({ status: 'acknowledged', acknowledgedBy: adminUserId, acknowledgedAt: new Date(), note })
    .where(and(eq(securityEvents.eventId, eventId), eq(securityEvents.status, 'open')))
    .returning();
  if (row) return row;
  const [exists] = await db.select({ status: securityEvents.status }).from(securityEvents).where(eq(securityEvents.eventId, eventId)).limit(1);
  if (!exists) throw new NotFoundError('Security event');
  throw new ConflictError('This security event is already acknowledged');
};

let timer: NodeJS.Timeout | null = null;

/** Started from index.ts. SECURITY_MONITOR_INTERVAL_SECONDS=0 turns it off. */
export const startSecurityMonitor = (intervalSeconds: number) => {
  if (timer || intervalSeconds <= 0) return;
  registerWorker('security-monitor', intervalSeconds * 1000);
  const tick = async () => {
    try {
      await runSecurityChecks();
      beat('security-monitor', true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      beat('security-monitor', false, message);
      logger.error(`Security monitor failed: ${message}`);
    }
  };
  timer = setInterval(() => void tick(), intervalSeconds * 1000);
  timer.unref();
};
