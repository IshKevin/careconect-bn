import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireAdmin, requireMedicalAccess, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { CORRECTION_KINDS, EMERGENCY_CARD_ITEMS, LIFESTYLE_KINDS } from '../db/schemas';
import {
  decideCorrection,
  getForClinician,
  listAnnotations,
  listOwnCorrections,
  requestCorrection,
  reviewQueue,
  withdrawCorrection,
} from '../services/record-correction.service';
import {
  addLifestyleEntry,
  crisisScreen,
  deleteLifestyleEntry,
  getCheckinForm,
  getEmergencyCard,
  getWellbeingSettings,
  lifestyleKindsForClient,
  listLifestyleEntries,
  listOwnCheckins,
  requestCrisisHelp,
  setEmergencyCard,
  sharedWellbeing,
  submitCheckin,
  updateWellbeingSettings,
} from '../services/patient-wellbeing.service';
import { getArticle, libraryOverview, listArticles } from '../services/patient-support-content.service';
import { explainArticle } from '../services/education-explain.service';

// PA10 record corrections, PB06 lifestyle, PD08 health education, AI08 explanations, PD09 wellbeing
// check-ins, EM04 crisis help and EM11 the emergency card.
//   patientSupportRouter  -> /api/v1/patient   (the patient, and clinicians under /doctor/:userId)
//   clinicalSupportRouter -> /api/v1/clinical  (the correction review queue)
//   contentAdminRouter    -> /api/v1/admin     (the health education library)

