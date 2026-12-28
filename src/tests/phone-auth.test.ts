jest.mock('../config/database', () => ({ db: {} }));

import { config } from '../config/env';
import {
  CODES_PER_NUMBER_10_MIN,
  CODE_MINUTES,
  MAX_CODE_TRIES,
  assertCodeSignInAllowed,
  consumeCode,
  hashCode,
  normalizeRwandaPhone,
  requestCode,
  signInWithCode,
  type PhoneAccount,
  type PhoneAuthDeps,
  type PhoneAuthStore,
  type StoredCode,
} from '../services/phone-auth.service';
import { userLoginSchema } from '../db/schemas/users';

// Rwanda access: sign-in by SMS code. These tests use an in-memory store in place of the database.

interface Row extends StoredCode {
  phone: string;
  purpose: string;
  ipKey: string | null;
  createdAt: number;
}

const makeDeps = (accounts: Record<string, PhoneAccount> = {}) => {
  let clock = Date.parse('2026-12-23T08:00:00Z');
  const rows: Row[] = [];
  const sent: { phone: string; code: string }[] = [];
  const store: PhoneAuthStore = {
    async countForNumber(phone, since) {
      return rows.filter((r) => r.phone === phone && r.createdAt > since).length;
    },
    async countForIp(key, since) {
      return rows.filter((r) => r.ipKey === key && r.createdAt > since).length;
    },
    async insertCode(row) {
      rows.push({ codeId: row.codeId, codeHash: row.codeHash, sent: row.sent, attempts: 0, expiresAt: row.expiresAt, usedAt: null, phone: row.phone, purpose: row.purpose, ipKey: row.ipKey, createdAt: clock });
    },
    async latestCode(phone, purpose) {
      const list = rows.filter((r) => r.phone === phone && r.purpose === purpose);
      return list[list.length - 1] ?? null;
    },
    async addAttempt(codeId) {
      rows.find((r) => r.codeId === codeId)!.attempts++;
    },
    async markUsed(codeId) {
      const row = rows.find((r) => r.codeId === codeId)!;
      if (row.usedAt) return false;
      row.usedAt = new Date(clock);
      return true;
    },
    async accountByPhone(phone) {
      return accounts[phone] ?? null;
    },
  };
  const deps: PhoneAuthDeps = {
    store,
    now: () => clock,
    async sendCode(phone, code) {
      sent.push({ phone, code });
    },
  };
  return { deps, rows, sent, advance: (ms: number) => (clock += ms) };
};

const PATIENT: PhoneAccount = { userId: 'u-patient', userType: 'patient', accountStatus: 'active', email: null, phoneVerified: '2026-01-01T00:00:00Z' };
const DOCTOR: PhoneAccount = { userId: 'u-doctor', userType: 'doctor', accountStatus: 'active', email: 'dr@example.org', phoneVerified: '2026-01-01T00:00:00Z' };

const originalProvider = config.notifications.sms.provider;
beforeAll(() => {
  config.notifications.sms.provider = 'log';
});
afterAll(() => {
  config.notifications.sms.provider = originalProvider;
});

describe('Rwandan phone numbers', () => {
  it('accepts the usual ways of writing a number', () => {
    expect(normalizeRwandaPhone('0781234567')).toBe('+250781234567');
    expect(normalizeRwandaPhone('078 123 4567')).toBe('+250781234567');
    expect(normalizeRwandaPhone('250781234567')).toBe('+250781234567');
    expect(normalizeRwandaPhone('+250 781 234 567')).toBe('+250781234567');
  });
  it('refuses anything else', () => {
    expect(normalizeRwandaPhone('+254712345678')).toBeNull();
    expect(normalizeRwandaPhone('12345')).toBeNull();
    expect(normalizeRwandaPhone('07812345678')).toBeNull();
  });
});

