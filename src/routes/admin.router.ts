import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import * as AdminController from '../controllers/admin.controller';
import { requireAuth } from '../middleware/authMiddleware';
import { requireRole } from '../middleware/roleMiddleware';
import { z } from 'zod';
import { Request, Response, NextFunction } from 'express';
import { adminDashboard } from '../services/dashboard.service';
import { assignDoctorToFacility, createFacility, facilitySettlement, FacilityInput, listFacilities, updateFacility } from '../services/facility.service';
import { createOrganization, getOrganization, listOrganizations, OrganizationInput, updateOrganization } from '../services/organization.service';
import { FACILITY_TYPES } from '../db/schemas/facilities';
import { listPendingRegistrations, recordOperatingLicence, reinstateFacility, reviewRegistration, setFacilityStatus, suspendFacility } from '../services/facility-registry.service';
import { listPendingLabTests, reviewLabTest } from '../services/laboratory.service';
import { listPendingServices, reviewService } from '../services/facility-catalogue.service';
import { ORGANIZATION_TYPES } from '../db/schemas/organizations';
import { listRefunds } from '../services/refund.service';
import { paymentService } from '../services/payment.service';
import { getReconciliationRun, listReconciliationRuns, runReconciliation } from '../services/reconciliation.service';
import { ValidationError } from '../utils/errors';
import { districtSchema } from '../utils/rwanda-locations';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { resolveLocationReview, type LocationReviewDecision } from '../services/location-review.service';

const facilityFields = {
  organizationId: z.string().uuid(),
  name: z.string().min(2).max(255),
  facilityType: z.enum(FACILITY_TYPES),
  registrationNumber: z.string().min(3).max(100),
  district: districtSchema.optional(),
  contactEmail: z.string().email().optional(),
  contactPhone: z.string().max(20).optional(),
  settlementAccountRef: z.string().max(255).optional(),
};
const createFacilitySchema = z.object(facilityFields);
const updateFacilitySchema = z
  .object({ ...facilityFields, verificationStatus: z.enum(['pending', 'verified', 'rejected', 'suspended']) })
  .partial();
const assignDoctorSchema = z.object({ facilityId: z.string().uuid().nullable() });
const reviewSchema = z.object({ decision: z.enum(['approve', 'reject']), note: z.string().trim().max(1000).optional() }).strict();
const adminActor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });

// PF07: organizations
const organizationFields = {
  name: z.string().trim().min(2).max(255),
  registrationNumber: z.string().trim().min(3).max(100),
  organizationType: z.enum(ORGANIZATION_TYPES).optional(),
  district: districtSchema.optional(),
  contactEmail: z.string().email().optional(),
  contactPhone: z.string().max(20).optional(),
};
const createOrganizationSchema = z.object(organizationFields).strict();
const updateOrganizationSchema = z
  .object({ ...organizationFields, status: z.enum(['pending', 'active', 'suspended', 'closed']) })
  .partial()
  .strict();
const uuidParam = (value: string, name: string) => {
  if (!z.string().uuid().safeParse(value).success) throw new ValidationError(`Invalid ${name}`);
  return value;
};

