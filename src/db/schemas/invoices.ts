import { pgTable, uuid, varchar, decimal, pgEnum, date, timestamp, text, boolean } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { consultations } from './consultations';
import { users } from './users';
import { doctors } from './doctors';

// Enums
export const invoiceStatusEnum = pgEnum('invoice_status', ['pending', 'paid', 'cancelled', 'refunded']);

// Invoices table
export const invoices = pgTable('invoices', {
  invoiceId: uuid('invoice_id').primaryKey().defaultRandom().notNull(),
  consultationId: uuid('consultation_id').references(() => consultations.consultationId, { onDelete: 'restrict' }).unique(),
  patientId: uuid('patient_id').references(() => users.userId, { onDelete: 'restrict' }).notNull(),
  // 0036: empty only for a feature invoice (paid to IsanoMed, no doctor involved).
  doctorId: uuid('doctor_id').references(() => doctors.doctorId, { onDelete: 'restrict' }),
  invoiceNumber: varchar('invoice_number', { length: 20 }).unique().notNull(),
  notes: text('notes'),
  totalAmount: decimal('total_amount', { precision: 10, scale: 2 }).default('0.00').notNull(),
  invoiceStatus: invoiceStatusEnum('invoice_status').default('pending').notNull(),
  invoiceDate: date('invoice_date').defaultNow().notNull(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
  // 0030: the bill split between an insurer (for example Mutuelle de Santé) and the patient. When set,
  // the patient pays patientShare through IsanoMed; otherwise the whole total.
  insurerShare: decimal('insurer_share', { precision: 10, scale: 2 }),
  patientShare: decimal('patient_share', { precision: 10, scale: 2 }),
  costSplitCoverageId: uuid('cost_split_coverage_id'),
  costSplitBy: uuid('cost_split_by'),
  costSplitAt: timestamp('cost_split_at', { withTimezone: true }),
  costSplitNote: varchar('cost_split_note', { length: 300 }),
  // 0036: what the invoice is for and who receives the money (booking fee and features: IsanoMed;
  // consultation: the clinic), who pays it and how (PAY-1..9). Never card details, PINs or bank logins.
  invoiceType: varchar('invoice_type', { length: 15 }).$type<'consultation' | 'booking_fee' | 'feature'>().default('consultation').notNull(),
  payee: varchar('payee', { length: 10 }).$type<'clinic' | 'isanomed'>().default('clinic').notNull(),
  appointmentId: uuid('appointment_id'),
  facilityId: uuid('facility_id'),
  featureKey: varchar('feature_key', { length: 60 }),
  payerKind: varchar('payer_kind', { length: 10 }).$type<'patient' | 'other'>(),
  payerName: varchar('payer_name', { length: 200 }),
  payerPhone: varchar('payer_phone', { length: 20 }),
  payerAgreedByPatient: boolean('payer_agreed_by_patient'),
  paymentWay: varchar('payment_way', { length: 15 }).$type<'mtn_momo' | 'airtel_money' | 'card' | 'bank_transfer'>(),
  recordedBy: uuid('recorded_by'),
  issuedAt: timestamp('issued_at', { withTimezone: true }),
  dueAt: timestamp('due_at', { withTimezone: true }),
  replacesInvoiceId: uuid('replaces_invoice_id'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: varchar('cancel_reason', { length: 300 }),
  creditApplied: decimal('credit_applied', { precision: 10, scale: 2 }),
  payTokenHash: varchar('pay_token_hash', { length: 64 }),
  markedPaidBy: uuid('marked_paid_by'),
  bankReference: varchar('bank_reference', { length: 100 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Relations
export const invoicesRelations = relations(invoices, ({ one }) => ({
  consultation: one(consultations, {
    fields: [invoices.consultationId],
    references: [consultations.consultationId],
  }),
  patient: one(users, {
    fields: [invoices.patientId],
    references: [users.userId],
  }),
  doctor: one(doctors, {
    fields: [invoices.doctorId],
    references: [doctors.doctorId],
  }),
}));

// Date validation helpers
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

// Base select schema
export const selectInvoiceSchema = createSelectSchema(invoices);

// Custom insert schema
export const insertInvoiceSchema = z.object({
  invoiceId: z.string().uuid().optional(),
  consultationId: z.string().uuid('Invalid consultation ID format').nullable().optional(),
  patientId: z.string().uuid('Invalid patient ID format'),
  doctorId: z.string().uuid('Invalid doctor ID format'),
  invoiceNumber: z.string().min(1, 'Invoice number is required').max(20, 'Invoice number too long'),
  notes: z.string().max(1000, 'Invoice notes are too long').nullable().optional(),
  totalAmount: z.string().regex(/^\d+(\.\d{1,2})?$/, 'Invalid amount format').default('0.00'),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']).default('pending'),
  invoiceDate: z.string().regex(dateRegex, 'Date must be in YYYY-MM-DD format').optional(),
  paidAt: z.date().nullable().optional(),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
});

// Update schema
export const updateInvoiceSchema = z.object({
  totalAmount: z.string().regex(/^\d+(\.\d{1,2})?$/, 'Invalid amount format').optional(),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']).optional(),
  invoiceDate: z.string().regex(dateRegex, 'Date must be in YYYY-MM-DD format').optional(),
  paidAt: z.date().nullable().optional(),
});

// Invoice with consultation and patient/doctor details
export const invoiceWithDetailsSchema = z.object({
  invoiceId: z.string().uuid(),
  consultationId: z.string().uuid().nullable(),
  patientId: z.string().uuid(),
  doctorId: z.string().uuid(),
  invoiceNumber: z.string(),
  notes: z.string().nullable(),
  totalAmount: z.string(),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']),
  invoiceDate: z.string(),
  paidAt: z.date().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  consultation: z.object({
    appointmentId: z.string().uuid(),
    notes: z.string(),
    appointment: z.object({
      appointmentType: z.enum(['consultation', 'follow_up', 'emergency', 'telemedicine', 'routine_checkup']),
      scheduledDate: z.string(),
      scheduledTime: z.string(),
    }),
  }).nullable(),
  patient: z.object({
    email: z.string().email(),
    phoneNumber: z.string(),
    profile: z.object({
      firstName: z.string(),
      lastName: z.string(),
    }).optional(),
  }),
  doctor: z.object({
    specialty: z.string(),
    consultationFee: z.string(),
    user: z.object({
      email: z.string().email(),
      profile: z.object({
        firstName: z.string(),
        lastName: z.string(),
      }).optional(),
    }),
  }),
});

// Create invoice request schema
export const createInvoiceSchema = z.object({
  consultationId: z.string().uuid('Invalid consultation ID'),
  totalAmount: z.number().positive('Amount must be positive'),
});

// Update invoice status schema
export const updateInvoiceStatusSchema = z.object({
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']),
  paidAt: z.date().nullable().optional(),
});

// Invoice filters for queries
export const invoiceFiltersSchema = z.object({
  patientId: z.string().uuid().optional(),
  doctorId: z.string().uuid().optional(),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']).optional(),
  startDate: z.string().regex(dateRegex).optional(),
  endDate: z.string().regex(dateRegex).optional(),
  minAmount: z.number().positive().optional(),
  maxAmount: z.number().positive().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// Invoice summary for reports
export const invoiceSummarySchema = z.object({
  invoiceId: z.string().uuid(),
  invoiceNumber: z.string(),
  notes: z.string().nullable(),
  patientName: z.string(),
  doctorName: z.string(),
  totalAmount: z.string(),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']),
  invoiceDate: z.string(),
  paidAt: z.date().nullable(),
});

// Payment record schema
export const paymentRecordSchema = z.object({
  invoiceId: z.string().uuid(),
  amount: z.number().positive(),
  paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'bank_transfer', 'insurance']),
  transactionReference: z.string().optional(),
  paidAt: z.date(),
});

// Additional schemas for specific operations
export const markInvoiceAsPaidSchema = z.object({
  paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'bank_transfer', 'insurance']),
  transactionReference: z.string().optional(),
  paidAt: z.date().optional(), // Defaults to now if not provided
});

export const invoicePaymentSchema = z.object({
  invoiceId: z.string().uuid('Invalid invoice ID'),
  amount: z.number().positive('Payment amount must be positive'),
  paymentMethod: z.enum(['cash', 'card', 'mobile_money', 'bank_transfer', 'insurance']),
  transactionReference: z.string().optional(),
  notes: z.string().optional(),
});

export const invoiceReportFiltersSchema = z.object({
  startDate: z.string().regex(dateRegex, 'Start date must be in YYYY-MM-DD format'),
  endDate: z.string().regex(dateRegex, 'End date must be in YYYY-MM-DD format'),
  doctorId: z.string().uuid().optional(),
  invoiceStatus: z.enum(['pending', 'paid', 'cancelled', 'refunded']).optional(),
  groupBy: z.enum(['day', 'week', 'month']).default('day'),
});

export const overDueInvoicesSchema = z.object({
  daysOverdue: z.number().int().min(1).default(30),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// Invoice generation schema
export const generateInvoiceSchema = z.object({
  consultationId: z.string().uuid('Invalid consultation ID').optional(),
  patientId: z.string().uuid('Invalid patient ID').optional(),
  customAmount: z.number().positive().max(99_999_999.99).optional(), // Override consultation fee if needed
  additionalCharges: z.array(z.object({
    description: z.string().trim().min(1, 'Charge description required').max(255),
    amount: z.number().positive('Charge amount must be positive').max(99_999_999.99),
  })).optional(),
  notes: z.string().trim().max(1000, 'Invoice notes are too long').optional(),
}).refine(
  (data) => Boolean(data.consultationId) !== Boolean(data.patientId),
  { message: 'Provide either a consultation ID or a patient ID', path: ['patientId'] },
).refine(
  (data) => !data.patientId || Boolean(data.notes?.trim()),
  { message: 'A description is required for a standalone invoice', path: ['notes'] },
);

// Types
export type Invoice = typeof invoices.$inferSelect;
export type NewInvoice = typeof invoices.$inferInsert;
export type InsertInvoice = z.infer<typeof insertInvoiceSchema>;
export type UpdateInvoice = z.infer<typeof updateInvoiceSchema>;
export type InvoiceWithDetails = z.infer<typeof invoiceWithDetailsSchema>;
export type CreateInvoiceRequest = z.infer<typeof createInvoiceSchema>;
export type UpdateInvoiceStatusRequest = z.infer<typeof updateInvoiceStatusSchema>;
export type InvoiceFilters = z.infer<typeof invoiceFiltersSchema>;
export type InvoiceSummary = z.infer<typeof invoiceSummarySchema>;
export type PaymentRecord = z.infer<typeof paymentRecordSchema>;
export type MarkInvoiceAsPaid = z.infer<typeof markInvoiceAsPaidSchema>;
export type InvoicePayment = z.infer<typeof invoicePaymentSchema>;
export type InvoiceReportFilters = z.infer<typeof invoiceReportFiltersSchema>;
export type OverDueInvoices = z.infer<typeof overDueInvoicesSchema>;
export type GenerateInvoice = z.infer<typeof generateInvoiceSchema>;

// Enum types
export type InvoiceStatus = 'pending' | 'paid' | 'cancelled';
export type PaymentMethod = 'cash' | 'card' | 'mobile_money' | 'bank_transfer' | 'insurance';