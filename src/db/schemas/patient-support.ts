import { pgTable, uuid, varchar, timestamp, boolean, numeric, date, jsonb, text } from 'drizzle-orm/pg-core';
import { users } from './users';
import { emergencyCases } from './emergency';

// PA10 record corrections, PB06 lifestyle tracking, PD09 wellbeing check-ins, EM11 emergency card.
// See migration 0027_patient_support.sql.

export const CORRECTION_KINDS = ['allergy', 'medication', 'history', 'measurement', 'consultation'] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];
export const CORRECTION_STATUSES = ['pending', 'accepted', 'declined', 'withdrawn'] as const;
export type CorrectionStatus = (typeof CORRECTION_STATUSES)[number];

export const recordCorrectionRequests = pgTable('record_correction_requests', {
  requestId: uuid('request_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  recordKind: varchar('record_kind', { length: 20 }).$type<CorrectionKind>().notNull(),
  recordId: uuid('record_id').notNull(),
  recordSnapshot: jsonb('record_snapshot').$type<Record<string, unknown>>().notNull().default({}),
  requestedChange: varchar('requested_change', { length: 2000 }).notNull(),
  reason: varchar('reason', { length: 1000 }).notNull(),
  status: varchar('status', { length: 20 }).$type<CorrectionStatus>().notNull().default('pending'),
  reviewerUserId: uuid('reviewer_user_id').references(() => users.userId, { onDelete: 'set null' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  decisionNote: varchar('decision_note', { length: 2000 }),
  clientRecordId: uuid('client_record_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type RecordCorrectionRequest = typeof recordCorrectionRequests.$inferSelect;

export const recordAnnotations = pgTable('record_annotations', {
  annotationId: uuid('annotation_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  recordKind: varchar('record_kind', { length: 20 }).$type<CorrectionKind>().notNull(),
  recordId: uuid('record_id').notNull(),
  requestId: uuid('request_id').references(() => recordCorrectionRequests.requestId, { onDelete: 'set null' }),
  authorUserId: uuid('author_user_id').references(() => users.userId, { onDelete: 'set null' }),
  text: varchar('text', { length: 2000 }).notNull(),
  previousValue: jsonb('previous_value').$type<Record<string, unknown> | null>(),
  newValue: jsonb('new_value').$type<Record<string, unknown> | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type RecordAnnotation = typeof recordAnnotations.$inferSelect;

export const LIFESTYLE_KINDS = ['sleep', 'activity', 'hydration', 'mood'] as const;
export type LifestyleKind = (typeof LIFESTYLE_KINDS)[number];

export const patientWellbeingSettings = pgTable('patient_wellbeing_settings', {
  patientUserId: uuid('patient_user_id').primaryKey().references(() => users.userId, { onDelete: 'cascade' }),
  lifestyleKinds: text('lifestyle_kinds').array().$type<LifestyleKind[]>().notNull().default([]),
  shareLifestyle: boolean('share_lifestyle').notNull().default(false),
  shareCheckins: boolean('share_checkins').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type PatientWellbeingSettings = typeof patientWellbeingSettings.$inferSelect;

export const lifestyleEntries = pgTable('lifestyle_entries', {
  entryId: uuid('entry_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 20 }).$type<LifestyleKind>().notNull(),
  value: numeric('value', { precision: 7, scale: 2 }).notNull(),
  unit: varchar('unit', { length: 20 }).notNull(),
  recordedOn: date('recorded_on').notNull(),
  note: varchar('note', { length: 500 }),
  clientRecordId: uuid('client_record_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type LifestyleEntry = typeof lifestyleEntries.$inferSelect;

export const wellbeingCheckins = pgTable('wellbeing_checkins', {
  checkinId: uuid('checkin_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  contentRef: varchar('content_ref', { length: 100 }).notNull(),
  answers: jsonb('answers').$type<Record<string, string | number>>().notNull(),
  crisisFlags: text('crisis_flags').array().notNull().default([]),
  wantsContact: boolean('wants_contact').notNull().default(false),
  caseId: uuid('case_id').references(() => emergencyCases.caseId, { onDelete: 'set null' }),
  clientRecordId: uuid('client_record_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type WellbeingCheckin = typeof wellbeingCheckins.$inferSelect;

export const EMERGENCY_CARD_ITEMS = ['name', 'blood_type', 'allergies', 'conditions', 'medicines', 'emergency_contacts', 'language'] as const;
export type EmergencyCardItem = (typeof EMERGENCY_CARD_ITEMS)[number];

export const emergencyCards = pgTable('emergency_cards', {
  patientUserId: uuid('patient_user_id').primaryKey().references(() => users.userId, { onDelete: 'cascade' }),
  items: text('items').array().$type<EmergencyCardItem[]>().notNull().default([]),
  contactIds: uuid('contact_ids').array().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type EmergencyCard = typeof emergencyCards.$inferSelect;
