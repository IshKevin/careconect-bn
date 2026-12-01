import { RequestHandler } from 'express';
import { logger } from '../config/logger';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';

export const auditActivity: RequestHandler = (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    next();
    return;
  }

  const route = `${req.baseUrl}${req.route?.path ?? req.path}`;
  const action = `${req.method} ${route}`;

  recordAuditEvent({
    userId: req.user?.userId,
    action,
    ipAddress: req.ip,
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
