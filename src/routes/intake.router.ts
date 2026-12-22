import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, requireDoctor, requireMedicalAccess, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { AI_FEEDBACK_ACTIONS } from '../db/schemas/intake';
import {
  aiUsageSummary,
  answerIntake,
  cancelIntake,
  getIntake,
  getIntakeForClinician,
  listIntakes,
  listIntakesForClinician,
  recordAiFeedback,
  startIntake,
  submitIntake,
  type FeedbackInput,
  type StartIntakeInput,
} from '../services/intake.service';

// Section 6.2 intake workflow and section 6 AI records.
// Patients: /api/v1/patient/intake...      Doctors: /api/v1/patient/doctor/:userId/intakes...
// Admins:   /api/v1/admin/ai/usage

const router = Router();
export const aiAdminRouter = Router();

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(res.statusCode === 201 ? 201 : 200).json({ success: true, data }), next);

// Only patients start intakes about themselves (not doctors or admins acting as patients).
const requirePatientOnly = requireRole(['patient']);

router.get('/intake', requireAuth, requirePatientOnly, wrap((req) => listIntakes(req.user!.userId)));

router.post(
  '/intake',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        concern: z.string().trim().min(1, 'Describe your concern').max(2000, 'Keep the description under 2000 characters'),
        language: z.enum(['en', 'rw']).optional(),
        appointmentId: uuid.optional(),
      }),
      req.body,
    );
    res.status(201);
    return startIntake(req.user!.userId, body as StartIntakeInput);
  }),
);

router.get('/intake/:intakeId', requireAuth, requirePatientOnly, wrap((req) => getIntake(req.user!.userId, parse(uuid, req.params.intakeId))));

router.post(
  '/intake/:intakeId/answers',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap((req) => {
    const body = parse(
      z.object({
        answers: z.record(
          z.string().regex(/^[a-z0-9_]{1,64}$/),
          z.union([z.string().max(2000), z.number(), z.array(z.string().max(64)).max(30), z.null()]),
        ),
      }),
      req.body,
    );
    return answerIntake(req.user!.userId, parse(uuid, req.params.intakeId), body.answers);
  }),
);

router.post(
  '/intake/:intakeId/submit',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap((req) => submitIntake(req.user!.userId, parse(uuid, req.params.intakeId))),
);

router.post(
  '/intake/:intakeId/cancel',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap((req) => cancelIntake(req.user!.userId, parse(uuid, req.params.intakeId))),
);

// Doctors with a care relationship. Audited with the patient as subject (access history).
router.get(
  '/doctor/:userId/intakes',
  requireAuth,
  requireDoctor,
  auditRead,
  requireMedicalAccess(),
  wrap((req) => listIntakesForClinician(req.params.userId)),
);

router.get(
  '/doctor/:userId/intakes/:intakeId',
  requireAuth,
  requireDoctor,
  auditRead,
  requireMedicalAccess(),
  wrap((req) => getIntakeForClinician(req.params.userId, parse(uuid, req.params.intakeId))),
);

router.post(
  '/doctor/:userId/intakes/:intakeId/ai-runs/:runId/feedback',
  requireAuth,
  requireDoctor,
  auditActivity,
  requireMedicalAccess(),
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        action: z.enum(AI_FEEDBACK_ACTIONS),
        comment: z.string().trim().max(1000).optional(),
        editedStatements: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
      }),
      req.body,
    );
    res.status(201);
    return recordAiFeedback(req.user!.userId, req.params.userId, parse(uuid, req.params.intakeId), parse(uuid, req.params.runId), body as FeedbackInput);
  }),
);

aiAdminRouter.get(
  '/usage',
  requireAuth,
  requireAdmin,
  wrap((req) => aiUsageSummary(parse(z.coerce.number().int().min(1).max(90).default(7), req.query.days))),
);

export default router;
