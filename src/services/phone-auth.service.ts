import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { assertIdentityDocumentFree, validateIdentity, writePatientIdentity, type PatientIdentityInput } from './patient-identity.service';
import * as bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { phoneSignInCodes, userProfiles, users, type PhoneCodePurpose } from '../db/schemas';
import { isDemoEmail } from '../db/demo-accounts';
import { AuthenticationError, AuthorizationError, ConflictError, RateLimitError, ValidationError, isUniqueViolation } from '../utils/errors';
import { maskPhone, smsConfigured } from './channels/sms';
import { notifyAddress } from './notify.service';
import { publishEvent } from './events.service';
import { getSettings } from './settings.service';
import { revokeAllUserSessions, type SessionContext } from './session.service';
import { AuthService, PHONE_SIGN_IN_TYPES, normalizeEmail } from './auth.service';

// Rwanda access: sign in, sign up and reset a password with a one-time code sent by SMS, so people
// without an email address can use IsanoMed. Patients only; staff keep email and
// password (PF02), and MFA (PF05) is separate.
//
// Security rules (tested in src/tests/phone-auth.test.ts):
// - codes are 6 random digits, stored only as a keyed hash, valid 5 minutes, used once, 5 tries;
// - limits per number and per IP, counted in the database (plus the per-IP limiter on the routes);
// - the answer to "send me a code" is the same whether or not the number has an account, and a
//   row is written either way, so neither the answer nor the limits reveal who is registered;
// - a code signs in an existing account only if that number is already confirmed on it, so a
//   number typed by mistake at sign-up never opens someone else's record.

export const CODE_LENGTH = 6;
export const CODE_MINUTES = 5;
export const MAX_CODE_TRIES = 5;
/** Per number, all purposes: short burst and daily ceiling. */
export const CODES_PER_NUMBER_10_MIN = 3;
export const CODES_PER_NUMBER_DAY = 10;
/** Per requesting IP (keyed hash), all numbers. */
export const CODES_PER_IP_HOUR = 30;
const REGISTRATION_MINUTES = 15;
const REGISTRATION_AUDIENCE = 'isanomed-phone-register';

const RWANDA_PHONE = /^\+250\d{9}$/;

/** Accepts the ways people write a Rwandan number (07..., 2507..., +250 7..., with spaces) and gives +250XXXXXXXXX, or null. */
export const normalizeRwandaPhone = (input: string): string | null => {
  const digits = input.replace(/[\s().-]/g, '');
  let phone = digits;
  if (/^0\d{9}$/.test(digits)) phone = `+250${digits.slice(1)}`;
  else if (/^250\d{9}$/.test(digits)) phone = `+${digits}`;
  else if (/^00250\d{9}$/.test(digits)) phone = `+${digits.slice(2)}`;
  return RWANDA_PHONE.test(phone) ? phone : null;
};

const hmac = (label: string, value: string) => createHmac('sha256', `${label}:${config.encryption.key}`).update(value).digest('hex');
export const hashCode = (codeId: string, code: string) => hmac('phone-sign-in-code', `${codeId}:${code}`);
export const ipKey = (ip: string | undefined) => (ip ? hmac('phone-sign-in-ip', ip).slice(0, 24) : null);

const sameHex = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

// ---------------------------------------------------------------- storage (swappable for tests)

export interface PhoneAccount {
  userId: string;
  userType: string;
  accountStatus: string;
  email: string | null;
  phoneVerified: string | null;
}

export interface StoredCode {
  codeId: string;
  codeHash: string;
  sent: boolean;
  attempts: number;
  expiresAt: Date;
  usedAt: Date | null;
}

export interface PhoneAuthStore {
  countForNumber(phone: string, sinceMs: number): Promise<number>;
  countForIp(key: string, sinceMs: number): Promise<number>;
  insertCode(row: { codeId: string; phone: string; purpose: PhoneCodePurpose; codeHash: string; sent: boolean; expiresAt: Date; ipKey: string | null }): Promise<void>;
  latestCode(phone: string, purpose: PhoneCodePurpose): Promise<StoredCode | null>;
  addAttempt(codeId: string): Promise<void>;
  /** Marks the code used; false if it was used meanwhile. */
  markUsed(codeId: string): Promise<boolean>;
  accountByPhone(phone: string): Promise<PhoneAccount | null>;
}

