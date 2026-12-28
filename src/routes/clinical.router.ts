import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { requireFeature } from '../services/feature-flag.service';
import { CREDENTIAL_KINDS, SAFETY_EVENT_TYPES, TASK_KINDS, URGENCIES } from '../db/schemas';
import { assertCanReadMedicalRecord } from '../services/access.service';
import { addMeasurement, type MeasurementInput } from '../services/measurement.service';
import {
  listClinicians,
  listCredentialsForReview,
  listProfileChanges,
  myProfessionalProfile,
  registerDoctor,
  reviewCredential,
  reviewProfileChange,
  submitCredential,
  updateMyProfile,
  withdrawProfileChange,
  assertVerified,
  type CredentialInput,
  type Profession,
} from '../services/professional.service';
import {
  assignCase,
  casePatient,
  claimCase,
  closeCase,
  createCase,
  dashboard,
  escalateCase,
  getCase,
  listCases,
  releaseCase,
  setUrgency,
} from '../services/clinical-case.service';
import {
  amendAssessment,
  answerInfoRequest,
  cancelPrescription,
  createAssessment,
  createPrescription,
  createReferral,
  createTask,
  doctorSpecialties,
  finishReferral,
  finishTask,
  incomingReferrals,
  listAssessments,
  listMyTasks,
  listPrescriptions,
  listReferralsForPatient,
  medicineCatalog,
  outgoingReferrals,
  patientAssessments,
  patientInfoRequests,
  patientPrescriptions,
  patientReferrals,
  reassignTask,
  respondToReferral,
  signPrescription,
  updatePrescription,
  verifyPrescription,
  type AssessmentInput,
  type PrescriptionItemInput,
  type ReferralInput,
  type TaskInput,
} from '../services/clinical-orders.service';
import { closeThread, getThread, listThreads, myClinicians, reply, startThread } from '../services/messaging.service';
import { listSafetyEvents, reviewSafetyEvent } from '../services/safety-review.service';

// Section 8: clinical workspace.
// Clinicians: /api/v1/clinical/...          Admins: /api/v1/clinical/admin/...
// Patients:   /api/v1/patient/prescriptions, /referrals, /assessments, /info-requests, /messages

const router = Router();
export const patientClinicalRouter = Router();

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const text = (max: number) => z.string().trim().min(1).max(max);
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(status).json({ success: true, data }), next);
const me = (req: Request) => req.user!;
const id = (req: Request, name: string) => parse(uuid, req.params[name]);

const clinician = requireRole(['doctor', 'nurse']);
const clinicianOrAdmin = requireRole(['doctor', 'nurse', 'admin', 'super_admin']);
const patientOnly = requireRole(['patient']);
/** Section 10: pharmacists and laboratory staff (staff accounts) also hold licences. */
const licensed = requireRole(['doctor', 'nurse', 'staff']);

/** Audit reads and writes on a case with its patient as the subject (PA07). */
const caseSubject: RequestHandler = (req, res, next) => {
  const parsed = uuid.safeParse(req.params.caseId);
  if (!parsed.success) return next();
  casePatient(parsed.data)
    .then((p) => {
      res.locals.auditSubjectUserId = p;
      next();
    })
    .catch(next);
};
const patientSubject: RequestHandler = (req, res, next) => {
  if (typeof req.params.patientUserId === 'string') res.locals.auditSubjectUserId = req.params.patientUserId;
  next();
};

// ---- Professional registration and profile (CL01-CL03) -------------------------

const licenceSchema = z.object({
  issuer: text(200),
  number: text(100),
  issuedOn: date.optional(),
  validFrom: date.optional(),
  expiresOn: date.optional(),
  details: z.string().trim().max(1000).optional(),
});

