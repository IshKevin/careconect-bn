import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { DOSE_STATUSES, SIDE_EFFECT_OUTCOMES, SIDE_EFFECT_SEVERITIES } from '../db/schemas';
import {
  adherenceSummary,
  assignedRefills,
  declineRefill,
  draftRefillPrescription,
  listDoses,
  logDose,
  medicineSchedule,
  myRefills,
  mySideEffectReports,
  patientRefills,
  patientSideEffectReports,
  prescriptionSafetyCheck,
  recordSideEffectOutcome,
  reportSideEffect,
  requestRefill,
  withdrawRefill,
} from '../services/medicines.service';
import { db } from '../config/database';
import { sideEffectReports, refillRequests } from '../db/schemas';
import { eq } from 'drizzle-orm';

// PD02-PD05 and EM16. See isanomed-contracts/schemas/medication/README.md.
// Patients:   /api/v1/patient/medicines/...
// Clinicians: /api/v1/clinical/patients/:patientUserId/medication-adherence, /side-effects, /refills,
//             /api/v1/clinical/side-effects/..., /refills/..., /prescriptions/:id/safety-check

export const patientMedicinesRouter = Router();
export const clinicalMedicinesRouter = Router();

const uuid = z.string().uuid();
const text = (max: number) => z.string().trim().min(1).max(max);
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => {
    if (res.headersSent) return;
    res.status(res.locals.statusOverride ?? status).json({ success: true, data });
  }, next);
const me = (req: Request) => req.user!;
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const days = (req: Request) => parse(z.object({ days: z.coerce.number().int().min(1).max(365).optional() }), req.query).days ?? 30;

const patientOnly = requireRole(['patient']);
const clinicianOrAdmin = requireRole(['doctor', 'nurse', 'admin', 'super_admin']);
const doctor = requireRole(['doctor']);
const clinician = requireRole(['doctor', 'nurse']);

/** Audit reads and writes with the patient as the subject (PA07). */
const patientSubject: RequestHandler = (req, res, next) => {
  if (typeof req.params.patientUserId === 'string') res.locals.auditSubjectUserId = req.params.patientUserId;
  next();
};
const subjectOf = (table: 'report' | 'refill'): RequestHandler => (req, res, next) => {
  const parsed = uuid.safeParse(table === 'report' ? req.params.reportId : req.params.refillId);
  if (!parsed.success) return next();
  const q =
    table === 'report'
      ? db.select({ p: sideEffectReports.patientUserId }).from(sideEffectReports).where(eq(sideEffectReports.reportId, parsed.data)).limit(1)
      : db.select({ p: refillRequests.patientUserId }).from(refillRequests).where(eq(refillRequests.refillId, parsed.data)).limit(1);
  q.then((rows) => {
    if (rows[0]) res.locals.auditSubjectUserId = rows[0].p;
    next();
  }).catch(next);
};

// ---- Patient ------------------------------------------------------------------------------

const medicineKey = z.string().regex(/^(rx:[0-9a-f-]{36}:[0-9]{1,2}|own:[0-9a-f-]{36}|history:[0-9a-f-]{36})$/, 'Unknown medicine');

