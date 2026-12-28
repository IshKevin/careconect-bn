import { pgTable, uuid, text, timestamp, varchar, smallint, integer, jsonb, date } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { appointments } from './appointments';
import { users } from './users';
import { doctors } from './doctors';
import { facilities } from './facilities';

export const CONSULTATION_STATUSES = ['draft', 'awaiting_results', 'signed'] as const;
export type ConsultationStatus = (typeof CONSULTATION_STATUSES)[number];
export interface ChiefComplaint { complaint: string; duration: string | null }
export interface ExamFinding { system: string; finding: string }

// Consultations table
export const consultations = pgTable('consultations', {
  consultationId: uuid('consultation_id').primaryKey().defaultRandom().notNull(),
  appointmentId: uuid('appointment_id').references(() => appointments.appointmentId, { onDelete: 'cascade' }).unique().notNull(),
  patientId: uuid('patient_id').references(() => users.userId, { onDelete: 'restrict' }).notNull(),
  doctorId: uuid('doctor_id').references(() => doctors.doctorId, { onDelete: 'restrict' }).notNull(),
  // PF13 (migration 0040): the clinic of the visit; facility-scoped staff see only their facility's records.
  facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'set null' }),
  finalNotes: text('notes').notNull(),
  interimNotes: text('interim_notes'),
  // EMR-1..7 (migration 0035): the consultation form. Status draft -> (awaiting_results) -> signed.
  status: varchar('status', { length: 20 }).$type<ConsultationStatus>().notNull().default('draft'),
  currentStep: smallint('current_step').notNull().default(1),
  chiefComplaints: jsonb('chief_complaints').$type<ChiefComplaint[]>().notNull().default([]),
  examFindings: jsonb('exam_findings').$type<ExamFinding[]>().notNull().default([]),
  examNotDoneReason: varchar('exam_not_done_reason', { length: 300 }),
  allergyStatus: varchar('allergy_status', { length: 20 }).$type<'none_known' | 'recorded'>(),
  planTreatment: text('plan_treatment'),
  planAdvice: text('plan_advice'),
  followUpDate: date('follow_up_date', { mode: 'string' }),
  draftVersion: integer('draft_version').notNull().default(1),
  draftSavedAt: timestamp('draft_saved_at', { withTimezone: true }),
  awaitingResultsSince: timestamp('awaiting_results_since', { withTimezone: true }),
  startedBy: uuid('started_by'),
  signedBy: uuid('signed_by'),
  signedAt: timestamp('signed_at', { withTimezone: true }),
  signedName: varchar('signed_name', { length: 200 }),
  signedLicenceNumber: varchar('signed_licence_number', { length: 100 }),
  signedSnapshot: jsonb('signed_snapshot').$type<Record<string, unknown>>(),
  contentHash: varchar('content_hash', { length: 64 }),
  signature: varchar('signature', { length: 128 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Relations
export const consultationsRelations = relations(consultations, ({ one }) => ({
  appointment: one(appointments, {
    fields: [consultations.appointmentId],
    references: [appointments.appointmentId],
  }),
  patient: one(users, {
    fields: [consultations.patientId],
    references: [users.userId],
  }),
  doctor: one(doctors, {
    fields: [consultations.doctorId],
    references: [doctors.doctorId],
  }),
}));

// Base select schema
export const selectConsultationSchema = createSelectSchema(consultations);

// Custom insert schema
export const insertConsultationSchema = z.object({
  consultationId: z.string().uuid().optional(),
  appointmentId: z.string().uuid('Invalid appointment ID format'),
  patientId: z.string().uuid('Invalid patient ID format'),
  doctorId: z.string().uuid('Invalid doctor ID format'),
  finalNotes: z.string().max(10000, 'Notes too long').optional(),
  interimNotes: z.string().max(10000, 'Notes too long').optional(),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
}).refine((data) => Boolean(data.finalNotes?.trim() || data.interimNotes?.trim()), {
  message: 'Interim or final notes are required',
});

// Update schema
export const updateConsultationSchema = z.object({
  finalNotes: z.string().min(1, 'Final notes are required').max(10000, 'Notes too long').optional(),
  interimNotes: z.string().min(1, 'Interim notes are required').max(10000, 'Notes too long').optional(),
  notes: z.string().min(1, 'Final notes are required').max(10000, 'Notes too long').optional(),
}).transform(({ notes, ...data }) => ({ ...data, finalNotes: data.finalNotes ?? notes }))
.refine((data) => data.finalNotes !== undefined || data.interimNotes !== undefined, {
  message: 'At least one notes field is required',
});

// Consultation with appointment and patient/doctor details
export const consultationWithDetailsSchema = z.object({
  consultationId: z.string().uuid(),
  appointmentId: z.string().uuid(),
  patientId: z.string().uuid(),
  doctorId: z.string().uuid(),
  facilityId: z.string().uuid().nullable().optional(),
  notes: z.string(),
  finalNotes: z.string(),
  interimNotes: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  appointment: z.object({
    appointmentType: z.enum(['consultation', 'follow_up', 'emergency', 'telemedicine', 'routine_checkup']),
    appointmentStatus: z.enum(['scheduled', 'confirmed', 'in_progress', 'completed', 'cancelled', 'rescheduled', 'no_show']),
    scheduledDate: z.string(),
    scheduledTime: z.string(),
    consultationFee: z.string(),
  }),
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

// Create consultation request schema
export const createConsultationSchema = z.object({
  appointmentId: z.string().uuid('Invalid appointment ID'),
  finalNotes: z.string().min(1, 'Final notes are required').max(10000, 'Notes too long').optional(),
  interimNotes: z.string().min(1, 'Interim notes are required').max(10000, 'Notes too long').optional(),
  notes: z.string().min(1, 'Final notes are required').max(10000, 'Notes too long').optional(),
}).transform(({ notes, ...data }) => ({ ...data, finalNotes: data.finalNotes ?? notes }))
.refine((data) => Boolean(data.finalNotes?.trim() || data.interimNotes?.trim()), {
  message: 'Interim or final notes are required',
});

// Consultation filters for queries
export const consultationFiltersSchema = z.object({
  patientId: z.string().uuid().optional(),
  doctorId: z.string().uuid().optional(),
  appointmentId: z.string().uuid().optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  searchNotes: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// Consultation summary for patient history
export const consultationSummarySchema = z.object({
  consultationId: z.string().uuid(),
  appointmentId: z.string().uuid(),
  appointmentType: z.enum(['consultation', 'follow_up', 'emergency', 'telemedicine', 'routine_checkup']),
  scheduledDate: z.string(),
  scheduledTime: z.string(),
  doctorName: z.string(),
  doctorSpecialty: z.string(),
  notesPreview: z.string(), // First 200 characters of notes
  createdAt: z.date(),
});

// Additional schemas for specific operations
export const consultationNotesUpdateSchema = z.object({
  finalNotes: z.string().min(1, 'Final notes are required').max(10000, 'Notes too long'),
});

// Consultation search schema
export const consultationSearchSchema = z.object({
  query: z.string().min(3, 'Search query must be at least 3 characters'),
  patientId: z.string().uuid().optional(),
  doctorId: z.string().uuid().optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// Patient consultation history schema
export const patientConsultationHistorySchema = z.object({
  patientId: z.string().uuid('Invalid patient ID'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  includeNotes: z.boolean().default(false),
});

// Doctor consultation summary schema
export const doctorConsultationSummarySchema = z.object({
  doctorId: z.string().uuid('Invalid doctor ID'),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

// Types
export type Consultation = typeof consultations.$inferSelect;
export type NewConsultation = typeof consultations.$inferInsert;
export type InsertConsultation = z.infer<typeof insertConsultationSchema>;
export type UpdateConsultation = z.infer<typeof updateConsultationSchema>;
export type ConsultationWithDetails = z.infer<typeof consultationWithDetailsSchema>;
export type CreateConsultationRequest = z.infer<typeof createConsultationSchema>;
export type ConsultationFilters = z.infer<typeof consultationFiltersSchema>;
export type ConsultationSummary = z.infer<typeof consultationSummarySchema>;
export type ConsultationNotesUpdate = z.infer<typeof consultationNotesUpdateSchema>;
export type ConsultationSearch = z.infer<typeof consultationSearchSchema>;
export type PatientConsultationHistory = z.infer<typeof patientConsultationHistorySchema>;
export type DoctorConsultationSummary = z.infer<typeof doctorConsultationSummarySchema>;