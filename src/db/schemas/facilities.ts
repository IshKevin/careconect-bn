import { pgTable, uuid, varchar, pgEnum, timestamp, index, jsonb, numeric, date, boolean, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { organizations } from './organizations';

// A healthcare facility (hospital, clinic, practice, pharmacy, laboratory) that employs or contracts staff.
// PF08: every facility belongs to an organization and carries an approval state (verificationStatus).
// Clinic settlement is calculated per facility. Only a settlement reference is stored here,
// never bank details.
export const facilityVerificationEnum = pgEnum('facility_verification_status', ['pending', 'verified', 'rejected', 'suspended']);

export const FACILITY_TYPES = ['hospital', 'clinic', 'private_practice', 'health_center', 'pharmacy', 'laboratory'] as const;
export type FacilityType = (typeof FACILITY_TYPES)[number];

// FA02: opening hours per weekday (0 = Sunday). A missing day means closed.
export type OpeningHours = Partial<Record<'0' | '1' | '2' | '3' | '4' | '5' | '6', { open: string; close: string }>>;

export const facilities = pgTable('facilities', {
  facilityId: uuid('facility_id').primaryKey().defaultRandom().notNull(),
  organizationId: uuid('organization_id')
    .references((): AnyPgColumn => organizations.organizationId, { onDelete: 'restrict' })
    .notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  facilityType: varchar('facility_type', { length: 50 }).notNull(),
  registrationNumber: varchar('registration_number', { length: 100 }).unique().notNull(),
  district: varchar('district', { length: 100 }),
  contactEmail: varchar('contact_email', { length: 255 }),
  contactPhone: varchar('contact_phone', { length: 20 }),
  verificationStatus: facilityVerificationEnum('verification_status').default('pending').notNull(),
  settlementAccountRef: varchar('settlement_account_ref', { length: 255 }),
  // FA02: public profile.
  address: varchar('address', { length: 500 }),
  // 0030: below the district. Text until the NISR list of sectors, cells and villages is imported.
  sector: varchar('sector', { length: 100 }),
  cell: varchar('cell', { length: 100 }),
  village: varchar('village', { length: 100 }),
  latitude: numeric('latitude', { precision: 9, scale: 6 }),
  longitude: numeric('longitude', { precision: 9, scale: 6 }),
  openingHours: jsonb('opening_hours').$type<OpeningHours>(),
  description: varchar('description', { length: 1000 }),
  // FA01: who registered it and who reviewed it. FA15: who suspended it and why.
  registeredBy: uuid('registered_by'),
  reviewNote: varchar('review_note', { length: 1000 }),
  reviewedBy: uuid('reviewed_by'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  suspensionReason: varchar('suspension_reason', { length: 500 }),
  suspendedBy: uuid('suspended_by'),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  // PH01/LAB01: operating licence of a pharmacy or laboratory. PH02: how a pharmacy hands over medicines.
  licenceNumber: varchar('licence_number', { length: 100 }),
  licenceIssuer: varchar('licence_issuer', { length: 200 }),
  licenceExpiresOn: date('licence_expires_on', { mode: 'string' }),
  licenceDocumentRef: varchar('licence_document_ref', { length: 300 }),
  licenceFileId: uuid('licence_file_id'),
  offersCollection: boolean('offers_collection').notNull().default(true),
  offersDelivery: boolean('offers_delivery').notNull().default(false),
  deliveryDistricts: jsonb('delivery_districts').$type<string[]>(),
  // 0036 (PAY-8, PAY-12): where payers pay the clinic. The merchant account receives card and mobile
  // money through Pesapal; the bank account is shown on invoices paid by transfer. RSSB agreement:
  // mutuelle patients are warned before booking when it is not confirmed.
  merchantProvider: varchar('merchant_provider', { length: 20 }).$type<'pesapal'>(),
  merchantAccountRef: varchar('merchant_account_ref', { length: 120 }),
  merchantStatus: varchar('merchant_status', { length: 12 }).$type<'not_set' | 'pending' | 'verified' | 'rejected'>().notNull().default('not_set'),
  merchantVerifiedBy: uuid('merchant_verified_by'),
  merchantVerifiedAt: timestamp('merchant_verified_at', { withTimezone: true }),
  bankName: varchar('bank_name', { length: 120 }),
  bankAccountName: varchar('bank_account_name', { length: 200 }),
  bankAccountNumber: varchar('bank_account_number', { length: 40 }),
  bankBranch: varchar('bank_branch', { length: 120 }),
  rssbAgreement: boolean('rssb_agreement'),
  paymentAccountsUpdatedBy: uuid('payment_accounts_updated_by'),
  paymentAccountsUpdatedAt: timestamp('payment_accounts_updated_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  organizationIdIdx: index('facilities_organization_id_idx').on(table.organizationId),
}));

export type Facility = typeof facilities.$inferSelect;
export type FacilityVerificationStatus = (typeof facilityVerificationEnum.enumValues)[number];
