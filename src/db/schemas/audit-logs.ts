import { pgTable, uuid, varchar, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { users } from './users';

export const auditLogs = pgTable(
  'audit_logs',
  {
    logId: uuid('log_id').primaryKey().defaultRandom().notNull(),
    userId: uuid('user_id').references(() => users.userId, { onDelete: 'set null' }),
    action: varchar('action', { length: 255 }).notNull(),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: varchar('ip_address', { length: 64 }),
    timestamp: timestamp('timestamp', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    timestampIdx: index('audit_logs_timestamp_idx').on(table.timestamp),
    userIdIdx: index('audit_logs_user_id_idx').on(table.userId),
  })
);

export type AuditLog = typeof auditLogs.$inferSelect;
