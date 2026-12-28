import { pgTable, uuid, varchar, pgEnum, timestamp } from 'drizzle-orm/pg-core';
import { createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { locationInputSchema } from '../../utils/rwanda-locations';

// Enums
// 'sponsor' stays in the database enum only for closed historical accounts (migration 0034); no API
// creates, assigns or signs in a sponsor any more.
export const userTypeEnum = pgEnum('user_type', ['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin', 'sponsor']);
export const ACCOUNT_USER_TYPES = ['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin'] as const;
export const accountStatusEnum = pgEnum('account_status', ['active', 'inactive', 'suspended', 'pending_verification']);

// Users table
export const users = pgTable('users', {
  userId: uuid('user_id').primaryKey().defaultRandom().notNull(),
  // Null for a patient who signed up with a phone number only (migration 0029), or a child registered by a guardian (0034).
  email: varchar('email', { length: 255 }).unique(),
  phoneNumber: varchar('phone_number', { length: 20 }).unique(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  userType: userTypeEnum('user_type').notNull(),
  accountStatus: accountStatusEnum('account_status').default('active').notNull(),
  emailVerified: varchar('email_verified', { length: 255 }),
  phoneVerified: varchar('phone_verified', { length: 255 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  lastLogin: timestamp('last_login', { withTimezone: true }),
  loginAttempts: varchar('login_attempts', { length: 255 }),
  accountLockedUntil: timestamp('account_locked_until', { withTimezone: true }),
});

// Base select schema
export const selectUserSchema = createSelectSchema(users);

// Custom insert schema
export const insertUserSchema = z.object({
  userId: z.string().uuid().optional(),
  email: z.string().email('Invalid email format'),
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  passwordHash: z.string().min(60, 'Password hash must be valid BCrypt hash'),
  userType: z.enum(ACCOUNT_USER_TYPES),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']).default('active'),
  emailVerified: z.string().optional(),
  phoneVerified: z.string().optional(),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
  lastLogin: z.date().optional(),
  loginAttempts: z.string().optional(),
  accountLockedUntil: z.date().optional(),
});

// Update schema
export const updateUserSchema = z.object({
  email: z.string().email('Invalid email format').optional(),
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  passwordHash: z.string().min(60, 'Password hash must be valid BCrypt hash').optional(),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']).optional(),
  emailVerified: z.string().optional(),
  phoneVerified: z.string().optional(),
  lastLogin: z.date().optional(),
  loginAttempts: z.string().optional(),
  accountLockedUntil: z.date().optional(),
});

// What an admin may change on another user's account. Credentials and verification flags are
// never set directly: passwords go through the reset flows, and verification through its own links.
export const adminUpdateUserSchema = z.object({
  email: z.string().email('Invalid email format').optional(),
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']).optional(),
}).strict();

// Authentication schemas
// Email and password (everyone), or a confirmed +250 phone number and password (patients who chose a
// password; they can also sign in with an SMS code, see phone-auth.service).
export const userLoginSchema = z
  .object({
    email: z.string().email('Invalid email format').optional(),
    phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
    password: z.string().min(8, 'Password must be at least 8 characters'),
  })
  .refine((data) => Boolean(data.email) !== Boolean(data.phoneNumber), {
    message: 'Give your email address or your phone number',
    path: ['email'],
  });

// Patients, clinicians and facility staff (section 9) register directly. Sponsor accounts no longer exist.
// REG-1: a patient registers with identification only (date of birth, sex, identity document, telephone
// and data-use consent); medical history, allergies, medicines and sponsors are refused (patient-identity.service).
export const userRegistrationSchema = z
  .object({
    email: z.string().email('Invalid email format'),
    phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX'),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password too long'),
    userType: z.enum(['patient', 'doctor', 'nurse', 'staff']),
    firstName: z.string().min(1, 'First name is required').max(100, 'First name too long'),
    lastName: z.string().min(1, 'Last name is required').max(100, 'Last name too long'),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').optional(),
    sex: z.enum(['male', 'female', 'other']).optional(),
    idType: z.enum(['national_id', 'passport', 'refugee_id', 'birth_certificate']).optional(),
    idNumber: z.string().trim().min(4).max(40).optional(),
    dataUseConsent: z.object({ accepted: z.literal(true), version: z.string().trim().min(1).max(20) }).strict().optional(),
  })
  .strict()
  .superRefine((data, context) => {
    if (data.userType !== 'patient') return;
    for (const field of ['dateOfBirth', 'sex', 'idType', 'idNumber', 'dataUseConsent'] as const) {
      if (data[field] === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: 'Required for patients' });
    }
  });

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters').max(128, 'Password too long'),
  confirmPassword: z.string().min(1, 'Password confirmation is required'),
}).refine((data) => data.newPassword === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

export const resetPasswordSchema = z.object({
  email: z.string().email('Invalid email format'),
});

export const resetPasswordConfirmSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password too long'),
  confirmPassword: z.string().min(1, 'Password confirmation is required'),
}).refine((data) => data.newPassword === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

// Email verification schemas
export const emailVerificationSchema = z.object({
  email: z.string().email('Invalid email format'),
});

export const emailVerificationConfirmSchema = z.object({
  token: z.string().min(1, 'Verification token is required'),
  email: z.string().email('Invalid email format'),
});

// Phone verification schemas
export const phoneVerificationSchema = z.object({
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX'),
});

export const phoneVerificationConfirmSchema = z.object({
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX'),
  verificationCode: z.string().length(6, 'Verification code must be 6 digits'),
});

// User profile update schema
export const updateUserProfileSchema = z.object({
  email: z.string().email('Invalid email format').optional(),
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  firstName: z.string().min(1, 'First name is required').max(100, 'First name too long').optional(),
  lastName: z.string().min(1, 'Last name is required').max(100, 'Last name too long').optional(),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  gender: z.enum(['male', 'female', 'other']).nullable().optional(),
  address: z.string().max(1000, 'Address too long').nullable().optional(),
  // 0030: district from the list of 30; sector, cell and village as text.
  location: locationInputSchema.optional(),
});

// Admin user management schemas
export const createUserByAdminSchema = z.object({
  email: z.string().email('Invalid email format'),
  phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password too long'),
  userType: z.enum(ACCOUNT_USER_TYPES),
  firstName: z.string().min(1, 'First name is required').max(100, 'First name too long'),
  lastName: z.string().min(1, 'Last name is required').max(100, 'Last name too long'),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']).default('active'),
});

export const updateUserStatusSchema = z.object({
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']),
  reason: z.string().optional(),
});

export const updateUserRoleSchema = z.object({
  userType: z.enum(ACCOUNT_USER_TYPES),
  medicalLicenseNumber: z.string().trim().min(1).max(50).optional(),
  specialty: z.string().trim().min(1).max(100).optional(),
}).superRefine((data, context) => {
  const hasLicense = data.medicalLicenseNumber !== undefined;
  const hasSpecialty = data.specialty !== undefined;
  if (hasLicense !== hasSpecialty) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Medical license number and specialty must be provided together',
    });
  }
  if (data.userType !== 'doctor' && (hasLicense || hasSpecialty)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Doctor details are only valid when assigning the doctor role',
    });
  }
});

