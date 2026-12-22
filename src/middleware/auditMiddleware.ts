import { Request, RequestHandler } from 'express';
import { logger } from '../config/logger';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';

// Place after the route's own auth checks, so req.user and req.params are known.
// The event is written before the handler runs (if that fails, the request fails: no unaudited
// sensitive action), and its outcome is filled in when the response finishes.
const auditRequest = (options: { includeReads: boolean }): RequestHandler => (req, res, next) => {
  if (!options.includeReads && ['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    next();
    return;
  }

  const route = `${req.baseUrl}${req.route?.path ?? req.path}`;
  const action = `${req.method} ${route}`;

  recordAuditEvent({
    userId: req.user?.userId,
    action,
    ipAddress: req.ip,
    details: {
      actorRole: req.user?.userType,
      target: targetOf(req),
      requestId: (req as Request).requestId,
    },
  }).then((logId) => {
    res.once('finish', () => {
      finishAuditEvent(logId, res.statusCode).catch((error: unknown) => {
        logger.error('Failed to finalize audit event', {
          logId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    next();
  }).catch(next);
};

// The record acted on: the route's identifiers (userId, doctorId, consultation_id, ...).
const targetOf = (req: Request): Record<string, string> | undefined => {
  const entries = Object.entries(req.params ?? {}).filter(([, value]) => typeof value === 'string' && value.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
};

/** Audits changes (POST, PUT, PATCH, DELETE). */
export const auditActivity = auditRequest({ includeReads: false });

/** Audits every request, reads included. For views of medical records and other sensitive data. */
export const auditRead = auditRequest({ includeReads: true });