export interface PhoneAuthDeps {
  store: PhoneAuthStore;
  /** Sends the code; never throws (a failed send must look like any other answer). */
  sendCode(phone: string, code: string, codeId: string): Promise<void>;
  now(): number;
}

export const dbStore: PhoneAuthStore = {
  async countForNumber(phone, sinceMs) {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(phoneSignInCodes)
      .where(and(eq(phoneSignInCodes.phoneNumber, phone), gt(phoneSignInCodes.createdAt, new Date(sinceMs))));
    return Number(row?.n ?? 0);
  },
  async countForIp(key, sinceMs) {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(phoneSignInCodes)
      .where(and(eq(phoneSignInCodes.ipKey, key), gt(phoneSignInCodes.createdAt, new Date(sinceMs))));
    return Number(row?.n ?? 0);
  },
  async insertCode(row) {
    await db.insert(phoneSignInCodes).values({
      codeId: row.codeId,
      phoneNumber: row.phone,
      purpose: row.purpose,
      codeHash: row.codeHash,
      sent: row.sent,
      expiresAt: row.expiresAt,
      ipKey: row.ipKey,
    });
  },
  async latestCode(phone, purpose) {
    const [row] = await db
      .select()
      .from(phoneSignInCodes)
      .where(and(eq(phoneSignInCodes.phoneNumber, phone), eq(phoneSignInCodes.purpose, purpose)))
      .orderBy(desc(phoneSignInCodes.createdAt))
      .limit(1);
    return row ? { codeId: row.codeId, codeHash: row.codeHash, sent: row.sent, attempts: row.attempts, expiresAt: row.expiresAt, usedAt: row.usedAt } : null;
  },
  async addAttempt(codeId) {
    await db.update(phoneSignInCodes).set({ attempts: sql`${phoneSignInCodes.attempts} + 1` }).where(eq(phoneSignInCodes.codeId, codeId));
  },
  async markUsed(codeId) {
    const updated = await db
      .update(phoneSignInCodes)
      .set({ usedAt: new Date() })
      .where(and(eq(phoneSignInCodes.codeId, codeId), sql`${phoneSignInCodes.usedAt} IS NULL`))
      .returning({ codeId: phoneSignInCodes.codeId });
    return updated.length > 0;
  },
  async accountByPhone(phone) {
    const [row] = await db
      .select({ userId: users.userId, userType: users.userType, accountStatus: users.accountStatus, email: users.email, phoneVerified: users.phoneVerified })
      .from(users)
      .where(eq(users.phoneNumber, phone))
      .limit(1);
    return row ?? null;
  },
};

const smsSender = async (phone: string, code: string, codeId: string) => {
  try {
    await notifyAddress({
      channel: 'sms',
      to: phone,
      template: 'phone-verify',
      data: { code, minutes: String(CODE_MINUTES) },
      dedupeKey: `phone-sign-in:${codeId}`,
    });
  } catch (error) {
    logger.error('Sign-in code could not be queued', { to: maskPhone(phone), error: (error as Error).message });
  }
  if (config.notifications.devLogSignInCodes) {
    // Development only (refused in production by env.ts), so the flow can be tried with SMS_PROVIDER=log.
    logger.warn(`DEV_LOG_SIGN_IN_CODES: code for ${maskPhone(phone)} is ${code}`);
  }
};

const defaultDeps: PhoneAuthDeps = { store: dbStore, sendCode: smsSender, now: () => Date.now() };

// ---------------------------------------------------------------- requesting a code

export interface CodeRequested {
  sentTo: string;
  expiresInMinutes: number;
  codeLength: number;
}

/** May this account receive a code for this purpose? Decided silently: the answer never shows it. */
const eligible = (purpose: PhoneCodePurpose, account: PhoneAccount | null): boolean => {
  if (purpose === 'sign_in') {
    // New numbers get a code too (that is how sign-up starts). Staff numbers do not.
    return !account || PHONE_SIGN_IN_TYPES.includes(account.userType);
  }
  // Reset: only an existing patient whose number is confirmed, never a shared demo account.
  return Boolean(account && PHONE_SIGN_IN_TYPES.includes(account.userType) && account.phoneVerified && !isDemoEmail(account.email));
};