// User filters for queries
export const userFiltersSchema = z.object({
  userType: z.enum(['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin', 'sponsor']).optional(),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']).optional(),
  search: z.string().optional(), // Search by email or phone
  createdFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  createdTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// User with profile schema for common queries
export const userWithProfileSchema = z.object({
  userId: z.string().uuid(),
  email: z.string().email().nullable(),
  phoneNumber: z.string().nullable(),
  userType: z.enum(['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin', 'sponsor']),
  accountStatus: z.enum(['active', 'inactive', 'suspended', 'pending_verification']),
  emailVerified: z.string().nullable(),
  phoneVerified: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
  lastLogin: z.date().nullable(),
  profile: z.object({
    firstName: z.string(),
    lastName: z.string(),
    dateOfBirth: z.string().nullable().optional(),
    gender: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
    // 0030: province, district, sector, cell, village (src/utils/rwanda-locations.ts).
    location: z.object({
      province: z.string().nullable(),
      district: z.string().nullable(),
      sector: z.string().nullable(),
      cell: z.string().nullable(),
      village: z.string().nullable(),
    }).optional(),
  }).optional(),
});

// Security log schema
export const securityLogSchema = z.object({
  userId: z.string().uuid(),
  action: z.enum([
    'login_success',
    'login_failed',
    'password_changed',
    'email_verified',
    'phone_verified',
    'account_locked',
    'account_unlocked',
    'profile_updated'
  ]),
  ipAddress: z.string().ip().optional(),
  userAgent: z.string().optional(),
  details: z.record(z.any()).optional(),
});

// Types
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type UpdateUser = z.infer<typeof updateUserSchema>;
export type AdminUpdateUser = z.infer<typeof adminUpdateUserSchema>;
export type UserLogin = z.infer<typeof userLoginSchema>;
export type UserRegistration = z.infer<typeof userRegistrationSchema>;
export type ChangePassword = z.infer<typeof changePasswordSchema>;
export type ResetPassword = z.infer<typeof resetPasswordSchema>;
export type ResetPasswordConfirm = z.infer<typeof resetPasswordConfirmSchema>;
export type EmailVerification = z.infer<typeof emailVerificationSchema>;
export type EmailVerificationConfirm = z.infer<typeof emailVerificationConfirmSchema>;
export type PhoneVerification = z.infer<typeof phoneVerificationSchema>;
export type PhoneVerificationConfirm = z.infer<typeof phoneVerificationConfirmSchema>;
export type UpdateUserProfile = z.infer<typeof updateUserProfileSchema>;
export type CreateUserByAdmin = z.infer<typeof createUserByAdminSchema>;
export type UpdateUserStatus = z.infer<typeof updateUserStatusSchema>;
export type UpdateUserRole = z.infer<typeof updateUserRoleSchema>;
export type UserFilters = z.infer<typeof userFiltersSchema>;
export type UserWithProfile = z.infer<typeof userWithProfileSchema>;
export type SecurityLog = z.infer<typeof securityLogSchema>;

// Enum types
export type UserType = (typeof ACCOUNT_USER_TYPES)[number];
export type AccountStatus = 'active' | 'inactive' | 'suspended' | 'pending_verification';