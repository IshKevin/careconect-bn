import { getAppointmentRules, setAppointmentRules } from '../services/facility-rules.service';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { districtSchema } from '../utils/rwanda-locations';
import { membershipRoleEnum, membershipStatusEnum } from '../db/schemas/organizations';
import { createDepartment, listDepartments, updateDepartment } from '../services/department.service';
import {
  acceptInvitation,
  changeMembershipStatus,
  inviteMember,
  leaveMembership,
  listMemberships,
  listMyMemberships,
  MembershipAction,
  requestMembership,
  updateMembership,
} from '../services/membership.service';
import { assertCanViewFacility, getEffectiveMembership, isPlatformAdmin } from '../services/facility-access.service';
import { FACILITY_TYPES } from '../db/schemas/facilities';
import { ORGANIZATION_TYPES } from '../db/schemas/organizations';
import { SERVICE_MODES } from '../db/schemas/facility-workspace';
import {
  facilityDirectory,
  facilityDirectoryEntry,
  getFacilityProfile,
  myRegistrations,
  ProfileInput,
  registerFacility,
  RegistrationInput,
  updateFacilityProfile,
} from '../services/facility-registry.service';
import {
  createService,
  facilitySlots,
  listSchedules,
  listServices,
  proposeSchedule,
  retireSchedule,
  retireService,
  reviewSchedule,
  ScheduleInput,
  ServiceInput,
  submitService,
  updateService,
} from '../services/facility-catalogue.service';
import {
  cancelFacilityAppointment,
  checkIn,
  confirmFacilityAppointment,
  departmentWorkload,
  facilityBilling,
  listFacilityAppointments,
  listQueue,
  markFacilityNoShow,
  moveQueueEntry,
  performanceReport,
  QUEUE_ACTION_NAMES,
  QueueAction,
  reassignQueueEntry,
} from '../services/facility-operations.service';
import { listFacilityNotifications, listMyNotifications, markNotificationRead } from '../services/facility-notification.service';
import {
  accessReviewStatus,
  completeAccessReview,
  decideAccessReviewItem,
  facilityAuditTrail,
  getAccessReview,
  listAccessReviews,
  startAccessReview,
} from '../services/access-review.service';

// Facility workspace API: departments (PF09) and staff memberships (PF10).
// Platform admins can use every route; a facility's own admins manage only their facility.
// Every permission is checked against the database inside the services, on each request.

const router = Router();

const roles = membershipRoleEnum.enumValues;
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
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await fn(req, res), requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

const departmentSchema = z.object({ name: z.string().trim().min(2).max(150), code: z.string().trim().max(30).optional() }).strict();
const departmentUpdateSchema = departmentSchema.partial().extend({ status: z.enum(['active', 'inactive']).optional() }).strict();
const inviteSchema = z.object({ email: z.string().email(), role: z.enum(roles), departmentId: uuid.optional() }).strict();
const requestSchema = z.object({ role: z.enum(roles), departmentId: uuid.optional() }).strict();
const membershipUpdateSchema = z.object({ role: z.enum(roles).optional(), departmentId: uuid.nullable().optional() }).strict();
const reasonSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();
const ACTIONS: MembershipAction[] = ['approve', 'suspend', 'reactivate', 'remove'];

