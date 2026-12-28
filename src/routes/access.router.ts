import { Router, Request, Response, NextFunction } from 'express';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { requireAuth, requireAdmin, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ID_TYPES, type IdType } from '../db/schemas/patients';
import { ValidationError } from '../utils/errors';
import { ACTIONS, MATRIX, RELATIONS, assertCan, permissionsFor } from '../services/permission.service';
import { CONSENT_PURPOSE_KEYS, getConsentState, recordConsent, type ConsentPurpose } from '../services/consent.service';
import {
  addCaregiver,
  caregiverSchema,
  dependentSchema,
  endGuardianship,
  getPatientIdentity,
  listGuardiansOf,
  listPeopleICareFor,
  registerDependent,
  setIdentityDocument,
  GUARDIAN_CONSENT_VERSION,
  type CaregiverInput,
  type DependentInput,
} from '../services/patient-identity.service';

// Physician demo changes, agent "access" (migration 0034).
//   /api/v1/access/...    the permission engine for every app: what may I do for this patient, the
//                          identification I may see, the matrix itself, and the access log (admins)
//   /api/v1/patient/...   identification, guardians of children under 16 and caregivers (PD10)

export const accessRouter = Router();
export const patientAccessRouter = Router();

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(status).json({ success: true, data, requestId: req.requestId }), next);
const me = (req: Request) => req.user!;
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
/** Audit the request with the patient named in the route as its subject (PA07 / ACC-3). */
const subject = (param: string) => (req: Request, res: Response, next: NextFunction) => {
  if (typeof req.params[param] === 'string') res.locals.auditSubjectUserId = req.params[param];
  next();
};
const patientOnly = [requireAuth, requireRole(['patient'])];
const documentSchema = z.object({ idType: z.enum(ID_TYPES), idNumber: z.string().trim().min(4).max(40) }).strict();

// ------------------------------------------------------------------ the engine, for the apps
accessRouter.get('/matrix', requireAuth, wrap(async () => ({ actions: ACTIONS, relations: RELATIONS, matrix: MATRIX })));
accessRouter.get('/patients/:patientUserId/permissions', requireAuth, wrap((req) => permissionsFor(me(req), id(req, 'patientUserId'))));
accessRouter.get(
  '/patients/:patientUserId/identity',
  requireAuth,
  subject('patientUserId'),
  auditRead,
  wrap((req) => getPatientIdentity(me(req), id(req, 'patientUserId'))),
);

// ACC-3: who viewed or changed a patient's file, and when (platform admins; patients see their own
// through GET /patient/access-history).
accessRouter.get('/admin/access-log', requireAuth, requireAdmin, wrap(async (req) => {
  const q = parse(
    z.object({ patientUserId: uuid.optional(), userId: uuid.optional(), outcome: z.enum(['success', 'denied']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }),
    req.query,
  );
  const where = [
    q.patientUserId ? sql`patient_user_id = ${q.patientUserId}` : undefined,
    q.userId ? sql`user_id = ${q.userId}` : undefined,
    q.outcome === 'denied' ? sql`(outcome = 'denied' OR action = 'access.denied')` : q.outcome === 'success' ? sql`outcome = 'success'` : undefined,
  ].filter(Boolean) as ReturnType<typeof sql>[];
  const rows = (await db.execute(sql`
    SELECT log_id AS "logId", user_id AS "userId", patient_user_id AS "patientUserId", action, outcome, "timestamp"
    FROM access_log ${where.length ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
    ORDER BY "timestamp" DESC LIMIT ${q.limit}`)) as unknown as unknown[];
  return rows;
}));

// ------------------------------------------------------------------ identification (REG-1)
patientAccessRouter.get('/identity', ...patientOnly, wrap((req) => getPatientIdentity(me(req), me(req).userId)));
patientAccessRouter.put(
  '/identity/document',
  ...patientOnly,
  auditActivity,
  wrap((req) => {
    const body = parse(documentSchema, req.body) as { idType: IdType; idNumber: string };
    return setIdentityDocument(me(req), me(req).userId, body);
  }),
);

// ------------------------------------------------------------------ guardians and caregivers (PD10)
patientAccessRouter.get('/guardians', ...patientOnly, wrap((req) =>
  listGuardiansOf(me(req).userId, parse(z.object({ includeEnded: z.enum(['true', 'false']).optional() }), req.query).includeEnded === 'true')));
patientAccessRouter.get('/guardian-consent', ...patientOnly, wrap(async () => ({
  version: GUARDIAN_CONSENT_VERSION,
  // DRAFT wording, to be reviewed with the data protection officer before real use.
  text: 'I am the parent or legal guardian of this child (or the person named me as their caregiver). I will use IsanoMed only in their interest. I understand that what I see and do is recorded, and that the access can be ended.',
  draft: true,
})));
patientAccessRouter.get('/dependents', ...patientOnly, wrap((req) => listPeopleICareFor(me(req).userId)));
patientAccessRouter.post('/dependents', ...patientOnly, auditActivity, wrap((req) =>
  registerDependent(me(req), parse(dependentSchema, req.body) as DependentInput, { ipAddress: req.ip }), 201));
patientAccessRouter.get('/dependents/:patientUserId/identity', ...patientOnly, subject('patientUserId'), auditRead, wrap((req) =>
  getPatientIdentity(me(req), id(req, 'patientUserId'))));
patientAccessRouter.put('/dependents/:patientUserId/identity/document', ...patientOnly, subject('patientUserId'), auditActivity, wrap((req) =>
  setIdentityDocument(me(req), id(req, 'patientUserId'), parse(documentSchema, req.body) as { idType: IdType; idNumber: string })));
patientAccessRouter.get('/dependents/:patientUserId/consents', ...patientOnly, subject('patientUserId'), wrap(async (req) => {
  await assertCan(me(req), 'identity.edit', id(req, 'patientUserId'));
  return getConsentState(id(req, 'patientUserId'));
}));
patientAccessRouter.put('/dependents/:patientUserId/consents/:purpose', ...patientOnly, subject('patientUserId'), auditActivity, wrap((req) => {
  const purpose = parse(z.enum(CONSENT_PURPOSE_KEYS as [ConsentPurpose, ...ConsentPurpose[]]), req.params.purpose);
  const { decision } = parse(z.object({ decision: z.enum(['granted', 'withdrawn']) }).strict(), req.body) as { decision: 'granted' | 'withdrawn' };
  return recordConsent(me(req), purpose, decision, { ipAddress: req.ip, patientUserId: id(req, 'patientUserId') });
}));
patientAccessRouter.post('/caregivers', ...patientOnly, auditActivity, wrap((req) => addCaregiver(me(req), parse(caregiverSchema, req.body) as CaregiverInput), 201));
patientAccessRouter.post('/guardianships/:guardianshipId/end', ...patientOnly, auditActivity, wrap((req) =>
  endGuardianship(me(req), id(req, 'guardianshipId'), parse(z.object({ reason: z.string().trim().max(300).optional() }).strict(), req.body).reason)));