const parseBody = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await fn(req, res);
    res.json({ success: true, data, requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};


const router = Router();
const adminOnly = [requireAuth, requireRole(['admin', 'super_admin']), auditActivity];

router.get('/users', adminOnly, AdminController.listUsers);
router.get('/users/:user_id', adminOnly, AdminController.getUser);
router.patch('/users/:user_id', adminOnly, AdminController.updateUser);
router.patch('/users/:user_id/status', adminOnly, AdminController.updateUserStatus);
router.delete('/users/:user_id', adminOnly, AdminController.deleteUser);

router.get('/metrics/overview', adminOnly, AdminController.getSystemMetrics);
router.get('/settings', adminOnly, AdminController.getSystemSettings);
router.patch('/settings', adminOnly, AdminController.updateSystemSettings);
// AD09: reading the audit trail is itself audited.
router.get('/audit-logs', requireAuth, requireRole(['admin', 'super_admin']), auditRead, AdminController.getAuditLogs);
router.post('/reports/generate', adminOnly, AdminController.triggerReportGeneration);

// Admin dashboard: real counts, revenue and queues.
router.get('/dashboard', ...adminOnly, handle(() => adminDashboard()));

// Facilities (provider verification and settlement references).
router.get('/facilities', ...adminOnly, handle(() => listFacilities()));
router.post('/facilities', ...adminOnly, handle(async (req) => createFacility(parseBody(createFacilitySchema, req.body) as FacilityInput)));
// FA01/FA15: a status change goes through the same rules as the review and suspension routes.
router.patch('/facilities/:facilityId', ...adminOnly, handle(async (req) => {
  const facilityId = uuidParam(req.params.facilityId, 'facility id');
  const { verificationStatus, statusReason, ...details } = parseBody(updateFacilitySchema.extend({ statusReason: z.string().trim().max(500).optional() }), req.body) as Partial<FacilityInput> & {
    verificationStatus?: 'pending' | 'verified' | 'rejected' | 'suspended';
    statusReason?: string;
  };
  let facility = Object.keys(details).length ? await updateFacility(facilityId, details) : undefined;
  if (verificationStatus) facility = await setFacilityStatus(adminActor(req), facilityId, verificationStatus, statusReason);
  return facility ?? (await updateFacility(facilityId, {}));
}));
// FA01: self-registered facilities waiting for review.
router.get('/facility-registrations', ...adminOnly, handle(() => listPendingRegistrations()));
router.post('/facilities/:facilityId/review', ...adminOnly, handle(async (req) => {
  const body = parseBody(reviewSchema, req.body) as { decision: 'approve' | 'reject'; note?: string };
  return reviewRegistration(adminActor(req), uuidParam(req.params.facilityId, 'facility id'), body.decision, body.note);
}));
// FA15: suspend and reinstate, with a reason.
router.post('/facilities/:facilityId/suspend', ...adminOnly, handle(async (req) =>
  suspendFacility(adminActor(req), uuidParam(req.params.facilityId, 'facility id'), (parseBody(z.object({ reason: z.string().trim().min(3).max(500) }).strict(), req.body) as { reason: string }).reason)));
router.post('/facilities/:facilityId/reinstate', ...adminOnly, handle(async (req) =>
  reinstateFacility(adminActor(req), uuidParam(req.params.facilityId, 'facility id'), (parseBody(z.object({ note: z.string().trim().max(1000).optional() }).strict(), req.body ?? {}) as { note?: string }).note)));
// PH01/LAB01: record a pharmacy's or laboratory's renewed operating licence.
router.post('/facilities/:facilityId/licence', ...adminOnly, handle(async (req, res) => {
  const body = parseBody(z.object({
    licenceNumber: z.string().trim().min(2).max(100),
    licenceIssuer: z.string().trim().min(2).max(200),
    licenceExpiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    licenceDocumentRef: z.string().trim().max(300).optional(),
  }).strict(), req.body) as { licenceNumber: string; licenceIssuer: string; licenceExpiresOn: string; licenceDocumentRef?: string };
  const result = await recordOperatingLicence(adminActor(req), uuidParam(req.params.facilityId, 'facility id'), body);
  res.locals.auditChanges = result.changes;
  return result.facility;
}));
// LAB02: laboratory tests waiting for approval.
router.get('/lab-tests/pending', ...adminOnly, handle(() => listPendingLabTests()));
router.post('/lab-tests/:testId/review', ...adminOnly, handle(async (req) => {
  const body = parseBody(reviewSchema, req.body) as { decision: 'approve' | 'reject'; note?: string };
  return reviewLabTest(adminActor(req), uuidParam(req.params.testId, 'test id'), body.decision, body.note);
}));
// FA06: services waiting for approval.
router.get('/facility-services/pending', ...adminOnly, handle(() => listPendingServices()));
router.post('/facility-services/:serviceId/review', ...adminOnly, handle(async (req) => {
  const body = parseBody(reviewSchema, req.body) as { decision: 'approve' | 'reject'; note?: string };
  return reviewService(adminActor(req), uuidParam(req.params.serviceId, 'service id'), body.decision, body.note);
}));
router.get('/facilities/:facilityId/settlement', ...adminOnly, handle(async (req) => facilitySettlement(req.params.facilityId)));
router.put('/doctors/:doctorId/facility', ...adminOnly, handle(async (req) => assignDoctorToFacility(req.params.doctorId, (parseBody(assignDoctorSchema, req.body) as { facilityId: string | null }).facilityId, req.user!.userId)));

// Organizations (PF07). A suspended or closed organization's facilities give their staff no access.
router.get('/organizations', ...adminOnly, handle(() => listOrganizations()));
router.post('/organizations', ...adminOnly, handle(async (req) => createOrganization(parseBody(createOrganizationSchema, req.body) as OrganizationInput)));
router.get('/organizations/:organizationId', ...adminOnly, handle(async (req) => getOrganization(uuidParam(req.params.organizationId, 'organization id'))));
router.patch('/organizations/:organizationId', ...adminOnly, handle(async (req) => updateOrganization(
  uuidParam(req.params.organizationId, 'organization id'),
  parseBody(updateOrganizationSchema, req.body) as Parameters<typeof updateOrganization>[1],
)));

// Refund queue and reconciliation (PAY-07).
router.get('/refunds', ...adminOnly, handle((req) => listRefunds(typeof req.query.status === 'string' ? req.query.status : undefined)));
// 0030: district values from before the official list that did not match any of the 30 districts.
// They were kept as they were; the facility or organization should be given a district from the list.
router.get('/location-reviews', ...adminOnly, handle(async () => db.execute(sql`
  SELECT r.review_id AS "reviewId", r.table_name AS "tableName", r.row_id AS "rowId", r.column_name AS "columnName",
    r.old_value AS "oldValue", r.created_at AS "createdAt",
    coalesce(f.name, o.name) AS "name",
    CASE WHEN r.column_name = 'district' THEN coalesce(f.district, o.district) = r.old_value
         ELSE f.delivery_districts ? r.old_value END AS "stillPresent"
  FROM location_reviews r
  LEFT JOIN facilities f ON r.table_name = 'facilities' AND f.facility_id = r.row_id
  LEFT JOIN organizations o ON r.table_name = 'organizations' AND o.organization_id = r.row_id
  WHERE r.resolved_at IS NULL ORDER BY r.created_at LIMIT 500`)));
// Resolve one: give the record a district from the list, remove the old value, or keep it as it is.
const resolveLocationReviewSchema = z.object({
  action: z.enum(['set_district', 'remove', 'keep']),
  district: districtSchema.optional(),
}).strict().refine((b) => b.action !== 'set_district' || !!b.district, { message: 'Choose a district', path: ['district'] });
router.post('/location-reviews/:reviewId/resolve', ...adminOnly, handle(async (req, res) => {
  const result = await resolveLocationReview(uuidParam(req.params.reviewId, 'review id'), parseBody(resolveLocationReviewSchema, req.body) as LocationReviewDecision);
  if (result.changed) res.locals.auditChanges = { [result.columnName]: { from: result.oldValue, to: result.newValue } };
  return result;
}));

// Payment attempts with their provider (Pesapal, MTN MoMo, Airtel Money, demo).
router.get('/payments', ...adminOnly, handle((req) => {
  const q = z.object({
    provider: z.enum(['pesapal', 'demo', 'mtn_momo', 'airtel_money']).optional(),
    status: z.enum(['pending', 'completed', 'failed', 'reversed', 'invalid']).optional(),
  }).safeParse(req.query);
  if (!q.success) throw new ValidationError('Invalid filter');
  return paymentService.listPayments(q.data);
}));
router.post('/reconciliation/runs', ...adminOnly, handle((req) => runReconciliation(req.user!.userId)));
router.get('/reconciliation/runs', ...adminOnly, handle(() => listReconciliationRuns()));
router.get('/reconciliation/runs/:runId', ...adminOnly, handle(async (req) => {
  const run = await getReconciliationRun(req.params.runId);
  if (!run) throw new ValidationError('Reconciliation run not found');
  return run;
}));

export default router;
