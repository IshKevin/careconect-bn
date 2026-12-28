import { publishEvent } from './events.service';
import { createHash } from 'crypto';
import { withoutPassword } from '../utils/sanitize';
import { patients } from './../db/schemas/patients';
import { eq, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { users, userProfiles, doctors, } from '../db/schemas';
import {
  UserLogin,
  UserRegistration,
  ChangePassword,
  ResetPassword,
  ResetPasswordConfirm,
  UserWithProfile,
} from '../db/schemas/users';
import * as bcrypt from 'bcrypt';
import { assertIdentityDocumentFree, validateIdentity, writePatientIdentity, type PatientIdentityInput } from './patient-identity.service';
import * as jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { emailService } from './email.service';
import { isDemoEmail } from '../db/demo-accounts';
import { getSettings } from './settings.service';
import { v4 as uuidv4 } from 'uuid';
import { AuthenticationError, AuthorizationError, ConflictError, NotFoundError, isUniqueViolation } from '../utils/errors';
import {
  createSession,
  InvalidSessionError,
  revokeAllUserSessions,
  revokeSession,
  rotateSession,
  SessionContext,
} from './session.service';
import { webLink } from './site-url';

// Updated interface to include doctorId and patientId
export interface LoginResponse extends UserWithProfile {
  doctorId?: string;
  patientId?: string;
}

// Account lockout (PF02): after this many wrong passwords in a row the account is locked for a while.
// The per-IP rate limit alone does not stop guessing spread across many addresses.
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MINUTES = 15;

const RESET_TOKEN_PURPOSE = 'password_reset';

/** Account types that may sign in with a phone number (SMS code, or phone and password). */
export const PHONE_SIGN_IN_TYPES: readonly string[] = ['patient'];

/** Email addresses are compared without regard to case or surrounding spaces. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const emailMatches = (email: string) => sql`lower(${users.email}) = ${normalizeEmail(email)}`;

// A reset link only works while the password it was issued for is still the current one,
// so a link cannot be used twice, and an old link dies when the password changes another way.
const passwordFingerprint = (passwordHash: string): string =>
  createHash('sha256').update(passwordHash).digest('hex').slice(0, 32);

// Compared against when the email is unknown, so a missing account takes as long as a wrong password.
let dummyHash: Promise<string> | undefined;
const getDummyHash = (): Promise<string> => {
  dummyHash ??= bcrypt.hash('not-a-real-password', config.encryption.saltRounds);
  return dummyHash;
};

export class AuthService {
  async login(
    data: UserLogin,
    context: SessionContext = {},
  ): Promise<{ accessToken: string; refreshToken: string; user: LoginResponse }> {
    const { email, phoneNumber, password } = data;
    const byPhone = !email && Boolean(phoneNumber);
    const wrong = byPhone ? 'Invalid phone number or password' : 'Invalid email or password';

    const [found] = byPhone
      ? await db.select().from(users).where(eq(users.phoneNumber, phoneNumber!)).limit(1)
      : await db.select().from(users).where(emailMatches(email!)).limit(1);
    // A phone number signs in only patients whose number is confirmed. Staff keep
    // email and password. Anything else answers like an unknown account.
    const user = found && (!byPhone || (PHONE_SIGN_IN_TYPES.includes(found.userType) && found.phoneVerified)) ? found : undefined;

    if (!user) {
      await bcrypt.compare(password, await getDummyHash());
      throw new AuthenticationError(wrong);
    }

    if (user.accountLockedUntil && user.accountLockedUntil.getTime() > Date.now()) {
      throw new AuthenticationError('Too many failed sign-in attempts. Try again later or reset your password.');
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    if (!isPasswordValid) {
      await this.recordFailedLogin(user.userId, user.email);
      throw new AuthenticationError(wrong);
    }

    // Check account status
    if (user.accountStatus !== 'active') {
      throw new AuthorizationError('Account is not active');
    }

    return this.issueSignIn(user, context);
  }

  /**
   * Opens a session for someone who has just proven who they are (password, or an SMS code), and
   * builds the sign-in answer. The caller has already checked that the account is active.
   */
  async issueSignIn(
    user: typeof users.$inferSelect,
    context: SessionContext = {},
  ): Promise<{ accessToken: string; refreshToken: string; user: LoginResponse }> {
    await db
      .update(users)
      .set({ lastLogin: new Date(), loginAttempts: '0', accountLockedUntil: null })
      .where(eq(users.userId, user.userId));

    // Get user profile
    const profile = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, user.userId))
      .limit(1);

    const responseUser: LoginResponse = {
      ...withoutPassword(user),
      profile: profile[0]
        ? {
          firstName: profile[0].firstName,
          lastName: profile[0].lastName,
          dateOfBirth: profile[0].dateOfBirth,
          gender: profile[0].gender,
          address: profile[0].address,
        }
        : undefined,
    };

    // Get doctorId or patientId based on user type
    if (user.userType === 'doctor') {
      const doctor = await db
        .select({ doctorId: doctors.doctorId })
        .from(doctors)
        .where(eq(doctors.userId, user.userId))
        .limit(1);

      if (doctor[0]) {
        responseUser.doctorId = doctor[0].doctorId;
      }
    } else if (user.userType === 'patient') {
      const patient = await db
        .select({ patientId: patients.patientId })
        .from(patients)
        .where(eq(patients.userId, user.userId))
        .limit(1);

      if (patient[0]) {
        responseUser.patientId = patient[0].patientId;
      }
    }

    const { accessToken, refreshToken } = await createSession(user, context);

    return {
      accessToken,
      refreshToken,
      user: responseUser,
    };
  }

  private async recordFailedLogin(userId: string, email: string | null): Promise<void> {
    // Demo accounts are shared; one visitor must not be able to lock everyone else out.
    if (isDemoEmail(email)) return;

    const [row] = await db
      .update(users)
      .set({
        loginAttempts: sql`(coalesce(nullif(${users.loginAttempts}, ''), '0')::int + 1)::text`,
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId))
      .returning({ loginAttempts: users.loginAttempts });

    if (Number(row?.loginAttempts ?? 0) >= MAX_FAILED_LOGINS) {
      await db
        .update(users)
        .set({ loginAttempts: '0', accountLockedUntil: new Date(Date.now() + LOCKOUT_MINUTES * 60_000) })
        .where(eq(users.userId, userId));
    }
  }

  async register(data: UserRegistration): Promise<UserWithProfile> {
    const { phoneNumber, password, userType, firstName, lastName } = data;
    const email = normalizeEmail(data.email);

    // Admin setting: registrations can be closed (admins can still create accounts).
    if (!(await getSettings()).allowSelfSignup) {
      throw new AuthorizationError('New registrations are closed at the moment. Please contact support.');
    }

    const [existingUser] = await db
      .select({ userId: users.userId })
      .from(users)
      .where(or(emailMatches(email), eq(users.phoneNumber, phoneNumber)))
      .limit(1);

    if (existingUser) {
      throw new ConflictError('An account with this email address or phone number already exists');
    }

    // REG-1: a patient registers with identification only, and one account per identity document.
    const identity = userType === 'patient' ? (data as unknown as PatientIdentityInput) : null;
    if (identity) {
      validateIdentity(identity);
      await assertIdentityDocumentFree(identity.idType, identity.idNumber);
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, config.encryption.saltRounds);

    // The account and its profile are created together or not at all.
    const userId = uuidv4();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(users).values({
          userId,
          email,
          phoneNumber,
          passwordHash,
          userType,
          // Protected actions (booking, payments) still require a verified email: see assertEmailVerified.
          accountStatus: 'active',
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

        if (identity) await writePatientIdentity(tx, userId, identity, userId);

        if (userType === 'patient') {
          await publishEvent(
            {
              type: 'patient.registered',
              subjectId: userId,
              actor: { kind: 'user', userId, role: 'patient' },
              data: { patientId: userId, emailProvided: Boolean(email), phoneProvided: Boolean(phoneNumber) },
            },
            tx,
          );
        }
      });
    } catch (error) {
      // Two sign-ups with the same email or phone at the same moment: the database decides.
      if (isUniqueViolation(error)) {
        throw new ConflictError('An account with this email address or phone number already exists');
      }
      throw error;
    }

    const user = await db
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    const profile = await db
      .select()
      .from(userProfiles)
      .where(eq(userProfiles.userId, userId))
      .limit(1);

    return {
      ...withoutPassword(user[0]),
      profile: {
        firstName: profile[0].firstName,
        lastName: profile[0].lastName,
        dateOfBirth: profile[0].dateOfBirth,
        gender: profile[0].gender,
        address: profile[0].address,
      },
    };
  }

  /** Ends the session the request was made with. */
  async logout(sessionId: string): Promise<void> {
    await revokeSession(sessionId, 'logout');
  }

  async refreshToken(refreshToken: string): Promise<{ accessToken: string; refreshToken: string }> {
    try {
      const { accessToken, refreshToken: nextRefreshToken } = await rotateSession(refreshToken);
      return { accessToken, refreshToken: nextRefreshToken };
    } catch (error) {
      if (error instanceof InvalidSessionError) throw new AuthenticationError('Invalid refresh token');
      throw error;
    }
  }

  async forgotPassword(data: ResetPassword): Promise<void> {
    const [user] = await db.select().from(users).where(emailMatches(data.email)).limit(1);

    // Silently do nothing for unknown and shared demo accounts, so the response never reveals which exist.
    if (!user || isDemoEmail(user.email)) {
      return;
    }

    const resetToken = this.generateResetToken(user.userId, user.passwordHash);
    const link = webLink(`/reset-password?token=${encodeURIComponent(resetToken)}`, user.userType);

    // Email failures are logged inside the service and must not reveal whether the account exists.
    await emailService.sendTemplate({
      to: user.email,
      template: 'password-reset',
      data: { link },
    });
  }

  async resetPassword(data: ResetPasswordConfirm): Promise<void> {
    let decoded: { userId?: string; pv?: string; purpose?: string };
    try {
      decoded = jwt.verify(data.token, config.jwt.resetSecret, {
        algorithms: ['HS256'],
        issuer: config.jwt.issuer,
        audience: config.jwt.audience,
      }) as typeof decoded;
    } catch {
      throw new AuthenticationError('Invalid reset token');
    }
    if (decoded.purpose !== RESET_TOKEN_PURPOSE || !decoded.userId || !decoded.pv) {
      throw new AuthenticationError('Invalid reset token');
    }

    const [user] = await db.select().from(users).where(eq(users.userId, decoded.userId)).limit(1);
    if (!user || isDemoEmail(user.email) || passwordFingerprint(user.passwordHash) !== decoded.pv) {
      throw new AuthenticationError('Invalid reset token');
    }

    const passwordHash = await bcrypt.hash(data.newPassword, config.encryption.saltRounds);
    // Conditional on the old hash: if two requests race with the same link, only one wins.
    const updated = await db
      .update(users)
      .set({ passwordHash, loginAttempts: '0', accountLockedUntil: null, updatedAt: new Date() })
      .where(sql`${users.userId} = ${user.userId} and ${users.passwordHash} = ${user.passwordHash}`)
      .returning({ userId: users.userId });
    if (updated.length === 0) {
      throw new AuthenticationError('Invalid reset token');
    }

    // Whoever knew the old password must not stay signed in.
    await revokeAllUserSessions(user.userId, 'password_reset');
  }

  async changePassword(userId: string, data: ChangePassword, currentSessionId?: string): Promise<void> {
    const user = await db
      .select()
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    if (!user[0]) {
      throw new NotFoundError('User');
    }

    // Demo accounts are shared by everyone trying the app; one visitor must not lock the others out.
    if (isDemoEmail(user[0].email)) {
      throw new AuthorizationError('The password of a demo account cannot be changed');
    }

    const isPasswordValid = await bcrypt.compare(data.currentPassword, user[0].passwordHash);
    if (!isPasswordValid) {
      throw new AuthenticationError('Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(data.newPassword, config.encryption.saltRounds);
    await db
      .update(users)
      .set({
        passwordHash,
        updatedAt: new Date(),
      })
      .where(eq(users.userId, userId));

    // Sign out every other device; the one that changed the password stays signed in.
    await revokeAllUserSessions(userId, 'password_changed', currentSessionId);
  }

  private generateResetToken(userId: string, passwordHash: string): string {
    const payload = { userId, pv: passwordFingerprint(passwordHash), purpose: RESET_TOKEN_PURPOSE };
    const options: jwt.SignOptions = {
      expiresIn: '2h',
      issuer: config.jwt.issuer,
      audience: config.jwt.audience,
      algorithm: 'HS256',
    };
    return jwt.sign(payload, config.jwt.resetSecret, options);
  }
}
