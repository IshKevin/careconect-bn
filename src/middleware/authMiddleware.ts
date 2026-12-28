import { setContextUser } from '../utils/request-context';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { responseHelpers } from '../utils/responseHelpers';
import { AuthenticationError } from '../utils/errors';
import { assertCanReadMedicalRecord } from '../services/access.service';
import { eq } from 'drizzle-orm';
import { db } from '../config/database';
import { users } from '../db/schemas/users';
import { validateSession } from '../services/session.service';
import { recordRefusal } from '../services/audit.service';
import { auditContext } from './auditMiddleware';

// Checks the access token, then the session it names (PF03): a revoked or expired session, or an
// account that is no longer active, is refused at once even while the token itself is unexpired.
// The role is taken from the database, so a role change applies on the next request.
export const authMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  const authHeader = req.header('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  if (!token) {
    return responseHelpers.unauthorized(res, 'Authentication required', req.requestId);
  }

  let decoded: { userId?: string; userType?: string; sid?: string };
  try {
    decoded = jwt.verify(token, config.jwt.secret, {
      algorithms: ['HS256'],
      issuer: config.jwt.issuer,
      audience: config.jwt.audience,
      clockTolerance: 5, // seconds
    }) as typeof decoded;
  } catch (error: any) {
    const message = error?.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token';
    return responseHelpers.unauthorized(res, new AuthenticationError(message).message, req.requestId);
  }

  // Tokens issued before server-side sessions existed have no sid; their holders sign in again.
  if (!decoded.userId || !decoded.userType || !decoded.sid) {
    return responseHelpers.unauthorized(res, new AuthenticationError('Invalid token payload').message, req.requestId);
  }

  try {
    const session = await validateSession(decoded.sid, decoded.userId);
    if (!session) {
      return responseHelpers.unauthorized(res, 'Session has ended. Please sign in again.', req.requestId);
    }

    req.user = { userId: decoded.userId, userType: session.userType, sessionId: decoded.sid };
    setContextUser(req.user);
    next();
  } catch (error) {
    next(error);
  }
};

// Export alias for backward compatibility
export const requireAuth = authMiddleware;

// Owner oversight: role refusals are written to the audit trail (they happen before a route's own audit).
const logRoleRefusal = (req: Request, userType: string) => {
  try {
    recordRefusal({
      userId: req.user?.userId,
      actorRole: userType,
      action: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
      ipAddress: req.ip,
      requestId: req.requestId,
      ...auditContext(req),
    });
  } catch {
    /* never fails the request */
  }
};

// Role-based middleware
export const requireRole = (roles: string[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const authenticatedUser = req.user;
    if (!authenticatedUser) {
      return responseHelpers.unauthorized(res, 'Authentication required', req.requestId);
    }

    try {
      const [currentUser] = await db
        .select({ userType: users.userType })
        .from(users)
        .where(eq(users.userId, authenticatedUser.userId))
        .limit(1);

      if (!currentUser) {
        return responseHelpers.unauthorized(res, 'User account no longer exists', req.requestId);
      }

      authenticatedUser.userType = currentUser.userType;
      if (!roles.includes(currentUser.userType)) {
        logRoleRefusal(req, currentUser.userType);
        return responseHelpers.forbidden(res, 'Insufficient permissions', req.requestId);
      }

      next();
    } catch (error) {
      next(error);
    }
  };
};

// Specific role middleware
export const requireAdmin = requireRole(['admin', 'super_admin']);
export const requireSuperAdmin = requireRole(['super_admin']);
export const requireDoctor = requireRole(['doctor', 'admin', 'super_admin']);
export const requirePatient = requireRole(['patient', 'doctor', 'admin', 'super_admin']);

// The route parameter must be the signed-in user's own id (for writes to a user's own record).
export const requireSelfParam = (param: string = 'userId') => {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      return responseHelpers.unauthorized(res, 'Authentication required', req.requestId);
    }

    if (req.params[param] !== req.user.userId) {
      return responseHelpers.forbidden(res, 'You can only change your own record', req.requestId);
    }

    next();
  };
};

// Medical records are readable by the patient, their guardian, and licensed clinicians with a care relationship (permission engine).
export const requireMedicalAccess = (param: string = 'userId') => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        throw new AuthenticationError('Authentication required');
      }
      await assertCanReadMedicalRecord(req.user, req.params[param]);
      next();
    } catch (error) {
      next(error);
    }
  };
};
