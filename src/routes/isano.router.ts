import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireMedicalAccess, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { singleUpload } from '../middleware/upload';
import { ValidationError } from '../utils/errors';
import { ISANO_LANGUAGES, TREATMENT_REQUEST_STATUSES, type IsanoLanguage } from '../db/schemas';
import { endSession, getSession, insightsFor, listSessions, postMessage, sessionsForCareTeam, startSession } from '../services/isano.service';
import { readPhoto } from '../services/isano-photo.service';
import {
  askPatient,
  bookVisit,
  claimRequest,
  clinicianQueue,
  declineRequest,
  myRequest,
  myRequests,
  prescribeForRequest,
  refreshProposalForDoctor,
  replyToDoctor,
  requestDetail,
  requestPatient,
  requestTreatment,
  withdrawRequest,
  type QueueFilter,
} from '../services/treatment-request.service';

// Isano, the patient's AI health companion (see isano.service.ts and treatment-request.service.ts).
//   patientIsanoRouter  -> /api/v1/patient   (isano/sessions, isano/insights, treatment-requests, readings/photo,
//                                             and /doctor/:userId/isano-sessions for the care team)
//   clinicalIsanoRouter -> /api/v1/clinical  (treatment-requests queue and decisions)

export const patientIsanoRouter = Router();
export const clinicalIsanoRouter = Router();

const uuid = z.string().uuid();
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
    res.status(status).json({ success: true, data });
  }, next);
const me = (req: Request) => req.user!.userId;
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const id = (req: Request, name: string) => parse(uuid, req.params[name]) as string;
const text = (max: number) => z.string().trim().min(1).max(max);
const language = z.enum(ISANO_LANGUAGES);

const patientOnly = [requireAuth, requireRole(['patient'])];
const doctors = [requireAuth, requireRole(['doctor', 'admin', 'super_admin'])];
const doctorOnly = [requireAuth, requireRole(['doctor'])];

/** Audit with the patient as the subject. */
const requestSubject: RequestHandler = (req, res, next) => {
  const parsed = uuid.safeParse(req.params.requestId);
  if (!parsed.success) return next();
  requestPatient(parsed.data).then((p) => {
    res.locals.auditSubjectUserId = p;
    next();
  }, () => next());
};

// ---- Patient: sessions ------------------------------------------------------------------------

patientIsanoRouter.post(
  '/isano/sessions',
  ...patientOnly,
  auditActivity,
  wrap((req) => startSession(me(req), parse(z.object({ language: language.optional() }).strict(), req.body) as { language?: IsanoLanguage }), 201),
);
patientIsanoRouter.get('/isano/sessions', ...patientOnly, wrap((req) => listSessions(me(req))));
patientIsanoRouter.get('/isano/sessions/:sessionId', ...patientOnly, wrap((req) => getSession(me(req), id(req, 'sessionId'))));
patientIsanoRouter.post(
  '/isano/sessions/:sessionId/messages',
  ...patientOnly,
  auditActivity,
  wrap((req) =>
    postMessage(
      me(req),
      id(req, 'sessionId'),
      parse(
        z
          .object({
            text: z.string().trim().min(1).max(2000),
            answer: z.object({ questionId: z.string().regex(/^[a-z0-9_]{1,64}$/), value: z.union([z.string().max(1000), z.number(), z.array(z.string().max(64)).max(20)]) }).strict().optional(),
          })
          .strict(),
        req.body,
      ) as { text: string; answer?: { questionId: string; value: unknown } },
    ),
  ),
);
patientIsanoRouter.post('/isano/sessions/:sessionId/end', ...patientOnly, auditActivity, wrap((req) => endSession(me(req), id(req, 'sessionId'))));
patientIsanoRouter.post(
  '/isano/sessions/:sessionId/treatment-request',
  ...patientOnly,
  auditActivity,
  wrap(
    (req) =>
      requestTreatment(
        me(req),
        id(req, 'sessionId'),
        parse(z.object({ note: z.string().trim().max(1000).optional(), readingsDays: z.union([z.literal(7), z.literal(30)]).optional() }).strict(), req.body) as { note?: string; readingsDays?: 7 | 30 },
      ),
    201,
  ),
);
patientIsanoRouter.get(
  '/isano/insights',
  ...patientOnly,
  wrap((req) => insightsFor(me(req), (parse(z.object({ language: language.optional() }), req.query) as { language?: IsanoLanguage }).language ?? 'en')),
);

