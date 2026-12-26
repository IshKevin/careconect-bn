import { assertPhotoFile } from '../services/isano-photo.service';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requirePatient, requireDoctor, requireMedicalAccess } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { CONSENT_PURPOSE_KEYS, ConsentPurpose, getConsentHistory, getConsentState, recordConsent } from '../services/consent.service';
import {
  addContact,
  describeInvitation,
  listContacts,
  listVerifiedContacts,
  removeContact,
  respondToInvitation,
  sendVerification,
  updateContact,
} from '../services/emergency-contact.service';
import { type MeasurementInput, addMeasurement, deleteMeasurement, listMeasurements, measurementTypesForClient, MEASUREMENT_TYPE_KEYS } from '../services/measurement.service';
import { addCheckin, listCheckins, TRENDS, WARNING_SIGNS } from '../services/symptom.service';
import { createCarePlan, listCarePlans, listCarePlanVersions, reviseCarePlan, setCarePlanStatus } from '../services/care-plan.service';
import { getAccessHistory, getTimeline, setRecordVerification } from '../services/patient-record.service';

// Section 5, patient application: consent, emergency contacts, access history, measurements,
// symptom check-ins, care plans and the health timeline. Mounted at /api/v1/patient next to
// patient.router.ts. Doctor routes check the care relationship (requireMedicalAccess) and are
// audited with the patient as subject, so the patient sees them in their access history.

const router = Router();
export const emergencyContactPublicRouter = Router();

