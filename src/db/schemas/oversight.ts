import { integer, jsonb, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

// Owner oversight alerts (migration 0038). Watch-only: written by the alert worker, read by platform admins.
export const oversightAlerts = pgTable('oversight_alerts', {
  alertId: uuid('alert_id').primaryKey().defaultRandom(),
  kind: varchar('kind', { length: 40 }).notNull(),
  severity: varchar('severity', { length: 10 }).$type<'info' | 'warning' | 'critical'>().notNull(),
  dedupeKey: varchar('dedupe_key', { length: 200 }).notNull().unique(),
  summary: varchar('summary', { length: 500 }).notNull(),
  auditLogId: uuid('audit_log_id'),
  actorUserId: uuid('actor_user_id'),
  facilityId: uuid('facility_id'),
  details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
  notifiedCount: integer('notified_count').notNull().default(0),
  raisedAt: timestamp('raised_at', { withTimezone: true }).notNull().defaultNow(),
});

export type OversightAlert = typeof oversightAlerts.$inferSelect;