// ---- Patient: treatment requests ----------------------------------------------------------------

patientIsanoRouter.get('/treatment-requests', ...patientOnly, wrap((req) => myRequests(me(req))));
patientIsanoRouter.get('/treatment-requests/:requestId', ...patientOnly, wrap((req) => myRequest(me(req), id(req, 'requestId'))));
patientIsanoRouter.post('/treatment-requests/:requestId/withdraw', ...patientOnly, auditActivity, wrap((req) => withdrawRequest(me(req), id(req, 'requestId'))));
patientIsanoRouter.post(
  '/treatment-requests/:requestId/reply',
  ...patientOnly,
  auditActivity,
  wrap((req) => replyToDoctor(me(req), id(req, 'requestId'), (parse(z.object({ text: text(2000) }).strict(), req.body) as { text: string }).text)),
);

// ---- Patient: photo of a device screen ------------------------------------------------------------

patientIsanoRouter.post(
  '/readings/photo',
  ...patientOnly,
  singleUpload,
  auditActivity,
  wrap((req) => {
    const lang = parse(z.object({ language: language.optional() }), { language: (req.body as { language?: string } | undefined)?.language ?? req.query.language }) as { language?: IsanoLanguage };
    return readPhoto(me(req), req.file, lang.language ?? 'en');
  }, 201),
);

// ---- Care team: the patient's sessions (care relationship, audited) ------------------------------

patientIsanoRouter.get('/doctor/:userId/isano-sessions', requireAuth, requireRole(['doctor', 'nurse']), auditRead, requireMedicalAccess(), wrap((req) => sessionsForCareTeam(id(req, 'userId'))));

// ---- Clinicians: treatment requests -------------------------------------------------------------

const statusFilter = z.enum(['open', 'all', ...TREATMENT_REQUEST_STATUSES] as [string, ...string[]]);
clinicalIsanoRouter.get(
  '/treatment-requests',
  ...doctors,
  wrap((req) => clinicianQueue(actor(req), ((parse(z.object({ status: statusFilter.optional() }), req.query) as { status?: string }).status ?? 'open') as QueueFilter)),
);
clinicalIsanoRouter.get('/treatment-requests/:requestId', ...doctors, requestSubject, auditRead, wrap((req) => requestDetail(actor(req), id(req, 'requestId'))));
clinicalIsanoRouter.post('/treatment-requests/:requestId/claim', ...doctorOnly, requestSubject, auditActivity, wrap((req) => claimRequest(actor(req), id(req, 'requestId'))));
clinicalIsanoRouter.post('/treatment-requests/:requestId/prescribe', ...doctorOnly, requestSubject, auditActivity, wrap((req) => prescribeForRequest(actor(req), id(req, 'requestId'))));
clinicalIsanoRouter.post(
  '/treatment-requests/:requestId/book-visit',
  ...doctorOnly,
  requestSubject,
  auditActivity,
  wrap((req) => bookVisit(actor(req), id(req, 'requestId'), (parse(z.object({ note: text(1000) }).strict(), req.body) as { note: string }).note)),
);
clinicalIsanoRouter.post(
  '/treatment-requests/:requestId/ask',
  ...doctorOnly,
  requestSubject,
  auditActivity,
  wrap((req) => askPatient(actor(req), id(req, 'requestId'), (parse(z.object({ text: text(2000) }).strict(), req.body) as { text: string }).text)),
);
clinicalIsanoRouter.post(
  '/treatment-requests/:requestId/decline',
  ...doctorOnly,
  requestSubject,
  auditActivity,
  wrap((req) => declineRequest(actor(req), id(req, 'requestId'), (parse(z.object({ reason: text(1000) }).strict(), req.body) as { reason: string }).reason)),
);
clinicalIsanoRouter.post(
  '/treatment-requests/:requestId/proposal/refresh',
  ...doctorOnly,
  requestSubject,
  auditActivity,
  wrap((req) => refreshProposalForDoctor(actor(req), id(req, 'requestId'))),
);
