/**
 * Owner oversight (28 Dec 2026): "nothing is done on the project without the system owner knowing".
 * The system owner is the platform admin (admin, super_admin). They watch from the data portal;
 * these reads change nothing. Built on audit_logs, which every audited route, the permission engine,
 * sign-in, role refusals and failed background jobs write to.
 *
 * Why the backend and not the data platform: the warehouse is pseudonymised by design (no names, no
 * record numbers, minimised events), while the owner asked to see who did what ("Dr Aline Uwase signed
 * a consultation for patient MRN-…"). The audit trail and the names live here, so the feed is served
 * here and the data portal reads it with the same IsanoMed sign-in it already uses.
 *
 * Health content never leaves: entries are built from an allowlist (feed-entry.ts).
 */
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { logger } from '../../config/logger';
import { notify } from '../notify.service';
import { defineRecurring } from '../jobs.service';
import { CATEGORY_RULES, OVERSIGHT_CATEGORIES, type OversightApp, type OversightCategory, type OversightOutcome } from './classify';
import { CSV_COLUMNS, toCsvRow, toFeedEntry, type OversightFeedEntry, type OversightRawRow } from './feed-entry';

type Row = Record<string, unknown>;
const rows = async <T = Row>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

// ------------------------------------------------------------------ SQL building blocks

/** The category of an audit row, the same first-match rules as classify.ts. */
export const CATEGORY_SQL: SQL = sql.join(
  [sql.raw('(CASE'), ...CATEGORY_RULES.map((r) => sql`WHEN a.action ~ ${r.pattern} THEN ${r.category}`), sql.raw(`ELSE 'other' END)`)],
  sql` `,
);

export const APP_SQL = sql`coalesce(a.details->>'app', CASE
  WHEN a.details->>'channel' = 'ussd' OR a.action LIKE '%/ussd%' THEN 'ussd'
  WHEN a.action LIKE 'job.%' OR a.action LIKE '%/webhook%' OR a.action LIKE '%/analytics/events%' THEN 'system'
  ELSE 'unknown' END)`;

const STATUS_SQL = sql`(CASE WHEN a.details->>'statusCode' ~ '^[0-9]+$' THEN (a.details->>'statusCode')::int ELSE 0 END)`;

export const OUTCOME_SQL = sql`(CASE
  WHEN a.details->>'outcome' = 'denied' OR ${STATUS_SQL} = 403 THEN 'denied'
  WHEN a.details->>'outcome' = 'failed' OR ${STATUS_SQL} >= 400 THEN 'failed'
  WHEN a.details->>'outcome' = 'in_progress' THEN 'in_progress'
  ELSE 'success' END)`;

/** The facility named by the request, or else the actor's first active membership. */
export const FACILITY_SQL = sql`coalesce(a.details->>'facilityId', a.details->'target'->>'facilityId',
  (SELECT fm.facility_id::text FROM facility_memberships fm WHERE fm.user_id = a.user_id AND fm.status::text = 'active' ORDER BY fm.created_at LIMIT 1))`;

/** Day boundaries are Kigali days (UTC+2, no daylight saving). */
const KIGALI_TODAY = sql`(date_trunc('day', now() AT TIME ZONE 'Africa/Kigali') AT TIME ZONE 'Africa/Kigali')`;
const kigaliDay = (day: string) => sql`(${day}::date::timestamp AT TIME ZONE 'Africa/Kigali')`;

// ------------------------------------------------------------------ the feed

export interface FeedFilters {
  app?: OversightApp;
  actorId?: string;
  category?: OversightCategory;
  facilityId?: string;
  outcome?: OversightOutcome;
  role?: string;
  from?: string;
  to?: string;
  /** Newer than this entry (for live refresh): entries after it, newest first. */
  since?: string;
  cursor?: string;
  limit?: number;
}