const uuid = z.string().uuid();
const phone = z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX');
const text = (max: number) => z.string().trim().min(1).max(max);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const me = (req: Request) => req.user!.userId;
const handle = (fn: (req: Request) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(status).json({ success: true, data: await fn(req), requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};
const pageQuery = z.object({
  before: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const page = (req: Request) => {
  const q = parse(pageQuery, req.query);
  return { before: q.before ? new Date(q.before) : undefined, limit: q.limit };
};

const patientOnly = [requireAuth, requirePatient];
const doctorWithAccess = [requireAuth, requireDoctor, auditRead, requireMedicalAccess()];

// ---------- PA06: consent ----------
const consentSchema = z.object({ decision: z.enum(['granted', 'withdrawn']) }).strict();
router.get('/consents', ...patientOnly, handle((req) => getConsentState(me(req))));
router.get('/consents/history', ...patientOnly, handle((req) => getConsentHistory(me(req))));
router.put(
  '/consents/:purpose',
  ...patientOnly,
  auditActivity,
  handle((req) => {
    const purpose = parse(z.enum(CONSENT_PURPOSE_KEYS as [ConsentPurpose, ...ConsentPurpose[]]), req.params.purpose);
    const { decision } = parse(consentSchema, req.body) as { decision: 'granted' | 'withdrawn' };
    return recordConsent(req.user!, purpose, decision, { ipAddress: req.ip });
  }),
);

// ---------- PA05: emergency contacts ----------
const contactSchema = z
  .object({
    name: text(255),
    phone,
    email: z.string().trim().email().max(255).nullable().optional().or(z.literal('')),
    relationship: z.string().trim().max(100).nullable().optional(),
    isPrimary: z.boolean().optional(),
  })
  .strict();
router.get('/emergency-contacts', ...patientOnly, handle((req) => listContacts(me(req))));
router.post('/emergency-contacts', ...patientOnly, auditActivity, handle((req) => addContact(me(req), parse(contactSchema, req.body) as never), 201));
router.patch(
  '/emergency-contacts/:contactId',
  ...patientOnly,
  auditActivity,
  handle((req) => updateContact(me(req), id(req, 'contactId'), parse(contactSchema.partial(), req.body))),
);
router.delete('/emergency-contacts/:contactId', ...patientOnly, auditActivity, handle((req) => removeContact(me(req), id(req, 'contactId'))));
router.post(
  '/emergency-contacts/:contactId/send-verification',
  ...patientOnly,
  auditActivity,
  handle((req) => sendVerification(me(req), id(req, 'contactId'))),
);

// The contact person answers without an account; the token is the only credential.
const tokenSchema = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/, 'Invalid link') }).strict();
emergencyContactPublicRouter.post('/lookup', handle((req) => describeInvitation((parse(tokenSchema, req.body) as { token: string }).token)));
emergencyContactPublicRouter.post(
  '/respond',
  handle((req) => {
    const body = parse(tokenSchema.extend({ decision: z.enum(['confirm', 'decline']) }), req.body) as { token: string; decision: 'confirm' | 'decline' };
    return respondToInvitation(body.token, body.decision);
  }),
);

// ---------- PA07: access history ----------
router.get('/access-history', ...patientOnly, handle((req) => getAccessHistory(me(req), page(req))));

// ---------- PB04/PB05: measurements ----------
const measurementSchema = z
  .object({
    type: z.enum(MEASUREMENT_TYPE_KEYS as [string, ...string[]]),
    value: z.number(),
    value2: z.number().optional(),
    unit: z.string().min(1).max(20),
    measuredAt: z.string().datetime({ offset: true }),
    notes: z.string().trim().max(500).optional(),
    clientRecordId: uuid.optional(),
  })
  .strict();
// Isano: the patient app also says how a reading was captured. A photo reading names the photo it was
// read from (POST /patient/readings/photo); the patient has checked or corrected the numbers.
const patientMeasurementSchema = measurementSchema
  .extend({ source: z.enum(['manual', 'photo', 'phone_sensor']).optional(), fileId: uuid.optional() })
  .strict()
  .refine((b) => (b.source === 'photo') === Boolean(b.fileId), { message: 'A photo reading needs the fileId of its photo (and only a photo reading has one)', path: ['fileId'] });
const measurementQuery = (req: Request) => ({
  ...page(req),
  type: parse(z.enum(MEASUREMENT_TYPE_KEYS as [string, ...string[]]).optional(), req.query.type),
});
router.get('/measurement-types', requireAuth, handle(async () => measurementTypesForClient()));
router.get('/measurements', ...patientOnly, handle((req) => listMeasurements(me(req), measurementQuery(req))));
router.post(
  '/measurements',
  ...patientOnly,
  handle(async (req) => {
    const { source, fileId, ...body } = parse(patientMeasurementSchema, req.body) as z.infer<typeof patientMeasurementSchema>;
    if (fileId) await assertPhotoFile(me(req), fileId);
    return addMeasurement(me(req), { ...(body as unknown as MeasurementInput), captureMethod: source ?? 'manual', ...(fileId ? { sourceFileId: fileId } : {}) }, { userId: me(req), source: 'patient' });
  }, 201),
);
router.delete('/measurements/:measurementId', ...patientOnly, handle((req) => deleteMeasurement(me(req), id(req, 'measurementId'))));

// ---------- PB03: symptom check-ins ----------
const checkinSchema = z
  .object({
    symptoms: z.array(text(100)).min(1).max(10),
    severity: z.number().int().min(0).max(10),
    startedOn: isoDate.optional(),
    trend: z.enum(TRENDS),
    warningSigns: z.array(z.string()).max(Object.keys(WARNING_SIGNS).length).optional(),
    notes: z.string().trim().max(1000).optional(),
    clientRecordId: uuid.optional(),
  })
  .strict();
router.get('/symptoms/warning-signs', requireAuth, handle(async () => Object.entries(WARNING_SIGNS).map(([key, label]) => ({ key, label }))));
router.get('/symptoms', ...patientOnly, handle((req) => listCheckins(me(req), page(req))));
router.post('/symptoms', ...patientOnly, handle((req) => addCheckin(me(req), parse(checkinSchema, req.body) as never), 201));

// ---------- PB08: care plans (read) ----------
router.get('/care-plans', ...patientOnly, handle((req) => listCarePlans(me(req))));
router.get('/care-plans/:planId/versions', ...patientOnly, handle((req) => listCarePlanVersions(me(req), id(req, 'planId'))));

// ---------- PB02: timeline ----------
router.get('/timeline', ...patientOnly, handle((req) => getTimeline(me(req), { ...page(req), audience: 'patient' })));

// ---------- Doctor side ----------
const patientParam = (req: Request) => id(req, 'userId');
const verifySchema = z.object({ verified: z.boolean() }).strict();
router.post(
  '/doctor/:userId/records/:kind/:recordId/verify',
  ...doctorWithAccess,
  handle((req) => {
    const kind = parse(z.enum(['allergy', 'medication', 'history']), req.params.kind);
    const { verified } = parse(verifySchema, req.body) as { verified: boolean };
    return setRecordVerification(me(req), patientParam(req), kind, id(req, 'recordId'), verified);
  }),
);
router.get('/doctor/:userId/emergency-contacts', ...doctorWithAccess, handle((req) => listVerifiedContacts(patientParam(req))));
router.get('/doctor/:userId/measurements', ...doctorWithAccess, handle((req) => listMeasurements(patientParam(req), measurementQuery(req))));
router.post(
  '/doctor/:userId/measurements',
  ...doctorWithAccess,
  handle((req) => addMeasurement(patientParam(req), parse(measurementSchema, req.body) as never, { userId: me(req), source: 'clinician' }), 201),
);
router.get('/doctor/:userId/symptoms', ...doctorWithAccess, handle((req) => listCheckins(patientParam(req), page(req))));
router.get('/doctor/:userId/timeline', ...doctorWithAccess, handle((req) => getTimeline(patientParam(req), page(req))));

const planContent = z.object({
  goals: z.array(text(300)).max(20),
  instructions: text(5000),
  reviewDate: isoDate.nullable().optional(),
});
router.get('/doctor/:userId/care-plans', ...doctorWithAccess, handle((req) => listCarePlans(patientParam(req))));
router.get(
  '/doctor/:userId/care-plans/:planId/versions',
  ...doctorWithAccess,
  handle((req) => listCarePlanVersions(patientParam(req), id(req, 'planId'))),
);
router.post(
  '/doctor/:userId/care-plans',
  ...doctorWithAccess,
  handle((req) => createCarePlan(me(req), patientParam(req), parse(planContent.extend({ title: text(200) }).strict(), req.body) as never), 201),
);
router.post(
  '/doctor/:userId/care-plans/:planId/revise',
  ...doctorWithAccess,
  handle((req) =>
    reviseCarePlan(
      me(req),
      patientParam(req),
      id(req, 'planId'),
      parse(planContent.extend({ title: text(200).optional(), changeNote: text(500) }).strict(), req.body) as never,
    ),
  ),
);
router.post(
  '/doctor/:userId/care-plans/:planId/status',
  ...doctorWithAccess,
  handle((req) => {
    const { status } = parse(z.object({ status: z.enum(['completed', 'cancelled']) }).strict(), req.body) as { status: 'completed' | 'cancelled' };
    return setCarePlanStatus(me(req), patientParam(req), id(req, 'planId'), status);
  }),
);

export default router;