router.get('/me', requireAuth, licensed, wrap((req) => myProfessionalProfile(me(req))));
router.post(
  '/registration',
  requireAuth,
  requireRole(['doctor']),
  auditActivity,
  wrap((req) => registerDoctor(me(req), parse(z.object({ specialty: text(100), licence: licenceSchema, facilityId: uuid.optional() }), req.body) as never), 201),
);
router.post(
  '/credentials',
  requireAuth,
  licensed,
  auditActivity,
  wrap((req) => submitCredential(me(req), parse(licenceSchema.extend({ kind: z.enum(CREDENTIAL_KINDS) }), req.body) as CredentialInput), 201),
);
router.patch(
  '/profile',
  requireAuth,
  clinician,
  auditActivity,
  wrap((req) =>
    updateMyProfile(
      me(req),
      parse(
        z.object({ phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(), specialty: text(100).optional(), facilityId: uuid.nullable().optional() }),
        req.body,
      ) as never,
    ),
  ),
);
router.delete('/profile/pending-change', requireAuth, clinician, auditActivity, wrap((req) => withdrawProfileChange(me(req).userId)));
router.get(
  '/clinicians',
  requireAuth,
  clinicianOrAdmin,
  wrap((req) => listClinicians(parse(z.object({ profession: z.enum(['doctor', 'nurse']).optional() }), req.query).profession as Profession | undefined)),
);
router.get('/specialties', requireAuth, clinicianOrAdmin, wrap(() => doctorSpecialties()));

// ---- Dashboard and cases (CL04-CL07, CL19) --------------------------------------

router.get('/dashboard', requireAuth, clinician, wrap((req) => dashboard(me(req))));
router.get(
  '/cases',
  requireAuth,
  clinicianOrAdmin,
  wrap((req) => {
    const q = parse(z.object({ scope: z.enum(['mine', 'unassigned', 'all']).default('mine'), includeClosed: z.enum(['true', 'false']).optional() }), req.query);
    return listCases(me(req), { scope: q.scope as 'mine' | 'unassigned' | 'all', includeClosed: q.includeClosed === 'true' });
  }),
);
router.post(
  '/cases',
  requireAuth,
  requireRole(['doctor']),
  auditActivity,
  wrap((req) => createCase(me(req), parse(z.object({ patientUserId: uuid, title: text(300), urgency: z.enum(URGENCIES).optional() }), req.body) as never), 201),
);
router.get('/cases/:caseId', requireAuth, clinicianOrAdmin, caseSubject, auditRead, wrap((req) => getCase(me(req), id(req, 'caseId'))));
router.post('/cases/:caseId/claim', requireAuth, requireRole(['doctor']), caseSubject, auditActivity, wrap((req) => claimCase(me(req), id(req, 'caseId'))));
router.post(
  '/cases/:caseId/assign',
  requireAuth,
  requireAdmin,
  caseSubject,
  auditActivity,
  wrap((req) => assignCase(me(req), id(req, 'caseId'), parse(z.object({ toUserId: uuid, reason: text(500), expectedAssignedTo: uuid.nullable() }), req.body) as never)),
);
router.post('/cases/:caseId/release', requireAuth, clinicianOrAdmin, caseSubject, auditActivity, wrap((req) => releaseCase(me(req), id(req, 'caseId'), parse(z.object({ reason: text(500) }), req.body) as never)));
router.post(
  '/cases/:caseId/escalate',
  requireAuth,
  clinicianOrAdmin,
  caseSubject,
  auditActivity,
  wrap((req) => escalateCase(me(req), id(req, 'caseId'), parse(z.object({ toUserId: uuid, reason: text(1000) }), req.body) as never)),
);
router.post(
  '/cases/:caseId/urgency',
  requireAuth,
  clinicianOrAdmin,
  caseSubject,
  auditActivity,
  wrap((req) => setUrgency(me(req), id(req, 'caseId'), parse(z.object({ urgency: z.enum(URGENCIES), reason: text(500) }), req.body) as never)),
);
router.post('/cases/:caseId/close', requireAuth, clinicianOrAdmin, caseSubject, auditActivity, wrap((req) => closeCase(me(req), id(req, 'caseId'), parse(z.object({ note: text(2000) }), req.body) as never)));

