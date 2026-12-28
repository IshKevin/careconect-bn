import { pgTable, uuid, varchar, timestamp, integer, boolean, jsonb, numeric, date } from 'drizzle-orm/pg-core';

// Physician demo changes, part "billing" (BOOK-1..5, PAY-1..21, feature catalogue).
// See migration 0036_booking_billing.sql. Columns added to appointments, invoices, facilities,
// payment_transactions and feature_flags are declared in those tables' own files.

export const PAYER_TYPES = ['private', 'insured', 'mutuelle'] as const;
export type PayerType = (typeof PAYER_TYPES)[number];

export const TRANSFER_STATUSES = ['not_requested', 'requested', 'received'] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const BOOKING_FEE_STATUSES = [
  'not_required',
  'awaiting_payment',
  'paid',
  'waived',
  'released',
  'cancelled',
  'refund_or_new_date',
  'refund_requested',
  'credited',
  'kept',
] as const;
export type BookingFeeStatus = (typeof BOOKING_FEE_STATUSES)[number];

export const INVOICE_TYPES = ['consultation', 'booking_fee', 'feature'] as const;
export type InvoiceType = (typeof INVOICE_TYPES)[number];

/** PAY-6/7/8: the payment way is recorded, never the card, PIN or bank login behind it. */
export const PAYMENT_WAYS = ['mtn_momo', 'airtel_money', 'card', 'bank_transfer'] as const;
export type PaymentWay = (typeof PAYMENT_WAYS)[number];

export const appointmentTransfers = pgTable('appointment_transfers', {
  transferId: uuid('transfer_id').primaryKey().defaultRandom(),
  appointmentId: uuid('appointment_id').notNull().unique(),
  status: varchar('status', { length: 15 }).$type<TransferStatus>().notNull().default('not_requested'),
  issuingFacility: varchar('issuing_facility', { length: 200 }),
  fileId: uuid('file_id'),
  receivedOn: date('received_on', { mode: 'string' }),
  remindersSent: integer('reminders_sent').notNull().default(0),
  lastReminderAt: timestamp('last_reminder_at', { withTimezone: true }),
  updatedBy: uuid('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const bookingCredits = pgTable('booking_credits', {
  creditId: uuid('credit_id').primaryKey().defaultRandom(),
  patientId: uuid('patient_id').notNull(),
  amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
  reason: varchar('reason', { length: 30 }).$type<'patient_cancelled' | 'doctor_cancelled_new_date'>().notNull(),
  originalInvoiceId: uuid('original_invoice_id').notNull().unique(),
  usedInvoiceId: uuid('used_invoice_id'),
  usedOn: timestamp('used_on', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const billingMessages = pgTable('billing_messages', {
  messageId: uuid('message_id').primaryKey().defaultRandom(),
  kind: varchar('kind', { length: 30 }).notNull(),
  appointmentId: uuid('appointment_id'),
  invoiceId: uuid('invoice_id'),
  recipient: varchar('recipient', { length: 10 }).$type<'patient' | 'payer'>().notNull(),
  phoneMasked: varchar('phone_masked', { length: 30 }),
  deliveryId: uuid('delivery_id'),
  notificationId: uuid('notification_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const billingFlags = pgTable('billing_flags', {
  flagId: uuid('flag_id').primaryKey().defaultRandom(),
  kind: varchar('kind', { length: 30 }).$type<'paid_twice' | 'paid_after_cancel'>().notNull(),
  invoiceId: uuid('invoice_id').notNull(),
  transactionId: uuid('transaction_id').unique(),
  detail: varchar('detail', { length: 300 }),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: uuid('resolved_by'),
  resolution: varchar('resolution', { length: 500 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const featurePrices = pgTable('feature_prices', {
  priceId: uuid('price_id').primaryKey().defaultRandom(),
  featureKey: varchar('feature_key', { length: 60 }).notNull(),
  chargeMode: varchar('charge_mode', { length: 5 }).$type<'free' | 'paid'>().notNull(),
  amountRwf: integer('amount_rwf').notNull().default(0),
  firstUseFree: boolean('first_use_free').notNull().default(false),
  exemptInsurerIds: jsonb('exempt_insurer_ids').$type<string[]>().notNull().default([]),
  paymentDeadlineHours: integer('payment_deadline_hours'),
  status: varchar('status', { length: 10 }).$type<'draft' | 'approved'>().notNull().default('draft'),
  effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull().defaultNow(),
  effectiveUntil: timestamp('effective_until', { withTimezone: true }),
  reason: varchar('reason', { length: 500 }).notNull(),
  createdBy: uuid('created_by'),
  approvedBy: uuid('approved_by'),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
export type FeaturePrice = typeof featurePrices.$inferSelect;

export const featureUses = pgTable('feature_uses', {
  useId: uuid('use_id').primaryKey().defaultRandom(),
  featureKey: varchar('feature_key', { length: 60 }).notNull(),
  userId: uuid('user_id').notNull(),
  basis: varchar('basis', { length: 15 }).$type<'free' | 'first_free' | 'exempt' | 'paid' | 'draft_free'>().notNull(),
  invoiceId: uuid('invoice_id'),
  status: varchar('status', { length: 10 }).$type<'awaiting' | 'available' | 'used' | 'cancelled'>().notNull().default('used'),
  reference: varchar('reference', { length: 100 }),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