export const requestCode = async (
  input: { phoneNumber: string; purpose: PhoneCodePurpose; ip?: string },
  deps: PhoneAuthDeps = defaultDeps,
): Promise<CodeRequested> => {
  const phone = normalizeRwandaPhone(input.phoneNumber);
  if (!phone) throw new ValidationError('Enter a Rwandan mobile number, for example 078 123 4567');
  const now = deps.now();
  const key = ipKey(input.ip);

  if ((await deps.store.countForNumber(phone, now - 10 * 60_000)) >= CODES_PER_NUMBER_10_MIN
    || (await deps.store.countForNumber(phone, now - 24 * 3_600_000)) >= CODES_PER_NUMBER_DAY) {
    throw new RateLimitError('Too many codes were asked for this number. Wait a few minutes and try again.');
  }
  if (key && (await deps.store.countForIp(key, now - 3_600_000)) >= CODES_PER_IP_HOUR) {
    throw new RateLimitError('Too many codes were asked from this network. Try again later.');
  }

  const account = await deps.store.accountByPhone(phone);
  const send = smsConfigured() && eligible(input.purpose, account);
  const codeId = randomUUID();
  const code = String(randomInt(0, 10 ** CODE_LENGTH)).padStart(CODE_LENGTH, '0');
  await deps.store.insertCode({
    codeId,
    phone,
    purpose: input.purpose,
    // With nothing sent, the stored hash belongs to a code nobody has; `sent` also refuses it.
    codeHash: hashCode(codeId, send ? code : randomBytes(16).toString('hex')),
    sent: send,
    expiresAt: new Date(now + CODE_MINUTES * 60_000),
    ipKey: key,
  });
  if (send) await deps.sendCode(phone, code, codeId);
  return { sentTo: maskPhone(phone), expiresInMinutes: CODE_MINUTES, codeLength: CODE_LENGTH };
};

// ---------------------------------------------------------------- checking a code

const WRONG_CODE = 'That code is wrong or has expired. Ask for a new code.';

/** Uses up the latest code for this number and purpose if it matches; throws otherwise. */
export const consumeCode = async (
  phoneInput: string,
  purpose: PhoneCodePurpose,
  code: string,
  deps: PhoneAuthDeps = defaultDeps,
): Promise<string> => {
  const phone = normalizeRwandaPhone(phoneInput);
  if (!phone || !/^\d{6}$/.test(code)) throw new AuthenticationError(WRONG_CODE);
  const row = await deps.store.latestCode(phone, purpose);
  if (!row || row.usedAt || row.expiresAt.getTime() <= deps.now()) throw new AuthenticationError(WRONG_CODE);
  if (row.attempts >= MAX_CODE_TRIES) throw new AuthenticationError('Too many wrong codes. Ask for a new code.');
  if (!row.sent || !sameHex(hashCode(row.codeId, code), row.codeHash)) {
    await deps.store.addAttempt(row.codeId);
    throw new AuthenticationError(WRONG_CODE);
  }
  if (!(await deps.store.markUsed(row.codeId))) throw new AuthenticationError(WRONG_CODE);
  return phone;
};

// ---------------------------------------------------------------- sign in or start sign-up

const signRegistrationTicket = (phone: string) =>
  jwt.sign({ phone, purpose: 'phone_register' }, config.jwt.secret, {
    expiresIn: `${REGISTRATION_MINUTES}m`,
    issuer: config.jwt.issuer,
    audience: REGISTRATION_AUDIENCE,
    algorithm: 'HS256',
  });

const readRegistrationTicket = (ticket: string): string => {
  try {
    const decoded = jwt.verify(ticket, config.jwt.secret, {
      algorithms: ['HS256'],
      issuer: config.jwt.issuer,
      audience: REGISTRATION_AUDIENCE,
    }) as { phone?: string; purpose?: string };
    if (decoded.purpose !== 'phone_register' || !decoded.phone || !RWANDA_PHONE.test(decoded.phone)) throw new Error('bad ticket');
    return decoded.phone;
  } catch {
    throw new AuthenticationError('This sign-up has expired. Start again with your phone number.');
  }
};

/** Who may sign in with a code to this account, once the code is right. Throws with a plain reason otherwise. */
export const assertCodeSignInAllowed = (account: PhoneAccount) => {
  if (!PHONE_SIGN_IN_TYPES.includes(account.userType)) {
    throw new AuthorizationError('Staff accounts sign in with email and password.');
  }
  if (!account.phoneVerified) {
    throw new AuthorizationError('This number is not confirmed on its account yet. Sign in with your email and password, then confirm your number in settings.');
  }
  if (account.accountStatus !== 'active') throw new AuthorizationError('Account is not active');
};

