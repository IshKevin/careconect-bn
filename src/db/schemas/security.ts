import { pgTable, uuid, varchar, timestamp, integer } from 'drizzle-orm/pg-core';
import { users } from './users';

// Section 15 (IN09). See migration 0023_security_events.sql.
export const securityEvents = pgTable('security_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  kind: varchar('kind', { length: 40 }).notNull(),
  severity: varchar('severity', { length: 10 }).$type<'medium' | 'high'>().notNull(),
  subjectKey: varchar('subject_key', { length: 100 }).notNull(),
  userId: uuid('user_id').references(() => users.userId, { onDelete: 'set null' }),
  ipAddress: varchar('ip_address', { length: 64 }),
  detail: varchar('detail', { length: 500 }).notNull(),
  observations: integer('observations').notNull().default(1),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  status: varchar('status', { length: 12 }).$type<'open' | 'acknowledged'>().notNull().default('open'),
  acknowledgedBy: uuid('acknowledged_by').references(() => users.userId, { onDelete: 'set null' }),
  acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
  note: varchar('note', { length: 500 }),
  notifiedCount: integer('notified_count').notNull().default(0),
});
export type SecurityEvent = typeof securityEvents.$inferSelect;
