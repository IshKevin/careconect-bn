import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { ISANO_LANGUAGES, PROGRAMME_RESULT_LEVELS, REVIEW_STATUSES, SCREENING_OUTCOMES, type IsanoLanguage } from '../db/schemas';
import {
  currentVisit,
  leaveByJoinLink,
  doctorJoin,
  exchangeJoinLink,
  joinLink,
  joinQueue,
  leaveQueue,
  myVisit,
  myVisits,
  patientJoin,
  recordOutcome,
  releaseVisit,
  takeNext,
  takeVisit,
  visitDetail,
  visitPatient,
  visitQueue,
  type OutcomeInput,
} from '../services/screening-visit.service';
import { claimReview, decideReview, myReview, myReviews, reviewDetail, reviewPatient, reviewQueue, type ReviewFilter } from '../services/screening-review.service';
import {
  answerProgramme,
  createProgramme,
  enrol,
  listProgrammes,
  listTemplates,
  programmeDetail,
  programmeEnrolments,
  programmeForPatient,
  programmesForPatient,
  updateProgramme,
  type ProgrammeInput,
  type ReadingAnswer,
} from '../services/screening-programme.service';
import type { AnswerValue } from '../triage/protocols';

// Online screening (see screening-visit/-review/-programme services).
//   patientScreeningRouter  -> /api/v1/patient   (screening-visits, screening-programmes, screening-reviews)
//   clinicalScreeningRouter -> /api/v1/clinical  (live video queue, review queue, programmes)
//   screeningLinkRouter     -> /api/v1/screening-link (short-lived join link from the mobile app, no session)

export const patientScreeningRouter = Router();
export const clinicalScreeningRouter = Router();
export const screeningLinkRouter = Router();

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
const langQuery = (req: Request) => ((parse(z.object({ language: language.optional() }), req.query) as { language?: IsanoLanguage }).language ?? 'en');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

const patientOnly = [requireAuth, requireRole(['patient'])];
const clinicians = [requireAuth, requireRole(['doctor', 'admin', 'super_admin'])];
const doctorOnly = [requireAuth, requireRole(['doctor'])];

/** Audit with the patient as the subject. */
const subject = (param: string, lookup: (id: string) => Promise<string>): RequestHandler => (req, res, next) => {
  const parsed = uuid.safeParse(req.params[param]);
  if (!parsed.success) return next();
  lookup(parsed.data).then((p) => {
    res.locals.auditSubjectUserId = p;
    next();
  }, () => next());
};
const visitSubject = subject('visitId', visitPatient);
const reviewSubject = subject('reviewId', reviewPatient);

// ---- Patient: live video screening -------------------------------------------------------------

patientScreeningRouter.post(
  '/screening-visits',
  ...patientOnly,
  auditActivity,
  wrap(
    (req) =>
      joinQueue(
        me(req),
        parse(z.object({ reason: z.string().trim().max(1000).optional(), sessionId: uuid.optional(), language: language.optional() }).strict(), req.body) as {
          reason?: string;
          sessionId?: string;
          language?: IsanoLanguage;
        },
      ),
    201,
  ),
);
patientScreeningRouter.get('/screening-visits', ...patientOnly, wrap((req) => myVisits(me(req))));
patientScreeningRouter.get('/screening-visits/current', ...patientOnly, wrap((req) => currentVisit(me(req))));
patientScreeningRouter.get('/screening-visits/:visitId', ...patientOnly, wrap((req) => myVisit(me(req), id(req, 'visitId'))));
patientScreeningRouter.post('/screening-visits/:visitId/leave', ...patientOnly, auditActivity, wrap((req) => leaveQueue(me(req), id(req, 'visitId'))));
patientScreeningRouter.get('/screening-visits/:visitId/join', ...patientOnly, auditActivity, wrap((req) => patientJoin(me(req), id(req, 'visitId'))));
patientScreeningRouter.post('/screening-visits/:visitId/join-link', ...patientOnly, auditActivity, wrap((req) => joinLink(me(req), id(req, 'visitId')), 201));

// ---- Patient: screening programmes ---------------------------------------------------------------