const authService = new AuthService();

export type CodeSignInResult =
  | ({ status: 'signed_in' } & Awaited<ReturnType<AuthService['issueSignIn']>>)
  | { status: 'needs_registration'; registrationToken: string; phoneNumber: string; expiresInMinutes: number };

export const signInWithCode = async (
  input: { phoneNumber: string; code: string },
  context: SessionContext = {},
  deps: PhoneAuthDeps = defaultDeps,
): Promise<CodeSignInResult> => {
  const phone = await consumeCode(input.phoneNumber, 'sign_in', input.code, deps);
  const account = await deps.store.accountByPhone(phone);
  if (!account) {
    // The number is proven; the person now gives their name to create the account.
    return { status: 'needs_registration', registrationToken: signRegistrationTicket(phone), phoneNumber: phone, expiresInMinutes: REGISTRATION_MINUTES };
  }
  assertCodeSignInAllowed(account);
  const [user] = await db.select().from(users).where(eq(users.userId, account.userId)).limit(1);
  if (!user) throw new AuthenticationError(WRONG_CODE);
  return { status: 'signed_in', ...(await authService.issueSignIn(user, context)) };
};

export interface PhoneRegistration extends PatientIdentityInput {
  registrationToken: string;
  firstName: string;
  lastName: string;
  email?: string;
  password?: string;
}

export const registerWithPhone = async (input: PhoneRegistration, context: SessionContext = {}) => {
  const phone = readRegistrationTicket(input.registrationToken);
  if (!(await getSettings()).allowSelfSignup) {
    throw new AuthorizationError('New registrations are closed at the moment. Please contact support.');
  }
  const email = input.email ? normalizeEmail(input.email) : null;
  // Only patients sign up by phone (sponsor accounts no longer exist). REG-1: identification only.
  const userType = 'patient' as const;
  validateIdentity(input);
  await assertIdentityDocumentFree(input.idType, input.idNumber);
  // Without a password the account signs in by SMS code only; the stored hash matches no password.
  const passwordHash = await bcrypt.hash(input.password ?? randomBytes(32).toString('base64url'), config.encryption.saltRounds);

  const userId = randomUUID();
  const now = new Date();
  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values({
        userId,
        email,
        phoneNumber: phone,
        passwordHash,
        userType,
        accountStatus: 'active',
        // The SMS code proved the number; an email given here still needs its own confirmation.
        phoneVerified: now.toISOString(),
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(userProfiles).values({ profileId: randomUUID(), userId, firstName: input.firstName, lastName: input.lastName, createdAt: now, updatedAt: now });
      await writePatientIdentity(tx, userId, input, userId, { ipAddress: context.ipAddress });
      {
        await publishEvent(
          {
            type: 'patient.registered',
            subjectId: userId,
            actor: { kind: 'user', userId, role: 'patient' },
            data: { patientId: userId, emailProvided: Boolean(email), phoneProvided: true },
          },
          tx,
        );
      }
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('An account with this email address or phone number already exists');
    throw error;
  }
  const [user] = await db.select().from(users).where(eq(users.userId, userId)).limit(1);
  return authService.issueSignIn(user, context);
};

// ---------------------------------------------------------------- account recovery (PF04)

/** Sets a new password with an SMS code, and ends every session, like the email reset. */
export const resetPasswordWithCode = async (
  input: { phoneNumber: string; code: string; newPassword: string },
  deps: PhoneAuthDeps = defaultDeps,
): Promise<{ userId: string }> => {
  const phone = await consumeCode(input.phoneNumber, 'reset', input.code, deps);
  const account = await deps.store.accountByPhone(phone);
  if (!account || !eligible('reset', account)) throw new AuthenticationError(WRONG_CODE);
  const passwordHash = await bcrypt.hash(input.newPassword, config.encryption.saltRounds);
  await db
    .update(users)
    .set({ passwordHash, loginAttempts: '0', accountLockedUntil: null, updatedAt: new Date() })
    .where(eq(users.userId, account.userId));
  await revokeAllUserSessions(account.userId, 'password_reset');
  return { userId: account.userId };
};

/** For the apps: whether SMS sign-in can be offered at all. */
export const phoneSignInOptions = () => ({
  available: smsConfigured(),
  codeLength: CODE_LENGTH,
  expiresInMinutes: CODE_MINUTES,
});