describe('asking for a code', () => {
  it('gives the same answer whether or not the number has an account', async () => {
    const a = makeDeps({ '+250781111111': PATIENT });
    const known = await requestCode({ phoneNumber: '0781111111', purpose: 'reset' }, a.deps);
    const unknown = await requestCode({ phoneNumber: '0782222222', purpose: 'reset' }, a.deps);
    expect(Object.keys(known).sort()).toEqual(Object.keys(unknown).sort());
    expect({ ...known, sentTo: '' }).toEqual({ ...unknown, sentTo: '' });
    // A row is written either way (same limits), but only the account holder gets a text.
    expect(a.rows).toHaveLength(2);
    expect(a.sent.map((s) => s.phone)).toEqual(['+250781111111']);
  });

  it('sends sign-in codes to new numbers (sign-up) but never to staff numbers', async () => {
    const a = makeDeps({ '+250783333333': DOCTOR });
    await requestCode({ phoneNumber: '0784444444', purpose: 'sign_in' }, a.deps);
    const staff = await requestCode({ phoneNumber: '0783333333', purpose: 'sign_in' }, a.deps);
    expect(a.sent.map((s) => s.phone)).toEqual(['+250784444444']);
    expect(staff.expiresInMinutes).toBe(CODE_MINUTES);
  });

  it('does not send a reset code to a number that is not confirmed on its account', async () => {
    const a = makeDeps({ '+250785555555': { ...PATIENT, phoneVerified: null } });
    await requestCode({ phoneNumber: '0785555555', purpose: 'reset' }, a.deps);
    expect(a.sent).toHaveLength(0);
  });

  it('stores only a hash of a random 6-digit code', async () => {
    const a = makeDeps();
    await requestCode({ phoneNumber: '0786666666', purpose: 'sign_in' }, a.deps);
    const [{ code }] = a.sent;
    expect(code).toMatch(/^\d{6}$/);
    expect(a.rows[0].codeHash).not.toContain(code);
    expect(a.rows[0].codeHash).toBe(hashCode(a.rows[0].codeId, code));
  });

  it('limits codes per number', async () => {
    const a = makeDeps();
    for (let i = 0; i < CODES_PER_NUMBER_10_MIN; i++) await requestCode({ phoneNumber: '0787777777', purpose: 'sign_in' }, a.deps);
    await expect(requestCode({ phoneNumber: '0787777777', purpose: 'sign_in' }, a.deps)).rejects.toMatchObject({ statusCode: 429 });
    a.advance(11 * 60_000);
    await expect(requestCode({ phoneNumber: '0787777777', purpose: 'sign_in' }, a.deps)).resolves.toBeDefined();
  });

  it('limits codes per IP across numbers', async () => {
    const a = makeDeps();
    let refused = false;
    for (let i = 0; i < 40 && !refused; i++) {
      try {
        await requestCode({ phoneNumber: `07880000${String(i).padStart(2, '0')}`, purpose: 'sign_in', ip: '10.0.0.1' }, a.deps);
      } catch (error) {
        refused = (error as { statusCode: number }).statusCode === 429;
      }
    }
    expect(refused).toBe(true);
  });

  it('refuses numbers that are not Rwandan', async () => {
    const a = makeDeps();
    await expect(requestCode({ phoneNumber: '+254712345678', purpose: 'sign_in' }, a.deps)).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('using a code', () => {
  const codeFor = async (phone: string, purpose: 'sign_in' | 'reset', accounts: Record<string, PhoneAccount> = {}) => {
    const a = makeDeps(accounts);
    await requestCode({ phoneNumber: phone, purpose }, a.deps);
    return { ...a, code: a.sent[0]?.code };
  };

  it('works once', async () => {
    const a = await codeFor('0781010101', 'sign_in');
    await expect(consumeCode('0781010101', 'sign_in', a.code, a.deps)).resolves.toBe('+250781010101');
    await expect(consumeCode('0781010101', 'sign_in', a.code, a.deps)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('expires after 5 minutes', async () => {
    const a = await codeFor('0781010102', 'sign_in');
    a.advance(CODE_MINUTES * 60_000 + 1);
    await expect(consumeCode('0781010102', 'sign_in', a.code, a.deps)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('allows at most 5 tries, even with the right code after that', async () => {
    const a = await codeFor('0781010103', 'sign_in');
    const wrong = a.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < MAX_CODE_TRIES; i++) await expect(consumeCode('0781010103', 'sign_in', wrong, a.deps)).rejects.toBeDefined();
    await expect(consumeCode('0781010103', 'sign_in', a.code, a.deps)).rejects.toThrow(/Too many wrong codes/);
  });

  it('is tied to its purpose', async () => {
    const a = await codeFor('0781010104', 'sign_in');
    await expect(consumeCode('0781010104', 'reset', a.code, a.deps)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('a code that was never sent cannot be used', async () => {
    const a = makeDeps();
    await requestCode({ phoneNumber: '0781010105', purpose: 'reset' }, a.deps); // no account: nothing sent
    expect(a.sent).toHaveLength(0);
    const row = a.rows[0];
    row.codeHash = hashCode(row.codeId, '123456'); // even if the hash matched
    await expect(consumeCode('0781010105', 'reset', '123456', a.deps)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('a new number goes on to sign-up with a short-lived ticket', async () => {
    const a = await codeFor('0781010106', 'sign_in');
    const result = await signInWithCode({ phoneNumber: '0781010106', code: a.code }, {}, a.deps);
    expect(result.status).toBe('needs_registration');
    if (result.status === 'needs_registration') {
      expect(result.phoneNumber).toBe('+250781010106');
      expect(result.registrationToken.split('.')).toHaveLength(3);
    }
  });
});

describe('who may sign in with a code', () => {
  it('patients with a confirmed number; closed sponsor accounts never (physician demo changes)', () => {
    expect(() => assertCodeSignInAllowed(PATIENT)).not.toThrow();
    expect(() => assertCodeSignInAllowed({ ...PATIENT, userType: 'sponsor' })).toThrow();
  });
  it('never staff: they keep email and password', () => {
    for (const userType of ['doctor', 'nurse', 'staff', 'admin', 'super_admin']) {
      expect(() => assertCodeSignInAllowed({ ...DOCTOR, userType })).toThrow(/email and password/);
    }
  });
  it('not when the number is unconfirmed on the account (it may be someone else’s)', () => {
    expect(() => assertCodeSignInAllowed({ ...PATIENT, phoneVerified: null })).toThrow(/not confirmed/);
  });
  it('not when the account is not active', () => {
    expect(() => assertCodeSignInAllowed({ ...PATIENT, accountStatus: 'suspended' })).toThrow(/not active/);
  });
});

describe('password sign-in request', () => {
  it('takes an email or a phone number, not both or neither', () => {
    expect(userLoginSchema.safeParse({ email: 'a@b.rw', password: 'longenough' }).success).toBe(true);
    expect(userLoginSchema.safeParse({ phoneNumber: '+250781234567', password: 'longenough' }).success).toBe(true);
    expect(userLoginSchema.safeParse({ password: 'longenough' }).success).toBe(false);
    expect(userLoginSchema.safeParse({ email: 'a@b.rw', phoneNumber: '+250781234567', password: 'longenough' }).success).toBe(false);
  });
});