export const encodeCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`, 'utf8').toString('base64url');
export const decodeCursor = (cursor: string): { at: string; id: string } | null => {
  try {
    const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    if (!at || !id || Number.isNaN(new Date(at).getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) return null;
    return { at, id };
  } catch {
    return null;
  }
};

const conditions = (f: FeedFilters): SQL[] => {
  const where: SQL[] = [];
  if (f.app) where.push(sql`${APP_SQL} = ${f.app}`);
  if (f.actorId) where.push(sql`a.user_id = ${f.actorId}::uuid`);
  if (f.category) where.push(sql`${CATEGORY_SQL} = ${f.category}`);
  if (f.facilityId) where.push(sql`${FACILITY_SQL} = ${f.facilityId}`);
  if (f.outcome) where.push(sql`${OUTCOME_SQL} = ${f.outcome}`);
  if (f.role) where.push(sql`coalesce(u.user_type::text, a.details->>'actorRole', 'system') = ${f.role}`);
  if (f.from) where.push(sql`a.timestamp >= ${kigaliDay(f.from)}`);
  if (f.to) where.push(sql`a.timestamp < ${kigaliDay(f.to)} + interval '1 day'`);
  return where;
};

const SELECT_ROWS = sql`SELECT a.log_id, a.timestamp, a.action, a.details, a.ip_address, a.user_id,
    u.user_type::text AS actor_type, p.first_name, p.last_name, ap.medical_record_number AS actor_mrn,
    sp.medical_record_number AS subject_mrn, fac.fid AS facility_id, f.name AS facility_name
  FROM audit_logs a
  LEFT JOIN users u ON u.user_id = a.user_id
  LEFT JOIN user_profiles p ON p.user_id = a.user_id
  LEFT JOIN patients ap ON ap.user_id = a.user_id
  LEFT JOIN patients sp ON sp.user_id::text = a.details->>'subjectUserId'
  CROSS JOIN LATERAL (SELECT ${FACILITY_SQL} AS fid) fac
  LEFT JOIN facilities f ON f.facility_id::text = fac.fid`;

const toRaw = (r: Row): OversightRawRow => ({
  logId: String(r.log_id),
  at: r.timestamp as string,
  action: String(r.action),
  details: (r.details ?? {}) as Record<string, unknown>,
  ipAddress: (r.ip_address as string | null) ?? null,
  actorUserId: (r.user_id as string | null) ?? null,
  actorType: (r.actor_type as string | null) ?? null,
  actorFirstName: (r.first_name as string | null) ?? null,
  actorLastName: (r.last_name as string | null) ?? null,
  actorMrn: (r.actor_mrn as string | null) ?? null,
  subjectMrn: (r.subject_mrn as string | null) ?? null,
  facilityId: (r.facility_id as string | null) ?? null,
  facilityName: (r.facility_name as string | null) ?? null,
});

export const listFeed = async (f: FeedFilters): Promise<{ entries: OversightFeedEntry[]; nextCursor: string | null; latestAt: string | null }> => {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const where = conditions(f);
  const cursor = f.cursor ? decodeCursor(f.cursor) : null;
  if (cursor) where.push(sql`(a.timestamp, a.log_id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
  const since = f.since ? decodeCursor(f.since) : null;
  if (since) where.push(sql`(a.timestamp, a.log_id) > (${since.at}::timestamptz, ${since.id}::uuid)`);
  const found = await rows(sql`${SELECT_ROWS}
    ${where.length ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
    ORDER BY a.timestamp DESC, a.log_id DESC LIMIT ${limit + 1}`);
  const page = found.slice(0, limit).map((r) => toFeedEntry(toRaw(r)));
  const last = page[page.length - 1];
  return {
    entries: page,
    nextCursor: found.length > limit && last ? encodeCursor(last.at, last.id) : null,
    latestAt: page[0]?.at ?? null,
  };
};

export const feedEntry = async (logId: string): Promise<OversightFeedEntry | null> => {
  const [r] = await rows(sql`${SELECT_ROWS} WHERE a.log_id = ${logId}::uuid LIMIT 1`);
  return r ? toFeedEntry(toRaw(r)) : null;
};

