import { pgTable, uuid, varchar, text, timestamp, boolean, smallint, integer, jsonb, unique } from 'drizzle-orm/pg-core';
import { users } from './users';
import { appointments } from './appointments';

// Section 6.2 intake workflow and section 6 AI records. See migration 0012_intake_ai.sql.

export const INTAKE_STATUSES = ['in_progress', 'emergency', 'submitted', 'cancelled'] as const;
export type IntakeStatus = (typeof INTAKE_STATUSES)[number];
export const INTAKE_STAGES = ['warning', 'required', 'optional', 'review', 'done'] as const;
export type IntakeStage = (typeof INTAKE_STAGES)[number];
export type IntakeMode = 'ai' | 'fixed_form';

export interface IntakeProfile {
  ageBand: '0-4' | '5-17' | '18-39' | '40-64' | '65+' | 'unknown';
  sex: 'female' | 'male' | 'other' | 'unknown';
}

export const intakeSessions = pgTable('intake_sessions', {
  intakeId: uuid('intake_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  status: varchar('status', { length: 20 }).$type<IntakeStatus>().notNull().default('in_progress'),
  stage: varchar('stage', { length: 20 }).$type<IntakeStage>().notNull().default('warning'),
  mode: varchar('mode', { length: 20 }).$type<IntakeMode>().notNull(),
  fallbackReason: varchar('fallback_reason', { length: 50 }),
  language: varchar('language', { length: 5 }).notNull().default('en'),
  graphId: varchar('graph_id', { length: 100 }).notNull(),
  graphVersion: varchar('graph_version', { length: 20 }).notNull(),
  graphStatus: varchar('graph_status', { length: 20 }).notNull(),
  profile: jsonb('profile').$type<IntakeProfile>().notNull(),
  concern: text('concern').notNull(),
  pendingQuestionIds: text('pending_question_ids').array().notNull().default([]),
  pendingNote: varchar('pending_note', { length: 300 }),
  skippedQuestionIds: text('skipped_question_ids').array().notNull().default([]),
  warningRechecked: boolean('warning_rechecked').notNull().default(false),
  interviewRounds: smallint('interview_rounds').notNull().default(0),
  emergencyOptions: text('emergency_options').array(),
  appointmentId: uuid('appointment_id').references(() => appointments.appointmentId, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  submittedAt: timestamp('submitted_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});
export type IntakeSession = typeof intakeSessions.$inferSelect;

export type IntakeAnswerValue = string | string[] | number;

export const intakeAnswers = pgTable(
  'intake_answers',
  {
    answerId: uuid('answer_id').primaryKey().defaultRandom(),
    intakeId: uuid('intake_id').notNull().references(() => intakeSessions.intakeId, { onDelete: 'cascade' }),
    questionId: varchar('question_id', { length: 64 }).notNull(),
    questionText: varchar('question_text', { length: 300 }).notNull(),
    answer: jsonb('answer').$type<IntakeAnswerValue>().notNull(),
    answerText: varchar('answer_text', { length: 1000 }).notNull(),
    answeredAt: timestamp('answered_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('intake_answers_unique').on(t.intakeId, t.questionId)],
);
export type IntakeAnswer = typeof intakeAnswers.$inferSelect;

export const AI_CAPABILITIES = ['extract', 'interview', 'summary', 'explain', 'documents', 'companion', 'companion_summary', 'insights', 'reading_photo'] as const;
export type AiCapability = (typeof AI_CAPABILITIES)[number];

export const aiRuns = pgTable('ai_runs', {
  runId: uuid('run_id').primaryKey().defaultRandom(),
  intakeId: uuid('intake_id').references(() => intakeSessions.intakeId, { onDelete: 'cascade' }),
  patientUserId: uuid('patient_user_id').references(() => users.userId, { onDelete: 'cascade' }),
  capability: varchar('capability', { length: 20 }).$type<AiCapability>().notNull(),
  status: varchar('status', { length: 20 }).$type<'succeeded' | 'failed'>().notNull(),
  errorCode: varchar('error_code', { length: 40 }),
  requestId: varchar('request_id', { length: 64 }).notNull(),
  model: varchar('model', { length: 100 }),
  promptVersion: varchar('prompt_version', { length: 100 }),
  schemaVersion: varchar('schema_version', { length: 50 }),
  configVersion: varchar('config_version', { length: 50 }),
  contentVersion: varchar('content_version', { length: 100 }),
  latencyMs: integer('latency_ms'),
  rejectedItems: integer('rejected_items').notNull().default(0),
  output: jsonb('output'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type AiRun = typeof aiRuns.$inferSelect;

export const AI_FEEDBACK_ACTIONS = ['approved', 'edited', 'rejected'] as const;
export type AiFeedbackAction = (typeof AI_FEEDBACK_ACTIONS)[number];

export const aiFeedback = pgTable('ai_feedback', {
  feedbackId: uuid('feedback_id').primaryKey().defaultRandom(),
  runId: uuid('run_id').notNull().references(() => aiRuns.runId, { onDelete: 'cascade' }),
  clinicianUserId: uuid('clinician_user_id').notNull().references(() => users.userId),
  action: varchar('action', { length: 20 }).$type<AiFeedbackAction>().notNull(),
  editedOutput: jsonb('edited_output'),
  comment: varchar('comment', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type AiFeedback = typeof aiFeedback.$inferSelect;
