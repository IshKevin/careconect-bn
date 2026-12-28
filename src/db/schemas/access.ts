import { pgTable, uuid, varchar, timestamp } from 'drizzle-orm/pg-core';
import { users } from './users';

// Migration 0034 (PD10): a parent or guardian acting for a child under 16, or a caregiver an adult
// patient names. Replaces sponsor medical access. Ending a row withdraws the access at once.
export type GuardianKind = 'guardian' | 'caregiver';
export type GuardianScope = 'full' | 'booking';
export const GUARDIAN_RELATIONSHIPS = ['parent', 'guardian', 'spouse', 'child', 'sibling', 'other'] as const;
export type GuardianRelationship = (typeof GUARDIAN_RELATIONSHIPS)[number];

export const patientGuardians = pgTable('patient_guardians', {
  guardianshipId: uuid('guardianship_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  guardianUserId: uuid('guardian_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 10 }).$type<GuardianKind>().notNull(),
  relationship: varchar('relationship', { length: 20 }).$type<GuardianRelationship>().notNull(),
  scope: varchar('scope', { length: 10 }).$type<GuardianScope>().notNull().default('full'),
  status: varchar('status', { length: 10 }).$type<'active' | 'ended'>().notNull().default('active'),
  consentVersion: varchar('consent_version', { length: 20 }).notNull(),
  consentGivenAt: timestamp('consent_given_at', { withTimezone: true }).notNull().defaultNow(),
  grantedBy: uuid('granted_by').references(() => users.userId, { onDelete: 'set null' }),
  endedAt: timestamp('ended_at', { withTimezone: true }),
  endedBy: uuid('ended_by').references(() => users.userId, { onDelete: 'set null' }),
  endReason: varchar('end_reason', { length: 300 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type PatientGuardian = typeof patientGuardians.$inferSelect;
