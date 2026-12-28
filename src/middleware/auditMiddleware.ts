import { Request, RequestHandler } from 'express';
import { logger } from '../config/logger';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';
import { APP_HEADER, appFromHeaders } from '../services/oversight/classify';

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
      subjectUserId: subjectOf(req),
      requestId: (req as Request).requestId,
      // Owner oversight: which app the request came from, and the facility it names.
      ...auditContext(req),
    },
  }).then((logId) => {
    res.once('finish', () => {
      // A handler that learns whose record it was (a consultation by its ID) sets res.locals.auditSubjectUserId.
      const lateSubject = typeof res.locals.auditSubjectUserId === 'string' ? res.locals.auditSubjectUserId : undefined;
      // FA02: a handler that changes a record can list what changed (field: { from, to }).
      const changes = res.locals.auditChanges && typeof res.locals.auditChanges === 'object' ? res.locals.auditChanges : undefined;
      const extra = { ...(lateSubject ? { subjectUserId: lateSubject } : {}), ...(changes ? { changes } : {}) };
      finishAuditEvent(logId, res.statusCode, Object.keys(extra).length ? extra : undefined).catch((error: unknown) => {
        logger.error('Failed to finalize audit event', {
          logId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    next();
  }).catch(next);
};

/** Owner oversight: the app (X-IsanoMed-App header, else Origin/Referer and User-Agent) and the facility named in the route. */
export const auditContext = (req: Request): { app?: string; facilityId?: string } => {
  const app = appFromHeaders(req.get?.('Origin') ?? req.get?.('Referer'), req.get?.('User-Agent'), req.get?.(APP_HEADER));
  const facilityId = typeof req.params?.facilityId === 'string' ? req.params.facilityId : undefined;
  return { ...(app ? { app } : {}), ...(facilityId ? { facilityId } : {}) };
};

// The record acted on: the route's identifiers (userId, doctorId, consultation_id, ...).
const targetOf = (req: Request): Record<string, string> | undefined => {
  const entries = Object.entries(req.params ?? {}).filter(([, value]) => typeof value === 'string' && value.length > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
};

// PA07: the patient whose record the request is about, so they can see who accessed it.
// Patient routes name the patient as :userId; consultation history names them as :patientId.
const subjectOf = (req: Request): string | undefined => {
  const base = req.baseUrl ?? '';
  if (base.endsWith('/patient') && typeof req.params?.userId === 'string') return req.params.userId;
  if (base.endsWith('/consultation') && typeof req.params?.patientId === 'string') return req.params.patientId;
  return undefined;
};

/** Audits changes (POST, PUT, PATCH, DELETE). */
export const auditActivity = auditRequest({ includeReads: false });

/** Audits every request, reads included. For views of medical records and other sensitive data. */
export const auditRead = auditRequest({ includeReads: true });