export const patientSupportRouter = Router();
export const clinicalSupportRouter = Router();
export const contentAdminRouter = Router();

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]) as string;
const me = (req: Request) => req.user!.userId;
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const language = (req: Request) => (req.query.language === 'rw' ? 'rw' : 'en');
const handle = (fn: (req: Request, res: Response) => Promise<unknown> | unknown, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await fn(req, res);
    res.status(status).json({ success: true, data, requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

const patientOnly = [requireAuth, requireRole(['patient'])];
// Clinicians who care for the patient (doctors and nurses). Reads are audited with the patient as subject.
const careTeam = [requireAuth, requireRole(['doctor', 'nurse']), auditRead, requireMedicalAccess()];
const clinicians = [requireAuth, requireRole(['doctor', 'nurse'])];

const locationSchema = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    accuracyM: z.number().min(0).max(100000).optional(),
    capturedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

// ---------------------------------------------------------------- PA10 record corrections
const correctionSchema = z
  .object({
    recordKind: z.enum(CORRECTION_KINDS),
    recordId: uuid,
    requestedChange: z.string().trim().min(3).max(2000),
    reason: z.string().trim().min(3).max(1000),
    clientRecordId: uuid.optional(),
  })
  .strict();
patientSupportRouter.get('/record-corrections', ...patientOnly, handle((req) => listOwnCorrections(me(req))));
patientSupportRouter.post('/record-corrections', ...patientOnly, auditActivity, handle((req) => requestCorrection(me(req), parse(correctionSchema, req.body) as never), 201));
patientSupportRouter.post('/record-corrections/:requestId/withdraw', ...patientOnly, auditActivity, handle((req) => withdrawCorrection(me(req), id(req, 'requestId'))));
const annotationQuery = (req: Request) =>
  parse(z.object({ recordKind: z.enum(CORRECTION_KINDS).optional(), recordId: uuid.optional() }), { recordKind: req.query.recordKind, recordId: req.query.recordId });
patientSupportRouter.get('/record-annotations', ...patientOnly, handle((req) => listAnnotations(me(req), annotationQuery(req) as never)));
patientSupportRouter.get('/doctor/:userId/record-annotations', ...careTeam, handle((req) => listAnnotations(id(req, 'userId'), annotationQuery(req) as never)));

clinicalSupportRouter.get(
  '/record-corrections',
  ...clinicians,
  handle((req) => reviewQueue(actor(req), parse(z.enum(['pending', 'decided']).optional(), req.query.scope) ?? 'pending')),
);
clinicalSupportRouter.get('/record-corrections/:requestId', ...clinicians, auditRead, handle(async (req, res) => {
  const view = await getForClinician(actor(req), id(req, 'requestId'));
  res.locals.auditSubjectUserId = view.patientUserId;
  return view;
}));
const decisionSchema = z
  .object({
    decision: z.enum(['accept', 'decline']),
    note: z.string().trim().min(3).max(2000),
    amend: z.record(z.union([z.string().max(1000), z.boolean(), z.null()])).optional(),
  })
  .strict();
clinicalSupportRouter.post('/record-corrections/:requestId/decision', ...clinicians, auditActivity, handle(async (req, res) => {
  const result = await decideCorrection(actor(req), id(req, 'requestId'), parse(decisionSchema, req.body) as never);
  res.locals.auditSubjectUserId = result.patientUserId;
  if (result.changes) res.locals.auditChanges = result.changes;
  return result;
}));

// ---------------------------------------------------------------- PB06 lifestyle, PD09 sharing
const kindEnum = z.enum(LIFESTYLE_KINDS);
patientSupportRouter.get('/lifestyle/kinds', requireAuth, handle(() => lifestyleKindsForClient()));
patientSupportRouter.get('/wellbeing/settings', ...patientOnly, handle((req) => getWellbeingSettings(me(req))));
patientSupportRouter.put(
  '/wellbeing/settings',
  ...patientOnly,
  auditActivity,
  handle((req) =>
    updateWellbeingSettings(
      me(req),
      parse(
        z
          .object({
            lifestyleKinds: z.array(kindEnum).max(LIFESTYLE_KINDS.length).optional(),
            shareLifestyle: z.boolean().optional(),
            shareCheckins: z.boolean().optional(),
            deleteDataFor: z.array(kindEnum).max(LIFESTYLE_KINDS.length).optional(),
          })
          .strict(),
        req.body,
      ) as never,
    ),
  ),
);
patientSupportRouter.get(
  '/lifestyle',
  ...patientOnly,
  handle((req) =>
    listLifestyleEntries(
      me(req),
      parse(z.object({ kind: kindEnum.optional(), before: isoDate.optional(), limit: z.coerce.number().int().min(1).max(366).optional() }), req.query) as never,
    ),
  ),
);
patientSupportRouter.post(
  '/lifestyle',
  ...patientOnly,
  handle(
    (req) =>
      addLifestyleEntry(
        me(req),
        parse(
          z
            .object({ kind: kindEnum, value: z.number(), recordedOn: isoDate, note: z.string().trim().max(500).optional(), clientRecordId: uuid.optional() })
            .strict(),
          req.body,
        ) as never,
      ),
    201,
  ),
);
patientSupportRouter.delete('/lifestyle/:entryId', ...patientOnly, handle((req) => deleteLifestyleEntry(me(req), id(req, 'entryId'))));
patientSupportRouter.get('/doctor/:userId/wellbeing', ...careTeam, handle((req) => sharedWellbeing(id(req, 'userId'))));

// ---------------------------------------------------------------- PD09 check-ins, EM04 crisis
patientSupportRouter.get('/wellbeing/checkin', ...patientOnly, handle((req) => getCheckinForm(language(req))));
patientSupportRouter.get('/wellbeing/checkins', ...patientOnly, handle((req) => listOwnCheckins(me(req), language(req))));
patientSupportRouter.post(
  '/wellbeing/checkins',
  ...patientOnly,
  auditActivity,
  handle(
    (req) =>
      submitCheckin(
        me(req),
        parse(
          z
            .object({
              contentRef: z.string().max(100),
              answers: z.record(z.union([z.string().max(64), z.number()])),
              clientRecordId: uuid.optional(),
              location: locationSchema.optional(),
            })
            .strict(),
          req.body,
        ) as never,
        language(req),
      ),
    201,
  ),
);
patientSupportRouter.get('/crisis/screen', ...patientOnly, handle((req) => crisisScreen(me(req), language(req))));
patientSupportRouter.post(
  '/crisis/help',
  ...patientOnly,
  auditActivity,
  handle(
    (req) =>
      requestCrisisHelp(
        me(req),
        parse(z.object({ idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), location: locationSchema.optional() }).strict(), req.body) as never,
        language(req),
      ),
    201,
  ),
);

// ---------------------------------------------------------------- EM11 emergency card
patientSupportRouter.get('/emergency-card', ...patientOnly, handle((req) => getEmergencyCard(me(req))));
patientSupportRouter.put(
  '/emergency-card',
  ...patientOnly,
  auditActivity,
  handle((req) =>
    setEmergencyCard(
      me(req),
      parse(z.object({ items: z.array(z.enum(EMERGENCY_CARD_ITEMS)).max(EMERGENCY_CARD_ITEMS.length), contactIds: z.array(uuid).max(20).optional() }).strict(), req.body) as never,
    ),
  ),
);

// ---------------------------------------------------------------- PD08 education, AI08 explanations
const itemId = (req: Request) => parse(z.string().regex(/^[a-z0-9-]{1,100}$/), req.params.itemId) as string;
patientSupportRouter.get('/education', requireAuth, handle((req) => listArticles(language(req))));
patientSupportRouter.get('/education/:itemId', requireAuth, handle((req) => getArticle(itemId(req), language(req))));
patientSupportRouter.post(
  '/education/:itemId/explain',
  ...patientOnly,
  auditActivity,
  handle((req) => explainArticle(me(req), itemId(req), parse(z.object({ language: z.enum(['en', 'rw']).optional() }).strict(), req.body ?? {}).language ?? 'en')),
);
contentAdminRouter.get('/health-education', requireAuth, requireAdmin, handle(() => libraryOverview()));
