import { boolean, integer, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users } from './users';

// Migration 0029. Sign-in by SMS code (patients and sponsors) and USSD access for basic phones.

export type PhoneCodePurpose = 'sign_in' | 'reset';

/** One-time SMS codes. Only a keyed hash of the code is stored. */
export const phoneSignInCodes = pgTable('phone_sign_in_codes', {
  codeId: uuid('code_id').primaryKey().defaultRandom().notNull(),
  phoneNumber: varchar('phone_number', { length: 20 }).notNull(),
  purpose: varchar('purpose', { length: 20 }).$type<PhoneCodePurpose>().notNull(),
  codeHash: varchar('code_hash', { length: 64 }).notNull(),
  /** false when nothing was sent (no account for a reset, or a staff number). */
  sent: boolean('sent').notNull().default(false),
  attempts: integer('attempts').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  /** Keyed hash of the requesting IP, for the per-IP limit; never the address itself. */
  ipKey: varchar('ip_key', { length: 24 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type PhoneSignInCode = typeof phoneSignInCodes.$inferSelect;

/** A patient's USSD PIN (keyed hash), lockout state and menu language. */
export const ussdAccess = pgTable('ussd_access', {
  userId: uuid('user_id').primaryKey().notNull().references(() => users.userId, { onDelete: 'cascade' }),
  pinHash: varchar('pin_hash', { length: 64 }),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  language: varchar('language', { length: 5 }),
  pinSetAt: timestamp('pin_set_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type UssdAccess = typeof ussdAccess.$inferSelect;
