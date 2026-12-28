import { pgTable, uuid, varchar, text, timestamp, date, numeric, smallint, primaryKey } from 'drizzle-orm/pg-core';
import { users } from './users';
import { consultations } from './consultations';

// EMR-1..7 (migration 0035_emr_consultation_record.sql): the parts of the consultation form that are
// rows of their own, doctor-recorded history carried between visits, and dated additions.
// Rows of a signed consultation are locked by database triggers as well as by the API.

export const consultationVitalSigns = pgTable('consultation_vital_signs', {
  consultationId: uuid('consultation_id').primaryKey().references(() => consultations.consultationId, { onDelete: 'cascade' }),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  temperatureC: numeric('temperature_c', { precision: 4, scale: 1 }),
  systolicMmhg: smallint('systolic_mmhg'),
  diastolicMmhg: smallint('diastolic_mmhg'),
  pulsePerMin: smallint('pulse_per_min'),
  respiratoryRatePerMin: smallint('respiratory_rate_per_min'),
  oxygenSaturationPct: smallint('oxygen_saturation_pct'),
  weightKg: numeric('weight_kg', { precision: 5, scale: 1 }),
  heightCm: numeric('height_cm', { precision: 5, scale: 1 }),
  notTakenReason: varchar('not_taken_reason', { length: 300 }),
  measuredAt: timestamp('measured_at', { withTimezone: true }).notNull().defaultNow(),
  recordedBy: uuid('recorded_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ConsultationVitalSigns = typeof consultationVitalSigns.$inferSelect;

export const DIAGNOSIS_STAGES = ['probable', 'final'] as const;
export type DiagnosisStage = (typeof DIAGNOSIS_STAGES)[number];

export const consultationDiagnoses = pgTable('consultation_diagnoses', {
  diagnosisId: uuid('diagnosis_id').primaryKey().defaultRandom(),
  consultationId: uuid('consultation_id').notNull().references(() => consultations.consultationId, { onDelete: 'cascade' }),
  stage: varchar('stage', { length: 10 }).$type<DiagnosisStage>().notNull(),
  text: varchar('text', { length: 500 }).notNull(),
  position: smallint('position').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ConsultationDiagnosis = typeof consultationDiagnoses.$inferSelect;

export const INVESTIGATION_TYPES = ['lab', 'radiology'] as const;
export type InvestigationType = (typeof INVESTIGATION_TYPES)[number];

export const consultationInvestigations = pgTable('consultation_investigations', {
  investigationId: uuid('investigation_id').primaryKey().defaultRandom(),
  consultationId: uuid('consultation_id').notNull().references(() => consultations.consultationId, { onDelete: 'cascade' }),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 10 }).$type<InvestigationType>().notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  requestedOn: date('requested_on', { mode: 'string' }).notNull(),
  result: text('result'),
  resultOn: date('result_on', { mode: 'string' }),
  fileId: uuid('file_id'),
  labOrderId: uuid('lab_order_id'),
  createdBy: uuid('created_by'),
  resultRecordedBy: uuid('result_recorded_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ConsultationInvestigation = typeof consultationInvestigations.$inferSelect;

export const CONSULTATION_LINK_KINDS = ['prescription', 'referral', 'lab_order'] as const;
export type ConsultationLinkKind = (typeof CONSULTATION_LINK_KINDS)[number];

export const consultationLinks = pgTable(
  'consultation_links',
  {
    consultationId: uuid('consultation_id').notNull().references(() => consultations.consultationId, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 20 }).$type<ConsultationLinkKind>().notNull(),
    refId: uuid('ref_id').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.consultationId, t.kind, t.refId] }) }),
);

export const HISTORY_TYPES = ['allergy', 'medical', 'surgical', 'sexual', 'medication', 'other'] as const;
export type HistoryType = (typeof HISTORY_TYPES)[number];
export const HISTORY_STATUSES = ['active', 'resolved', 'entered_in_error'] as const;
export type HistoryStatus = (typeof HISTORY_STATUSES)[number];
export type HistoryAction = 'added' | 'confirmed' | 'updated' | 'resolved' | 'entered_in_error' | 'reactivated';

export const historyItems = pgTable('history_items', {
  itemId: uuid('item_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 20 }).$type<HistoryType>().notNull(),
  detail: varchar('detail', { length: 1000 }).notNull(),
  status: varchar('status', { length: 20 }).$type<HistoryStatus>().notNull().default('active'),
  sourceConsultationId: uuid('source_consultation_id'),
  recordedBy: uuid('recorded_by'),
  lastConfirmedAt: timestamp('last_confirmed_at', { withTimezone: true }).notNull().defaultNow(),
  lastConfirmedBy: uuid('last_confirmed_by'),
  lastConfirmedConsultationId: uuid('last_confirmed_consultation_id'),
  /** 'patient_allergies:<id>' etc. when brought in from an earlier record. */
  importedFrom: varchar('imported_from', { length: 80 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type HistoryItem = typeof historyItems.$inferSelect;

export const historyItemEvents = pgTable('history_item_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  itemId: uuid('item_id').notNull().references(() => historyItems.itemId, { onDelete: 'cascade' }),
  consultationId: uuid('consultation_id'),
  action: varchar('action', { length: 20 }).$type<HistoryAction>().notNull(),
  detailBefore: varchar('detail_before', { length: 1000 }),
  detailAfter: varchar('detail_after', { length: 1000 }),
  statusAfter: varchar('status_after', { length: 20 }).$type<HistoryStatus>().notNull(),
  actorUserId: uuid('actor_user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type HistoryItemEvent = typeof historyItemEvents.$inferSelect;

export const consultationAdditions = pgTable('consultation_additions', {
  additionId: uuid('addition_id').primaryKey().defaultRandom(),
  consultationId: uuid('consultation_id').notNull().references(() => consultations.consultationId, { onDelete: 'cascade' }),
  text: varchar('text', { length: 5000 }).notNull(),
  fileId: uuid('file_id'),
  authorUserId: uuid('author_user_id'),
  authorName: varchar('author_name', { length: 200 }).notNull(),
  authorLicenceNumber: varchar('author_licence_number', { length: 100 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ConsultationAddition = typeof consultationAdditions.$inferSelect;
