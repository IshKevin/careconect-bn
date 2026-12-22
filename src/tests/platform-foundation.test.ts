jest.mock('../config/database', () => ({ db: {} }));
jest.mock('../services/session.service', () => ({ validateSession: jest.fn() }));
jest.mock('../services/access.service', () => ({ assertCanReadMedicalRecord: jest.fn() }));

import * as jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config/env';
import { authMiddleware } from '../middleware/authMiddleware';
import { validateSession } from '../services/session.service';
import { adminUpdateUserSchema, updateUserSchema } from '../db/schemas/users';
import { isUniqueViolation, pgErrorCode } from '../utils/errors';

const mockValidateSession = validateSession as jest.Mock;

const sign = (payload: object) =>
  jwt.sign(payload, config.jwt.secret, { issuer: config.jwt.issuer, audience: config.jwt.audience, expiresIn: '5m' });

const run = async (token?: string) => {
  const req = { header: (name: string) => (name === 'Authorization' && token ? `Bearer ${token}` : undefined) } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
  const next = jest.fn() as NextFunction;
  await authMiddleware(req, res, next);
  return { req, res, next };
};

describe('PF03 session checks in authMiddleware', () => {
  const userId = '0b8f2b1e-3c3a-4c55-9a39-1d2f1f4f5a10';
  const sid = '7d0f8a52-5b1e-4a7e-9d8c-2f6b2f1b3c44';

  test('refuses a token that names no session', async () => {
    const { res, next } = await run(sign({ userId, userType: 'patient' }));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mockValidateSession).not.toHaveBeenCalled();
  });

  test('refuses a token whose session was revoked or whose account is inactive', async () => {
    mockValidateSession.mockResolvedValue(null);
    const { res, next } = await run(sign({ userId, userType: 'patient', sid }));
    expect(mockValidateSession).toHaveBeenCalledWith(sid, userId);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  test('takes the current role from the session, not from the token', async () => {
    mockValidateSession.mockResolvedValue({ userType: 'patient' });
    const { req, next } = await run(sign({ userId, userType: 'admin', sid }));
    expect(next).toHaveBeenCalledWith();
    expect(req.user).toEqual({ userId, userType: 'patient', sessionId: sid });
  });
});

describe('PF11 admin account updates', () => {
  test('cannot set credentials or verification flags', () => {
    for (const field of ['passwordHash', 'emailVerified', 'phoneVerified', 'loginAttempts', 'accountLockedUntil']) {
      expect(adminUpdateUserSchema.safeParse({ [field]: 'x' }).success).toBe(false);
    }
    // The internal schema still allows them; only the admin-facing one is narrowed.
    expect(updateUserSchema.safeParse({ emailVerified: 'x' }).success).toBe(true);
  });

  test('accepts contact details and status', () => {
    expect(adminUpdateUserSchema.safeParse({ email: 'a@b.rw', phoneNumber: '+250788123456', accountStatus: 'suspended' }).success).toBe(true);
  });
});

describe('PF22 database error codes', () => {
  test('reads the Postgres code through the Drizzle wrapper', () => {
    const driverError = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    const wrapped = Object.assign(new Error('Failed query: insert into ... params: secret'), { cause: driverError });
    expect(pgErrorCode(wrapped)).toBe('23505');
    expect(isUniqueViolation(wrapped)).toBe(true);
  });

  test('ignores non-database error codes', () => {
    expect(pgErrorCode(Object.assign(new Error('x'), { code: 'EADDRINUSE' }))).toBeUndefined();
    expect(pgErrorCode(new Error('plain'))).toBeUndefined();
  });
});
