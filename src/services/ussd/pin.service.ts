import { createHmac, timingSafeEqual } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { config } from '../../config/env';
import { users, ussdAccess } from '../../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import type { UssdLanguage } from './texts';

// The USSD PIN: basic phones are often shared, so every USSD menu except emergency asks for it.
// Set in the app or on the website by the signed-in patient. Stored as a keyed hash (a 4-digit PIN
// has only 10,000 values, so an unkeyed hash would be no protection if the table leaked).

export const PIN_TRIES = 5;
export const PIN_LOCK_MINUTES = 30;

export const hashPin = (userId: string, pin: string) =>
  createHmac('sha256', `ussd-pin:${config.encryption.key}`).update(`${userId}:${pin}`).digest('hex');

/** PINs anyone would try first are refused. */
export const isWeakPin = (pin: string): boolean => {
  if (/^(\d)\1{3}$/.test(pin)) return true; // 0000, 1111 ...
  const digits = pin.split('').map(Number);
  const up = digits.every((d, i) => i === 0 || d === (digits[i - 1] + 1) % 10);
  const down = digits.every((d, i) => i === 0 || d === (digits[i - 1] + 9) % 10);
  return up || down || ['1212', '2580', '0852', '1004', '2000', '6969', '1122'].includes(pin);
};

export interface PinStatus {
  hasPin: boolean;
  lockedUntil: string | null;
  phoneNumber: string | null;
  phoneVerified: boolean;
  ussdEnabled: boolean;
  serviceCode: string | null;
}

export const getPinStatus = async (userId: string): Promise<PinStatus> => {
  const [user] = await db.select({ phone: users.phoneNumber, phoneVerified: users.phoneVerified }).from(users).where(eq(users.userId, userId)).limit(1);
  if (!user) throw new NotFoundError('User');
  const [row] = await db.select().from(ussdAccess).where(eq(ussdAccess.userId, userId)).limit(1);
  const locked = row?.lockedUntil && row.lockedUntil.getTime() > Date.now() ? row.lockedUntil.toISOString() : null;
  return {
    hasPin: Boolean(row?.pinHash),
    lockedUntil: locked,
    phoneNumber: user.phone ?? null,
    phoneVerified: Boolean(user.phoneVerified),
    ussdEnabled: config.ussd.enabled,
    serviceCode: config.ussd.serviceCode,
  };
};

/** Sets or changes the PIN. Clears any lockout: the person has just proven who they are by signing in. */
export const setPin = async (userId: string, pin: string): Promise<PinStatus> => {
  if (!/^\d{4}$/.test(pin)) throw new ValidationError('The PIN must be 4 digits');
  if (isWeakPin(pin)) throw new ValidationError('This PIN is too easy to guess. Choose another one.');
  const status = await getPinStatus(userId);
  if (!status.phoneNumber || !status.phoneVerified) {
    throw new ConflictError('Confirm your phone number first: USSD works only from a confirmed number.');
  }
  const now = new Date();
  await db
    .insert(ussdAccess)
    .values({ userId, pinHash: hashPin(userId, pin), failedAttempts: 0, lockedUntil: null, pinSetAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: ussdAccess.userId,
      set: { pinHash: hashPin(userId, pin), failedAttempts: 0, lockedUntil: null, pinSetAt: now, updatedAt: now },
    });
  return getPinStatus(userId);
};

export const removePin = async (userId: string): Promise<PinStatus> => {
  await db
    .update(ussdAccess)
    .set({ pinHash: null, failedAttempts: 0, lockedUntil: null, pinSetAt: null, updatedAt: new Date() })
    .where(eq(ussdAccess.userId, userId));
  return getPinStatus(userId);
};

export type PinCheck = { ok: true } | { ok: false; locked: false; triesLeft: number } | { ok: false; locked: true; minutes: number };

const minutesLeft = (until: Date) => Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60_000));

/** Minutes of lockout left, or null when the PIN may be tried. */
export const pinLockMinutes = async (userId: string): Promise<number | null> => {
  const [row] = await db.select({ lockedUntil: ussdAccess.lockedUntil }).from(ussdAccess).where(eq(ussdAccess.userId, userId)).limit(1);
  return row?.lockedUntil && row.lockedUntil.getTime() > Date.now() ? minutesLeft(row.lockedUntil) : null;
};

export const checkPin = async (userId: string, pin: string): Promise<PinCheck> => {
  const [row] = await db.select().from(ussdAccess).where(eq(ussdAccess.userId, userId)).limit(1);
  if (!row?.pinHash) return { ok: false, locked: false, triesLeft: 0 };
  if (row.lockedUntil && row.lockedUntil.getTime() > Date.now()) return { ok: false, locked: true, minutes: minutesLeft(row.lockedUntil) };

  const given = Buffer.from(hashPin(userId, /^\d{4}$/.test(pin) ? pin : 'xxxx'), 'hex');
  const stored = Buffer.from(row.pinHash, 'hex');
  if (given.length === stored.length && timingSafeEqual(given, stored)) {
    if (row.failedAttempts > 0) await db.update(ussdAccess).set({ failedAttempts: 0, updatedAt: new Date() }).where(eq(ussdAccess.userId, userId));
    return { ok: true };
  }
  // Counted in the database in one statement, so parallel sessions cannot get extra tries.
  const [after] = await db
    .update(ussdAccess)
    .set({ failedAttempts: sql`${ussdAccess.failedAttempts} + 1`, updatedAt: new Date() })
    .where(eq(ussdAccess.userId, userId))
    .returning({ failedAttempts: ussdAccess.failedAttempts });
  const failed = Number(after?.failedAttempts ?? PIN_TRIES);
  if (failed >= PIN_TRIES) {
    await db
      .update(ussdAccess)
      .set({ failedAttempts: 0, lockedUntil: new Date(Date.now() + PIN_LOCK_MINUTES * 60_000) })
      .where(eq(ussdAccess.userId, userId));
    return { ok: false, locked: true, minutes: PIN_LOCK_MINUTES };
  }
  return { ok: false, locked: false, triesLeft: PIN_TRIES - failed };
};

export const getUssdLanguage = async (userId: string): Promise<UssdLanguage | null> => {
  const [row] = await db.select({ language: ussdAccess.language }).from(ussdAccess).where(eq(ussdAccess.userId, userId)).limit(1);
  return (row?.language as UssdLanguage | undefined) ?? null;
};

export const saveUssdLanguage = async (userId: string, language: UssdLanguage) => {
  const now = new Date();
  await db
    .insert(ussdAccess)
    .values({ userId, language, updatedAt: now })
    .onConflictDoUpdate({ target: ussdAccess.userId, set: { language, updatedAt: now } });
};