// ---------------------------------------------------------------- section 9 schemas
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Use HH:MM').transform((t) => (t.length === 5 ? `${t}:00` : t));
const optionalText = (max: number) => z.string().trim().max(max).optional();
const registrationSchema = z.object({
  organizationName: z.string().trim().min(2).max(255),
  organizationRegistrationNumber: z.string().trim().min(3).max(100),
  organizationType: z.enum(ORGANIZATION_TYPES),
  facilityName: z.string().trim().min(2).max(255),
  facilityType: z.enum(FACILITY_TYPES),
  facilityRegistrationNumber: z.string().trim().min(3).max(100),
  district: districtSchema.optional(),
  address: optionalText(500),
  contactEmail: z.string().email().optional(),
  contactPhone: optionalText(20),
  description: optionalText(1000),
  licenceNumber: optionalText(100),
  licenceIssuer: optionalText(200),
  licenceExpiresOn: date.optional(),
  licenceDocumentRef: optionalText(300),
}).strict();
const hours = z.object({ open: time, close: time });
const profileSchema = z.object({
  district: districtSchema.nullable().optional(),
  // 0030: below the district; text until the NISR list is imported.
  sector: z.string().trim().max(100).nullable().optional(),
  cell: z.string().trim().max(100).nullable().optional(),
  village: z.string().trim().max(100).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  openingHours: z.record(z.enum(['0', '1', '2', '3', '4', '5', '6']), hours).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  contactEmail: z.string().email().nullable().optional(),
  contactPhone: z.string().trim().max(20).nullable().optional(),
  offersCollection: z.boolean().optional(),
  offersDelivery: z.boolean().optional(),
  deliveryDistricts: z.array(districtSchema).max(30).nullable().optional(),
}).strict();
const serviceSchema = z.object({
  name: z.string().trim().min(2).max(150),
  code: z.string().trim().max(30).nullable().optional(),
  description: z.string().trim().max(1000).nullable().optional(),
  specialty: z.string().trim().max(100).nullable().optional(),
  mode: z.enum(SERVICE_MODES).optional(),
  durationMinutes: z.number().int().min(15).max(480).optional(),
  price: z.number().min(0).max(10_000_000).optional(),
  departmentId: uuid.nullable().optional(),
}).strict();
const scheduleSchema = z.object({
  membershipId: uuid,
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: time,
  endTime: time,
  slotMinutes: z.number().int().min(15).max(240).optional(),
}).strict();
const decisionSchema = z.object({ decision: z.enum(['approve', 'reject']), note: optionalText(1000) }).strict();
const appointmentFilterSchema = z.object({
  from: date.optional(),
  to: date.optional(),
  status: z.enum(['scheduled', 'confirmed', 'in_progress', 'completed', 'cancelled', 'rescheduled', 'no_show']).optional(),
  departmentId: uuid.optional(),
  doctorId: uuid.optional(),
});
const APPOINTMENT_ACTIONS = ['confirm', 'cancel', 'no-show', 'check-in'] as const;

// ---------------------------------------------------------------- public directory (no sign-in)
router.get('/directory', handle((req) => Promise.resolve(parse(z.object({
  district: districtSchema.optional(), type: z.enum(FACILITY_TYPES).optional(), q: optionalText(100), specialty: optionalText(100),
}), req.query) as { district?: string; type?: string; q?: string; specialty?: string }).then((f) => facilityDirectory({ district: f.district, facilityType: f.type, q: f.q, specialty: f.specialty }))));
router.get('/directory/:facilityId', handle((req) => facilityDirectoryEntry(id(req, 'facilityId'))));
router.get('/directory/services/:serviceId/slots', handle((req) => {
  const q = parse(z.object({ doctorId: uuid, date }), req.query) as { doctorId: string; date: string };
  return facilitySlots(id(req, 'serviceId'), q.doctorId, q.date);
}));

// ---------------------------------------------------------------- FA01: registration
router.post('/registrations', requireAuth, auditActivity, handle((req) => registerFacility(actor(req), parse(registrationSchema, req.body) as RegistrationInput)));
router.get('/registrations/mine', requireAuth, handle((req) => myRegistrations(actor(req))));

// ---------------------------------------------------------------- FA12: my notices
router.get('/notifications/mine', requireAuth, handle((req) => listMyNotifications(req.user!.userId, req.query.unread === 'true')));
router.post('/notifications/:notificationId/read', requireAuth, handle((req) => markNotificationRead(req.user!.userId, id(req, 'notificationId'))));

// The signed-in user's own memberships and invitations.
router.get('/memberships/mine', requireAuth, handle((req) => listMyMemberships(actor(req))));
router.post('/memberships/:membershipId/accept', requireAuth, auditActivity, handle((req) => acceptInvitation(actor(req), id(req, 'membershipId'))));
router.post('/memberships/:membershipId/leave', requireAuth, auditActivity, handle((req) => leaveMembership(actor(req), id(req, 'membershipId'))));

// One facility, with its profile; managers also see whether a staff access review is due (FA13).
router.get('/:facilityId', requireAuth, handle(async (req) => {
  const facilityId = id(req, 'facilityId');
  await assertCanViewFacility(actor(req), facilityId);
  const profile = await getFacilityProfile(facilityId);
  const membership = isPlatformAdmin(actor(req)) ? null : await getEffectiveMembership(req.user!.userId, facilityId);
  const manages = isPlatformAdmin(actor(req)) || membership?.role === 'facility_admin';
  return { ...profile, myRole: membership?.role ?? (manages ? 'platform_admin' : null), accessReview: manages ? await accessReviewStatus(facilityId) : undefined };
}));

// FA02: profile. The audit record lists each changed field with its old and new value.
router.patch('/:facilityId/profile', requireAuth, auditActivity, handle(async (req, res) => {
  const result = await updateFacilityProfile(actor(req), id(req, 'facilityId'), parse(profileSchema, req.body) as ProfileInput);
  res.locals.auditChanges = result.changes;
  return { ...result.facility, changed: Object.keys(result.changes) };
}));