// ---- Patient records the clinician works on ---------------------------------------

const diagnosisSchema = z.object({ label: text(300), code: z.string().trim().max(20).nullable().optional(), certainty: z.enum(['provisional', 'confirmed']) });
const assessmentBody = z.object({ findings: text(10000), diagnoses: z.array(diagnosisSchema).max(20), plan: z.string().trim().max(10000).optional() });

router.get('/patients/:patientUserId/assessments', requireAuth, clinicianOrAdmin, patientSubject, auditRead, wrap((req) => listAssessments(me(req), id(req, 'patientUserId'))));
router.post(
  '/patients/:patientUserId/assessments',
  requireAuth,
  clinician,
  patientSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(assessmentBody.extend({ caseId: uuid.optional() }), req.body);
    return createAssessment(me(req), { ...body, patientUserId: id(req, 'patientUserId'), diagnoses: body.diagnoses.map((d) => ({ ...d, code: d.code ?? null })) } as AssessmentInput);
  }, 201),
);
router.post(
  '/assessments/:assessmentId/amend',
  requireAuth,
  clinician,
  auditActivity,
  wrap((req) => {
    const body = parse(assessmentBody.extend({ reason: text(1000) }), req.body);
    return amendAssessment(me(req), id(req, 'assessmentId'), { ...body, diagnoses: body.diagnoses.map((d) => ({ ...d, code: d.code ?? null })) } as never);
  }, 201),
);

const itemSchema = z.object({
  medicineCode: text(100),
  dose: text(100),
  frequency: text(100),
  durationDays: z.number().int().min(1).max(365),
  quantity: text(100),
  instructions: z.string().trim().max(500).optional(),
});
router.get('/medicines', requireAuth, requireRole(['doctor', 'nurse', 'staff', 'admin', 'super_admin']), wrap(async () => medicineCatalog()));
router.get('/patients/:patientUserId/prescriptions', requireAuth, clinicianOrAdmin, patientSubject, auditRead, wrap((req) => listPrescriptions(me(req), id(req, 'patientUserId'))));
router.post(
  '/patients/:patientUserId/prescriptions',
  requireAuth,
  clinician,
  patientSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ caseId: uuid.optional(), items: z.array(itemSchema).min(1).max(20), notes: z.string().trim().max(1000).optional() }), req.body);
    return createPrescription(me(req), { ...body, patientUserId: id(req, 'patientUserId') } as { patientUserId: string; caseId?: string; items: PrescriptionItemInput[]; notes?: string });
  }, 201),
);
router.put(
  '/prescriptions/:prescriptionId',
  requireAuth,
  clinician,
  auditActivity,
  wrap((req) => updatePrescription(me(req), id(req, 'prescriptionId'), parse(z.object({ items: z.array(itemSchema).min(1).max(20), notes: z.string().trim().max(1000).optional() }), req.body) as never)),
);
router.post('/prescriptions/:prescriptionId/sign', requireAuth, clinician, auditActivity, wrap((req) => signPrescription(me(req), id(req, 'prescriptionId'), parse(z.object({ password: z.string().min(1), safetyOverrideReason: z.string().trim().min(1).max(1000).optional() }), req.body) as never)));
router.post('/prescriptions/:prescriptionId/cancel', requireAuth, clinicianOrAdmin, auditActivity, wrap((req) => cancelPrescription(me(req), id(req, 'prescriptionId'), parse(z.object({ reason: text(500) }), req.body) as never)));
router.get(
  '/prescriptions/verify/:code',
  requireAuth,
  clinicianOrAdmin,
  auditRead,
  wrap((req) => verifyPrescription(parse(z.string().regex(/^[A-Za-z0-9]{10}$/, 'Codes are 10 letters and digits'), req.params.code))),
);

