import { pgTable, uuid, varchar, timestamp, boolean, smallint, jsonb, text } from 'drizzle-orm/pg-core';
import { users } from './users';

// Section 7. See migration 0013_emergency.sql.

export const TRIAGE_LEVELS = ['information', 'watch', 'urgent', 'emergency'] as const;
export type TriageLevel = (typeof TRIAGE_LEVELS)[number];
export type CaseLevel = Exclude<TriageLevel, 'information'>;

export const CASE_STATUSES = ['open', 'acknowledged', 'escalated', 'resolved', 'cancelled'] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];
export const OPEN_CASE_STATUSES: CaseStatus[] = ['open', 'acknowledged', 'escalated'];

export const SIGNAL_SOURCES = ['sos', 'intake', 'checkin', 'measurement', 'crisis', 'sensor', 'isano', 'screening'] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

export interface CaseLocation {
  latitude: number;
  longitude: number;
  accuracyM: number | null;
  capturedAt: string;
  receivedAt: string;
}

export const emergencyCases = pgTable('emergency_cases', {
  caseId: uuid('case_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  level: varchar('level', { length: 20 }).$type<CaseLevel>().notNull(),
  status: varchar('status', { length: 20 }).$type<CaseStatus>().notNull().default('open'),
  source: varchar('source', { length: 20 }).$type<SignalSource>().notNull(),
  ownerUserId: uuid('owner_user_id').references(() => users.userId),
  escalationTier: smallint('escalation_tier').notNull().default(0),
  nextEscalationAt: timestamp('next_escalation_at', { withTimezone: true }),
  needsAttention: varchar('needs_attention', { length: 40 }),
  location: jsonb('location').$type<CaseLocation>(),
  outcome: varchar('outcome', { length: 40 }),
  outcomeNotes: varchar('outcome_notes', { length: 2000 }),
  followUp: varchar('follow_up', { length: 1000 }),
  cancelReason: varchar('cancel_reason', { length: 40 }),
  cancelNotes: varchar('cancel_notes', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  closedBy: uuid('closed_by').references(() => users.userId),
});
export type EmergencyCase = typeof emergencyCases.$inferSelect;

export const emergencySignals = pgTable('emergency_signals', {
  signalId: uuid('signal_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  caseId: uuid('case_id').references(() => emergencyCases.caseId, { onDelete: 'cascade' }),
  source: varchar('source', { length: 20 }).$type<SignalSource>().notNull(),
  sourceRef: uuid('source_ref'),
  idempotencyKey: varchar('idempotency_key', { length: 64 }),
  level: varchar('level', { length: 20 }).$type<TriageLevel>().notNull(),
  ruleSet: varchar('rule_set', { length: 100 }),
  matchedRules: text('matched_rules').array().notNull().default([]),
  facts: jsonb('facts').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const emergencyCaseEvents = pgTable('emergency_case_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  caseId: uuid('case_id').notNull().references(() => emergencyCases.caseId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 40 }).notNull(),
  actorUserId: uuid('actor_user_id').references(() => users.userId),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type NotificationStatus = 'accepted' | 'delivered' | 'failed' | 'skipped';

export const emergencyNotifications = pgTable('emergency_notifications', {
  notificationId: uuid('notification_id').primaryKey().defaultRandom(),
  caseId: uuid('case_id').notNull().references(() => emergencyCases.caseId, { onDelete: 'cascade' }),
  recipientKind: varchar('recipient_kind', { length: 20 }).$type<'contact' | 'responder'>().notNull(),
  recipientRef: uuid('recipient_ref').notNull(),
  recipientName: varchar('recipient_name', { length: 255 }).notNull(),
  channel: varchar('channel', { length: 20 }).notNull().default('email'),
  address: varchar('address', { length: 255 }),
  escalationTier: smallint('escalation_tier'),
  status: varchar('status', { length: 20 }).$type<NotificationStatus>().notNull(),
  detail: varchar('detail', { length: 200 }),
  providerMessageId: varchar('provider_message_id', { length: 100 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const emergencyResponders = pgTable('emergency_responders', {
  userId: uuid('user_id').primaryKey().references(() => users.userId, { onDelete: 'cascade' }),
  tier: smallint('tier').notNull().default(1),
  active: boolean('active').notNull().default(true),
  addedBy: uuid('added_by').references(() => users.userId),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
