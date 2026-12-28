import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { singleUpload } from '../middleware/upload';
import { ValidationError } from '../utils/errors';
import { sendFile } from '../services/file.service';
import { recordAuditEvent, finishAuditEvent } from '../services/audit.service';
import { CONSULTATION_LINK_KINDS, HISTORY_TYPES, INVESTIGATION_TYPES, URGENCIES } from '../db/schemas';
import { CONSULTATION_STEPS, EXAM_SYSTEMS } from '../services/emr/emr-form';
import {
  addAddition,
  addHistoryItem,
  addInvestigation,
  addPrescription,
  addReferral,
  attachInvestigationFile,
  changeHistoryItem,
  confirmAllHistory,
  consultationForAppointment,
  consultationPatient,
  getConsultation,
  getPatientFile,
  importEarlierRecord,
  linkOrder,
  listMyPatients,
  openConsultationFile,
  removeInvestigation,
  saveDraft,
  saveVitals,
  setAwaitingResults,
  signConsultation,
  startConsultation,
  unlinkOrder,
  updateInvestigation,
  type DraftPatch,
} from '../services/emr/emr.service';

// EMR-1..7 (physician demo, 28 December 2026): the patient file and the consultation form.
// Mounted at /api/v1/emr. Who may do what is decided by the permission engine (services/emr/emr-access.ts);
// every read of a file or consultation is audited with the patient as the subject (ACC-3).
//
//   GET    /emr/form                                       the 10 steps and exam body systems
//   GET    /emr/patients                                   doctor/nurse patient list (EMR-1)
//   GET    /emr/patients/:patientUserId/file               one patient file (EMR-2)
//   GET    /emr/me/file                                    the patient's own file, view only (ACC-6)
//   POST   /emr/consultations                              start (or open) the consultation of an appointment (EMR-3)
//   GET    /emr/appointments/:appointmentId/consultation   the consultation of an appointment, if any
//   GET    /emr/consultations/:consultationId              the form / the signed record
//   PATCH  /emr/consultations/:consultationId              autosave sections (EMR-6)
//   PUT    /emr/consultations/:consultationId/vitals       step 2 (doctor or nurse)
//   POST   /emr/consultations/:consultationId/awaiting-results
//   POST   /emr/consultations/:consultationId/history      step 4: add
//   PATCH  /emr/consultations/:consultationId/history/:itemId   confirm / update / resolve / correct
//   POST   /emr/consultations/:consultationId/history/confirm-all
//   POST   /emr/consultations/:consultationId/history/import    bring in an earlier record
//   POST   /emr/consultations/:consultationId/investigations    steps 6-7
//   PATCH  /emr/consultations/:consultationId/investigations/:investigationId
//   DELETE /emr/consultations/:consultationId/investigations/:investigationId
//   POST   /emr/consultations/:consultationId/investigations/:investigationId/file  (multipart "file")
//   POST   /emr/consultations/:consultationId/prescriptions      step 9 (drafts; sign at /clinical/prescriptions/:id/sign)
//   POST   /emr/consultations/:consultationId/referrals
//   POST   /emr/consultations/:consultationId/links              link an existing prescription/referral/lab order
//   DELETE /emr/consultations/:consultationId/links/:kind/:refId
//   POST   /emr/consultations/:consultationId/sign               step 10 (EMR-7)
//   POST   /emr/consultations/:consultationId/additions          dated addition after signing (JSON or multipart)
//   GET    /emr/consultations/:consultationId/files/:fileId      download an attachment

export const emrRouter = Router();
const r = emrRouter;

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
const me = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
/** The project compiles without strictNullChecks, so parsed bodies are handed to services as-is. */
const input = <S extends z.ZodTypeAny>(schema: S, value: unknown) => parse(schema, value) as never;
const yes = z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1');
const viewQuery = z.object({ includeSexualHistory: yes, limit: z.coerce.number().int().min(1).max(200).optional() });

const anyone = requireRole(['patient', 'doctor', 'nurse', 'staff', 'admin', 'super_admin']);
const clinician = requireRole(['doctor', 'nurse']);
const doctor = requireRole(['doctor']);

/** Audit with the consultation's patient as the subject (PA07/ACC-3). */
const consultationSubject: RequestHandler = (req, res, next) => {
  const parsed = uuid.safeParse(req.params.consultationId);
  if (!parsed.success) return next();
  consultationPatient(parsed.data)
    .then((p) => {
      if (p) res.locals.auditSubjectUserId = p;
      next();
    })
    .catch(next);
};
const patientSubject: RequestHandler = (req, res, next) => {
  if (typeof req.params.patientUserId === 'string') res.locals.auditSubjectUserId = req.params.patientUserId;
  next();
};
const selfSubject: RequestHandler = (req, res, next) => {
  res.locals.auditSubjectUserId = req.user?.userId;
  next();
};

