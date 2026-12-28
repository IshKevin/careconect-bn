import { pgTable, uuid, varchar, timestamp, integer, numeric, time, primaryKey, smallint } from 'drizzle-orm/pg-core';

// Section 9: facility workspace. See migration 0015_facility_workspace.sql.

export const SERVICE_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'retired'] as const;
export type ServiceStatus = (typeof SERVICE_STATUSES)[number];
export const SERVICE_MODES = ['in_person', 'telemedicine'] as const;
export type ServiceMode = (typeof SERVICE_MODES)[number];

export const facilityServices = pgTable('facility_services', {
  serviceId: uuid('service_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  departmentId: uuid('department_id'),
  name: varchar('name', { length: 150 }).notNull(),
  code: varchar('code', { length: 30 }),
  description: varchar('description', { length: 1000 }),
  specialty: varchar('specialty', { length: 100 }),
  mode: varchar('mode', { length: 20 }).$type<ServiceMode>().notNull().default('in_person'),
  durationMinutes: integer('duration_minutes').notNull().default(30),
  price: numeric('price', { precision: 10, scale: 2 }).notNull().default('0'),
  status: varchar('status', { length: 20 }).$type<ServiceStatus>().notNull().default('draft'),
  reviewNote: varchar('review_note', { length: 1000 }),
  submittedBy: uuid('submitted_by'),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type FacilityService = typeof facilityServices.$inferSelect;

export type ScheduleStatus = 'proposed' | 'approved' | 'rejected' | 'retired';
export const facilitySchedules = pgTable('facility_schedules', {
  scheduleId: uuid('schedule_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  membershipId: uuid('membership_id').notNull(),
  dayOfWeek: integer('day_of_week').notNull(),
  startTime: time('start_time').notNull(),
  endTime: time('end_time').notNull(),
  slotMinutes: integer('slot_minutes').notNull().default(30),
  status: varchar('status', { length: 20 }).$type<ScheduleStatus>().notNull().default('proposed'),
  proposedBy: uuid('proposed_by'),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: varchar('review_note', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type FacilitySchedule = typeof facilitySchedules.$inferSelect;

export const QUEUE_STATUSES = ['waiting', 'called', 'in_service', 'done', 'left'] as const;
export type QueueStatus = (typeof QUEUE_STATUSES)[number];
export const queueEntries = pgTable('queue_entries', {
  entryId: uuid('entry_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  appointmentId: uuid('appointment_id').notNull(),
  departmentId: uuid('department_id'),
  ownerMembershipId: uuid('owner_membership_id').notNull(),
  status: varchar('status', { length: 20 }).$type<QueueStatus>().notNull().default('waiting'),
  checkedInAt: timestamp('checked_in_at', { withTimezone: true }).notNull().defaultNow(),
  checkedInBy: uuid('checked_in_by'),
  calledAt: timestamp('called_at', { withTimezone: true }),
  serviceStartedAt: timestamp('service_started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type QueueEntry = typeof queueEntries.$inferSelect;

export type FacilityEmailStatus = 'pending' | 'accepted' | 'delivered' | 'failed' | 'skipped';
export const facilityNotifications = pgTable('facility_notifications', {
  notificationId: uuid('notification_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  recipientUserId: uuid('recipient_user_id').notNull(),
  kind: varchar('kind', { length: 50 }).notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  body: varchar('body', { length: 1000 }).notNull(),
  link: varchar('link', { length: 500 }),
  emailStatus: varchar('email_status', { length: 20 }).$type<FacilityEmailStatus>().notNull().default('pending'),
  emailDetail: varchar('email_detail', { length: 200 }),
  providerMessageId: varchar('provider_message_id', { length: 200 }),
  readAt: timestamp('read_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const accessReviews = pgTable('access_reviews', {
  reviewId: uuid('review_id').primaryKey().defaultRandom(),
  facilityId: uuid('facility_id').notNull(),
  startedBy: uuid('started_by'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedBy: uuid('completed_by'),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  notes: varchar('notes', { length: 1000 }),
});

export const accessReviewItems = pgTable(
  'access_review_items',
  {
    reviewId: uuid('review_id').notNull(),
    membershipId: uuid('membership_id').notNull(),
    userId: uuid('user_id').notNull(),
    roleAtReview: varchar('role_at_review', { length: 30 }).notNull(),
    statusAtReview: varchar('status_at_review', { length: 30 }).notNull(),
    decision: varchar('decision', { length: 10 }).$type<'keep' | 'remove'>(),
    note: varchar('note', { length: 500 }),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => ({ pk: primaryKey({ columns: [t.reviewId, t.membershipId] }) }),
);

// PC03 (migration 0040): a facility's own rule for patients changing or cancelling appointments. Without a row,
// the platform default (system settings patientChangeCutoffHours) applies.
export const facilityAppointmentRules = pgTable('facility_appointment_rules', {
  facilityId: uuid('facility_id').primaryKey(),
  patientChangeCutoffHours: smallint('patient_change_cutoff_hours').notNull(),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type FacilityAppointmentRules = typeof facilityAppointmentRules.$inferSelect;