const answerValue = z.union([z.string().max(200), z.number().finite(), z.array(z.string().max(64)).max(20)]);
const reading = z
  .object({
    type: z.string().regex(/^[a-z0-9_]{1,40}$/),
    value: z.number().finite().optional(),
    value2: z.number().finite().optional(),
    unit: z.string().max(20).optional(),
    measuredAt: z.string().datetime({ offset: true }).optional(),
    measurementId: uuid.optional(),
  })
  .strict();

patientScreeningRouter.get('/screening-programmes', ...patientOnly, wrap((req) => programmesForPatient(me(req), langQuery(req))));
patientScreeningRouter.get('/screening-programmes/:programmeId', ...patientOnly, wrap((req) => programmeForPatient(me(req), id(req, 'programmeId'), langQuery(req))));
patientScreeningRouter.post(
  '/screening-programmes/:programmeId/enrol',
  ...patientOnly,
  auditActivity,
  wrap((req) => enrol(me(req), id(req, 'programmeId'), (parse(z.object({ language: language.optional() }).strict(), req.body) as { language?: IsanoLanguage }).language ?? 'en'), 201),
);
patientScreeningRouter.post(
  '/screening-programmes/:programmeId/answers',
  ...patientOnly,
  auditActivity,
  wrap((req) =>
    answerProgramme(
      me(req),
      id(req, 'programmeId'),
      parse(
        z
          .object({
            answers: z.record(z.string().regex(/^[a-z0-9_]{1,64}$/), answerValue),
            readings: z.array(reading).max(10).default([]),
            language: language.optional(),
          })
          .strict(),
        req.body,
      ) as { answers: Record<string, AnswerValue>; readings: ReadingAnswer[]; language?: IsanoLanguage },
    ),
  ),
);

// ---- Patient: doctor reviews of their results -------------------------------------------------------

patientScreeningRouter.get('/screening-reviews', ...patientOnly, wrap((req) => myReviews(me(req))));
patientScreeningRouter.get('/screening-reviews/:reviewId', ...patientOnly, wrap((req) => myReview(me(req), id(req, 'reviewId'))));

// ---- Short-lived join link (mobile opens the patient web page) --------------------------------------

screeningLinkRouter.post(
  '/join',
  auditActivity,
  wrap((req) => exchangeJoinLink((parse(z.object({ linkToken: z.string().min(20).max(2000) }).strict(), req.body) as { linkToken: string }).linkToken)),
);
screeningLinkRouter.post(
  '/leave',
  auditActivity,
  wrap((req) => leaveByJoinLink((parse(z.object({ linkToken: z.string().min(20).max(2000) }).strict(), req.body) as { linkToken: string }).linkToken)),
);

// ---- Clinicians: live video queue ---------------------------------------------------------------------

clinicalScreeningRouter.get(
  '/screening-visits',
  ...clinicians,
  wrap((req) => visitQueue(actor(req), (parse(z.object({ status: z.enum(['open', 'all']).optional() }), req.query) as { status?: 'open' | 'all' }).status ?? 'open')),
);
clinicalScreeningRouter.post('/screening-visits/take-next', ...doctorOnly, auditActivity, wrap((req) => takeNext(actor(req))));
clinicalScreeningRouter.get('/screening-visits/:visitId', ...clinicians, visitSubject, auditRead, wrap((req) => visitDetail(actor(req), id(req, 'visitId'))));
clinicalScreeningRouter.post('/screening-visits/:visitId/take', ...doctorOnly, visitSubject, auditActivity, wrap((req) => takeVisit(actor(req), id(req, 'visitId'))));
clinicalScreeningRouter.get('/screening-visits/:visitId/join', ...doctorOnly, visitSubject, auditActivity, wrap((req) => doctorJoin(actor(req), id(req, 'visitId'))));
clinicalScreeningRouter.post('/screening-visits/:visitId/release', ...doctorOnly, visitSubject, auditActivity, wrap((req) => releaseVisit(actor(req), id(req, 'visitId'))));
clinicalScreeningRouter.post(
  '/screening-visits/:visitId/outcome',
  ...doctorOnly,
  visitSubject,
  auditActivity,
  wrap((req) =>
    recordOutcome(
      actor(req),
      id(req, 'visitId'),
      parse(z.object({ outcome: z.enum(SCREENING_OUTCOMES), note: text(4000), patientMessage: z.string().trim().max(2000).optional() }).strict(), req.body) as OutcomeInput,
    ),
  ),
);

