import { pgTable, uuid, varchar, timestamp, integer, boolean, jsonb, serial } from 'drizzle-orm/pg-core';

// Section 11: platform administration. See migration 0017_platform_admin.sql.

export const settingsChanges = pgTable('settings_changes', {
  changeId: uuid('change_id').primaryKey().defaultRandom(),
  changes: jsonb('changes').$type<Record<string, { from: unknown; to: unknown }>>().notNull(),
  reason: varchar('reason', { length: 500 }),
  stepUp: boolean('step_up').notNull().default(false),
  changedBy: uuid('changed_by'),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const featureFlags = pgTable('feature_flags', {
  key: varchar('key', { length: 60 }).primaryKey(),
  description: varchar('description', { length: 500 }).notNull(),
  enabled: boolean('enabled').notNull().default(true),
  audience: jsonb('audience').$type<string[] | null>(),
  version: integer('version').notNull().default(1),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // 0036: the feature catalogue (owner decision 4). Prices are in feature_prices.
  name: varchar('name', { length: 120 }),
  category: varchar('category', { length: 30 }),
  patientFacing: boolean('patient_facing').notNull().default(false),
  locked: boolean('locked').notNull().default(false),
  lockedReason: varchar('locked_reason', { length: 300 }),
  chargePoint: varchar('charge_point', { length: 20 }).$type<'on_use' | 'after_confirmation'>().notNull().default('on_use'),
  availableFrom: timestamp('available_from', { withTimezone: true }),
  availableUntil: timestamp('available_until', { withTimezone: true }),
});
export type FeatureFlag = typeof featureFlags.$inferSelect;

export const featureFlagChanges = pgTable('feature_flag_changes', {
  changeId: uuid('change_id').primaryKey().defaultRandom(),
  key: varchar('key', { length: 60 }).notNull(),
  version: integer('version').notNull(),
  enabled: boolean('enabled').notNull(),
  audience: jsonb('audience').$type<string[] | null>(),
  previousEnabled: boolean('previous_enabled'),
  previousAudience: jsonb('previous_audience').$type<string[] | null>(),
  reason: varchar('reason', { length: 500 }).notNull(),
  revertsChangeId: uuid('reverts_change_id'),
  changedBy: uuid('changed_by'),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  // 0036: 'switch' (on/off, audience, dates) or 'price'; details holds the before and after.
  kind: varchar('kind', { length: 10 }).$type<'switch' | 'price'>().notNull().default('switch'),
  details: jsonb('details').$type<Record<string, unknown>>(),
});

export const TICKET_CATEGORIES = ['account', 'appointment', 'payment', 'pharmacy', 'laboratory', 'technical', 'facility', 'other'] as const;
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const TICKET_STATUSES = ['open', 'in_progress', 'waiting_on_requester', 'resolved', 'closed'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const supportTickets = pgTable('support_tickets', {
  ticketId: uuid('ticket_id').primaryKey().defaultRandom(),
  number: serial('number').notNull(),
  requesterUserId: uuid('requester_user_id').notNull(),
  subject: varchar('subject', { length: 200 }).notNull(),
  description: varchar('description', { length: 4000 }).notNull(),
  category: varchar('category', { length: 20 }).$type<(typeof TICKET_CATEGORIES)[number]>().notNull(),
  priority: varchar('priority', { length: 10 }).$type<(typeof TICKET_PRIORITIES)[number]>().notNull().default('normal'),
  status: varchar('status', { length: 30 }).$type<TicketStatus>().notNull().default('open'),
  ownerUserId: uuid('owner_user_id'),
  outcome: varchar('outcome', { length: 1000 }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type SupportTicket = typeof supportTickets.$inferSelect;

export const supportTicketEvents = pgTable('support_ticket_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  ticketId: uuid('ticket_id').notNull(),
  kind: varchar('kind', { length: 30 }).notNull(),
  visibility: varchar('visibility', { length: 10 }).$type<'public' | 'internal'>().notNull().default('public'),
  fromStatus: varchar('from_status', { length: 30 }),
  toStatus: varchar('to_status', { length: 30 }),
  message: varchar('message', { length: 4000 }),
  actorUserId: uuid('actor_user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const INCIDENT_CATEGORIES = ['clinical', 'ai', 'medication', 'emergency', 'laboratory', 'data_privacy', 'technical', 'other'] as const;
export const INCIDENT_SEVERITIES = ['low', 'moderate', 'major', 'critical'] as const;
export const INCIDENT_STATUSES = ['reported', 'investigating', 'actions_pending', 'resolved', 'closed'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export const safetyIncidents = pgTable('safety_incidents', {
  incidentId: uuid('incident_id').primaryKey().defaultRandom(),
  number: serial('number').notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  description: varchar('description', { length: 4000 }).notNull(),
  category: varchar('category', { length: 20 }).$type<(typeof INCIDENT_CATEGORIES)[number]>().notNull(),
  severity: varchar('severity', { length: 10 }).$type<(typeof INCIDENT_SEVERITIES)[number]>().notNull(),
  status: varchar('status', { length: 20 }).$type<IncidentStatus>().notNull().default('reported'),
  ownerUserId: uuid('owner_user_id'),
  reportedBy: uuid('reported_by'),
  patientUserId: uuid('patient_user_id'),
  sourceKind: varchar('source_kind', { length: 40 }),
  sourceRef: varchar('source_ref', { length: 100 }),
  occurredAt: timestamp('occurred_at', { withTimezone: true }),
  rootCause: varchar('root_cause', { length: 2000 }),
  actions: varchar('actions', { length: 2000 }),
  resolution: varchar('resolution', { length: 2000 }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
export type SafetyIncident = typeof safetyIncidents.$inferSelect;

export const safetyIncidentEvents = pgTable('safety_incident_events', {
  eventId: uuid('event_id').primaryKey().defaultRandom(),
  incidentId: uuid('incident_id').notNull(),
  kind: varchar('kind', { length: 30 }).notNull(),
  fromStatus: varchar('from_status', { length: 20 }),
  toStatus: varchar('to_status', { length: 20 }),
  note: varchar('note', { length: 2000 }),
  actorUserId: uuid('actor_user_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const serviceAlerts = pgTable('service_alerts', {
  alertId: uuid('alert_id').primaryKey().defaultRandom(),
  checkKey: varchar('check_key', { length: 40 }).notNull(),
  status: varchar('status', { length: 10 }).$type<'firing' | 'resolved'>().notNull().default('firing'),
  detail: varchar('detail', { length: 1000 }),
  notifiedCount: integer('notified_count').notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});