// PC03: the facility's own cut-off for patients changing or cancelling appointments (null = platform default).
const appointmentRulesSchema = z.object({ patientChangeCutoffHours: z.number().int().min(0).max(72).nullable() }).strict();
router.get('/:facilityId/appointment-rules', requireAuth, handle((req) => getAppointmentRules(actor(req), id(req, 'facilityId'))));
router.put('/:facilityId/appointment-rules', requireAuth, auditActivity, handle(async (req, res) => {
  const result = await setAppointmentRules(actor(req), id(req, 'facilityId'), parse(appointmentRulesSchema, req.body) as { patientChangeCutoffHours: number | null });
  res.locals.auditChanges = result.changes;
  return result.rules;
}));

// FA06: services.
router.get('/:facilityId/services', requireAuth, handle((req) => listServices(actor(req), id(req, 'facilityId'), req.query.includeRetired === 'true')));
router.post('/:facilityId/services', requireAuth, auditActivity, handle((req) => createService(actor(req), id(req, 'facilityId'), parse(serviceSchema, req.body) as ServiceInput)));
router.patch('/:facilityId/services/:serviceId', requireAuth, auditActivity, handle((req) =>
  updateService(actor(req), id(req, 'facilityId'), id(req, 'serviceId'), parse(serviceSchema.partial(), req.body) as Partial<ServiceInput>)));
router.post('/:facilityId/services/:serviceId/submit', requireAuth, auditActivity, handle((req) => submitService(actor(req), id(req, 'facilityId'), id(req, 'serviceId'))));
router.post('/:facilityId/services/:serviceId/retire', requireAuth, auditActivity, handle((req) => retireService(actor(req), id(req, 'facilityId'), id(req, 'serviceId'))));

// FA05: working hours.
router.get('/:facilityId/schedules', requireAuth, handle((req) => listSchedules(actor(req), id(req, 'facilityId'), parse(z.object({
  membershipId: uuid.optional(), status: z.enum(['proposed', 'approved', 'rejected', 'retired']).optional(),
}), req.query) as { membershipId?: string; status?: string })));
router.post('/:facilityId/schedules', requireAuth, auditActivity, handle((req) => proposeSchedule(actor(req), id(req, 'facilityId'), parse(scheduleSchema, req.body) as ScheduleInput)));
router.post('/:facilityId/schedules/:scheduleId/review', requireAuth, auditActivity, handle((req) => {
  const body = parse(decisionSchema, req.body) as { decision: 'approve' | 'reject'; note?: string };
  return reviewSchedule(actor(req), id(req, 'facilityId'), id(req, 'scheduleId'), body.decision, body.note);
}));
router.post('/:facilityId/schedules/:scheduleId/retire', requireAuth, auditActivity, handle((req) => retireSchedule(actor(req), id(req, 'facilityId'), id(req, 'scheduleId'))));

// FA07: appointments at the facility (who and when, never why).
router.get('/:facilityId/appointments', requireAuth, auditRead, handle((req) =>
  listFacilityAppointments(actor(req), id(req, 'facilityId'), parse(appointmentFilterSchema, req.query) as Parameters<typeof listFacilityAppointments>[2])));
router.post('/:facilityId/appointments/:appointmentId/:action', requireAuth, auditActivity, handle((req) => {
  const facilityId = id(req, 'facilityId');
  const appointmentId = id(req, 'appointmentId');
  const action = parse(z.enum(APPOINTMENT_ACTIONS), req.params.action);
  if (action === 'confirm') return confirmFacilityAppointment(actor(req), facilityId, appointmentId);
  if (action === 'no-show') return markFacilityNoShow(actor(req), facilityId, appointmentId);
  if (action === 'check-in') return checkIn(actor(req), facilityId, appointmentId);
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(500) }).strict(), req.body) as { reason: string };
  return cancelFacilityAppointment(actor(req), facilityId, appointmentId, reason);
}));

// FA08: queue.
router.get('/:facilityId/queue', requireAuth, handle((req) => listQueue(actor(req), id(req, 'facilityId'), {
  departmentId: req.query.departmentId ? parse(uuid, req.query.departmentId) : undefined,
  includeClosed: req.query.includeClosed === 'true',
})));
router.post('/:facilityId/queue/:entryId/reassign', requireAuth, auditActivity, handle((req) =>
  reassignQueueEntry(actor(req), id(req, 'facilityId'), id(req, 'entryId'), (parse(z.object({ membershipId: uuid }).strict(), req.body) as { membershipId: string }).membershipId)));
router.post('/:facilityId/queue/:entryId/:action', requireAuth, auditActivity, handle((req) =>
  moveQueueEntry(actor(req), id(req, 'facilityId'), id(req, 'entryId'), parse(z.enum(QUEUE_ACTION_NAMES as [QueueAction, ...QueueAction[]]), req.params.action))));

