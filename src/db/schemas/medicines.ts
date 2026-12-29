import { pgTable, uuid, varchar, timestamp, jsonb, smallint, boolean, date, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from './users';
import { patientMedications } from './patients';
import { patientSymptomCheckins } from './patient-health';
import { clinicalTasks, prescriptions } from './clinical';

// PD02-PD05 and EM16. See migration 0026_medicines.sql.

export const DOSE_STATUSES = ['taken', 'missed', 'delayed'] as const;
export type DoseStatus = (typeof DOSE_STATUSES)[number];
// 'history': an active medicine the doctor recorded in the consultation history (history_items, type
// 'medication'); key 'history:<itemId>'. Migration 0041 allows it in medication_dose_logs.source.
export type MedicineSource = 'prescription' | 'own' | 'history';

export const medicationDoseLogs = pgTable(
  'medication_dose_logs',
  {
    doseId: uuid('dose_id').primaryKey().defaultRandom(),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    clientRecordId: uuid('client_record_id').notNull(),
    medicineKey: varchar('medicine_key', { length: 80 }).notNull(),
    source: varchar('source', { length: 20 }).$type<MedicineSource>().notNull(),
    prescriptionId: uuid('prescription_id').references(() => prescriptions.prescriptionId),
    itemIndex: smallint('item_index'),
    medicationId: uuid('medication_id').references(() => patientMedications.medicationId, { onDelete: 'set null' }),
    medicineName: varchar('medicine_name', { length: 300 }).notNull(),
    status: varchar('status', { length: 10 }).$type<DoseStatus>().notNull(),
    scheduledFor: timestamp('scheduled_for', { withTimezone: true }),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    note: varchar('note', { length: 500 }),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('medication_dose_logs_client_record_unique').on(t.patientUserId, t.clientRecordId)],
);
export type MedicationDoseLog = typeof medicationDoseLogs.$inferSelect;

export const SIDE_EFFECT_SEVERITIES = ['mild', 'moderate', 'severe'] as const;
export type SideEffectSeverity = (typeof SIDE_EFFECT_SEVERITIES)[number];
export const SIDE_EFFECT_OUTCOMES = ['no_change', 'advice_given', 'medicine_changed', 'medicine_stopped', 'appointment_needed', 'referred'] as const;
export type SideEffectOutcome = (typeof SIDE_EFFECT_OUTCOMES)[number];

export const sideEffectReports = pgTable(
  'side_effect_reports',
  {
    reportId: uuid('report_id').primaryKey().defaultRandom(),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    clientRecordId: uuid('client_record_id'),
    medicineKey: varchar('medicine_key', { length: 80 }).notNull(),
    medicineName: varchar('medicine_name', { length: 300 }).notNull(),
    prescriptionId: uuid('prescription_id').references(() => prescriptions.prescriptionId),
    medicationId: uuid('medication_id').references(() => patientMedications.medicationId, { onDelete: 'set null' }),
    description: varchar('description', { length: 2000 }).notNull(),
    severity: varchar('severity', { length: 10 }).$type<SideEffectSeverity>().notNull(),
    startedOn: date('started_on', { mode: 'string' }).notNull(),
    stillHappening: boolean('still_happening').notNull().default(true),
    stoppedTaking: boolean('stopped_taking').notNull().default(false),
    warningSigns: jsonb('warning_signs').$type<string[]>().notNull().default([]),
    urgent: boolean('urgent').notNull().default(false),
    checkinId: uuid('checkin_id').references(() => patientSymptomCheckins.checkinId, { onDelete: 'set null' }),
    status: varchar('status', { length: 10 }).$type<'open' | 'reviewed'>().notNull().default('open'),
    assignedTo: uuid('assigned_to').references(() => users.userId),
    taskId: uuid('task_id').references(() => clinicalTasks.taskId),
    outcome: varchar('outcome', { length: 30 }).$type<SideEffectOutcome>(),
    outcomeNote: varchar('outcome_note', { length: 2000 }),
    patientMessage: varchar('patient_message', { length: 1000 }),
    reviewedBy: uuid('reviewed_by').references(() => users.userId),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('side_effect_reports_client_record_unique').on(t.patientUserId, t.clientRecordId)],
);
export type SideEffectReport = typeof sideEffectReports.$inferSelect;

export const REFILL_STATUSES = ['requested', 'in_review', 'approved', 'declined', 'withdrawn'] as const;
export type RefillStatus = (typeof REFILL_STATUSES)[number];
export const OPEN_REFILL_STATUSES: RefillStatus[] = ['requested', 'in_review'];

export const refillRequests = pgTable('refill_requests', {
  refillId: uuid('refill_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  prescriptionId: uuid('prescription_id').notNull().references(() => prescriptions.prescriptionId),
  assignedTo: uuid('assigned_to').notNull().references(() => users.userId),
  note: varchar('note', { length: 1000 }),
  status: varchar('status', { length: 12 }).$type<RefillStatus>().notNull().default('requested'),
  taskId: uuid('task_id').references(() => clinicalTasks.taskId),
  draftPrescriptionId: uuid('draft_prescription_id').references(() => prescriptions.prescriptionId),
  newPrescriptionId: uuid('new_prescription_id').references(() => prescriptions.prescriptionId),
  decisionReason: varchar('decision_reason', { length: 1000 }),
  decidedBy: uuid('decided_by').references(() => users.userId),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type RefillRequest = typeof refillRequests.$inferSelect;

export interface StoredSafetyFinding {
  check: string;
  severity: 'serious' | 'caution';
  medicineCode: string;
  medicineName: string;
  message: string;
  allergen: string | null;
  other: string | null;
}

export const medicationSafetyChecks = pgTable('medication_safety_checks', {
  checkId: uuid('check_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  context: varchar('context', { length: 10 }).$type<'prescribe' | 'dispense'>().notNull(),
  prescriptionId: uuid('prescription_id').references(() => prescriptions.prescriptionId),
  orderId: uuid('order_id'),
  actorUserId: uuid('actor_user_id').notNull().references(() => users.userId),
  ruleSet: varchar('rule_set', { length: 120 }),
  status: varchar('status', { length: 12 }).$type<'checked' | 'unavailable'>().notNull(),
  findings: jsonb('findings').$type<StoredSafetyFinding[]>().notNull().default([]),
  highestSeverity: varchar('highest_severity', { length: 10 }).$type<'serious' | 'caution'>(),
  overrideReason: varchar('override_reason', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
