import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { exportPatientRecord } from '../services/fhir.service';

// CC11 / PA09: FHIR R4 record export. Mounted at /api/v1/fhir:
//   GET /api/v1/fhir/patients/me/fhir                                  the patient's own record
//   GET /api/v1/fhir/clinical/patients/:patientId/fhir?purpose=...     a clinician who may read the record
// :patientId is the patient's user ID, as in the other clinical routes.
//
// Roles: patients on the first route; doctors and nurses on the second. Admins are refused (clinical
// export, not admin tooling). Guardians and caregivers are refused (they view the record in the
// app only): a DRAFT CHOICE pending a product/legal decision. fhir.service repeats these checks.
// Every export, allowed or refused after the role check, is written to the audit log (auditRead).

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const purposeSchema = z.string().trim().min(5, 'Give the purpose of the export (at least 5 characters)').max(200);

const sendBundle = (fn: (req: Request) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req)
    .then((bundle) => {
      const date = new Date().toISOString().slice(0, 10);
      res
        .status(200)
        .set('Content-Type', 'application/fhir+json; charset=utf-8')
        .set('Content-Disposition', `attachment; filename="isanomed-record-${date}.json"`)
        .set('Cache-Control', 'no-store')
        .send(JSON.stringify(bundle));
    })
    .catch(next);

/** Audit subject for PA07 ("who accessed my record"). */
const selfSubject: RequestHandler = (req, res, next) => {
  if (req.user) res.locals.auditSubjectUserId = req.user.userId;
  next();
};

/**
 * Validates :patientId and ?purpose before the audit event is written, and puts the purpose into
 * req.params so auditRead records it with the target ({ patientId, purpose }). auditRead has no
 * other hook for request details; a dedicated field would need a change to auditMiddleware.
 */
const clinicianRequest: RequestHandler = (req, res, next) => {
  try {
    const patientId = parse(uuid, req.params.patientId);
    const purpose = parse(purposeSchema, req.query.purpose);
    req.params.purpose = purpose;
    res.locals.auditSubjectUserId = patientId;
    next();
  } catch (error) {
    next(error);
  }
};

export const fhirRouter = Router();

fhirRouter.get('/patients/me/fhir', requireAuth, requireRole(['patient']), selfSubject, auditRead, sendBundle((req) =>
  exportPatientRecord(actor(req), req.user!.userId)));

fhirRouter.get('/clinical/patients/:patientId/fhir', requireAuth, requireRole(['doctor', 'nurse']), clinicianRequest, auditRead, sendBundle((req) =>
  exportPatientRecord(actor(req), req.params.patientId)));