/** Up to EXPORT_MAX_ROWS rows as CSV. The export itself is audited by the route (auditRead). */
export const EXPORT_MAX_ROWS = 10_000;
export const exportFeedCsv = async (f: FeedFilters): Promise<{ csv: string; rows: number; truncated: boolean }> => {
  const lines: string[] = [CSV_COLUMNS.join(',')];
  let cursor: string | undefined;
  let count = 0;
  let truncated = false;
  for (;;) {
    const page = await listFeed({ ...f, since: undefined, cursor, limit: 200 });
    for (const e of page.entries) {
      if (count >= EXPORT_MAX_ROWS) {
        truncated = true;
        break;
      }
      lines.push(toCsvRow(e));
      count++;
    }
    if (truncated || !page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return { csv: `${lines.join('\r\n')}\r\n`, rows: count, truncated };
};

// ------------------------------------------------------------------ overview

const countBy = (list: Row[], key: string) => list.map((r) => ({ [key]: String(r[key]), today: num(r.today), week: num(r.week) }));

export const overview = async () => {
  const weekStart = sql`${KIGALI_TODAY} - interval '6 days'`;
  const base = sql`FROM audit_logs a LEFT JOIN users u ON u.user_id = a.user_id`;

  const [totals] = await rows(sql`SELECT
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY})::int AS today,
      count(*)::int AS week,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY} AND ${OUTCOME_SQL} = 'denied')::int AS denied_today,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY} AND ${OUTCOME_SQL} = 'failed')::int AS failed_today,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY} AND a.action IN ('POST /api/v1/auth/login', 'POST /api/v1/auth/phone/verify') AND ${OUTCOME_SQL} = 'success')::int AS sign_ins_today,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY} AND a.action IN ('POST /api/v1/auth/login', 'POST /api/v1/auth/phone/verify') AND ${OUTCOME_SQL} <> 'success')::int AS failed_sign_ins_today,
      count(*) FILTER (WHERE a.action IN ('POST /api/v1/auth/login', 'POST /api/v1/auth/phone/verify') AND ${OUTCOME_SQL} = 'success')::int AS sign_ins_week,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY} AND ${CATEGORY_SQL} = 'ai')::int AS ai_today,
      count(*) FILTER (WHERE ${CATEGORY_SQL} = 'ai')::int AS ai_week
    ${base} WHERE a.timestamp >= ${weekStart}`);

  const byCategory = await rows(sql`SELECT ${CATEGORY_SQL} AS category,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY})::int AS today, count(*)::int AS week
    ${base} WHERE a.timestamp >= ${weekStart} GROUP BY 1 ORDER BY week DESC`);
  const byApp = await rows(sql`SELECT ${APP_SQL} AS app,
      count(*) FILTER (WHERE a.timestamp >= ${KIGALI_TODAY})::int AS today, count(*)::int AS week
    ${base} WHERE a.timestamp >= ${weekStart} GROUP BY 1 ORDER BY week DESC`);
  const perDay = await rows(sql`SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(a.log_id)::int AS total,
      count(a.log_id) FILTER (WHERE ${OUTCOME_SQL} = 'denied')::int AS denied
    FROM generate_series((now() AT TIME ZONE 'Africa/Kigali')::date - 13, (now() AT TIME ZONE 'Africa/Kigali')::date, interval '1 day') AS d(day)
    LEFT JOIN audit_logs a ON a.timestamp >= (d.day AT TIME ZONE 'Africa/Kigali') AND a.timestamp < ((d.day + interval '1 day') AT TIME ZONE 'Africa/Kigali')
    GROUP BY d.day ORDER BY d.day`);
  const activeByRole = await rows(sql`SELECT coalesce(u.user_type::text, a.details->>'actorRole') AS role, count(DISTINCT a.user_id)::int AS users
    ${base} WHERE a.user_id IS NOT NULL AND a.timestamp > now() - interval '24 hours' GROUP BY 1 ORDER BY users DESC`);

  const payments = await rows(sql`SELECT currency,
      count(*) FILTER (WHERE created_at >= ${KIGALI_TODAY})::int AS count_today,
      coalesce(sum(amount) FILTER (WHERE created_at >= ${KIGALI_TODAY}), 0)::text AS amount_today,
      count(*)::int AS count_week, coalesce(sum(amount), 0)::text AS amount_week
    FROM payment_transactions WHERE status::text = 'completed' AND created_at >= ${weekStart} GROUP BY currency ORDER BY count_week DESC`);
  const [failedPayments] = await rows(sql`SELECT count(*)::int AS n FROM payment_transactions WHERE status::text = 'failed' AND created_at >= ${weekStart}`);
  const [refunds] = await rows(sql`SELECT count(*)::int AS week, count(*) FILTER (WHERE status::text = 'pending')::int AS pending FROM refunds WHERE created_at >= ${weekStart}`);
  const [flags] = await rows(sql`SELECT count(*) FILTER (WHERE resolved_at IS NULL)::int AS open FROM billing_flags`);
  const [sos] = await rows(sql`SELECT count(*) FILTER (WHERE created_at >= ${KIGALI_TODAY})::int AS today, count(*)::int AS week,
      (SELECT count(*)::int FROM emergency_cases WHERE status::text IN ('open', 'acknowledged', 'escalated')) AS open
    FROM emergency_cases WHERE created_at >= ${weekStart}`);
  const [pipeline] = await rows(sql`SELECT
      (SELECT last_export_at FROM analytics_export_state WHERE consumer = 'data_platform') AS last_export_at,
      (SELECT max(occurred_at) FROM analytics_events) AS latest_event_at,
      (SELECT count(*)::int FROM analytics_events e WHERE e.seq > coalesce((SELECT exported_seq FROM analytics_export_state WHERE consumer = 'data_platform'), 0)) AS pending,
      (SELECT count(*)::int FROM service_alerts WHERE status = 'firing') AS service_alerts_firing`);
  const [alerts] = await rows(sql`SELECT count(*) FILTER (WHERE raised_at > now() - interval '24 hours')::int AS day,
      count(*)::int AS week,
      count(*) FILTER (WHERE severity = 'critical')::int AS critical,
      count(*) FILTER (WHERE severity = 'warning')::int AS warning
    FROM oversight_alerts WHERE raised_at > now() - interval '7 days'`);
  const latestAlerts = await listAlerts({ limit: 5 });

  const byCategoryList = countBy(byCategory, 'category') as { category: OversightCategory; today: number; week: number }[];
  return {
    generatedAt: new Date().toISOString(),
    actions: {
      today: num(totals?.today),
      week: num(totals?.week),
      deniedToday: num(totals?.denied_today),
      failedToday: num(totals?.failed_today),
      byCategory: OVERSIGHT_CATEGORIES.map((c) => byCategoryList.find((x) => x.category === c) ?? { category: c, today: 0, week: 0 }).filter((x) => x.week > 0),
      byApp: countBy(byApp, 'app') as { app: OversightApp; today: number; week: number }[],
      perDay: perDay.map((r) => ({ day: String(r.day), total: num(r.total), denied: num(r.denied) })),
    },
    activeUsers: {
      last24h: activeByRole.reduce((s, r) => s + num(r.users), 0),
      byRole: activeByRole.map((r) => ({ role: String(r.role ?? 'unknown'), users: num(r.users) })),
    },
    signIns: { today: num(totals?.sign_ins_today), failedToday: num(totals?.failed_sign_ins_today), week: num(totals?.sign_ins_week) },
    payments: {
      byCurrency: payments.map((r) => ({
        currency: String(r.currency),
        countToday: num(r.count_today),
        amountToday: Number(r.amount_today),
        countWeek: num(r.count_week),
        amountWeek: Number(r.amount_week),
      })),
      failedWeek: num(failedPayments?.n),
      refundsWeek: num(refunds?.week),
      refundsPending: num(refunds?.pending),
      openBillingFlags: num(flags?.open),
    },
    emergencies: { today: num(sos?.today), week: num(sos?.week), open: num(sos?.open) },
    ai: { today: num(totals?.ai_today), week: num(totals?.ai_week) },
    pipeline: {
      lastExportAt: iso(pipeline?.last_export_at),
      latestEventAt: iso(pipeline?.latest_event_at),
      pendingEvents: num(pipeline?.pending),
      serviceAlertsFiring: num(pipeline?.service_alerts_firing),
    },
    alerts: {
      last24h: num(alerts?.day),
      week: num(alerts?.week),
      criticalWeek: num(alerts?.critical),
      warningWeek: num(alerts?.warning),
      latest: latestAlerts.alerts,
    },
  };
};

// ------------------------------------------------------------------ per user, per facility

const activitySummary = async (where: SQL) => {
  const byCategory = await rows(sql`SELECT ${CATEGORY_SQL} AS category, count(*)::int AS n
    FROM audit_logs a LEFT JOIN users u ON u.user_id = a.user_id
    WHERE ${where} AND a.timestamp > now() - interval '30 days' GROUP BY 1 ORDER BY n DESC`);
  const perDay = await rows(sql`SELECT to_char(d.day, 'YYYY-MM-DD') AS day, count(a.log_id)::int AS total
    FROM generate_series((now() AT TIME ZONE 'Africa/Kigali')::date - 29, (now() AT TIME ZONE 'Africa/Kigali')::date, interval '1 day') AS d(day)
    LEFT JOIN audit_logs a ON a.timestamp >= (d.day AT TIME ZONE 'Africa/Kigali') AND a.timestamp < ((d.day + interval '1 day') AT TIME ZONE 'Africa/Kigali') AND ${where}
    GROUP BY d.day ORDER BY d.day`);
  const [outcomes] = await rows(sql`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE ${OUTCOME_SQL} = 'denied')::int AS denied,
      count(*) FILTER (WHERE ${OUTCOME_SQL} = 'failed')::int AS failed,
      max(a.timestamp) AS last_at
    FROM audit_logs a WHERE ${where} AND a.timestamp > now() - interval '30 days'`);
  return {
    last30Days: { total: num(outcomes?.total), denied: num(outcomes?.denied), failed: num(outcomes?.failed), lastActionAt: iso(outcomes?.last_at) },
    byCategory: byCategory.map((r) => ({ category: String(r.category) as OversightCategory, count: num(r.n) })),
    perDay: perDay.map((r) => ({ day: String(r.day), total: num(r.total) })),
  };
};

export const userActivity = async (userId: string) => {
  const [user] = await rows(sql`SELECT u.user_id, u.user_type::text AS role, u.account_status::text AS status, u.created_at,
      p.first_name, p.last_name, pt.medical_record_number AS mrn,
      (SELECT max(timestamp) FROM audit_logs WHERE user_id = u.user_id AND action IN ('POST /api/v1/auth/login', 'POST /api/v1/auth/phone/verify') AND details->>'outcome' = 'success') AS last_sign_in
    FROM users u LEFT JOIN user_profiles p ON p.user_id = u.user_id LEFT JOIN patients pt ON pt.user_id = u.user_id
    WHERE u.user_id = ${userId}::uuid`);
  if (!user) return null;
  const memberships = await rows(sql`SELECT fm.facility_id, f.name, fm.role::text AS role, fm.status::text AS status
    FROM facility_memberships fm JOIN facilities f ON f.facility_id = fm.facility_id WHERE fm.user_id = ${userId}::uuid ORDER BY fm.created_at`);
  const isPatient = user.role === 'patient';
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ');
  return {
    user: {
      userId: String(user.user_id),
      // Patients are named by their record number only, as in the feed.
      name: isPatient ? null : name ? (user.role === 'doctor' ? `Dr ${name}` : name) : null,
      role: String(user.role),
      status: String(user.status),
      mrn: isPatient ? ((user.mrn as string | null) ?? null) : null,
      createdAt: iso(user.created_at),
      lastSignInAt: iso(user.last_sign_in),
      facilities: memberships.map((m) => ({ facilityId: String(m.facility_id), name: String(m.name), role: String(m.role), status: String(m.status) })),
    },
    ...(await activitySummary(sql`a.user_id = ${userId}::uuid`)),
  };
};

export const facilityActivity = async (facilityId: string) => {
  const [facility] = await rows(sql`SELECT f.facility_id, f.name, f.facility_type, f.verification_status::text AS status,
      (SELECT count(*)::int FROM facility_memberships fm WHERE fm.facility_id = f.facility_id AND fm.status::text = 'active') AS active_staff
    FROM facilities f WHERE f.facility_id = ${facilityId}::uuid`);
  if (!facility) return null;
  const topActors = await rows(sql`SELECT a.user_id, u.user_type::text AS role, p.first_name, p.last_name, count(*)::int AS n
    FROM audit_logs a JOIN users u ON u.user_id = a.user_id LEFT JOIN user_profiles p ON p.user_id = a.user_id
    WHERE ${FACILITY_SQL} = ${facilityId} AND a.timestamp > now() - interval '30 days' AND u.user_type::text <> 'patient'
    GROUP BY 1, 2, 3, 4 ORDER BY n DESC LIMIT 10`);
  return {
    facility: {
      facilityId: String(facility.facility_id),
      name: String(facility.name),
      type: String(facility.facility_type),
      status: (facility.status as string | null) ?? null,
      activeStaff: num(facility.active_staff),
    },
    topActors: topActors.map((r) => {
      const name = [r.first_name, r.last_name].filter(Boolean).join(' ');
      return { userId: String(r.user_id), role: String(r.role), name: name ? (r.role === 'doctor' ? `Dr ${name}` : name) : null, count: num(r.n) };
    }),
    ...(await activitySummary(sql`${FACILITY_SQL} = ${facilityId}`)),
  };
};

/** For the filter pickers: facilities and people by name, email or record number (20 at most). */
export const filterOptions = async () => {
  const facilities = await rows(sql`SELECT facility_id, name FROM facilities ORDER BY name LIMIT 500`);
  return { facilities: facilities.map((f) => ({ facilityId: String(f.facility_id), name: String(f.name) })) };
};

export const searchActors = async (q: string) => {
  const term = `%${q.trim().slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const found = await rows(sql`SELECT u.user_id, u.user_type::text AS role, p.first_name, p.last_name, pt.medical_record_number AS mrn
    FROM users u LEFT JOIN user_profiles p ON p.user_id = u.user_id LEFT JOIN patients pt ON pt.user_id = u.user_id
    WHERE (u.user_type::text <> 'patient' AND ((p.first_name || ' ' || p.last_name) ILIKE ${term} OR u.email ILIKE ${term}))
       OR pt.medical_record_number ILIKE ${term}
    ORDER BY p.last_name NULLS LAST LIMIT 20`);
  return found.map((r) => {
    const isPatient = r.role === 'patient';
    const name = [r.first_name, r.last_name].filter(Boolean).join(' ');
    return { userId: String(r.user_id), role: String(r.role), name: isPatient ? null : name || null, mrn: isPatient ? ((r.mrn as string | null) ?? null) : null };
  });
};

// ------------------------------------------------------------------ alerts

/**
 * DRAFT settings (owner to agree): what counts as "repeated", how many emergencies in an hour is
 * unusual, which severities reach admins by SMS/email.
 */
export const ALERT_SETTINGS = {
  /** Refusals (403) for one account within REFUSAL_WINDOW_MINUTES. */
  repeatedRefusals: 5,
  refusalWindowMinutes: 15,
  /** Emergency cases (SOS and others) opened in the last hour. */
  sosPerHour: 5,
  /** How far back each pass looks at the audit trail (covers a missed pass or two). */
  scanMinutes: 30,
  /** Severities sent to platform admins by SMS/email (all are shown in the portal). */
  notifySeverities: ['warning', 'critical'] as string[],
  draft: true,
};

type Severity = 'info' | 'warning' | 'critical';
export const ALERT_KINDS = [
  'price_change',
  'feature_change',
  'licence_decision',
  'role_change',
  'data_export',
  'refund',
  'billing_flag',
  'repeated_refusals',
  'failed_job',
  'sos_volume',
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Per-action alert rules: a successful audited action whose route matches. */
export const ACTION_ALERT_RULES: { kind: AlertKind; severity: Severity; pattern: string }[] = [
  { kind: 'price_change', severity: 'warning', pattern: '^(POST|PUT|PATCH) /api/v1/admin/feature-catalogue/(:key/prices|prices/:priceId/approve)$' },
  { kind: 'feature_change', severity: 'warning', pattern: '^(PUT|PATCH|POST) /api/v1/admin/(feature-catalogue/:key|feature-flags/:key|feature-flags/changes/:changeId/revert|ai/capabilities/:capability|settings)$' },
  { kind: 'licence_decision', severity: 'info', pattern: '^POST /api/v1/(clinical/admin/credentials/:credentialId/review|admin/facilities/:facilityId/(review|licence|suspend|reinstate)|clinical/admin/profile-changes/:requestId/review)$' },
  { kind: 'role_change', severity: 'warning', pattern: '^(PATCH|DELETE) /api/v1/admin/users/:user_id(/status)?$|^(PATCH|POST) /api/v1/facilities/:facilityId/memberships/:membershipId(/:action)?$' },
  { kind: 'data_export', severity: 'warning', pattern: '^GET /api/v1/(admin/oversight/feed\\.csv|fhir/patients/me/fhir|fhir/clinical/patients/:patientId/fhir|reports/admin/reports/:reportId/export)$|^export\\.' },
  { kind: 'refund', severity: 'warning', pattern: '^POST /api/v1/(invoice/invoices/:invoice_id/refunds|refunds/:refundId/(decision|mark-processed))$' },
  { kind: 'billing_flag', severity: 'info', pattern: '^POST /api/v1/admin/billing/flags/:flagId/resolve$' },
  { kind: 'failed_job', severity: 'critical', pattern: '^job\\.failed$' },
];

export const alertRuleFor = (action: string) => ACTION_ALERT_RULES.find((r) => new RegExp(r.pattern).test(action));

const DATA_PORTAL_URL = () => (process.env.DATA_PORTAL_URL ?? (process.env.NODE_ENV === 'production' ? 'https://data.isanomed.org' : 'http://localhost:3002')).replace(/\/+$/, '');

interface NewAlert {
  kind: AlertKind;
  severity: Severity;
  dedupeKey: string;
  summary: string;
  auditLogId?: string | null;
  actorUserId?: string | null;
  facilityId?: string | null;
  details?: Record<string, unknown>;
}

const platformAdmins = async () =>
  rows<{ user_id: string }>(sql`SELECT user_id FROM users WHERE user_type::text IN ('admin', 'super_admin') AND account_status::text = 'active'`);

const raise = async (a: NewAlert): Promise<boolean> => {
  const [created] = await rows<{ alert_id: string }>(sql`
    INSERT INTO oversight_alerts (kind, severity, dedupe_key, summary, audit_log_id, actor_user_id, facility_id, details)
    SELECT ${a.kind}, ${a.severity}, ${a.dedupeKey}, ${a.summary.slice(0, 500)}, ${a.auditLogId ?? null}::uuid, ${a.actorUserId ?? null}::uuid,
      (SELECT facility_id FROM facilities WHERE facility_id::text = ${a.facilityId ?? ''}), ${JSON.stringify(a.details ?? {})}::jsonb
    ON CONFLICT (dedupe_key) DO NOTHING RETURNING alert_id`);
  if (!created) return false;
  logger.warn(`Owner oversight alert ${created.alert_id}: ${a.kind} (${a.severity})`);
  if (ALERT_SETTINGS.notifySeverities.includes(a.severity)) {
    const admins = await platformAdmins();
    const link = `${DATA_PORTAL_URL()}/oversight/alerts`;
    let sent = 0;
    for (const admin of admins) {
      const r = await notify({
        userId: admin.user_id,
        template: 'oversight-alert',
        data: { detail: a.summary, link, number: '1', check: 'Owner oversight', state: a.severity },
        link,
        dedupeKey: `oversight:${created.alert_id}:${admin.user_id}`,
      });
      if (r.notificationId) sent++;
    }
    await db.execute(sql`UPDATE oversight_alerts SET notified_count = ${sent} WHERE alert_id = ${created.alert_id}::uuid`);
  }
  return true;
};

/** One pass of the alert worker. Every rule is idempotent (dedupe keys), so passes may overlap. */
export const evaluateOversightAlerts = async () => {
  let raised = 0;
  const scan = ALERT_SETTINGS.scanMinutes;

  // 1. Sensitive actions, one alert each.
  const patterns = ACTION_ALERT_RULES.map((r) => r.pattern).join('|');
  const recent = await rows(sql`${SELECT_ROWS}
    WHERE a.timestamp > now() - make_interval(mins => ${scan}) AND a.action ~ ${patterns}
      AND (a.action = 'job.failed' OR (coalesce(a.details->>'outcome', 'success') NOT IN ('in_progress', 'denied', 'failed') AND ${STATUS_SQL} < 400))
    ORDER BY a.timestamp LIMIT 500`);
  for (const r of recent) {
    const entry = toFeedEntry(toRaw(r));
    const rule = alertRuleFor(entry.action) ?? (entry.action === 'job.failed' ? ACTION_ALERT_RULES.find((x) => x.kind === 'failed_job') : undefined);
    if (!rule) continue;
    const who = entry.actor.name ?? (entry.actor.mrn ? `Patient ${entry.actor.mrn}` : entry.actor.role ?? 'system');
    const what = entry.changes ? ` (${Object.entries(entry.changes).map(([k, v]) => (v.from === null ? `${k}: ${v.to ?? '–'}` : `${k}: ${v.from} → ${v.to ?? '–'}`)).join(', ')})` : '';
    const target = entry.target ? ` ${entry.target.type} ${entry.target.id.slice(0, 8)}` : '';
    if (
      await raise({
        kind: rule.kind,
        severity: rule.severity,
        dedupeKey: `audit:${entry.id}`,
        summary: `${entry.summary}${target}${what} by ${who}`,
        auditLogId: entry.id,
        actorUserId: entry.actor.userId,
        facilityId: entry.facility?.id ?? null,
        details: { category: entry.category, verb: entry.verb, app: entry.app, target: entry.target },
      })
    )
      raised++;
  }

  // 2. Repeated refusals for one account.
  const refused = await rows(sql`SELECT a.user_id, count(*)::int AS n, p.first_name, p.last_name, u.user_type::text AS role
    FROM audit_logs a JOIN users u ON u.user_id = a.user_id LEFT JOIN user_profiles p ON p.user_id = a.user_id
    WHERE a.timestamp > now() - make_interval(mins => ${ALERT_SETTINGS.refusalWindowMinutes}) AND ${OUTCOME_SQL} = 'denied'
    GROUP BY 1, 3, 4, 5 HAVING count(*) >= ${ALERT_SETTINGS.repeatedRefusals}`);
  const bucket = (minutes: number) => Math.floor(Date.now() / (minutes * 60_000));
  for (const r of refused) {
    const name = r.role === 'patient' ? 'a patient account' : [r.first_name, r.last_name].filter(Boolean).join(' ') || 'an account';
    if (
      await raise({
        kind: 'repeated_refusals',
        severity: 'warning',
        dedupeKey: `refusals:${r.user_id}:${bucket(ALERT_SETTINGS.refusalWindowMinutes)}`,
        summary: `${num(r.n)} refused requests in ${ALERT_SETTINGS.refusalWindowMinutes} minutes by ${name}`,
        actorUserId: String(r.user_id),
        details: { count: num(r.n), windowMinutes: ALERT_SETTINGS.refusalWindowMinutes },
      })
    )
      raised++;
  }

  // 3. New billing flags (paid twice, paid after cancel). The flag's free-text detail is not copied.
  const flags = await rows(sql`SELECT flag_id, kind FROM billing_flags WHERE created_at > now() - make_interval(mins => ${scan}) AND resolved_at IS NULL`);
  for (const f of flags) {
    if (await raise({ kind: 'billing_flag', severity: 'warning', dedupeKey: `billing_flag:${f.flag_id}`, summary: `Billing flag raised: ${String(f.kind).replace(/_/g, ' ')}`, details: { flagKind: f.kind } }))
      raised++;
  }

  // 4. Failing background jobs and services (AD13 service alerts).
  const services = await rows(sql`SELECT alert_id, check_key FROM service_alerts WHERE status = 'firing' AND started_at > now() - make_interval(mins => ${scan})`);
  for (const s of services) {
    if (await raise({ kind: 'failed_job', severity: 'critical', dedupeKey: `service_alert:${s.alert_id}`, summary: `Service check failing: ${String(s.check_key)}`, details: { check: s.check_key } }))
      raised++;
  }

  // 5. Emergency volume in the last hour.
  const [sos] = await rows(sql`SELECT count(*)::int AS n FROM emergency_cases WHERE created_at > now() - interval '1 hour'`);
  if (num(sos?.n) >= ALERT_SETTINGS.sosPerHour) {
    if (
      await raise({
        kind: 'sos_volume',
        severity: 'critical',
        dedupeKey: `sos:${bucket(60)}`,
        summary: `${num(sos?.n)} emergency cases opened in the last hour`,
        details: { count: num(sos?.n) },
      })
    )
      raised++;
  }
  return { raised };
};

export interface AlertFilters {
  kind?: AlertKind;
  severity?: Severity;
  from?: string;
  to?: string;
  cursor?: string;
  limit?: number;
}

export const listAlerts = async (f: AlertFilters) => {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const where: SQL[] = [];
  if (f.kind) where.push(sql`o.kind = ${f.kind}`);
  if (f.severity) where.push(sql`o.severity = ${f.severity}`);
  if (f.from) where.push(sql`o.raised_at >= ${kigaliDay(f.from)}`);
  if (f.to) where.push(sql`o.raised_at < ${kigaliDay(f.to)} + interval '1 day'`);
  const cursor = f.cursor ? decodeCursor(f.cursor) : null;
  if (cursor) where.push(sql`(o.raised_at, o.alert_id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`);
  const found = await rows(sql`SELECT o.*, f.name AS facility_name
    FROM oversight_alerts o LEFT JOIN facilities f ON f.facility_id = o.facility_id
    ${where.length ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
    ORDER BY o.raised_at DESC, o.alert_id DESC LIMIT ${limit + 1}`);
  const alerts = found.slice(0, limit).map((r) => ({
    alertId: String(r.alert_id),
    kind: String(r.kind) as AlertKind,
    severity: String(r.severity) as Severity,
    summary: String(r.summary),
    raisedAt: iso(r.raised_at) as string,
    auditLogId: (r.audit_log_id as string | null) ?? null,
    actorUserId: (r.actor_user_id as string | null) ?? null,
    facility: r.facility_id ? { id: String(r.facility_id), name: (r.facility_name as string | null) ?? null } : null,
    notifiedCount: num(r.notified_count),
  }));
  const last = alerts[alerts.length - 1];
  return { alerts, nextCursor: found.length > limit && last ? encodeCursor(last.raisedAt, last.alertId) : null, settings: ALERT_SETTINGS };
};

/** Started from index.ts. OVERSIGHT_ALERT_INTERVAL_SECONDS=0 turns it off (default 30, DRAFT). */
export const startOversightAlertWorker = (intervalSeconds: number) => {
  defineRecurring('oversight-alerts', intervalSeconds * 1000, async () => {
    const r = await evaluateOversightAlerts();
    if (r.raised) logger.info('Owner oversight alerts raised', r);
    return r;
  }, { firstDelayMs: 10_000 });
};
