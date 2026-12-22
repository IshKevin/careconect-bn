import { pgTable, uuid, varchar, timestamp, index } from 'drizzle-orm/pg-core';
import { users } from './users';

// One row per signed-in device (PF03). Access tokens carry the session id, so revoking the row
// ends the session at once: logout, password change or reset, suspension and deletion all do this.
// Only a SHA-256 hash of the current refresh secret is stored; a refresh rotates it, and presenting
// an older secret again (token theft or replay) revokes the whole session.
export const userSessions = pgTable(
  'user_sessions',
  {
    sessionId: uuid('session_id').primaryKey().defaultRandom().notNull(),
    userId: uuid('user_id').references(() => users.userId, { onDelete: 'cascade' }).notNull(),
    refreshTokenHash: varchar('refresh_token_hash', { length: 64 }).notNull(),
    userAgent: varchar('user_agent', { length: 512 }),
    ipAddress: varchar('ip_address', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedReason: varchar('revoked_reason', { length: 64 }),
  },
  (table) => ({
    userIdIdx: index('user_sessions_user_id_idx').on(table.userId),
  }),
);

export type UserSession = typeof userSessions.$inferSelect;
