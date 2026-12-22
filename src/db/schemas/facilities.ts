import { pgTable, uuid, varchar, pgEnum, timestamp, index, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { organizations } from './organizations';

// A healthcare facility (hospital, clinic, practice, pharmacy, laboratory) that employs or contracts staff.
// PF08: every facility belongs to an organization and carries an approval state (verificationStatus).
// Clinic settlement is calculated per facility. Only a settlement reference is stored here,
// never bank details.
export const facilityVerificationEnum = pgEnum('facility_verification_status', ['pending', 'verified', 'rejected', 'suspended']);

export const FACILITY_TYPES = ['hospital', 'clinic', 'private_practice', 'health_center', 'pharmacy', 'laboratory'] as const;
export type FacilityType = (typeof FACILITY_TYPES)[number];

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
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (table) => ({
  organizationIdIdx: index('facilities_organization_id_idx').on(table.organizationId),
}));

export type Facility = typeof facilities.$inferSelect;
export type FacilityVerificationStatus = (typeof facilityVerificationEnum.enumValues)[number];
