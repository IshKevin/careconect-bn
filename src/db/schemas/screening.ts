import { pgTable, uuid, varchar, timestamp, jsonb, boolean, date, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { clinicalTasks } from './clinical';
import { facilities } from './facilities';
import { isanoSessions, treatmentRequests, type IsanoLanguage } from './isano';

// Online screening by doctors (see migration 0033_engine_screening.sql):
//  - screening_visits: live video screening queue (patient waits; a doctor takes the next one; the
//    call uses the existing WebRTC signalling; the doctor records the outcome).
//  - screening_programmes / screening_enrolments: programmes made from DRAFT templates in
//    isanomed-clinical; the engine scores answers at once.
//  - screening_reviews: engine results that need a doctor (no call); a doctor confirms or corrects.

export const SCREENING_VISIT_STATUSES = ['waiting', 'in_call', 'completed', 'left'] as const;
export type ScreeningVisitStatus = (typeof SCREENING_VISIT_STATUSES)[number];
export const OPEN_VISIT_STATUSES: ScreeningVisitStatus[] = ['waiting', 'in_call'];
export const SCREENING_OUTCOMES = ['no_action', 'advice', 'treatment_request', 'book_visit', 'refer', 'emergency'] as const;
export type ScreeningOutcome = (typeof SCREENING_OUTCOMES)[number];

export const PROGRAMME_RESULT_LEVELS = ['normal', 'see_doctor', 'urgent'] as const;
export type ProgrammeResultLevel = (typeof PROGRAMME_RESULT_LEVELS)[number];

export const REVIEW_STATUSES = ['pending', 'in_review', 'confirmed', 'corrected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const OPEN_REVIEW_STATUSES: ReviewStatus[] = ['pending', 'in_review'];

/** What the engine said about a patient, stored with a visit or a review (doctor-facing). */
export interface EngineAssessment {
  /** 'treatment-protocols@0.1.0' or 'screening-programmes@0.1.0#blood-pressure' */
  content: string | null;
  level: ProgrammeResultLevel;
  /** For protocol assessments: treat | self_care | visit | emergency. */
  outcome?: string;
  summary: string;
  reasons: string[];
  symptoms: string[];
  protocolId?: string | null;
  draft: boolean;
  at: string;
}

export const screeningVisits = pgTable(
  'screening_visits',
  {
    visitId: uuid('visit_id').primaryKey().defaultRandom(),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    status: varchar('status', { length: 12 }).$type<ScreeningVisitStatus>().notNull().default('waiting'),
    reason: varchar('reason', { length: 500 }),
    language: varchar('language', { length: 2 }).$type<IsanoLanguage>().notNull().default('en'),
    sessionId: uuid('session_id').references(() => isanoSessions.sessionId, { onDelete: 'set null' }),
    assessment: jsonb('assessment').$type<EngineAssessment>(),
    doctorUserId: uuid('doctor_user_id').references(() => users.userId),
    taskId: uuid('task_id').references(() => clinicalTasks.taskId),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    leftAt: timestamp('left_at', { withTimezone: true }),
    outcome: varchar('outcome', { length: 20 }).$type<ScreeningOutcome>(),
    outcomeNote: varchar('outcome_note', { length: 2000 }),
    patientMessage: varchar('patient_message', { length: 1000 }),
    treatmentRequestId: uuid('treatment_request_id').references(() => treatmentRequests.requestId, { onDelete: 'set null' }),
    emergencyCaseId: uuid('emergency_case_id'),
    joinLinkJti: varchar('join_link_jti', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('screening_visits_open_uniq').on(t.patientUserId).where(sql`${t.status} IN ('waiting', 'in_call')`),
    index('screening_visits_queue_idx').on(t.status, t.createdAt),
  ],
);
export type ScreeningVisitRow = typeof screeningVisits.$inferSelect;

export const screeningProgrammes = pgTable('screening_programmes', {
  programmeId: uuid('programme_id').primaryKey().defaultRandom(),
  templateId: varchar('template_id', { length: 64 }).notNull(),
  contentVersion: varchar('content_version', { length: 120 }).notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: varchar('description', { length: 1000 }),
  audience: varchar('audience', { length: 10 }).$type<'all' | 'facility'>().notNull().default('all'),
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'restrict' }),
  startsOn: date('starts_on').notNull(),
  endsOn: date('ends_on').notNull(),
  status: varchar('status', { length: 10 }).$type<'active' | 'closed'>().notNull().default('active'),
  createdBy: uuid('created_by').notNull().references(() => users.userId),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ScreeningProgrammeRow = typeof screeningProgrammes.$inferSelect;

export interface EnrolmentReading {
  type: string;
  value: number;
  value2: number | null;
  unit: string;
  measurementId: string;
  flag: string;
  measuredAt: string;
}

export const screeningEnrolments = pgTable(
  'screening_enrolments',
  {
    enrolmentId: uuid('enrolment_id').primaryKey().defaultRandom(),
    programmeId: uuid('programme_id').notNull().references(() => screeningProgrammes.programmeId, { onDelete: 'cascade' }),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    status: varchar('status', { length: 10 }).$type<'enrolled' | 'completed'>().notNull().default('enrolled'),
    language: varchar('language', { length: 2 }).$type<IsanoLanguage>().notNull().default('en'),
    answers: jsonb('answers').$type<Record<string, string | string[] | number>>(),
    readings: jsonb('readings').$type<EnrolmentReading[]>(),
    result: jsonb('result').$type<Record<string, unknown>>(),
    resultLevel: varchar('result_level', { length: 12 }).$type<ProgrammeResultLevel>(),
    flagged: boolean('flagged').notNull().default(false),
    reviewId: uuid('review_id'),
    emergencyCaseId: uuid('emergency_case_id'),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('screening_enrolments_patient_uniq').on(t.programmeId, t.patientUserId)],
);
export type ScreeningEnrolmentRow = typeof screeningEnrolments.$inferSelect;

export const screeningReviews = pgTable('screening_reviews', {
  reviewId: uuid('review_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  source: varchar('source', { length: 10 }).$type<'programme' | 'isano'>().notNull(),
  programmeId: uuid('programme_id').references(() => screeningProgrammes.programmeId, { onDelete: 'cascade' }),
  enrolmentId: uuid('enrolment_id').references(() => screeningEnrolments.enrolmentId, { onDelete: 'cascade' }),
  sessionId: uuid('session_id').references(() => isanoSessions.sessionId, { onDelete: 'cascade' }),
  urgent: boolean('urgent').notNull().default(false),
  engineResult: jsonb('engine_result').$type<EngineAssessment>().notNull(),
  status: varchar('status', { length: 12 }).$type<ReviewStatus>().notNull().default('pending'),
  assignedTo: uuid('assigned_to').references(() => users.userId),
  taskId: uuid('task_id').references(() => clinicalTasks.taskId),
  finalResult: varchar('final_result', { length: 12 }).$type<ProgrammeResultLevel>(),
  nextStep: varchar('next_step', { length: 12 }).$type<'none' | 'book_visit'>(),
  note: varchar('note', { length: 2000 }),
  decidedBy: uuid('decided_by').references(() => users.userId),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ScreeningReviewRow = typeof screeningReviews.$inferSelect;
