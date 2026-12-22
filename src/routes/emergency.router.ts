import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { AuthorizationError, ValidationError } from '../utils/errors';
import { getSettings } from '../services/settings.service';
import {
  CANCEL_REASONS,
  CLOSE_OUTCOMES,
  FALLBACK_EMERGENCY_ADVICE,
  acknowledgeCase,
  addLocation,
  addNote,
  cancelOwnCase,
  casePatientId,
  closeCase,
  escalateCase,
  getCase,
  getOwnCase,
  isResponder,
  listCases,
  listOwnCases,
  listResponders,
  pressSos,
  removeResponder,
  upsertResponder,
  type CancelReason,
  type CloseOutcome,
  type LocationInput,
} from '../services/emergency.service';
import { availableDispatchPartners, cancelDispatch, caseDispatches, recordPhoneOutcome, requestDispatch } from '../services/dispatch.service';

// Section 7.
// Patients:   /api/v1/patient/emergency/...   (SOS, their own cases, location, cancel)
// Responders: /api/v1/emergency/cases/...     (active responders on the roster, and admins)
// Admins:     /api/v1/emergency/responders    (the roster)

export const patientEmergencyRouter = Router();
const router = Router();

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

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(100_000).optional(),
  capturedAt: z.string().datetime().optional(),
});

const requirePatientOnly = requireRole(['patient']);

// ---- Patient -------------------------------------------------------------

// The number and advice the apps cache for offline use (EM08).
patientEmergencyRouter.get(
  '/emergency/info',
  requireAuth,
  wrap(async () => {
    const { emergencyNumber } = await getSettings();
    return { emergencyNumber, advice: FALLBACK_EMERGENCY_ADVICE.replace(/\b912\b/g, emergencyNumber) };
  }),
);

patientEmergencyRouter.post(
  '/emergency/sos',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap(async (req, res) => {
    const body = parse(
      z.object({
        idempotencyKey: z.string().trim().min(8).max(56).regex(/^[A-Za-z0-9_-]+$/, 'Use letters, digits, - and _'),
        location: locationSchema.optional(),
      }),
      req.body,
    );
    const result = await pressSos(req.user!.userId, body as { idempotencyKey: string; location?: LocationInput });
    if (!result.duplicate) res.status(201);
    return result;
  }),
);

patientEmergencyRouter.get('/emergency/cases', requireAuth, requirePatientOnly, wrap((req) => listOwnCases(req.user!.userId)));

patientEmergencyRouter.get(
  '/emergency/cases/:caseId',
  requireAuth,
  requirePatientOnly,
  wrap((req) => getOwnCase(req.user!.userId, parse(uuid, req.params.caseId))),
);

patientEmergencyRouter.post(
  '/emergency/cases/:caseId/location',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap((req) => addLocation(req.user!.userId, parse(uuid, req.params.caseId), parse(locationSchema, req.body) as LocationInput)),
);

patientEmergencyRouter.post(
  '/emergency/cases/:caseId/cancel',
  requireAuth,
  requirePatientOnly,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ reason: z.enum(CANCEL_REASONS), notes: z.string().trim().max(500).optional() }), req.body);
    return cancelOwnCase(req.user!.userId, parse(uuid, req.params.caseId), body as { reason: CancelReason; notes?: string });
  }),
);

// ---- Responders ------------------------------------------------------------

const requireResponder: RequestHandler = (req, _res, next) => {
  isResponder(req.user!.userId, req.user!.userType)
    .then((ok) => next(ok ? undefined : new AuthorizationError('Only emergency responders can do this')))
    .catch(next);
};

// The audit log names the patient as the subject, so they can see who opened their emergency (PA07).
const auditSubject: RequestHandler = (req, res, next) => {
  const parsed = uuid.safeParse(req.params.caseId);
  if (!parsed.success) return next();
  casePatientId(parsed.data)
    .then((patientUserId) => {
      res.locals.auditSubjectUserId = patientUserId;
      next();
    })
    .catch(next);
};

router.get('/me', requireAuth, wrap(async (req) => ({ responder: await isResponder(req.user!.userId, req.user!.userType) })));

router.get(
  '/cases',
  requireAuth,
  requireResponder,
  wrap((req) => {
    const query = parse(z.object({ scope: z.enum(['open', 'closed', 'all']).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }), req.query);
    return listCases(query as { scope?: 'open' | 'closed' | 'all'; limit?: number });
  }),
);

