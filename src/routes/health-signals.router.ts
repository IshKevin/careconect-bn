import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireMedicalAccess, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { MEASUREMENT_TYPE_KEYS, READING_QUALITIES } from '../services/measurement.service';
import { getDeviceIntegrations, importReadings, setDeviceImport, type ImportedReadingInput } from '../services/device.service';
import { findingPatient, listFindingsForClinician, listPatientFindings, reviewFinding } from '../services/trend.service';
import { getSensorSettings, receiveSensorEvent, setSensorSettings, type SensorEventBody } from '../services/sensor-alert.service';
import { clinicianQueue, extractDocument, itemPatient, listExtractions, reviewItem, type ReviewInput } from '../services/document-extraction.service';
import { SENSOR_EVENT_KINDS } from '../db/schemas';
import { documentAccess } from '../services/document.service';

// PB07 device readings, EM17 trend findings, EM18 sensor alerts (exploration), AI11 document extraction.
//   patientSignalsRouter  -> /api/v1/patient   (the patient; the care team under /doctor/:userId)
//   clinicalSignalsRouter -> /api/v1/clinical  (trend review items, document suggestions to review)
//   documentSignalsRouter -> /api/v1           (/documents/:documentId/extractions, /document-extraction-items/:itemId)

export const patientSignalsRouter = Router();
export const clinicalSignalsRouter = Router();
export const documentSignalsRouter = Router();

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]) as string;
const me = (req: Request) => req.user!.userId;
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const handle = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(status).json({ success: true, data: await fn(req, res), requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

const patientOnly = [requireAuth, requireRole(['patient'])];
const careTeam = [requireAuth, requireRole(['doctor', 'nurse']), auditRead, requireMedicalAccess()];
const clinicians = [requireAuth, requireRole(['doctor', 'nurse'])];

// ---------- PB07: device readings ----------
const integration = z.string().regex(/^[a-z_]{1,40}$/);
patientSignalsRouter.get('/device-integrations', ...patientOnly, handle((req) => getDeviceIntegrations(me(req))));
patientSignalsRouter.put(
  '/device-integrations/:integration',
  ...patientOnly,
  auditActivity,
  handle((req) => {
    const body = parse(z.object({ readingTypes: z.array(z.enum(MEASUREMENT_TYPE_KEYS as [string, ...string[]])).max(20) }).strict(), req.body);
    return setDeviceImport(me(req), parse(integration, req.params.integration), body.readingTypes as string[]);
  }),
);
const importedReading = z
  .object({
    deviceReadingId: z.string().trim().min(1).max(200),
    type: z.enum(MEASUREMENT_TYPE_KEYS as [string, ...string[]]),
    value: z.number(),
    value2: z.number().optional(),
    unit: z.string().min(1).max(20),
    measuredAt: z.string().datetime({ offset: true }),
    device: z.string().trim().max(200).nullable().optional(),
    app: z.string().trim().max(200).nullable().optional(),
    quality: z.enum(READING_QUALITIES),
    confidence: z.number().min(0).max(1).nullable().optional(),
  })
  .strict();
patientSignalsRouter.post(
  '/measurements/import',
  ...patientOnly,
  auditActivity,
  handle((req) => {
    const body = parse(z.object({ integration, readings: z.array(importedReading).min(1).max(200) }).strict(), req.body);
    return importReadings(me(req), body as { integration: string; readings: ImportedReadingInput[] });
  }),
);

// ---------- EM18: sensor alerts (exploration, off by default) ----------
patientSignalsRouter.get('/sensor-alerts', ...patientOnly, handle((req) => getSensorSettings(me(req))));
patientSignalsRouter.put(
  '/sensor-alerts',
  ...patientOnly,
  auditActivity,
  handle((req) => setSensorSettings(me(req), (parse(z.object({ enabled: z.boolean() }).strict(), req.body) as { enabled: boolean }).enabled)),
);
patientSignalsRouter.post(
  '/sensor-events',
  ...patientOnly,
  auditActivity,
  handle((req) => {
    const body = parse(
      z
        .object({
          clientEventId: uuid,
          kind: z.enum(SENSOR_EVENT_KINDS),
          occurredAt: z.string().datetime({ offset: true }),
          confidence: z.number().min(0).max(1).nullable().optional(),
          cancelledByPatient: z.boolean().optional(),
          device: z.string().trim().max(200).nullable().optional(),
        })
        .strict(),
      req.body,
    );
    return receiveSensorEvent(me(req), body as SensorEventBody);
  }),
);

// ---------- EM17: trend findings (care team only; never shown to the patient) ----------
patientSignalsRouter.get('/doctor/:userId/trend-findings', ...careTeam, handle((req) => listPatientFindings(id(req, 'userId'))));
clinicalSignalsRouter.get(
  '/trend-findings',
  ...clinicians,
  // parse() turns a missing value into {}, so read status from the query object (absent means open).
  handle((req) => listFindingsForClinician(actor(req), (parse(z.object({ status: z.enum(['open', 'closed']).optional() }), req.query) as { status?: 'open' | 'closed' }).status ?? 'open')),
);
clinicalSignalsRouter.post(
  '/trend-findings/:findingId/review',
  ...clinicians,
  auditActivity,
  handle(async (req, res) => {
    const findingId = id(req, 'findingId');
    const body = parse(z.object({ outcome: z.enum(['reviewed', 'dismissed']), note: z.string().trim().max(1000).optional() }).strict(), req.body);
    const result = await reviewFinding(actor(req), findingId, body as { outcome: 'reviewed' | 'dismissed'; note?: string });
    res.locals.auditSubjectUserId = await findingPatient(findingId);
    return result;
  }),
);

// ---------- AI11: document extraction ----------
clinicalSignalsRouter.get('/document-extractions', ...clinicians, auditRead, handle((req) => clinicianQueue(actor(req))));
documentSignalsRouter.get(
  '/documents/:documentId/extractions',
  requireAuth,
  auditRead,
  handle(async (req, res) => {
    const result = await listExtractions(actor(req), id(req, 'documentId'));
    res.locals.auditSubjectUserId = result.patientUserId;
    return result;
  }),
);
documentSignalsRouter.post(
  '/documents/:documentId/extractions',
  requireAuth,
  requireRole(['patient', 'doctor', 'nurse']),
  auditActivity,
  handle(async (req, res) => {
    const { language } = parse(z.object({ language: z.enum(['en', 'rw']).optional() }).strict(), req.body) as { language?: string };
    const documentId = id(req, 'documentId');
    res.locals.auditSubjectUserId = (await documentAccess(actor(req), documentId).catch(() => null))?.doc.patientUserId;
    return extractDocument(actor(req), documentId, language);
  }, 201),
);
documentSignalsRouter.post(
  '/document-extraction-items/:itemId/review',
  requireAuth,
  requireRole(['patient', 'doctor', 'nurse']),
  auditActivity,
  handle(async (req, res) => {
    const itemId = id(req, 'itemId');
    const body = parse(
      z
        .object({
          decision: z.enum(['accept', 'reject']),
          text: z.string().trim().min(1).max(200).optional(),
          detail: z.string().trim().max(200).nullable().optional(),
          note: z.string().trim().max(500).optional(),
        })
        .strict(),
      req.body,
    );
    const result = await reviewItem(actor(req), itemId, body as ReviewInput);
    res.locals.auditSubjectUserId = await itemPatient(itemId);
    return result;
  }),
);
