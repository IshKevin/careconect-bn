import { pgTable, uuid, varchar, timestamp, integer, char, boolean, date } from 'drizzle-orm/pg-core';
import { users } from './users';

// PF18 / PA08. See migration 0024_file_storage.sql.
export const FILE_PURPOSES = ['patient_document', 'credential_document', 'facility_licence', 'lab_result_attachment', 'reading_photo', 'consultation_attachment'] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];
export const SCAN_STATUSES = ['pending', 'clean', 'infected', 'error', 'not_scanned'] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

export const storedFiles = pgTable('stored_files', {
  fileId: uuid('file_id').primaryKey().defaultRandom(),
  purpose: varchar('purpose', { length: 40 }).$type<FilePurpose>().notNull(),
  ownerUserId: uuid('owner_user_id').references(() => users.userId, { onDelete: 'set null' }),
  subjectUserId: uuid('subject_user_id').references(() => users.userId, { onDelete: 'cascade' }),
  objectKey: varchar('object_key', { length: 300 }).notNull().unique(),
  originalName: varchar('original_name', { length: 255 }).notNull(),
  contentType: varchar('content_type', { length: 100 }).notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: char('sha256', { length: 64 }).notNull(),
  encryption: varchar('encryption', { length: 20 }).notNull().default('aes-256-gcm:v1'),
  scanStatus: varchar('scan_status', { length: 20 }).$type<ScanStatus>().notNull().default('pending'),
  scanDetail: varchar('scan_detail', { length: 300 }),
  scannedAt: timestamp('scanned_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedBy: uuid('deleted_by').references(() => users.userId, { onDelete: 'set null' }),
});
export type StoredFile = typeof storedFiles.$inferSelect;

export const DOCUMENT_CATEGORIES = ['lab_report', 'imaging', 'prescription', 'referral', 'discharge_summary', 'vaccination', 'insurance', 'other'] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const patientDocuments = pgTable('patient_documents', {
  documentId: uuid('document_id').primaryKey().defaultRandom(),
  patientUserId: uuid('patient_user_id').notNull().references(() => users.userId, { onDelete: 'cascade' }),
  fileId: uuid('file_id').notNull().unique().references(() => storedFiles.fileId),
  title: varchar('title', { length: 200 }).notNull(),
  category: varchar('category', { length: 30 }).$type<DocumentCategory>().notNull(),
  documentDate: date('document_date', { mode: 'string' }),
  notes: varchar('notes', { length: 1000 }),
  sharedWithCareTeam: boolean('shared_with_care_team').notNull().default(false),
  uploadedBy: uuid('uploaded_by').references(() => users.userId, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});
export type PatientDocument = typeof patientDocuments.$inferSelect;
