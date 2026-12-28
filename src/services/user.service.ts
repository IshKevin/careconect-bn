import { publishEventSafely } from './events.service';
import { withoutPassword } from '../utils/sanitize';
import { eq, and, like, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { users } from '../db/schemas/users';
import { userProfiles } from '../db/schemas/user-profiles';
import { doctors, specialties } from '../db/schemas/doctors';
import { patients } from '../db/schemas/patients';
import {
  UserFilters,
  AdminUpdateUser,
  UpdateUserStatus,
  UpdateUserRole,
  UserWithProfile,
  CreateUserByAdmin,
  UpdateUserProfile,
} from '../db/schemas/users';
import { NotFoundError, ConflictError, ValidationError, AuthorizationError } from '../utils/errors';
import * as bcrypt from 'bcrypt';
import { config } from '../config/env';
import { v4 as uuidv4 } from 'uuid';
import { revokeAllUserSessions } from './session.service';
import { emailMatches, normalizeEmail } from './auth.service';
import { deleteObjects, fileObjectKeysOfSubject } from './file.service';
import { presentLocation } from '../utils/rwanda-locations';

/** The signed-in admin performing a user-management action. */
export interface Actor {
  userId: string;
  userType: string;
}

const ELEVATED_ROLES = ['admin', 'super_admin'];

// Define the AppError interface
interface AppError extends Error {
  statusCode: number;
  code: string;
  message: string;
  details?: any[] | any;
}

export class UserService {
  // PF11: an admin cannot act on an account at or above their own level, and nobody can suspend,
  // delete or reset their own account through admin tools (that would bypass the normal flows).
  private async assertCanManage(actor: Actor, targetUserId: string, options: { allowSelf?: boolean } = {}) {
    const [target] = await db
      .select({ userId: users.userId, userType: users.userType, email: users.email })
      .from(users)
      .where(eq(users.userId, targetUserId))
      .limit(1);

    if (!target) {
      throw new NotFoundError('User');
    }
    if (!options.allowSelf && target.userId === actor.userId) {
      throw new AuthorizationError('You cannot perform this action on your own account');
    }
    if (ELEVATED_ROLES.includes(target.userType) && actor.userType !== 'super_admin') {
      throw new AuthorizationError('Only super admins can manage admin or super admin accounts');
    }
    return target;
  }

  // Get current user profile
  async getMe(userId: string): Promise<UserWithProfile> {
    const user = await db
      .select({
        userId: users.userId,
        email: users.email,
        phoneNumber: users.phoneNumber,
        userType: users.userType,
        accountStatus: users.accountStatus,
        emailVerified: users.emailVerified,
        phoneVerified: users.phoneVerified,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
        lastLogin: users.lastLogin,
      })
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    if (!user[0]) {
      throw new NotFoundError('User');
    }

    const profile = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .limit(1);

    return {
      ...withoutPassword(user[0]),
      profile: profile[0]
        ? {
            firstName: profile[0].firstName,
            lastName: profile[0].lastName,
            dateOfBirth: profile[0].dateOfBirth,
            gender: profile[0].gender,
            address: profile[0].address,
            location: presentLocation(profile[0]),
          }
        : undefined,
    };
  }

  // Update current user profile
  async updateMe(userId: string, data: UpdateUserProfile): Promise<UserWithProfile> {
    const { phoneNumber, firstName, lastName, dateOfBirth, gender, address } = data;
    const email = data.email ? normalizeEmail(data.email) : undefined;

    // Check if email is being updated and if it's already taken
    if (email) {
      const existingUser = await db
        .select()
        .from(users)
        .where(and(emailMatches(email), sql`${users.userId} != ${userId}`))
        .limit(1);

      if (existingUser[0]) {
        throw new ConflictError(`Email '${email}' is already taken`);
      }
    }

    // Check if phone number is being updated and if it's already taken
    if (phoneNumber) {
      const existingUser = await db
        .select()
        .from(users)
        .where(and(eq(users.phoneNumber, phoneNumber), sql`${users.userId} != ${userId}`))
        .limit(1);

      if (existingUser[0]) {
        throw new ConflictError(`Phone number '${phoneNumber}' is already taken`);
      }
    }

    // Update user basic info. A new address or number has not been verified yet.
    if (email || phoneNumber) {
      const [current] = await db
        .select({ email: users.email, phoneNumber: users.phoneNumber })
        .from(users)
        .where(eq(users.userId, userId))
        .limit(1);
      if (!current) {
        throw new NotFoundError('User');
      }
      await db
        .update(users)
        .set({
          ...contactChanges(current, { email, phoneNumber }),
          updatedAt: new Date(),
        })
        .where(eq(users.userId, userId));
    }

    // Update profile info
    const profileUpdates = {
      ...(firstName !== undefined && { firstName }),
      ...(lastName !== undefined && { lastName }),
      ...(dateOfBirth !== undefined && { dateOfBirth }),
      ...(gender !== undefined && { gender }),
      ...(address !== undefined && { address }),
      // 0030: each location field left out is kept; null clears it. The district is already the official name.
      ...(data.location?.district !== undefined && { district: data.location.district }),
      ...(data.location?.sector !== undefined && { sector: data.location.sector }),
      ...(data.location?.cell !== undefined && { cell: data.location.cell }),
      ...(data.location?.village !== undefined && { village: data.location.village }),
    };

    if (Object.keys(profileUpdates).length > 0) {
      const existingProfile = await db
        .select()
        .from(userProfiles)
        .where(eq(userProfiles.userId, userId))
        .limit(1);

      if (existingProfile[0]) {
        await db
          .update(userProfiles)
          .set({
            ...profileUpdates,
            updatedAt: new Date(),
          })
          .where(eq(userProfiles.userId, userId));
      } else {
        // Create profile if it doesn't exist
        await db.insert(userProfiles).values({
          profileId: uuidv4(),
          userId,
          firstName: firstName ?? '',
          lastName: lastName ?? '',
          dateOfBirth: dateOfBirth ?? null,
          gender: gender ?? null,
          address: address ?? null,
          district: data.location?.district ?? null,
          sector: data.location?.sector ?? null,
          cell: data.location?.cell ?? null,
          village: data.location?.village ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }
    }

    // Section 16.2: names of the changed fields only, never their values.
    const changedFields = Object.entries({ email, phoneNumber, firstName, lastName, dateOfBirth, gender, address, location: data.location })
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k);
    const [who] = await db.select({ userType: users.userType }).from(users).where(eq(users.userId, userId)).limit(1);
    if (who?.userType === 'patient' && changedFields.length) {
      await publishEventSafely({ type: 'patient.profile.updated', subjectId: userId, dedupeKey: `patient.profile.updated:${uuidv4()}`, data: { patientId: userId, changedFields } });
    }

    return this.getMe(userId);
  }

  // Delete current user account (deactivate)
  async deleteMe(userId: string): Promise<void> {
    const user = await db
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    if (!user[0]) {
      throw new NotFoundError('User');
    }

    await db
      .update(users)
      .set({
        accountStatus: 'inactive',
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    await revokeAllUserSessions(userId, 'account_status_changed');
  }

  // Get specific user profile (admin only)
  async getUserProfile(userId: string): Promise<UserWithProfile> {
    return this.getMe(userId);
  }

  // Update user account details (admin only)
  async updateUserProfile(actor: Actor, userId: string, input: AdminUpdateUser): Promise<UserWithProfile> {
    await this.assertCanManage(actor, userId, { allowSelf: !input.accountStatus });
    const data = { ...input, email: input.email ? normalizeEmail(input.email) : undefined };

    const [current] = await db
      .select({ email: users.email, phoneNumber: users.phoneNumber })
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);
    if (!current) {
      throw new NotFoundError('User');
    }

    // Check for email conflicts
    if (data.email) {
      const existingUser = await db
        .select()
        .from(users)
        .where(and(emailMatches(data.email), sql`${users.userId} != ${userId}`))
        .limit(1);

      if (existingUser[0]) {
        throw new ConflictError(`Email '${data.email}' is already taken`);
      }
    }

    // Check for phone conflicts
    if (data.phoneNumber) {
      const existingUser = await db
        .select()
        .from(users)
        .where(and(eq(users.phoneNumber, data.phoneNumber), sql`${users.userId} != ${userId}`))
        .limit(1);

      if (existingUser[0]) {
        throw new ConflictError(`Phone number '${data.phoneNumber}' is already taken`);
      }
    }

    await db
      .update(users)
      .set({
        ...contactChanges(current, data),
        ...(data.accountStatus && { accountStatus: data.accountStatus }),
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    if (data.accountStatus && data.accountStatus !== 'active') {
      await revokeAllUserSessions(userId, 'account_status_changed');
    }

    return this.getMe(userId);
  }

  async updateUserRole(
    userId: string,
    actorId: string,
    actorRole: string,
    data: UpdateUserRole
  ): Promise<UserWithProfile> {
    if (userId === actorId) {
      throw new AuthorizationError('You cannot change your own role');
    }

    await db.transaction(async (tx) => {
      const [target] = await tx
        .select({ userId: users.userId, userType: users.userType })
        .from(users)
        .where(eq(users.userId, userId))
        .limit(1);

      if (!target) {
        throw new NotFoundError('User');
      }

      const elevatedRoles = ['admin', 'super_admin'];
      if (
        actorRole !== 'super_admin' &&
        (elevatedRoles.includes(target.userType) || elevatedRoles.includes(data.userType))
      ) {
        throw new AuthorizationError('Only super admins can change admin or super admin roles');
      }

      if (data.userType === 'doctor') {
        const [doctor] = await tx
          .select()
          .from(doctors)
          .where(eq(doctors.userId, userId))
          .limit(1);

        if (doctor) {
          if (data.medicalLicenseNumber && data.specialty) {
            if (!specialties.some((specialty) => specialty === data.specialty)) {
              throw new ValidationError('Invalid doctor specialty');
            }

            const [licenseOwner] = await tx
              .select({ userId: doctors.userId })
              .from(doctors)
              .where(and(
                eq(doctors.medicalLicenseNumber, data.medicalLicenseNumber),
                sql`${doctors.userId} != ${userId}`
              ))
              .limit(1);
            if (licenseOwner) {
              throw new ConflictError('Medical license number is already in use');
            }

            await tx
              .update(doctors)
              .set({
                medicalLicenseNumber: data.medicalLicenseNumber,
                specialty: data.specialty,
                isActive: true,
                updatedAt: new Date(),
              })
              .where(eq(doctors.userId, userId));
          } else {
            await tx
              .update(doctors)
              .set({ isActive: true, updatedAt: new Date() })
              .where(eq(doctors.userId, userId));
          }
        } else {
          if (!data.medicalLicenseNumber || !data.specialty) {
            throw new ValidationError('Medical license number and specialty are required for doctor role');
          }
          if (!specialties.some((specialty) => specialty === data.specialty)) {
            throw new ValidationError('Invalid doctor specialty');
          }

          const [licenseOwner] = await tx
            .select({ userId: doctors.userId })
            .from(doctors)
            .where(eq(doctors.medicalLicenseNumber, data.medicalLicenseNumber))
            .limit(1);
          if (licenseOwner) {
            throw new ConflictError('Medical license number is already in use');
          }

          await tx.insert(doctors).values({
            userId,
            medicalLicenseNumber: data.medicalLicenseNumber,
            specialty: data.specialty,
            consultationFee: '0.00',
            isActive: true,
          });
        }
      } else if (target.userType === 'doctor') {
        await tx
          .update(doctors)
          .set({ isActive: false, updatedAt: new Date() })
          .where(eq(doctors.userId, userId));
      }

      if (data.userType === 'patient') {
        const [patient] = await tx
          .select({ patientId: patients.patientId })
          .from(patients)
          .where(eq(patients.userId, userId))
          .limit(1);

        if (!patient) {
          await tx.insert(patients).values({
            userId,
            medicalRecordNumber: `MRN-${userId.toUpperCase()}`,
          });
        }
      }

      await tx
        .update(users)
        .set({ userType: data.userType, updatedAt: new Date() })
        .where(eq(users.userId, userId));
    });

    return this.getMe(userId);
  }

  // Search users (admin only)
  async searchUsers(filters: UserFilters) {
    const {
      userType,
      accountStatus,
      search,
      createdFrom,
      createdTo,
      page = 1,
      limit = 10,
    } = filters;

    const baseQuery = db
      .select({
        userId: users.userId,
        email: users.email,
        phoneNumber: users.phoneNumber,
        userType: users.userType,
        accountStatus: users.accountStatus,
        emailVerified: users.emailVerified,
        phoneVerified: users.phoneVerified,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
        lastLogin: users.lastLogin,
        firstName: userProfiles.firstName,
        lastName: userProfiles.lastName,
      })
      .from(users)
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId));

    // Build conditions
    const conditions: any[] = [];

    if (userType) {
      conditions.push(eq(users.userType, userType));
    }

    if (accountStatus) {
      conditions.push(eq(users.accountStatus, accountStatus));
    }

    if (search) {
      conditions.push(
        or(
          like(users.email, `%${search}%`),
          like(users.phoneNumber, `%${search}%`),
          like(userProfiles.firstName, `%${search}%`),
          like(userProfiles.lastName, `%${search}%`)
        )
      );
    }

    if (createdFrom) {
      conditions.push(sql`${users.createdAt} >= ${createdFrom}::timestamp`);
    }

    if (createdTo) {
      conditions.push(sql`${users.createdAt} <= ${createdTo}::timestamp`);
    }

    // Apply filters and execute query
    const offset = (page - 1) * limit;
    const results = conditions.length > 0 
      ? await baseQuery.where(and(...conditions)).limit(limit).offset(offset)
      : await baseQuery.limit(limit).offset(offset);

    // Get total count with same conditions
    const countQueryBase = db
      .select({ count: sql<number>`count(*)` })
      .from(users)
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId));
    
    const totalResult = conditions.length > 0
      ? await countQueryBase.where(and(...conditions))
      : await countQueryBase;
    const total = totalResult[0].count;

    return {
      users: results.map((user) => ({
        userId: user.userId,
        email: user.email,
        phoneNumber: user.phoneNumber,
        userType: user.userType,
        accountStatus: user.accountStatus,
        emailVerified: user.emailVerified,
        phoneVerified: user.phoneVerified,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        lastLogin: user.lastLogin,
        profile: user.firstName && user.lastName
          ? {
              firstName: user.firstName,
              lastName: user.lastName,
            }
          : undefined,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1,
      },
    };
  }

  // List all users (admin only)
  async listUsers(filters: UserFilters) {
    return this.searchUsers(filters);
  }

  // Create user by admin
  async createUser(data: CreateUserByAdmin): Promise<UserWithProfile> {
    const {
      phoneNumber,
      password,
      userType,
      firstName,
      lastName,
      accountStatus = 'active',
    } = data;
    const email = normalizeEmail(data.email);

    // Check if user exists
    const existingUser = await db
      .select()
      .from(users)
      .where(or(emailMatches(email), eq(users.phoneNumber, phoneNumber)))
      .limit(1);

    if (existingUser[0]) {
      throw new ConflictError(
        `User with ${existingUser[0].email === email ? 'email' : 'phone number'} already exists`
      );
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, config.encryption.saltRounds);

    // Create user
    const userId = uuidv4();
    await db.transaction(async (tx) => {
      await tx.insert(users).values({
        userId,
        email,
        phoneNumber,
        passwordHash,
        userType,
        accountStatus,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      await tx.insert(userProfiles).values({
        profileId: uuidv4(),
        userId,
        firstName,
        lastName,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    });

    return this.getMe(userId);
  }

  // Update user status (admin only)
  async updateUserStatus(actor: Actor, userId: string, data: UpdateUserStatus): Promise<UserWithProfile> {
    await this.assertCanManage(actor, userId);

    await db
      .update(users)
      .set({
        accountStatus: data.accountStatus,
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    // PF10: losing active status ends access at once, not when the token expires.
    if (data.accountStatus !== 'active') {
      await revokeAllUserSessions(userId, 'account_status_changed');
    }

    return this.getMe(userId);
  }

  // Unlock user account (admin only)
  async unlockUser(actor: Actor, userId: string): Promise<UserWithProfile> {
    await this.assertCanManage(actor, userId);

    await db
      .update(users)
      .set({
        accountLockedUntil: null,
        loginAttempts: '0',
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    return this.getMe(userId);
  }

  // Check profile completeness
  async getProfileCompleteness(userId: string) {
    const user = await db
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    if (!user[0]) {
      throw new NotFoundError('User');
    }

    const profile = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .limit(1);

    const completeness = {
      hasEmail: !!user[0].email,
      hasPhone: !!user[0].phoneNumber,
      hasFirstName: !!profile[0]?.firstName,
      hasLastName: !!profile[0]?.lastName,
      isEmailVerified: !!user[0].emailVerified,
      isPhoneVerified: !!user[0].phoneVerified,
    };

    const totalFields = Object.keys(completeness).length;
    const completedFields = Object.values(completeness).filter(Boolean).length;
    const completionPercentage = Math.round((completedFields / totalFields) * 100);

    return {
      ...completeness,
      isComplete: completionPercentage === 100,
      completionPercentage,
    };
  }

  // Reset user password (admin only)
  async resetUserPassword(actor: Actor, userId: string, newPassword: string): Promise<void> {
    await this.assertCanManage(actor, userId);

    const passwordHash = await bcrypt.hash(newPassword, config.encryption.saltRounds);

    await db
      .update(users)
      .set({
        passwordHash,
        loginAttempts: '0',
        accountLockedUntil: null,
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    await revokeAllUserSessions(userId, 'admin_password_reset');
  }

  // Delete user permanently (admin only)
  async deleteUser(actor: Actor, userId: string): Promise<void> {
    await this.assertCanManage(actor, userId);

    // PF18: the person's stored files (documents, licence copies, lab reports about them) go too.
    const objectKeys = await fileObjectKeysOfSubject(userId);
    // Delete user (cascading will handle profile and sessions, and the file records)
    await db.delete(users).where(eq(users.userId, userId));
    await deleteObjects(objectKeys);
  }

  // Get user by user type
  async getUsersByType(userType: 'patient' | 'doctor' | 'nurse' | 'staff' | 'admin' | 'super_admin', filters?: Partial<UserFilters>) {
    return this.searchUsers({
      userType,
      page: filters?.page || 1,
      limit: filters?.limit || 10,
      ...filters,
    });
  }

  // Get all doctors (useful for patient assignment)
  async getDoctors(filters?: Partial<UserFilters>) {
    return this.getUsersByType('doctor', filters);
  }

  // Get all patients (useful for doctor's patient list)
  async getPatients(filters?: Partial<UserFilters>) {
    return this.getUsersByType('patient', filters);
  }

  // Check if user exists by email or phone
  async checkUserExists(email?: string, phoneNumber?: string): Promise<boolean> {
    if (!email && !phoneNumber) {
      return false;
    }

    const conditions = [];
    if (email) conditions.push(emailMatches(email));
    if (phoneNumber) conditions.push(eq(users.phoneNumber, phoneNumber));

    const existingUser = await db
      .select()
      .from(users)
      .where(or(...conditions))
      .limit(1);

    return existingUser.length > 0;
  }

  // Get user stats (admin dashboard)
  async getUserStats() {
    const totalUsers = await db.select({ count: sql<number>`count(*)` }).from(users);
    const totalPatients = await db.select({ count: sql<number>`count(*)` }).from(users).where(eq(users.userType, 'patient'));
    const totalDoctors = await db.select({ count: sql<number>`count(*)` }).from(users).where(eq(users.userType, 'doctor'));
    const activeUsers = await db.select({ count: sql<number>`count(*)` }).from(users).where(eq(users.accountStatus, 'active'));
    const pendingVerification = await db.select({ count: sql<number>`count(*)` }).from(users).where(eq(users.accountStatus, 'pending_verification'));

    return {
      totalUsers: totalUsers[0].count,
      totalPatients: totalPatients[0].count,
      totalDoctors: totalDoctors[0].count,
      activeUsers: activeUsers[0].count,
      pendingVerification: pendingVerification[0].count,
      inactiveUsers: totalUsers[0].count - activeUsers[0].count,
    };
  }
}

// The contact fields to write. A changed email or phone loses its verified mark, so a verified
// account cannot swap in an address its owner never proved they control.
const contactChanges = (
  current: { email: string | null; phoneNumber: string | null },
  next: { email?: string; phoneNumber?: string },
) => ({
  ...(next.email && { email: next.email }),
  ...(next.email && next.email !== current.email?.toLowerCase() && { emailVerified: null }),
  ...(next.phoneNumber && { phoneNumber: next.phoneNumber }),
  ...(next.phoneNumber && next.phoneNumber !== current.phoneNumber && { phoneVerified: null }),
});
