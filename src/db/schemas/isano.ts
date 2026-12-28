import { pgTable, uuid, varchar, timestamp, jsonb, boolean, integer, text, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { users } from './users';
import { clinicalTasks, prescriptions } from './clinical';
import { aiRuns } from './intake';
import { storedFiles } from './files';
import type { ProtocolProposal } from '../../triage/protocols';

// Isano, the patient's AI health companion. See migration 0032_isano_companion.sql.
//  - isano_sessions / isano_messages: one conversation and its messages. Every patient message is
//    checked by the deterministic red-flag rules before (and independently of) the AI.
//  - treatment_requests: "the AI prepares, the doctor chooses". A doctor reviews the request and
//    prescribes (an unsigned draft with no items; signing it marks the request prescribed), books a
//    visit, asks the patient a question, or declines.
//  - isano_photo_readings: a photo of a home device screen and what the AI read from it. Nothing is
//    saved as a reading until the patient confirms it through the measurements endpoint.

export const ISANO_LANGUAGES = ['en', 'rw', 'fr'] as const;
export type IsanoLanguage = (typeof ISANO_LANGUAGES)[number];
export type IsanoSessionStatus = 'active' | 'ended';
export type IsanoRole = 'patient' | 'isano' | 'safety' | 'system';
export const ISANO_ACTIONS = ['add_reading', 'view_readings', 'book_doctor', 'request_treatment', 'sos', 'end_session'] as const;
export type IsanoAction = (typeof ISANO_ACTIONS)[number];
export type IsanoSourceKind = 'reading' | 'medicine' | 'result' | 'message' | 'trend';

export interface IsanoQuestion {
  id: string;
  text: string;
  type: 'single' | 'multi' | 'number' | 'text' | 'scale';
  options?: { id: string; text: string }[];
  min?: number;
  max?: number;
}
export interface IsanoSource {
  kind: IsanoSourceKind;
  ref?: string;
  label: string;
}
/** A reference passage an AI health answer cites (from the AI service's reference library). */
export interface IsanoReference {
  id: string;
  title: string;
  publisher: string;
  url: string;
  heading?: string;
  quote?: string;
  publishedOn?: string | null;
  fetchedAt?: string;
  licence?: string;
  attribution?: string;
  permission: 'pending' | 'granted';
}
export interface IsanoSymptom {
  label: string;
  source: string;
}
export interface IsanoSummary {
  text: string;
  symptoms: IsanoSymptom[];
  nextSteps: string[];
  ai: boolean;
}

export const isanoSessions = pgTable(
  'isano_sessions',
  {
    sessionId: uuid('session_id').primaryKey().defaultRandom(),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    status: varchar('status', { length: 10 }).$type<IsanoSessionStatus>().notNull().default('active'),
    language: varchar('language', { length: 2 }).$type<IsanoLanguage>().notNull().default('en'),
    redFlag: boolean('red_flag').notNull().default(false),
    aiUsed: boolean('ai_used').notNull().default(false),
    contentVersion: varchar('content_version', { length: 120 }).notNull(),
    askedQuestionIds: text('asked_question_ids').array().notNull().default([]),
    pendingQuestionId: varchar('pending_question_id', { length: 64 }),
    summary: jsonb('summary').$type<IsanoSummary>(),
    summaryRunId: uuid('summary_run_id').references(() => aiRuns.runId, { onDelete: 'set null' }),
    treatmentRequestId: uuid('treatment_request_id'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('isano_sessions_patient_idx').on(t.patientUserId, t.startedAt)],
);
export type IsanoSessionRow = typeof isanoSessions.$inferSelect;

export const isanoMessages = pgTable(
  'isano_messages',
  {
    messageId: uuid('message_id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id').notNull().references(() => isanoSessions.sessionId, { onDelete: 'cascade' }),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    role: varchar('role', { length: 10 }).$type<IsanoRole>().notNull(),
    text: varchar('text', { length: 4000 }).notNull(),
    ai: boolean('ai').notNull().default(false),
    question: jsonb('question').$type<IsanoQuestion>(),
    answer: jsonb('answer').$type<{ questionId: string; value: unknown }>(),
    suggestions: jsonb('suggestions').$type<{ action: IsanoAction; label: string }[]>(),
    sources: jsonb('sources').$type<IsanoSource[]>(),
    references: jsonb('references').$type<IsanoReference[]>(),
    safety: jsonb('safety').$type<{ redFlag: true; ruleId: string; guidance: string }>(),
    symptoms: jsonb('symptoms').$type<IsanoSymptom[]>(),
    runId: uuid('run_id').references(() => aiRuns.runId, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('isano_messages_seq_uniq').on(t.sessionId, t.seq)],
);
export type IsanoMessageRow = typeof isanoMessages.$inferSelect;

export const TREATMENT_REQUEST_STATUSES = ['pending', 'in_review', 'waiting_for_patient', 'prescribed', 'visit_booked', 'declined', 'withdrawn'] as const;
export type TreatmentRequestStatus = (typeof TREATMENT_REQUEST_STATUSES)[number];
export const OPEN_TREATMENT_REQUEST_STATUSES: TreatmentRequestStatus[] = ['pending', 'in_review', 'waiting_for_patient'];
export type TreatmentDecisionKind = 'prescribed' | 'visit_booked' | 'declined';

/** What the protocol engine proposed for a request (doctor-facing; never shown to the patient). */
export interface StoredProposal extends ProtocolProposal {
  /** True while the protocol content is a draft (not approved by a clinical safety owner). */
  draft: boolean;
  at: string;
  /** The facts the engine matched, for the doctor to check. */
  facts: { symptoms: string[]; durationDays: number | null; ageYears: number | null; sex: string; pregnant: boolean | null; redFlag: boolean; abnormalReadings: string[] };
  /** Medication safety findings for the proposed medicines (allergies, current medicines). */
  medicineChecks: Array<{ medicineCode: string; severity: 'serious' | 'caution'; message: string }>;
}

export const treatmentRequests = pgTable(
  'treatment_requests',
  {
    requestId: uuid('request_id').primaryKey().defaultRandom(),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => isanoSessions.sessionId, { onDelete: 'set null' }),
    status: varchar('status', { length: 20 }).$type<TreatmentRequestStatus>().notNull().default('pending'),
    patientNote: varchar('patient_note', { length: 1000 }),
    summary: jsonb('summary').$type<{ text: string; symptoms: IsanoSymptom[]; ai: boolean }>().notNull(),
    readingsDays: integer('readings_days').notNull().default(7),
    urgent: boolean('urgent').notNull().default(false),
    assignedTo: uuid('assigned_to').references(() => users.userId),
    taskId: uuid('task_id').references(() => clinicalTasks.taskId),
    draftPrescriptionId: uuid('draft_prescription_id').references(() => prescriptions.prescriptionId),
    decisionKind: varchar('decision_kind', { length: 20 }).$type<TreatmentDecisionKind>(),
    decisionNote: varchar('decision_note', { length: 1000 }),
    prescriptionId: uuid('prescription_id').references(() => prescriptions.prescriptionId),
    decidedBy: uuid('decided_by').references(() => users.userId),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    proposal: jsonb('proposal').$type<StoredProposal>(),
    proposalOutcome: varchar('proposal_outcome', { length: 10 }).$type<'accepted' | 'changed'>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('treatment_requests_patient_idx').on(t.patientUserId, t.createdAt), index('treatment_requests_status_idx').on(t.status, t.createdAt)],
);
export type TreatmentRequestRow = typeof treatmentRequests.$inferSelect;

export const treatmentRequestMessages = pgTable('treatment_request_messages', {
  messageId: uuid('message_id').primaryKey().defaultRandom(),
  requestId: uuid('request_id').notNull().references(() => treatmentRequests.requestId, { onDelete: 'cascade' }),
  fromRole: varchar('from_role', { length: 10 }).$type<'doctor' | 'patient'>().notNull(),
  authorUserId: uuid('author_user_id').references(() => users.userId, { onDelete: 'set null' }),
  text: varchar('text', { length: 2000 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const isanoPhotoReadings = pgTable('isano_photo_readings', {
  photoId: uuid('photo_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  fileId: uuid('file_id').notNull().references(() => storedFiles.fileId, { onDelete: 'cascade' }),
  runId: uuid('run_id').references(() => aiRuns.runId, { onDelete: 'set null' }),
  contentVersion: varchar('content_version', { length: 120 }).notNull(),
  suggestion: jsonb('suggestion'),
  outcome: varchar('outcome', { length: 30 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
