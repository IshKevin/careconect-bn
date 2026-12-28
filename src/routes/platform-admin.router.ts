import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import {
  INCIDENT_CATEGORIES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
} from '../db/schemas/platform-admin';
import { FEATURE_KEYS, flagHistory, listFlags, requireFeature, revertFlagChange, setFlag } from '../services/feature-flag.service';
import { getSettings, settingsHistory, updateSettings } from '../services/settings.service';
import { releaseOverview } from '../services/clinical-release.service';
import { aiServiceStatus, evaluateAlerts, listAlerts, monitoringOverview } from '../services/monitoring.service';
import { acknowledgeSecurityEvent, listSecurityEvents, runSecurityChecks } from '../services/security-monitoring.service';
import { aiUsageSummary } from '../services/intake.service';
import {
  assignTicket,
  myTicket,
  myTickets,
  openTicket,
  replyToMyTicket,
  resolveTicket,
  setTicketPriority,
  supportMessage,
  ticketCounts,
  ticketDetail,
  ticketQueue,
} from '../services/support.service';
import {
  addIncidentNote,
  assignIncidentOwner,
  getIncident,
  incidentCounts,
  listIncidents,
  moveIncident,
  myReportedIncidents,
  reportIncident,
  type IncidentInput,
} from '../services/incident.service';

// Section 11, platform administration.
//   /api/v1/admin/...      settings history, feature flags, clinical content, monitoring, support queue, incidents
//   /api/v1/admin/ai/...   AI configuration (AD07), next to the usage report
//   /api/v1/support/...    any signed-in user: their own support requests (AD10)
//   /api/v1/incidents/...  clinicians, staff and admins report safety incidents (AD11)

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(res.statusCode === 201 ? 201 : 200).json({ success: true, data }), next);

const admin = [requireAuth, requireRole(['admin', 'super_admin'])];
const confirm = { reason: z.string().trim().min(3, 'Give a reason').max(500), password: z.string().min(1).max(200).optional() };

// ------------------------------------------------------------------ admin
export const platformAdminRouter = Router();

// AD06: who changed which setting, when and why.
platformAdminRouter.get('/settings/history', ...admin, auditActivity, wrap((req) =>
  settingsHistory(parse(z.coerce.number().int().min(1).max(500).default(100), req.query.limit))));

// AD14: feature flags.
platformAdminRouter.get('/feature-flags', ...admin, auditActivity, wrap(() => listFlags()));
platformAdminRouter.get('/feature-flags/:key/history', ...admin, auditActivity, wrap((req) =>
  flagHistory(parse(z.enum(FEATURE_KEYS), req.params.key))));
platformAdminRouter.put('/feature-flags/:key', ...admin, auditActivity, wrap(async (req, res) => {
  const key = parse(z.enum(FEATURE_KEYS), req.params.key);
  const body = parse(z.object({
    enabled: z.boolean(),
    audience: z.array(z.string()).max(10).nullable().optional(),
    expectedVersion: z.number().int().min(0).optional(),
    ...confirm,
  }).strict(), req.body);
  const result = await setFlag(actor(req), key, body as Parameters<typeof setFlag>[2]);
  res.locals.auditChanges = { key, ...result.changes, reason: body.reason };
  return result.flag;
}));
platformAdminRouter.post('/feature-flags/changes/:changeId/revert', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object(confirm).strict(), req.body);
  const result = await revertFlagChange(actor(req), id(req, 'changeId'), body as Parameters<typeof revertFlagChange>[2]);
  res.locals.auditChanges = { key: result.flag.key, ...result.changes, reason: body.reason, reverts: req.params.changeId };
  return result.flag;
}));

// AD08: which clinical content is in use, approved or draft.
platformAdminRouter.get('/clinical-content', ...admin, auditActivity, wrap(async () => releaseOverview()));

// AD13: service health and alerts.
platformAdminRouter.get('/monitoring', ...admin, auditActivity, wrap(() => monitoringOverview()));
platformAdminRouter.get('/monitoring/alerts', ...admin, auditActivity, wrap((req) =>
  listAlerts(parse(z.enum(['firing', 'resolved']).optional(), req.query.status), parse(z.coerce.number().int().min(1).max(200).default(50), req.query.limit))));
platformAdminRouter.post('/monitoring/run', ...admin, auditActivity, wrap(() => evaluateAlerts()));

// IN09: suspicious access found in the audit log.
platformAdminRouter.get('/security-events', ...admin, auditActivity, wrap((req) =>
  listSecurityEvents(parse(z.enum(['open', 'acknowledged']).optional(), req.query.status), parse(z.coerce.number().int().min(1).max(500).default(100), req.query.limit))));