// FA09-FA11: workload, performance and billing.
router.get('/:facilityId/workload', requireAuth, handle((req) => departmentWorkload(actor(req), id(req, 'facilityId'), req.query.date ? parse(date, req.query.date) : undefined)));
router.get('/:facilityId/reports/performance', requireAuth, handle((req) => {
  const q = parse(z.object({ from: date, to: date }), req.query) as { from: string; to: string };
  return performanceReport(actor(req), id(req, 'facilityId'), q.from, q.to);
}));
router.get('/:facilityId/billing', requireAuth, auditRead, handle((req) => facilityBilling(actor(req), id(req, 'facilityId'), parse(z.object({
  from: date.optional(), to: date.optional(), status: z.enum(['pending', 'paid', 'overdue', 'cancelled', 'refunded']).optional(),
}), req.query) as { from?: string; to?: string; status?: string })));

// FA12: notices sent from this facility and whether they arrived.
router.get('/:facilityId/notifications', requireAuth, handle((req) => listFacilityNotifications(actor(req), id(req, 'facilityId'))));

// FA13: staff access reviews.
router.get('/:facilityId/access-reviews', requireAuth, handle((req) => listAccessReviews(actor(req), id(req, 'facilityId'))));
router.post('/:facilityId/access-reviews', requireAuth, auditActivity, handle((req) => startAccessReview(actor(req), id(req, 'facilityId'))));
router.get('/:facilityId/access-reviews/:reviewId', requireAuth, handle((req) => getAccessReview(actor(req), id(req, 'facilityId'), id(req, 'reviewId'))));
router.post('/:facilityId/access-reviews/:reviewId/items/:membershipId', requireAuth, auditActivity, handle((req) => {
  const body = parse(z.object({ decision: z.enum(['keep', 'remove']), note: optionalText(500) }).strict(), req.body) as { decision: 'keep' | 'remove'; note?: string };
  return decideAccessReviewItem(actor(req), id(req, 'facilityId'), id(req, 'reviewId'), id(req, 'membershipId'), body.decision, body.note);
}));
router.post('/:facilityId/access-reviews/:reviewId/complete', requireAuth, auditActivity, handle((req) =>
  completeAccessReview(actor(req), id(req, 'facilityId'), id(req, 'reviewId'), (parse(z.object({ notes: optionalText(1000) }).strict(), req.body ?? {}) as { notes?: string }).notes)));

// FA14: the facility's audit trail.
router.get('/:facilityId/audit', requireAuth, handle((req) => {
  const q = parse(z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query) as { page: number; limit: number };
  return facilityAuditTrail(actor(req), id(req, 'facilityId'), q.page, q.limit);
}));

router.get('/:facilityId/departments', requireAuth, handle((req) => listDepartments(actor(req), id(req, 'facilityId'))));
router.post('/:facilityId/departments', requireAuth, auditActivity, handle((req) =>
  createDepartment(actor(req), id(req, 'facilityId'), parse(departmentSchema, req.body) as { name: string; code?: string })));
router.patch('/:facilityId/departments/:departmentId', requireAuth, auditActivity, handle((req) =>
  updateDepartment(actor(req), id(req, 'facilityId'), id(req, 'departmentId'), parse(departmentUpdateSchema, req.body))));

router.get('/:facilityId/memberships', requireAuth, auditRead, handle((req) => {
  const status = req.query.status === undefined ? undefined : parse(z.enum(membershipStatusEnum.enumValues), req.query.status);
  return listMemberships(actor(req), id(req, 'facilityId'), status);
}));
router.post('/:facilityId/memberships/invite', requireAuth, auditActivity, handle((req) =>
  inviteMember(actor(req), id(req, 'facilityId'), parse(inviteSchema, req.body) as Parameters<typeof inviteMember>[2])));
router.post('/:facilityId/memberships/request', requireAuth, auditActivity, handle((req) =>
  requestMembership(actor(req), id(req, 'facilityId'), parse(requestSchema, req.body) as Parameters<typeof requestMembership>[2])));
router.patch('/:facilityId/memberships/:membershipId', requireAuth, auditActivity, handle((req) =>
  updateMembership(actor(req), id(req, 'facilityId'), id(req, 'membershipId'), parse(membershipUpdateSchema, req.body))));
router.post('/:facilityId/memberships/:membershipId/:action', requireAuth, auditActivity, handle((req) => {
  const action = parse(z.enum(ACTIONS as [MembershipAction, ...MembershipAction[]]), req.params.action);
  const { reason } = parse(reasonSchema, req.body ?? {});
  return changeMembershipStatus(actor(req), id(req, 'facilityId'), id(req, 'membershipId'), action, reason);
}));

export default router;
