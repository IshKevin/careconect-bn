import { pgTable, uuid, varchar, pgEnum, timestamp, unique, uniqueIndex, index, foreignKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';
import { facilities } from './facilities';

// PF07: a healthcare organization (a hospital group, a pharmacy chain, a single clinic's owner).
// It owns one or more facilities. Only an active organization's facilities can grant staff access.
export const organizationStatusEnum = pgEnum('organization_status', ['pending', 'active', 'suspended', 'closed']);

export const ORGANIZATION_TYPES = ['public', 'private', 'faith_based', 'ngo', 'other'] as const;

export const organizations = pgTable('organizations', {
  organizationId: uuid('organization_id').primaryKey().defaultRandom().notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  registrationNumber: varchar('registration_number', { length: 100 }).unique().notNull(),
  organizationType: varchar('organization_type', { length: 50 }).default('private').notNull(),
  status: organizationStatusEnum('status').default('pending').notNull(),
  district: varchar('district', { length: 100 }),
  contactEmail: varchar('contact_email', { length: 255 }),
  contactPhone: varchar('contact_phone', { length: 20 }),
  // FA01: set when the organization was created by a facility's own registration.
  registeredBy: uuid('registered_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// PF09: a department belongs to exactly one facility; the database refuses one without it.
export const departmentStatusEnum = pgEnum('department_status', ['active', 'inactive']);

export const departments = pgTable(
  'departments',
  {
    departmentId: uuid('department_id').primaryKey().defaultRandom().notNull(),
    facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'restrict' }).notNull(),
    name: varchar('name', { length: 150 }).notNull(),
    code: varchar('code', { length: 30 }),
    status: departmentStatusEnum('status').default('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    departmentFacilityUnique: unique('departments_department_facility_unique').on(table.departmentId, table.facilityId),
    facilityNameUnique: uniqueIndex('departments_facility_name_unique').on(table.facilityId, sql`lower(${table.name})`),
  }),
);

// PF10: a person's place in a facility. Access that depends on it is checked against this row on
// every request, so a suspension or removal applies at once.
export const membershipStatusEnum = pgEnum('membership_status', ['invited', 'pending_approval', 'active', 'suspended', 'removed']);
export const membershipRoleEnum = pgEnum('membership_role', [
  'facility_admin',
  'doctor',
  'nurse',
  'pharmacist',
  'lab_technician',
  'receptionist',
  'staff',
]);

export const facilityMemberships = pgTable(
  'facility_memberships',
  {
    membershipId: uuid('membership_id').primaryKey().defaultRandom().notNull(),
    facilityId: uuid('facility_id').references(() => facilities.facilityId, { onDelete: 'cascade' }).notNull(),
    userId: uuid('user_id').references(() => users.userId, { onDelete: 'cascade' }).notNull(),
    departmentId: uuid('department_id'),
    role: membershipRoleEnum('role').notNull(),
    status: membershipStatusEnum('status').notNull(),
    invitedBy: uuid('invited_by').references(() => users.userId, { onDelete: 'set null' }),
    invitedAt: timestamp('invited_at', { withTimezone: true }),
    approvedBy: uuid('approved_by').references(() => users.userId, { onDelete: 'set null' }),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    statusChangedBy: uuid('status_changed_by').references(() => users.userId, { onDelete: 'set null' }),
    statusChangedAt: timestamp('status_changed_at', { withTimezone: true }),
    statusReason: varchar('status_reason', { length: 500 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    departmentFk: foreignKey({
      name: 'facility_memberships_department_fk',
      columns: [table.departmentId, table.facilityId],
      foreignColumns: [departments.departmentId, departments.facilityId],
    }).onDelete('restrict'),
    openUnique: uniqueIndex('facility_memberships_open_unique')
      .on(table.facilityId, table.userId)
      .where(sql`${table.status} <> 'removed'`),
    userIdIdx: index('facility_memberships_user_id_idx').on(table.userId),
  }),
);

export type Organization = typeof organizations.$inferSelect;
export type OrganizationStatus = (typeof organizationStatusEnum.enumValues)[number];
export type Department = typeof departments.$inferSelect;
export type FacilityMembership = typeof facilityMemberships.$inferSelect;
export type MembershipRole = (typeof membershipRoleEnum.enumValues)[number];
export type MembershipStatus = (typeof membershipStatusEnum.enumValues)[number];
