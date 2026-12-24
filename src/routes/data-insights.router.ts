import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { dataCollectionSummary } from '../services/data-collection.service';
import { getMyData } from '../services/my-data.service';

// Redesign: the admin "Data collection" dashboard (GET /api/v1/admin/data-collection) and the
// patient "My data" page (GET /api/v1/patient/my-data).

export const dataCollectionAdminRouter = Router();
export const myDataRouter = Router();

const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await fn(req, res), requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

const hoursSchema = z.coerce.number().int().min(1).max(168).default(24);

dataCollectionAdminRouter.get(
  '/data-collection',
  requireAuth,
  requireRole(['admin', 'super_admin']),
  handle(async (req) => {
    const parsed = hoursSchema.safeParse(req.query.hours);
    if (!parsed.success) throw new ValidationError('Invalid request', [{ field: 'hours', message: 'Use a whole number of hours from 1 to 168' }]);
    return dataCollectionSummary(parsed.data);
  }),
);

// Only the patient themselves: doctors and admins use their own audited routes for a patient's record.
myDataRouter.get(
  '/my-data',
  requireAuth,
  requireRole(['patient']),
  // Audited like other reads of a medical record, with the patient as the subject.
  (req, res, next) => {
    res.locals.auditSubjectUserId = req.user!.userId;
    next();
  },
  auditRead,
  handle((req) => getMyData(req.user!.userId)),
);
