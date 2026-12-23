import { pgTable, uuid, varchar, text, timestamp, boolean, numeric, integer, primaryKey } from 'drizzle-orm/pg-core';
import { users } from './users';
import { emergencyCases } from './emergency';
import { aiRuns } from './intake';
import { patientDocuments } from './files';

// PB07 device readings, EM17 trend findings, EM18 sensor alerts, AI11 document extraction.
// See migration 0028_devices_trends_documents.sql.

// PB07: what the patient agreed to import, per integration and reading type.
export const deviceImportSettings = pgTable(
  'device_import_settings',
  {
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    integration: varchar('integration', { length: 40 }).notNull(),
    readingTypes: text('reading_types').array().notNull().default([]),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.patientUserId, t.integration] })],
);

export const TREND_FINDING_STATUSES = ['open', 'reviewed', 'dismissed'] as const;
export type TrendFindingStatus = (typeof TREND_FINDING_STATUSES)[number];

// EM17: review items for the care team. Never an emergency and never shown to the patient.
export const trendFindings = pgTable('trend_findings', {
  findingId: uuid('finding_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  ruleSet: varchar('rule_set', { length: 120 }).notNull(),
  ruleId: varchar('rule_id', { length: 80 }).notNull(),
  measurementType: varchar('measurement_type', { length: 40 }).notNull(),
  summary: varchar('summary', { length: 500 }).notNull(),
  measurementIds: uuid('measurement_ids').array().notNull().default([]),
  firstMeasuredAt: timestamp('first_measured_at', { withTimezone: true }).notNull(),
  lastMeasuredAt: timestamp('last_measured_at', { withTimezone: true }).notNull(),
  status: varchar('status', { length: 20 }).$type<TrendFindingStatus>().notNull().default('open'),
  reviewedBy: uuid('reviewed_by').references(() => users.userId, { onDelete: 'set null' }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: varchar('review_note', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type TrendFinding = typeof trendFindings.$inferSelect;

// EM18 (exploration, off by default).
export const sensorAlertSettings = pgTable('sensor_alert_settings', {
  patientUserId: uuid('patient_user_id').primaryKey().references(() => users.userId, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const SENSOR_EVENT_KINDS = ['fall', 'no_response'] as const;
export type SensorEventKind = (typeof SENSOR_EVENT_KINDS)[number];
export const SENSOR_OUTCOMES = ['below_threshold', 'cancelled_by_patient', 'not_approved', 'alert_raised', 'alert_failed'] as const;
export type SensorOutcome = (typeof SENSOR_OUTCOMES)[number];

export const sensorEvents = pgTable('sensor_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  clientEventId: uuid('client_event_id').notNull(),
  kind: varchar('kind', { length: 20 }).$type<SensorEventKind>().notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  confidence: numeric('confidence', { precision: 4, scale: 3 }),
  device: varchar('device', { length: 200 }),
  cancelledByPatient: boolean('cancelled_by_patient').notNull().default(false),
  configVersion: varchar('config_version', { length: 120 }).notNull(),
  outcome: varchar('outcome', { length: 30 }).$type<SensorOutcome>().notNull(),
  caseId: uuid('case_id').references(() => emergencyCases.caseId, { onDelete: 'set null' }),
});

// AI11
export const documentExtractions = pgTable('document_extractions', {
  extractionId: uuid('extraction_id').primaryKey().defaultRandom(),
  documentId: uuid('document_id').notNull().references(() => patientDocuments.documentId, { onDelete: 'cascade' }),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  requestedBy: uuid('requested_by').references(() => users.userId, { onDelete: 'set null' }),
  runId: uuid('run_id').references(() => aiRuns.runId, { onDelete: 'set null' }),
  listVersion: varchar('list_version', { length: 120 }).notNull(),
  status: varchar('status', { length: 20 }).$type<'completed' | 'failed'>().notNull(),
  errorCode: varchar('error_code', { length: 40 }),
  pages: integer('pages'),
  textLayer: boolean('text_layer'),
  notice: varchar('notice', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type DocumentExtraction = typeof documentExtractions.$inferSelect;

export const EXTRACTION_ITEM_STATUSES = ['unverified', 'accepted', 'rejected'] as const;
export type ExtractionItemStatus = (typeof EXTRACTION_ITEM_STATUSES)[number];

export const documentExtractionItems = pgTable('document_extraction_items', {
  itemId: uuid('item_id').primaryKey().defaultRandom(),
  extractionId: uuid('extraction_id').notNull().references(() => documentExtractions.extractionId, { onDelete: 'cascade' }),
  documentId: uuid('document_id').notNull().references(() => patientDocuments.documentId, { onDelete: 'cascade' }),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 40 }).notNull(),
  text: varchar('text', { length: 200 }).notNull(),
  detail: varchar('detail', { length: 200 }),
  page: integer('page').notNull(),
  sourceQuote: varchar('source_quote', { length: 300 }).notNull(),
  quoteChecked: boolean('quote_checked').notNull(),
  status: varchar('status', { length: 20 }).$type<ExtractionItemStatus>().notNull().default('unverified'),
  acceptedText: varchar('accepted_text', { length: 200 }),
  acceptedDetail: varchar('accepted_detail', { length: 200 }),
  reviewedBy: uuid('reviewed_by').references(() => users.userId, { onDelete: 'set null' }),
  reviewerRole: varchar('reviewer_role', { length: 20 }),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: varchar('review_note', { length: 500 }),
  recordKind: varchar('record_kind', { length: 20 }),
  recordId: uuid('record_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type DocumentExtractionItem = typeof documentExtractionItems.$inferSelect;
