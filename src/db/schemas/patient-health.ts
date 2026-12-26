import { pgTable, uuid, varchar, text, timestamp, boolean, numeric, smallint, integer, date, jsonb, unique, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { doctors } from './doctors';

// Section 5 of the project plan: the patient application's own records.
// All of them are keyed by the patient's user ID, like appointments and consultations.

// PA05: emergency contacts. A contact counts as verified only after the contact confirms by email.
export const patientEmergencyContacts = pgTable('patient_emergency_contacts', {
  contactId: uuid('contact_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  phone: varchar('phone', { length: 20 }).notNull(),
  email: varchar('email', { length: 255 }),
  relationship: varchar('relationship', { length: 100 }),
  isPrimary: boolean('is_primary').notNull().default(false),
  verificationStatus: varchar('verification_status', { length: 20 }).$type<ContactVerificationStatus>().notNull().default('unverified'),
  verificationTokenHash: varchar('verification_token_hash', { length: 64 }),
  verificationSentAt: timestamp('verification_sent_at', { withTimezone: true }),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type ContactVerificationStatus = 'unverified' | 'pending' | 'verified' | 'declined';
export type PatientEmergencyContact = typeof patientEmergencyContacts.$inferSelect;

// PA06 (PF15/PF16): every decision is a row; the newest row for a purpose is the current state.
export const patientConsents = pgTable('patient_consents', {
  consentId: uuid('consent_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  purpose: varchar('purpose', { length: 40 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'granted' | 'withdrawn'>().notNull(),
  policyVersion: varchar('policy_version', { length: 20 }).notNull(),
  recordedBy: uuid('recorded_by').references(() => users.userId, { onDelete: 'set null' }),
  ipAddress: varchar('ip_address', { length: 64 }),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});

export type PatientConsent = typeof patientConsents.$inferSelect;

// PB04/PB05
export const patientMeasurements = pgTable('patient_measurements', {
  measurementId: uuid('measurement_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 40 }).notNull(),
  value: numeric('value', { precision: 8, scale: 2 }).notNull(),
  value2: numeric('value2', { precision: 8, scale: 2 }),
  unit: varchar('unit', { length: 20 }).notNull(),
  flag: varchar('flag', { length: 20 }).notNull().default('normal'),
  measuredAt: timestamp('measured_at', { withTimezone: true }).notNull(),
  source: varchar('source', { length: 20 }).notNull().default('patient'),
  recordedBy: uuid('recorded_by').references(() => users.userId, { onDelete: 'set null' }),
  notes: text('notes'),
  // IN17: made on the phone for a record created offline; a repeat with the same ID is not saved twice.
  clientRecordId: uuid('client_record_id'),
  // PB07: readings imported from an approved integration (source 'import'). Null for manual readings.
  importIntegration: varchar('import_integration', { length: 40 }),
  importDevice: varchar('import_device', { length: 200 }),
  importApp: varchar('import_app', { length: 200 }),
  deviceReadingId: varchar('device_reading_id', { length: 200 }),
  receivedAt: timestamp('received_at', { withTimezone: true }),
  quality: varchar('quality', { length: 20 }),
  qualityConfidence: numeric('quality_confidence', { precision: 4, scale: 3 }),
  // Isano: how the reading was captured (manual, photo, health_connect, apple_health, phone_sensor) and,
  // for a photo reading, the photo the patient confirmed it from.
  captureMethod: varchar('capture_method', { length: 20 }),
  sourceFileId: uuid('source_file_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('patient_measurements_client_record_unique').on(t.patientUserId, t.clientRecordId)]);

export type PatientMeasurement = typeof patientMeasurements.$inferSelect;

// PB03
export const patientSymptomCheckins = pgTable('patient_symptom_checkins', {
  checkinId: uuid('checkin_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  symptoms: jsonb('symptoms').$type<string[]>().notNull(),
  severity: smallint('severity').notNull(),
  startedOn: date('started_on', { mode: 'string' }),
  trend: varchar('trend', { length: 20 }).notNull(),
  warningSigns: jsonb('warning_signs').$type<string[]>().notNull().default([]),
  notes: text('notes'),
  // IN17: see patientMeasurements.clientRecordId.
  clientRecordId: uuid('client_record_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('patient_symptom_checkins_client_record_unique').on(t.patientUserId, t.clientRecordId)]);

export type PatientSymptomCheckin = typeof patientSymptomCheckins.$inferSelect;

// PB08
export const carePlans = pgTable('care_plans', {
  planId: uuid('plan_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  doctorId: uuid('doctor_id').notNull().references(() => doctors.doctorId, { onDelete: 'restrict' }),
  title: varchar('title', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<CarePlanStatus>().notNull().default('active'),
  currentVersion: integer('current_version').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const CARE_PLAN_STATUSES = ['active', 'completed', 'cancelled'] as const;
export type CarePlanStatus = (typeof CARE_PLAN_STATUSES)[number];

export const carePlanVersions = pgTable(
  'care_plan_versions',
  {
    versionId: uuid('version_id').primaryKey().defaultRandom(),
    planId: uuid('plan_id').notNull().references(() => carePlans.planId, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    goals: jsonb('goals').$type<string[]>().notNull().default([]),
    instructions: text('instructions').notNull(),
    reviewDate: date('review_date', { mode: 'string' }),
    changeNote: varchar('change_note', { length: 500 }),
    approvedBy: uuid('approved_by').notNull().references(() => users.userId, { onDelete: 'restrict' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({ planVersion: unique('care_plan_versions_plan_version').on(table.planId, table.version) }),
);

export type CarePlan = typeof carePlans.$inferSelect;
export type CarePlanVersion = typeof carePlanVersions.$inferSelect;