router.get('/cases/:caseId', requireAuth, requireResponder, auditSubject, auditRead, wrap((req) => getCase(parse(uuid, req.params.caseId))));

router.post(
  '/cases/:caseId/acknowledge',
  requireAuth,
  requireResponder,
  auditSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ takeOver: z.boolean().optional() }), req.body ?? {});
    return acknowledgeCase(parse(uuid, req.params.caseId), req.user!.userId, body as { takeOver?: boolean });
  }),
);

router.post(
  '/cases/:caseId/escalate',
  requireAuth,
  requireResponder,
  auditSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ reason: z.string().trim().min(3, 'Say why').max(500) }), req.body);
    return escalateCase(parse(uuid, req.params.caseId), req.user!.userId, body as { reason: string });
  }),
);

router.post(
  '/cases/:caseId/notes',
  requireAuth,
  requireResponder,
  auditSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ text: z.string().trim().min(1).max(2000) }), req.body);
    return addNote(parse(uuid, req.params.caseId), req.user!.userId, body as { text: string });
  }),
);

router.post(
  '/cases/:caseId/close',
  requireAuth,
  requireResponder,
  auditSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(
      z.object({
        outcome: z.enum(CLOSE_OUTCOMES),
        notes: z.string().trim().max(2000).optional(),
        followUp: z.string().trim().max(1000).optional(),
        confirmationReference: z.string().trim().max(200).optional(),
      }),
      req.body,
    );
    const isAdmin = ['admin', 'super_admin'].includes(req.user!.userType);
    return closeCase(
      parse(uuid, req.params.caseId),
      { userId: req.user!.userId, isAdmin },
      body as { outcome: CloseOutcome; notes?: string; followUp?: string; confirmationReference?: string },
    );
  }),
);

// ---- Dispatch to emergency services (CC13) -----------------------------------
// Only a confirmed dispatch tells the patient help was sent; see dispatch.service.

const responderActor = (req: Request) => ({ userId: req.user!.userId, isAdmin: ['admin', 'super_admin'].includes(req.user!.userType) });

router.get('/dispatch-partners', requireAuth, requireResponder, wrap(() => availableDispatchPartners()));
router.get('/cases/:caseId/dispatches', requireAuth, requireResponder, wrap((req) => caseDispatches(parse(uuid, req.params.caseId))));
router.post(
  '/cases/:caseId/dispatches',
  requireAuth,
  requireResponder,
  auditSubject,
  auditActivity,
  wrap((req) => requestDispatch(parse(uuid, req.params.caseId), responderActor(req), parse(z.object({ partnerId: uuid }), req.body).partnerId)),
);
router.post(
  '/dispatches/:dispatchId/phone-outcome',
  requireAuth,
  requireResponder,
  auditActivity,
  wrap((req) => {
    const body = parse(
      z.object({
        outcome: z.enum(['dispatch_confirmed', 'declined']),
        partnerReference: z.string().trim().max(200).optional(),
        etaMinutes: z.number().int().min(0).max(600).optional(),
        note: z.string().trim().max(1000).optional(),
      }),
      req.body,
    );
    return recordPhoneOutcome(parse(uuid, req.params.dispatchId), responderActor(req), body as { outcome: 'dispatch_confirmed' | 'declined'; partnerReference?: string; etaMinutes?: number; note?: string });
  }),
);
router.post(
  '/dispatches/:dispatchId/cancel',
  requireAuth,
  requireResponder,
  auditActivity,
  wrap((req) => cancelDispatch(parse(uuid, req.params.dispatchId), responderActor(req), parse(z.object({ reason: z.string().trim().min(3).max(500) }), req.body).reason)),
);

// ---- Roster (admin) ----------------------------------------------------------

router.get('/responders', requireAuth, requireAdmin, wrap(() => listResponders()));

router.put(
  '/responders',
  requireAuth,
  requireAdmin,
  auditActivity,
  wrap((req) => {
    const body = parse(
      z
        .object({ userId: uuid.optional(), email: z.string().email().optional(), tier: z.union([z.literal(1), z.literal(2)]), active: z.boolean().optional() })
        .refine((b) => b.userId || b.email, 'Give the user ID or email'),
      req.body,
    );
    return upsertResponder(req.user!.userId, body as { userId?: string; email?: string; tier: 1 | 2; active?: boolean });
  }),
);

router.delete('/responders/:userId', requireAuth, requireAdmin, auditActivity, wrap((req) => removeResponder(parse(uuid, req.params.userId))));

export default router;
