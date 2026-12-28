import { pgTable, uuid, varchar, timestamp, jsonb, text, date, primaryKey } from 'drizzle-orm/pg-core';
import { users } from './users';
import { facilities } from './facilities';

// Section 8: clinical workspace. See migration 0014_clinical_workspace.sql.

export const CREDENTIAL_KINDS = ['medical_licence', 'nursing_licence', 'pharmacy_licence', 'laboratory_licence', 'qualification', 'identity'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
export type CredentialStatus = 'pending' | 'verified' | 'rejected' | 'revoked';

export const professionalCredentials = pgTable('professional_credentials', {
  credentialId: uuid('credential_id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 30 }).$type<CredentialKind>().notNull(),
  issuer: varchar('issuer', { length: 200 }).notNull(),
  number: varchar('number', { length: 100 }).notNull(),
  issuedOn: date('issued_on', { mode: 'string' }),
  expiresOn: date('expires_on', { mode: 'string' }),
  details: varchar('details', { length: 1000 }),
  status: varchar('status', { length: 20 }).$type<CredentialStatus>().notNull().default('pending'),
  submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull().defaultNow(),
  reviewedBy: uuid('reviewed_by').references(() => users.userId),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNotes: varchar('review_notes', { length: 1000 }),
  // PF18: the licence document an admin checks (stored_files).
  documentFileId: uuid('document_file_id'),
  // DOC-3/DOC-4 (migration 0034): start of the licence year and the administrator's RMDC check.
  validFrom: date('valid_from', { mode: 'string' }),
  rmdcCheckedAt: timestamp('rmdc_checked_at', { withTimezone: true }),
  rmdcCheckedBy: uuid('rmdc_checked_by'),
  rmdcReference: varchar('rmdc_reference', { length: 200 }),
});

export const profileChangeRequests = pgTable('profile_change_requests', {
  requestId: uuid('request_id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  changes: jsonb('changes').$type<Record<string, string | null>>().notNull(),
  status: varchar('status', { length: 20 }).$type<'pending' | 'approved' | 'rejected' | 'withdrawn'>().notNull().default('pending'),
  reviewedBy: uuid('reviewed_by').references(() => users.userId),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNotes: varchar('review_notes', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const careTeam = pgTable(
  'care_team',
  {
    patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    clinicianUserId: uuid('clinician_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
    source: varchar('source', { length: 20 }).$type<'case' | 'referral' | 'task'>().notNull(),
    sourceRef: uuid('source_ref').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
  },
  (t) => ({ pk: primaryKey({ columns: [t.patientUserId, t.clinicianUserId, t.sourceRef] }) }),
);

export const URGENCIES = ['routine', 'soon', 'urgent'] as const;
export type Urgency = (typeof URGENCIES)[number];
export type ClinicalCaseStatus = 'new' | 'assigned' | 'awaiting_info' | 'closed';

export const clinicalCases = pgTable('clinical_cases', {
  caseId: uuid('case_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  source: varchar('source', { length: 20 }).$type<'intake' | 'referral' | 'clinician'>().notNull(),
  sourceRef: uuid('source_ref'),
  // PF13 (migration 0040): where it was written; NULL = no facility.
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'set null' }),
  title: varchar('title', { length: 300 }).notNull(),
  urgency: varchar('urgency', { length: 20 }).$type<Urgency>().notNull().default('routine'),
  status: varchar('status', { length: 20 }).$type<ClinicalCaseStatus>().notNull().default('new'),
  assignedTo: uuid('assigned_to').references(() => users.userId),
  assignedAt: timestamp('assigned_at', { withTimezone: true }),
  escalatedFrom: uuid('escalated_from').references(() => users.userId),
  escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  escalationReason: varchar('escalation_reason', { length: 1000 }),
  closeNote: varchar('close_note', { length: 2000 }),
  closedBy: uuid('closed_by').references(() => users.userId),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdBy: uuid('created_by').references(() => users.userId),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ClinicalCase = typeof clinicalCases.$inferSelect;

export const clinicalCaseEvents = pgTable('clinical_case_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  caseId: uuid('case_id').notNull().references(() => clinicalCases.caseId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 40 }).notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.userId),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export interface Diagnosis {
  label: string;
  code: string | null;
  certainty: 'provisional' | 'confirmed';
}

export const clinicalAssessments = pgTable('clinical_assessments', {
  assessmentId: uuid('assessment_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  caseId: uuid('case_id').references(() => clinicalCases.caseId),
  // PF13 (migration 0040): where it was written; NULL = no facility.
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'set null' }),
  authorUserId: uuid('author_user_id').notNull().references(() => users.userId),
  findings: text('findings').notNull(),
  diagnoses: jsonb('diagnoses').$type<Diagnosis[]>().notNull().default([]),
  plan: text('plan'),
  supersedes: uuid('supersedes'),
  amendmentReason: varchar('amendment_reason', { length: 1000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export interface PrescriptionItem {
  medicineCode: string;
  name: string;
  form: string;
  strength: string;
  route: string;
  dose: string;
  frequency: string;
  durationDays: number;
  quantity: string;
  instructions: string | null;
}

export const prescriptions = pgTable('prescriptions', {
  prescriptionId: uuid('prescription_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  prescriberUserId: uuid('prescriber_user_id').notNull().references(() => users.userId),
  caseId: uuid('case_id').references(() => clinicalCases.caseId),
  // PF13 (migration 0040): where it was written; NULL = no facility.
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'set null' }),
  status: varchar('status', { length: 20 }).$type<'draft' | 'signed' | 'cancelled'>().notNull().default('draft'),
  items: jsonb('items').$type<PrescriptionItem[]>().notNull(),
  notes: varchar('notes', { length: 1000 }),
  catalogVersion: varchar('catalog_version', { length: 50 }).notNull(),
  signedAt: timestamp('signed_at', { withTimezone: true }),
  validUntil: timestamp('valid_until', { withTimezone: true }),
  contentHash: varchar('content_hash', { length: 64 }),
  signature: varchar('signature', { length: 128 }),
  verificationCode: varchar('verification_code', { length: 20 }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelledBy: uuid('cancelled_by').references(() => users.userId),
  cancelReason: varchar('cancel_reason', { length: 500 }),
  // PH09: set once, when a pharmacy dispenses it.
  dispensedOrderId: uuid('dispensed_order_id'),
  dispensedAt: timestamp('dispensed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type Prescription = typeof prescriptions.$inferSelect;

export type ReferralStatus = 'sent' | 'accepted' | 'declined' | 'completed' | 'cancelled';

export const referrals = pgTable('referrals', {
  referralId: uuid('referral_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  fromUserId: uuid('from_user_id').notNull().references(() => users.userId),
  fromFacilityId: uuid('from_facility_id').references(() => facilities.facilityId),
  toUserId: uuid('to_user_id').references(() => users.userId),
  toFacilityId: uuid('to_facility_id').references(() => facilities.facilityId),
  toSpecialty: varchar('to_specialty', { length: 100 }),
  caseId: uuid('case_id').references(() => clinicalCases.caseId),
  reason: text('reason').notNull(),
  urgency: varchar('urgency', { length: 20 }).$type<Urgency>().notNull().default('routine'),
  status: varchar('status', { length: 20 }).$type<ReferralStatus>().notNull().default('sent'),
  responseNote: varchar('response_note', { length: 1000 }),
  respondedBy: uuid('responded_by').references(() => users.userId),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type Referral = typeof referrals.$inferSelect;

export const TASK_KINDS = ['review', 'call_patient', 'request_info', 'measurement', 'other'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const clinicalTasks = pgTable('clinical_tasks', {
  taskId: uuid('task_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').references(() => users.userId, { onDelete: 'cascade' }),
  caseId: uuid('case_id').references(() => clinicalCases.caseId),
  // PF13 (migration 0040): the case's facility; NULL = no facility.
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'set null' }),
  kind: varchar('kind', { length: 20 }).$type<TaskKind>().notNull(),
  title: varchar('title', { length: 300 }).notNull(),
  details: varchar('details', { length: 2000 }),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.userId),
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  status: varchar('status', { length: 20 }).$type<'open' | 'done' | 'cancelled'>().notNull().default('open'),
  patientQuestion: varchar('patient_question', { length: 1000 }),
  patientResponse: varchar('patient_response', { length: 2000 }),
  respondedAt: timestamp('responded_at', { withTimezone: true }),
  createdBy: uuid('created_by').notNull().references(() => users.userId),
  completedBy: uuid('completed_by').references(() => users.userId),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type ClinicalTask = typeof clinicalTasks.$inferSelect;

export const messageThreads = pgTable('message_threads', {
  threadId: uuid('thread_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  clinicianUserId: uuid('clinician_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  caseId: uuid('case_id').references(() => clinicalCases.caseId),
  subject: varchar('subject', { length: 200 }).notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable('messages', {
  messageId: uuid('message_id').primaryKey().defaultRandom(),
  threadId: uuid('thread_id').notNull().references(() => messageThreads.threadId, { onDelete: 'cascade' }),
  senderUserId: uuid('sender_user_id').notNull().references(() => users.userId),
  body: varchar('body', { length: 4000 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  readAt: timestamp('read_at', { withTimezone: true }),
});

export const SAFETY_EVENT_TYPES = [
  'emergency_case',
  'ai_summary_rejected',
  'ai_summary_edited',
  'assessment_amended',
  'prescription_cancelled',
  'case_escalated',
  'referral_declined',
] as const;
export type SafetyEventType = (typeof SAFETY_EVENT_TYPES)[number];

export const safetyReviews = pgTable('safety_reviews', {
  reviewId: uuid('review_id').primaryKey().defaultRandom(),
  eventType: varchar('event_type', { length: 40 }).$type<SafetyEventType>().notNull(),
  eventRef: uuid('event_ref').notNull(),
  reviewerUserId: uuid('reviewer_user_id').notNull().references(() => users.userId),
  outcome: varchar('outcome', { length: 20 }).$type<'no_issue' | 'action_needed' | 'incident_raised'>().notNull(),
  notes: varchar('notes', { length: 2000 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