// ---- Clinicians: review queue (no call) ----------------------------------------------------------------

clinicalScreeningRouter.get(
  '/screening-reviews',
  ...clinicians,
  wrap((req) =>
    reviewQueue(actor(req), ((parse(z.object({ status: z.enum(['open', 'all', ...REVIEW_STATUSES] as [string, ...string[]]).optional() }), req.query) as { status?: string }).status ?? 'open') as ReviewFilter),
  ),
);
clinicalScreeningRouter.get('/screening-reviews/:reviewId', ...clinicians, reviewSubject, auditRead, wrap((req) => reviewDetail(actor(req), id(req, 'reviewId'))));
clinicalScreeningRouter.post('/screening-reviews/:reviewId/claim', ...doctorOnly, reviewSubject, auditActivity, wrap((req) => claimReview(actor(req), id(req, 'reviewId'))));
clinicalScreeningRouter.post(
  '/screening-reviews/:reviewId/confirm',
  ...doctorOnly,
  reviewSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ note: z.string().trim().max(2000).optional() }).strict(), req.body) as { note?: string };
    return decideReview(actor(req), id(req, 'reviewId'), { kind: 'confirmed', ...(body.note ? { note: body.note } : {}) });
  }),
);
clinicalScreeningRouter.post(
  '/screening-reviews/:reviewId/correct',
  ...doctorOnly,
  reviewSubject,
  auditActivity,
  wrap((req) => {
    const body = parse(z.object({ result: z.enum(PROGRAMME_RESULT_LEVELS), note: text(2000), nextStep: z.enum(['none', 'book_visit']).optional() }).strict(), req.body);
    return decideReview(actor(req), id(req, 'reviewId'), { kind: 'corrected', ...body });
  }),
);

// ---- Clinicians: screening programmes --------------------------------------------------------------------

clinicalScreeningRouter.get('/screening-templates', ...clinicians, wrap(async () => listTemplates()));
clinicalScreeningRouter.get(
  '/screening-programmes',
  ...clinicians,
  wrap((req) => listProgrammes(actor(req), (parse(z.object({ status: z.enum(['all', 'active', 'closed', 'open']).optional() }), req.query) as { status?: 'all' }).status ?? 'all')),
);
clinicalScreeningRouter.post(
  '/screening-programmes',
  ...clinicians,
  auditActivity,
  wrap(
    (req) =>
      createProgramme(
        actor(req),
        parse(
          z
            .object({
              templateId: z.string().regex(/^[a-z0-9-]{1,64}$/),
              title: z.string().trim().min(1).max(200).optional(),
              description: z.string().trim().max(2000).optional(),
              audience: z.discriminatedUnion('kind', [z.object({ kind: z.literal('all') }).strict(), z.object({ kind: z.literal('facility'), facilityId: uuid }).strict()]),
              startsOn: date,
              endsOn: date,
            })
            .strict(),
          req.body,
        ) as ProgrammeInput,
      ),
    201,
  ),
);
clinicalScreeningRouter.get('/screening-programmes/:programmeId', ...clinicians, wrap((req) => programmeDetail(actor(req), id(req, 'programmeId'))));
clinicalScreeningRouter.patch(
  '/screening-programmes/:programmeId',
  ...clinicians,
  auditActivity,
  wrap((req) =>
    updateProgramme(
      actor(req),
      id(req, 'programmeId'),
      parse(
        z
          .object({ title: z.string().trim().min(1).max(200).optional(), description: z.string().trim().max(2000).optional(), endsOn: date.optional(), status: z.literal('closed').optional() })
          .strict()
          .refine((b) => Object.keys(b).length > 0, 'Send at least one field'),
        req.body,
      ) as { title?: string; description?: string; endsOn?: string; status?: 'closed' },
    ),
  ),
);
clinicalScreeningRouter.get('/screening-programmes/:programmeId/enrolments', ...clinicians, auditRead, wrap((req) => programmeEnrolments(actor(req), id(req, 'programmeId'))));