platformAdminRouter.post('/security-events/run', ...admin, auditActivity, wrap(async () => ({ opened: await runSecurityChecks() })));
platformAdminRouter.post('/security-events/:eventId/acknowledge', ...admin, auditActivity, wrap((req) =>
  acknowledgeSecurityEvent(req.user!.userId, parse(z.string().uuid(), req.params.eventId), parse(z.object({ note: z.string().trim().min(3).max(500) }), req.body).note)));

// AD10: support queue.
platformAdminRouter.get('/support/counts', ...admin, auditActivity, wrap(() => ticketCounts()));
platformAdminRouter.get('/support/tickets', ...admin, auditActivity, wrap((req) => ticketQueue(actor(req), parse(z.object({
  status: z.enum([...TICKET_STATUSES, 'open_all']).optional(),
  ownerUserId: uuid.optional(),
  unassigned: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  mine: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
}), req.query))));
platformAdminRouter.get('/support/tickets/:ticketId', ...admin, auditRead, wrap((req) => ticketDetail(actor(req), id(req, 'ticketId'))));
platformAdminRouter.post('/support/tickets/:ticketId/assign', ...admin, auditActivity, wrap((req) =>
  assignTicket(actor(req), id(req, 'ticketId'), parse(z.object({ ownerUserId: uuid }).strict(), req.body).ownerUserId)));
platformAdminRouter.post('/support/tickets/:ticketId/priority', ...admin, auditActivity, wrap((req) =>
  setTicketPriority(actor(req), id(req, 'ticketId'), parse(z.object({ priority: z.enum(TICKET_PRIORITIES) }).strict(), req.body).priority)));
platformAdminRouter.post('/support/tickets/:ticketId/messages', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({
    message: z.string().trim().min(1).max(4000),
    internal: z.boolean().optional(),
    waitForRequester: z.boolean().optional(),
  }).strict(), req.body);
  res.status(201);
  return supportMessage(actor(req), id(req, 'ticketId'), body as Parameters<typeof supportMessage>[2]);
}));
platformAdminRouter.post('/support/tickets/:ticketId/resolve', ...admin, auditActivity, wrap((req) =>
  resolveTicket(actor(req), id(req, 'ticketId'), parse(z.object({ outcome: z.string().trim().min(3).max(2000), close: z.boolean().optional() }).strict(), req.body) as Parameters<typeof resolveTicket>[2])));

// AD11: safety incidents.
const incidentInput = z.object({
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(10).max(5000),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(INCIDENT_SEVERITIES),
  patientUserId: uuid.optional(),
  sourceKind: z.string().trim().max(40).optional(),
  sourceRef: z.string().trim().max(100).optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
}).strict();

platformAdminRouter.get('/incidents/counts', ...admin, auditActivity, wrap(() => incidentCounts()));
// Titles can describe care, so opening the list is audited too (auditRead).
platformAdminRouter.get('/incidents', ...admin, auditRead, wrap((req) => listIncidents(actor(req), parse(z.object({
  status: z.enum([...INCIDENT_STATUSES, 'open']).optional(),
  severity: z.enum(INCIDENT_SEVERITIES).optional(),
  mine: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
}), req.query))));
platformAdminRouter.post('/incidents', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(incidentInput.extend({ ownerUserId: uuid.optional() }), req.body);
  res.status(201);
  return reportIncident(actor(req), body as IncidentInput);
}));
// The record can name a patient, so reading it is audited like any other patient read.
platformAdminRouter.get('/incidents/:incidentId', ...admin, auditRead, wrap(async (req, res) => {
  const incident = await getIncident(actor(req), id(req, 'incidentId'));
  if (incident.patientUserId) res.locals.auditSubjectUserId = incident.patientUserId;
  return incident;
}));
platformAdminRouter.post('/incidents/:incidentId/assign', ...admin, auditActivity, wrap((req) =>
  assignIncidentOwner(actor(req), id(req, 'incidentId'), parse(z.object({ ownerUserId: uuid, note: z.string().trim().max(2000).optional() }).strict(), req.body) as Parameters<typeof assignIncidentOwner>[2])));