router.get('/patients/:patientUserId/referrals', requireAuth, clinicianOrAdmin, patientSubject, auditRead, wrap((req) => listReferralsForPatient(me(req), id(req, 'patientUserId'))));
router.post(
  '/patients/:patientUserId/referrals',
  requireAuth,
  clinician,
  patientSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(
      z.object({ caseId: uuid.optional(), toUserId: uuid.optional(), toFacilityId: uuid.optional(), toSpecialty: text(100).optional(), reason: text(5000), urgency: z.enum(URGENCIES).optional() }),
      req.body,
    );
    return createReferral(me(req), { ...body, patientUserId: id(req, 'patientUserId') } as ReferralInput);
  }, 201),
);
router.get('/referrals/incoming', requireAuth, clinician, wrap((req) => incomingReferrals(me(req))));
router.get('/referrals/outgoing', requireAuth, clinician, wrap((req) => outgoingReferrals(me(req))));
router.post(
  '/referrals/:referralId/respond',
  requireAuth,
  clinician,
  auditActivity,
  wrap((req) => respondToReferral(me(req), id(req, 'referralId'), parse(z.object({ decision: z.enum(['accepted', 'declined']), note: z.string().trim().max(1000).optional() }), req.body) as never)),
);
router.post(
  '/referrals/:referralId/finish',
  requireAuth,
  clinicianOrAdmin,
  auditActivity,
  wrap((req) => finishReferral(me(req), id(req, 'referralId'), parse(z.object({ outcome: z.enum(['completed', 'cancelled']), note: z.string().trim().max(1000).optional() }), req.body) as never)),
);

// ---- Tasks (CL15) and nursing work (CL18) --------------------------------------------

router.get('/tasks', requireAuth, clinician, wrap((req) => listMyTasks(me(req), parse(z.object({ status: z.enum(['open', 'all']).optional() }), req.query) as never)));
router.post(
  '/tasks',
  requireAuth,
  clinician,
  auditActivity,
  wrap((req) =>
    createTask(
      me(req),
      parse(
        z.object({
          patientUserId: uuid.optional(),
          caseId: uuid.optional(),
          kind: z.enum(TASK_KINDS),
          title: text(300),
          details: z.string().trim().max(2000).optional(),
          ownerUserId: uuid.optional(),
          dueAt: z.string().datetime({ offset: true }),
          patientQuestion: z.string().trim().max(1000).optional(),
        }),
        req.body,
      ) as TaskInput,
    ),
  201),
);
router.post(
  '/tasks/:taskId/finish',
  requireAuth,
  clinicianOrAdmin,
  auditActivity,
  wrap((req) => finishTask(me(req), id(req, 'taskId'), parse(z.object({ outcome: z.enum(['done', 'cancelled']), note: z.string().trim().max(1000).optional() }), req.body) as never)),
);
router.post('/tasks/:taskId/reassign', requireAuth, clinicianOrAdmin, auditActivity, wrap((req) => reassignTask(me(req), id(req, 'taskId'), parse(z.object({ ownerUserId: uuid }), req.body) as never)));

// Nurses and doctors on the care team record readings (source: clinician).
router.post(
  '/patients/:patientUserId/measurements',
  requireAuth,
  clinician,
  patientSubject,
  auditActivity,
  wrap(async (req) => {
    await assertVerified(me(req), ['doctor', 'nurse']);
    const patientUserId = id(req, 'patientUserId');
    await assertCanReadMedicalRecord(me(req), patientUserId);
    const body = parse(
      z.object({ type: text(50), value: z.number(), value2: z.number().optional(), unit: text(20), measuredAt: z.string().datetime({ offset: true }), notes: z.string().trim().max(500).optional() }),
      req.body,
    );
    return addMeasurement(patientUserId, body as MeasurementInput, { userId: me(req).userId, source: 'clinician' });
  }, 201),
);

// ---- Messages (CL16) ---------------------------------------------------------------

