import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditRead } from '../middleware/auditMiddleware';
import { NotFoundError, ValidationError } from '../utils/errors';
import { OVERSIGHT_APPS, OVERSIGHT_CATEGORIES, OVERSIGHT_OUTCOMES } from '../services/oversight/classify';
import {
  ALERT_KINDS,
  exportFeedCsv,
  facilityActivity,
  feedEntry,
  filterOptions,
  listAlerts,
  listFeed,
  overview,
  searchActors,
  userActivity,
} from '../services/oversight/oversight.service';

// Owner oversight (28 Dec 2026), read by the data portal. Platform admins only; watch-only (GET only).
//   GET /api/v1/admin/oversight/overview
//   GET /api/v1/admin/oversight/feed            ?app&actorId&category&facilityId&outcome&role&from&to&cursor&since&limit
//   GET /api/v1/admin/oversight/feed.csv        same filters; the export is audited (and raises a data_export alert)
//   GET /api/v1/admin/oversight/feed/:logId
//   GET /api/v1/admin/oversight/alerts          ?kind&severity&from&to&cursor&limit
//   GET /api/v1/admin/oversight/users/:userId
//   GET /api/v1/admin/oversight/facilities/:facilityId
//   GET /api/v1/admin/oversight/filters
//   GET /api/v1/admin/oversight/actors?q=
// Viewing these pages is not itself written to the feed (it would fill it with the owner's own refreshes);
// the CSV export is.

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const feedQuery = z.object({
  app: z.enum(OVERSIGHT_APPS).optional(),
  actorId: uuid.optional(),
  category: z.enum(OVERSIGHT_CATEGORIES).optional(),
  facilityId: uuid.optional(),
  outcome: z.enum(OVERSIGHT_OUTCOMES).optional(),
  role: z.string().regex(/^[a-z_]{2,30}$/).optional(),
  from: day.optional(),
  to: day.optional(),
  cursor: z.string().max(200).optional(),
  since: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const alertQuery = z.object({
  kind: z.enum(ALERT_KINDS).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  from: day.optional(),
  to: day.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) res.json({ success: true, data, requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

export const oversightRouter = Router();
const owner = [requireAuth, requireRole(['admin', 'super_admin'])];

oversightRouter.get('/overview', ...owner, wrap(() => overview()));
oversightRouter.get('/feed', ...owner, wrap((req) => listFeed(parse(feedQuery, req.query))));
oversightRouter.get(
  '/feed.csv',
  ...owner,
  auditRead,
  wrap(async (req, res) => {
    const filters = parse(feedQuery, req.query);
    const { csv, rows, truncated } = await exportFeedCsv(filters);
    res.locals.auditChanges = { rows: { from: null, to: rows }, ...(truncated ? { truncated: { from: null, to: true } } : {}) };
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="isanomed-activity-${stamp}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(`\ufeff${csv}`);
  }),
);
oversightRouter.get(
  '/feed/:logId',
  ...owner,
  wrap(async (req) => {
    const entry = await feedEntry(parse(uuid, req.params.logId));
    if (!entry) throw new NotFoundError('Activity');
    return entry;
  }),
);
oversightRouter.get('/alerts', ...owner, wrap((req) => listAlerts(parse(alertQuery, req.query))));
oversightRouter.get(
  '/users/:userId',
  ...owner,
  wrap(async (req) => {
    const r = await userActivity(parse(uuid, req.params.userId));
    if (!r) throw new NotFoundError('User');
    return r;
  }),
);
oversightRouter.get(
  '/facilities/:facilityId',
  ...owner,
  wrap(async (req) => {
    const r = await facilityActivity(parse(uuid, req.params.facilityId));
    if (!r) throw new NotFoundError('Facility');
    return r;
  }),
);
oversightRouter.get('/filters', ...owner, wrap(() => filterOptions()));
oversightRouter.get('/actors', ...owner, wrap((req) => searchActors(parse(z.object({ q: z.string().trim().min(2).max(60) }), req.query).q)));