platformAdminRouter.post('/incidents/:incidentId/notes', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({ note: z.string().trim().min(1).max(4000) }).strict(), req.body);
  res.status(201);
  return addIncidentNote(actor(req), id(req, 'incidentId'), body.note);
}));
platformAdminRouter.post('/incidents/:incidentId/move', ...admin, auditActivity, wrap((req) =>
  moveIncident(actor(req), id(req, 'incidentId'), parse(z.object({
    to: z.enum(INCIDENT_STATUSES),
    note: z.string().trim().max(2000).optional(),
    rootCause: z.string().trim().max(4000).optional(),
    actions: z.string().trim().max(4000).optional(),
    resolution: z.string().trim().max(4000).optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
  }).strict(), req.body) as Parameters<typeof moveIncident>[2])));

// ------------------------------------------------------------------ AI configuration (AD07)
export const aiConfigRouter = Router();

const CAPABILITY_SWITCH = { extract: 'aiExtractEnabled', interview: 'aiInterviewEnabled', summary: 'aiSummaryEnabled', explain: 'aiExplainEnabled', documents: 'aiDocumentsEnabled', companion: 'aiCompanionEnabled', insights: 'aiInsightsEnabled', reading_photo: 'aiReadingPhotoEnabled' } as const;

const aiConfiguration = async () => {
  const [settings, service, usage] = await Promise.all([getSettings(), aiServiceStatus(), aiUsageSummary(7)]);
  const remote = service.configured && service.reachable ? service.service?.capabilities ?? {} : {};
  return {
    service: {
      configured: service.configured,
      reachable: service.reachable,
      latencyMs: 'latencyMs' in service ? service.latencyMs : undefined,
      error: 'error' in service ? service.error : undefined,
      model: service.configured && service.reachable ? service.service?.model : undefined,
      schemaVersion: service.configured && service.reachable ? service.service?.schemaVersion : undefined,
      configVersion: service.configured && service.reachable ? service.service?.configVersion : undefined,
      symptomVocabulary: service.configured && service.reachable ? service.service?.symptomVocabulary : undefined,
    },
    capabilities: (Object.keys(CAPABILITY_SWITCH) as (keyof typeof CAPABILITY_SWITCH)[]).map((capability) => ({
      capability,
      // Both have to be on for the capability to run: the platform switch here, and the AI service's own.
      enabledHere: settings[CAPABILITY_SWITCH[capability]],
      enabledOnService: remote[capability]?.enabled ?? null,
      promptVersion: remote[capability]?.promptVersion ?? null,
    })),
    usage,
  };
};

aiConfigRouter.get('/configuration', ...admin, auditActivity, wrap(() => aiConfiguration()));
aiConfigRouter.put('/capabilities/:capability', ...admin, auditActivity, wrap(async (req, res) => {
  const capability = parse(z.enum(['extract', 'interview', 'summary', 'explain', 'documents', 'companion', 'insights', 'reading_photo']), req.params.capability);
  const body = parse(z.object({ enabled: z.boolean(), ...confirm }).strict(), req.body);
  const key = CAPABILITY_SWITCH[capability];
  const before = (await getSettings())[key];
  await updateSettings({ [key]: body.enabled }, actor(req), { reason: body.reason, password: body.password });
  res.locals.auditChanges = { [key]: { from: before, to: body.enabled }, reason: body.reason };
  return aiConfiguration();
}));

// ------------------------------------------------------------------ requesters (AD10)
export const supportRouter = Router();

supportRouter.post('/tickets', requireAuth, requireFeature('support_tickets'), auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({
    subject: z.string().trim().min(3).max(200),
    description: z.string().trim().min(10).max(4000),
    category: z.enum(TICKET_CATEGORIES),
  }).strict(), req.body);
  res.status(201);
  return openTicket(actor(req), body as Parameters<typeof openTicket>[1]);
}));
supportRouter.get('/tickets', requireAuth, wrap((req) => myTickets(actor(req))));
supportRouter.get('/tickets/:ticketId', requireAuth, wrap((req) => myTicket(actor(req), id(req, 'ticketId'))));
supportRouter.post('/tickets/:ticketId/replies', requireAuth, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({ message: z.string().trim().min(1).max(4000) }).strict(), req.body);
  res.status(201);
  return replyToMyTicket(actor(req), id(req, 'ticketId'), body.message);
}));

// ------------------------------------------------------------------ incident reporters (AD11)
export const incidentRouter = Router();
const reporters = [requireAuth, requireRole(['doctor', 'nurse', 'staff', 'admin', 'super_admin'])];

incidentRouter.post('/', ...reporters, auditActivity, wrap(async (req, res) => {
  const body = parse(incidentInput, req.body);
  res.status(201);
  return reportIncident(actor(req), body as IncidentInput);
}));
incidentRouter.get('/mine', ...reporters, wrap((req) => myReportedIncidents(actor(req))));