patientMedicinesRouter.get('/medicines/schedule', requireAuth, patientOnly, wrap((req) => medicineSchedule(me(req).userId)));
patientMedicinesRouter.get('/medicines/doses', requireAuth, patientOnly, wrap((req) => listDoses(me(req).userId, days(req))));
patientMedicinesRouter.post(
  '/medicines/doses',
  requireAuth,
  patientOnly,
  auditActivity,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        clientRecordId: uuid,
        medicineKey,
        status: z.enum(DOSE_STATUSES),
        scheduledFor: z.string().datetime({ offset: true }).optional(),
        takenAt: z.string().datetime({ offset: true }).optional(),
        note: z.string().trim().max(500).optional(),
      }),
      req.body,
    );
    const { dose, created } = await logDose(me(req).userId, body as never);
    res.locals.statusOverride = created ? 201 : 200;
    return dose;
  }),
);
patientMedicinesRouter.get('/medicines/side-effects', requireAuth, patientOnly, wrap((req) => mySideEffectReports(me(req).userId)));
patientMedicinesRouter.post(
  '/medicines/side-effects',
  requireAuth,
  patientOnly,
  auditActivity,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        clientRecordId: uuid.optional(),
        medicineKey,
        description: text(2000),
        severity: z.enum(SIDE_EFFECT_SEVERITIES),
        startedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
        stillHappening: z.boolean().optional(),
        stoppedTaking: z.boolean().optional(),
        warningSigns: z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(10).optional(),
      }),
      req.body,
    );
    const { created, ...result } = await reportSideEffect(me(req).userId, body as never);
    res.locals.statusOverride = created ? 201 : 200;
    return result;
  }),
);
patientMedicinesRouter.get('/medicines/refills', requireAuth, patientOnly, wrap((req) => myRefills(me(req).userId)));
patientMedicinesRouter.post(
  '/medicines/refills',
  requireAuth,
  patientOnly,
  auditActivity,
  wrap((req) => requestRefill(me(req).userId, parse(z.object({ prescriptionId: uuid, note: z.string().trim().min(1).max(1000).optional() }), req.body) as never), 201),
);
patientMedicinesRouter.post('/medicines/refills/:refillId/withdraw', requireAuth, patientOnly, auditActivity, wrap((req) => withdrawRefill(me(req).userId, id(req, 'refillId'))));

// ---- Clinicians ---------------------------------------------------------------------------

clinicalMedicinesRouter.get(
  '/patients/:patientUserId/medication-adherence',
  requireAuth,
  clinicianOrAdmin,
  patientSubject,
  auditRead,
  wrap((req) => adherenceSummary(me(req), id(req, 'patientUserId'), days(req))),
);
clinicalMedicinesRouter.get(
  '/patients/:patientUserId/side-effects',
  requireAuth,
  clinicianOrAdmin,
  patientSubject,
  auditRead,
  wrap((req) => patientSideEffectReports(me(req), id(req, 'patientUserId'))),
);
clinicalMedicinesRouter.post(
  '/side-effects/:reportId/outcome',
  requireAuth,
  doctor,
  subjectOf('report'),
  auditActivity,
  wrap((req) =>
    recordSideEffectOutcome(
      me(req),
      id(req, 'reportId'),
      parse(z.object({ outcome: z.enum(SIDE_EFFECT_OUTCOMES), note: text(2000), patientMessage: z.string().trim().min(1).max(1000).optional() }), req.body) as never,
    ),
  ),
);
clinicalMedicinesRouter.get('/patients/:patientUserId/refills', requireAuth, clinicianOrAdmin, patientSubject, auditRead, wrap((req) => patientRefills(me(req), id(req, 'patientUserId'))));
clinicalMedicinesRouter.get('/refills', requireAuth, doctor, wrap((req) => assignedRefills(me(req), parse(z.object({ status: z.enum(['open', 'all']).optional() }), req.query))));
clinicalMedicinesRouter.post('/refills/:refillId/draft', requireAuth, doctor, subjectOf('refill'), auditActivity, wrap((req) => draftRefillPrescription(me(req), id(req, 'refillId'))));
clinicalMedicinesRouter.post(
  '/refills/:refillId/decline',
  requireAuth,
  doctor,
  subjectOf('refill'),
  auditActivity,
  wrap((req) => declineRefill(me(req), id(req, 'refillId'), parse(z.object({ reason: text(1000) }), req.body) as never)),
);
clinicalMedicinesRouter.get(
  '/prescriptions/:prescriptionId/safety-check',
  requireAuth,
  clinician,
  auditRead,
  wrap(async (req, res) => {
    const { patientUserId, check } = await prescriptionSafetyCheck(me(req), id(req, 'prescriptionId'));
    res.locals.auditSubjectUserId = patientUserId;
    return check;
  }),
);