/** Sexual history is especially private: opening it is its own audit event. */
const auditSexualHistory = async (req: Request, subject: string | undefined) => {
  const logId = await recordAuditEvent({
    userId: req.user?.userId,
    action: 'emr.sexual_history.view',
    ipAddress: req.ip,
    details: { actorRole: req.user?.userType, subjectUserId: subject, target: req.params, requestId: req.requestId },
  });
  await finishAuditEvent(logId, 200);
};

// ---- reference --------------------------------------------------------------------------------

r.get('/form', requireAuth, clinician, wrap(async () => ({ steps: CONSULTATION_STEPS, examSystems: EXAM_SYSTEMS, historyTypes: HISTORY_TYPES, investigationTypes: INVESTIGATION_TYPES })));

// ---- patients and files -----------------------------------------------------------------------

r.get('/patients', requireAuth, clinician, wrap((req) => listMyPatients(me(req), input(z.object({ q: z.string().trim().max(100).optional() }), req.query))));

r.get(
  '/patients/:patientUserId/file',
  requireAuth,
  anyone,
  patientSubject,
  auditRead,
  wrap(async (req) => {
    const q = parse(viewQuery, req.query);
    const file = await getPatientFile(me(req), id(req, 'patientUserId'), q);
    if (q.includeSexualHistory) await auditSexualHistory(req, req.params.patientUserId);
    return file;
  }),
);

r.get(
  '/me/file',
  requireAuth,
  requireRole(['patient']),
  selfSubject,
  auditRead,
  wrap(async (req) => {
    const q = parse(viewQuery, req.query);
    return getPatientFile(me(req), req.user!.userId, q);
  }),
);

// ---- consultations ----------------------------------------------------------------------------

r.post(
  '/consultations',
  requireAuth,
  doctor,
  auditActivity,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = parse(z.object({ appointmentId: uuid }).strict(), req.body);
      const started = await startConsultation(me(req), body.appointmentId);
      const consultation = await getConsultation(me(req), started.consultationId);
      res.locals.auditSubjectUserId = consultation.patientUserId;
      res.status(started.created ? 201 : 200).json({ success: true, data: { created: started.created, consultation } });
    } catch (error) {
      next(error);
    }
  },
);

r.get('/appointments/:appointmentId/consultation', requireAuth, anyone, auditRead, wrap((req) => consultationForAppointment(me(req), id(req, 'appointmentId'))));

r.get(
  '/consultations/:consultationId',
  requireAuth,
  anyone,
  consultationSubject,
  auditRead,
  wrap(async (req, res) => {
    const q = parse(viewQuery, req.query);
    const c = await getConsultation(me(req), id(req, 'consultationId'), q);
    if (q.includeSexualHistory) await auditSexualHistory(req, res.locals.auditSubjectUserId);
    return c;
  }),
);

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const vitalsSchema = z
  .object({
    temperatureC: z.number().min(25).max(45).nullable().optional(),
    systolicMmhg: z.number().int().min(40).max(300).nullable().optional(),
    diastolicMmhg: z.number().int().min(20).max(200).nullable().optional(),
    pulsePerMin: z.number().int().min(10).max(300).nullable().optional(),
    respiratoryRatePerMin: z.number().int().min(2).max(120).nullable().optional(),
    oxygenSaturationPct: z.number().int().min(30).max(100).nullable().optional(),
    weightKg: z.number().min(0.3).max(400).nullable().optional(),
    heightCm: z.number().min(20).max(260).nullable().optional(),
    notTakenReason: optionalText(300),
  })
  .strict();
const draftSchema = z
  .object({
    version: z.number().int().min(1).optional(),
    currentStep: z.number().int().min(1).max(10).optional(),
    chiefComplaints: z.array(z.object({ complaint: text(300), duration: optionalText(100) }).strict()).max(20).optional(),
    vitals: vitalsSchema.optional(),
    examFindings: z.array(z.object({ system: z.enum(EXAM_SYSTEMS), finding: text(2000) }).strict()).max(30).optional(),
    examNotDoneReason: optionalText(300),
    allergyStatus: z.enum(['none_known', 'recorded']).nullable().optional(),
    probableDiagnoses: z.array(text(500)).max(20).optional(),
    finalDiagnoses: z.array(text(500)).max(20).optional(),
    plan: z.object({ treatment: optionalText(5000), advice: optionalText(5000), followUpDate: date.nullable().optional() }).strict().optional(),
  })
  .strict();

r.patch(
  '/consultations/:consultationId',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => saveDraft(me(req), id(req, 'consultationId'), input(draftSchema, req.body) as DraftPatch)),
);
r.put(
  '/consultations/:consultationId/vitals',
  requireAuth,
  clinician,
  consultationSubject,
  auditActivity,
  wrap((req) => saveVitals(me(req), id(req, 'consultationId'), input(vitalsSchema, req.body))),
);
r.post(
  '/consultations/:consultationId/awaiting-results',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => setAwaitingResults(me(req), id(req, 'consultationId'), parse(z.object({ awaiting: z.boolean() }).strict(), req.body).awaiting === true)),
);

// ---- history (step 4) -------------------------------------------------------------------------

