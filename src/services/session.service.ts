import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { users } from '../db/schemas/users';
import { userSessions } from '../db/schemas/user-sessions';

// Server-side sessions (PF03). Every access and refresh token names a session row; the row
// decides whether the token still works, so revocation takes effect on the next request.

export type SessionRevokeReason =
  | 'logout'
  | 'password_changed'
  | 'password_reset'
  | 'account_status_changed'
  | 'account_deleted'
  | 'refresh_token_reuse'
  | 'admin_password_reset';

export interface SessionContext {
  userAgent?: string;
  ipAddress?: string;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

interface RefreshClaims {
  userId: string;
  sid: string;
  rt: string;
}

// lastUsedAt is a hint for "active sessions" screens, not a security control; write it at most this often.
const LAST_USED_WRITE_INTERVAL_MS = 5 * 60_000;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

const sameHash = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const signAccessToken = (userId: string, userType: string, sessionId: string): string =>
  jwt.sign({ userId, userType, sid: sessionId }, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn as jwt.SignOptions['expiresIn'],
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
    algorithm: 'HS256',
  });

const signRefreshToken = (userId: string, sessionId: string, secret: string): string =>
  jwt.sign({ userId, sid: sessionId, rt: secret } satisfies RefreshClaims, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshExpiresIn as jwt.SignOptions['expiresIn'],
    issuer: config.jwt.issuer,
    audience: config.jwt.audience,
    algorithm: 'HS256',
  });

const expiryOf = (token: string): Date => {
  const decoded = jwt.decode(token) as { exp?: number } | null;
  if (!decoded?.exp) throw new Error('Signed token has no expiry');
  return new Date(decoded.exp * 1000);
};

const truncate = (value: string | undefined, max: number): string | undefined =>
  value === undefined ? undefined : value.slice(0, max);

/** Opens a new session for a user who has just proven who they are, and returns its tokens. */
export const createSession = async (
  user: { userId: string; userType: string },
  context: SessionContext = {},
): Promise<IssuedTokens> => {
  const secret = randomBytes(32).toString('base64url');
  const [session] = await db
    .insert(userSessions)
    .values({
      userId: user.userId,
      refreshTokenHash: sha256(secret),
      userAgent: truncate(context.userAgent, 512),
      ipAddress: truncate(context.ipAddress, 64),
      // Replaced below with the refresh token's own expiry, once the id is known.
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning({ sessionId: userSessions.sessionId });

  const refreshToken = signRefreshToken(user.userId, session.sessionId, secret);
  await db
    .update(userSessions)
    .set({ expiresAt: expiryOf(refreshToken) })
    .where(eq(userSessions.sessionId, session.sessionId));

  return {
    accessToken: signAccessToken(user.userId, user.userType, session.sessionId),
    refreshToken,
    sessionId: session.sessionId,
  };
};

export class InvalidSessionError extends Error {
  constructor(message = 'Session is no longer valid') {
    super(message);
    this.name = 'InvalidSessionError';
  }
}

/**
 * Exchanges a refresh token for new tokens. The refresh secret rotates on every use; an old
 * secret presented again means the token was copied, so the whole session is revoked.
 */
export const rotateSession = async (refreshToken: string): Promise<IssuedTokens> => {
  let claims: RefreshClaims;
  try {
    claims = jwt.verify(refreshToken, config.jwt.refreshSecret, {
      algorithms: ['HS256'],
      issuer: config.jwt.issuer,
      audience: config.jwt.audience,
    }) as RefreshClaims;
  } catch {
    throw new InvalidSessionError('Invalid refresh token');
  }
  if (!claims.userId || !claims.sid || !claims.rt) throw new InvalidSessionError('Invalid refresh token');

  const [row] = await db
    .select({
      session: userSessions,
      userType: users.userType,
      accountStatus: users.accountStatus,
    })
    .from(userSessions)
    .innerJoin(users, eq(users.userId, userSessions.userId))
    .where(and(eq(userSessions.sessionId, claims.sid), eq(userSessions.userId, claims.userId)))
    .limit(1);

  if (!row || row.session.revokedAt || row.session.expiresAt.getTime() <= Date.now()) {
    throw new InvalidSessionError('Invalid refresh token');
  }
  if (row.accountStatus !== 'active') {
    await revokeSession(claims.sid, 'account_status_changed');
    throw new InvalidSessionError('Account is not active');
  }

  const presentedHash = sha256(claims.rt);
  if (!sameHash(presentedHash, row.session.refreshTokenHash)) {
    await revokeSession(claims.sid, 'refresh_token_reuse');
    throw new InvalidSessionError('Invalid refresh token');
  }

  const nextSecret = randomBytes(32).toString('base64url');
  const nextRefreshToken = signRefreshToken(claims.userId, claims.sid, nextSecret);

  // Conditional on the old hash, so two simultaneous refreshes cannot both succeed.
  const rotated = await db
    .update(userSessions)
    .set({ refreshTokenHash: sha256(nextSecret), lastUsedAt: new Date(), expiresAt: expiryOf(nextRefreshToken) })
    .where(and(
      eq(userSessions.sessionId, claims.sid),
      eq(userSessions.refreshTokenHash, presentedHash),
      isNull(userSessions.revokedAt),
    ))
    .returning({ sessionId: userSessions.sessionId });
  if (rotated.length === 0) {
    await revokeSession(claims.sid, 'refresh_token_reuse');
    throw new InvalidSessionError('Invalid refresh token');
  }

  return {
    accessToken: signAccessToken(claims.userId, row.userType, claims.sid),
    refreshToken: nextRefreshToken,
    sessionId: claims.sid,
  };
};

/**
 * Checks the session named by an access token. Returns the user's current role, which may differ
 * from the one in the token if an admin changed it, or null when the session must not be used.
 */
export const validateSession = async (
  sessionId: string,
  userId: string,
): Promise<{ userType: string } | null> => {
  const [row] = await db
    .select({
      revokedAt: userSessions.revokedAt,
      expiresAt: userSessions.expiresAt,
      lastUsedAt: userSessions.lastUsedAt,
      userType: users.userType,
      accountStatus: users.accountStatus,
    })
    .from(userSessions)
    .innerJoin(users, eq(users.userId, userSessions.userId))
    .where(and(eq(userSessions.sessionId, sessionId), eq(userSessions.userId, userId)))
    .limit(1);

  if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now() || row.accountStatus !== 'active') {
    return null;
  }

  if (Date.now() - row.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
    await db.update(userSessions).set({ lastUsedAt: new Date() }).where(eq(userSessions.sessionId, sessionId));
  }

  return { userType: row.userType };
};

export const revokeSession = async (sessionId: string, reason: SessionRevokeReason): Promise<void> => {
  await db
    .update(userSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(userSessions.sessionId, sessionId), isNull(userSessions.revokedAt)));
};

/** Ends every session of a user, optionally keeping the one making the request. */
export const revokeAllUserSessions = async (
  userId: string,
  reason: SessionRevokeReason,
  exceptSessionId?: string,
): Promise<void> => {
  const conditions = [eq(userSessions.userId, userId), isNull(userSessions.revokedAt)];
  if (exceptSessionId) conditions.push(ne(userSessions.sessionId, exceptSessionId));
  await db
    .update(userSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(...conditions));
};