const messagesRouter = (r: Router, guard: RequestHandler) => {
  r.get('/messages', requireAuth, guard, wrap((req) => listThreads(me(req))));
  r.post(
    '/messages',
    requireAuth,
    guard,
    requireFeature('patient_messaging'),
    auditActivity,
    wrap((req) =>
      startThread(me(req), parse(z.object({ patientUserId: uuid.optional(), clinicianUserId: uuid.optional(), caseId: uuid.optional(), subject: text(200), body: text(4000) }), req.body) as never),
    201),
  );
  r.get('/messages/:threadId', requireAuth, guard, wrap((req) => getThread(me(req), id(req, 'threadId'))));
  r.post('/messages/:threadId', requireAuth, guard, requireFeature('patient_messaging'), auditActivity, wrap((req) => reply(me(req), id(req, 'threadId'), parse(z.object({ body: text(4000) }), req.body) as never), 201));
};
messagesRouter(router, clinician);
router.post('/messages/:threadId/close', requireAuth, clinician, auditActivity, wrap((req) => closeThread(me(req), id(req, 'threadId'))));

// ---- Admin reviews (CL02, CL03, CL20) ---------------------------------------------------

router.get('/admin/credentials', requireAuth, requireAdmin, wrap((req) => listCredentialsForReview(parse(z.object({ status: z.enum(['pending', 'all']).optional() }), req.query) as never)));
router.post(
  '/admin/credentials/:credentialId/review',
  requireAuth,
  requireAdmin,
  auditActivity,
  wrap((req) =>
    reviewCredential(me(req).userId, id(req, 'credentialId'), parse(z.object({ decision: z.enum(['verified', 'rejected', 'revoked']), notes: z.string().trim().max(1000).optional(), expiresOn: date.optional(), rmdcChecked: z.boolean().optional(), rmdcReference: z.string().trim().max(200).optional() }), req.body) as never),
  ),
);
router.get('/admin/profile-changes', requireAuth, requireAdmin, wrap(() => listProfileChanges()));
router.post(
  '/admin/profile-changes/:requestId/review',
  requireAuth,
  requireAdmin,
  auditActivity,
  wrap((req) => reviewProfileChange(me(req).userId, id(req, 'requestId'), parse(z.object({ decision: z.enum(['approved', 'rejected']), notes: z.string().trim().max(1000).optional() }), req.body) as never)),
);
// Platform admins see safety events in full (owner decision 29 Dec 2026): the list view and each patient shown are audited.
router.get('/admin/safety-events', requireAuth, requireAdmin, auditRead, wrap((req) => listSafetyEvents(parse(z.object({ reviewed: z.enum(['yes', 'no', 'all']).optional() }), req.query) as never, me(req))));
router.post(
  '/admin/safety-events/review',
  requireAuth,
  requireAdmin,
  auditActivity,
  wrap((req) =>
    reviewSafetyEvent(
      me(req).userId,
      parse(z.object({ eventType: z.enum(SAFETY_EVENT_TYPES), eventRef: uuid, outcome: z.enum(['no_issue', 'action_needed', 'incident_raised']), notes: z.string().trim().max(2000).optional() }), req.body) as never,
    ),
  201),
);

// ---- Patient side ---------------------------------------------------------------------------

patientClinicalRouter.get('/prescriptions', requireAuth, patientOnly, wrap((req) => patientPrescriptions(me(req).userId)));
patientClinicalRouter.get('/referrals', requireAuth, patientOnly, wrap((req) => patientReferrals(me(req).userId)));
patientClinicalRouter.get('/assessments', requireAuth, patientOnly, wrap((req) => patientAssessments(me(req).userId)));
patientClinicalRouter.get('/info-requests', requireAuth, patientOnly, wrap((req) => patientInfoRequests(me(req).userId)));
patientClinicalRouter.post(
  '/info-requests/:requestId/answer',
  requireAuth,
  patientOnly,
  auditActivity,
  wrap((req) => answerInfoRequest(me(req).userId, id(req, 'requestId'), parse(z.object({ answer: text(2000) }), req.body) as never)),
);
patientClinicalRouter.get('/clinicians', requireAuth, patientOnly, wrap((req) => myClinicians(me(req).userId)));
messagesRouter(patientClinicalRouter, patientOnly);


export default router;