r.post(
  '/consultations/:consultationId/history',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => addHistoryItem(me(req), id(req, 'consultationId'), input(z.object({ type: z.enum(HISTORY_TYPES), detail: text(1000) }).strict(), req.body)), 201),
);
r.post(
  '/consultations/:consultationId/history/confirm-all',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => confirmAllHistory(me(req), id(req, 'consultationId'), input(z.object({ includeSexualHistory: z.boolean().optional() }).strict(), req.body))),
);
r.post(
  '/consultations/:consultationId/history/import',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap(
    (req) =>
      importEarlierRecord(
        me(req),
        id(req, 'consultationId'),
        input(z.object({ source: z.enum(['patient_allergies', 'patient_medical_history', 'patient_medications']), recordId: uuid, detail: text(1000).optional() }).strict(), req.body),
      ),
    201,
  ),
);
r.patch(
  '/consultations/:consultationId/history/:itemId',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) =>
    changeHistoryItem(
      me(req),
      id(req, 'consultationId'),
      id(req, 'itemId'),
      input(z.object({ action: z.enum(['confirm', 'update', 'resolve', 'entered_in_error', 'reactivate']), detail: text(1000).optional() }).strict(), req.body),
    ),
  ),
);

// ---- investigations (steps 6 and 7) -----------------------------------------------------------

r.post(
  '/consultations/:consultationId/investigations',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap(
    (req) =>
      addInvestigation(
        me(req),
        id(req, 'consultationId'),
        input(
          z
            .object({ type: z.enum(INVESTIGATION_TYPES), name: text(200), requestedOn: date.optional(), result: optionalText(10000), resultOn: date.nullable().optional(), labOrderId: uuid.optional() })
            .strict(),
          req.body,
        ),
      ),
    201,
  ),
);
r.patch(
  '/consultations/:consultationId/investigations/:investigationId',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) =>
    updateInvestigation(
      me(req),
      id(req, 'consultationId'),
      id(req, 'investigationId'),
      input(z.object({ name: text(200).optional(), requestedOn: date.optional(), result: optionalText(10000), resultOn: date.nullable().optional() }).strict(), req.body),
    ),
  ),
);
r.delete(
  '/consultations/:consultationId/investigations/:investigationId',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => removeInvestigation(me(req), id(req, 'consultationId'), id(req, 'investigationId'))),
);
r.post(
  '/consultations/:consultationId/investigations/:investigationId/file',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  singleUpload,
  wrap((req) => attachInvestigationFile(me(req), id(req, 'consultationId'), id(req, 'investigationId'), req.file), 201),
);

// ---- plan (step 9) ----------------------------------------------------------------------------

const itemSchema = z.object({
  medicineCode: text(100),
  dose: text(100),
  frequency: text(100),
  durationDays: z.number().int().min(1).max(365),
  quantity: text(100),
  instructions: z.string().trim().max(500).optional(),
});
r.post(
  '/consultations/:consultationId/prescriptions',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => addPrescription(me(req), id(req, 'consultationId'), input(z.object({ items: z.array(itemSchema).min(1).max(20), notes: z.string().trim().max(1000).optional() }).strict(), req.body) as never), 201),
);
r.post(
  '/consultations/:consultationId/referrals',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap(
    (req) =>
      addReferral(
        me(req),
        id(req, 'consultationId'),
        input(z.object({ toUserId: uuid.optional(), toFacilityId: uuid.optional(), toSpecialty: text(100).optional(), reason: text(5000), urgency: z.enum(URGENCIES).optional() }).strict(), req.body),
      ),
    201,
  ),
);
r.post(
  '/consultations/:consultationId/links',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => linkOrder(me(req), id(req, 'consultationId'), input(z.object({ kind: z.enum(CONSULTATION_LINK_KINDS), refId: uuid }).strict(), req.body)), 201),
);
r.delete(
  '/consultations/:consultationId/links/:kind/:refId',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => unlinkOrder(me(req), id(req, 'consultationId'), { kind: parse(z.enum(CONSULTATION_LINK_KINDS), req.params.kind), refId: id(req, 'refId') })),
);

// ---- sign (step 10) and additions -------------------------------------------------------------

r.post(
  '/consultations/:consultationId/sign',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  wrap((req) => signConsultation(me(req), id(req, 'consultationId'), input(z.object({ password: z.string().min(1), version: z.number().int().min(1).optional() }).strict(), req.body))),
);
r.post(
  '/consultations/:consultationId/additions',
  requireAuth,
  doctor,
  consultationSubject,
  auditActivity,
  singleUpload,
  wrap((req) => addAddition(me(req), id(req, 'consultationId'), input(z.object({ text: text(5000) }).strict(), req.body), req.file), 201),
);
r.get(
  '/consultations/:consultationId/files/:fileId',
  requireAuth,
  anyone,
  consultationSubject,
  auditRead,
  (req: Request, res: Response, next: NextFunction) => {
    openConsultationFile(me(req), id(req, 'consultationId'), id(req, 'fileId')).then(
      ({ file, data }) => sendFile(res, file, data, req.query.inline === '1' ? 'inline' : 'attachment'),
      next,
    );
  },
);
