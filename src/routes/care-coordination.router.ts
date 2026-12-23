import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { activatePartner, createPartner, listPartners, suspendPartner, updatePartner } from '../services/integration-partner.service';
import {
  addCoverage,
  checkWithInsurer,
  coverageChecks,
  listInsurers,
  patientCoverages,
  recordManualCheck,
  removeCoverage,
  saveInsurer,
  updateCoverage,
  verificationQueue,
} from '../services/insurance.service';
import { actOnClaim, claimableInvoices, claimDetail, createClaim, listClaims, reconciliation, type ClaimAction } from '../services/claims.service';
import { getCostSplit, setCostSplit } from '../services/cost-split.service';
import { decideSponsor, myProfile, sponsorHistory, submitProfile, verificationQueue as sponsorQueue } from '../services/sponsor-verification.service';
import { checkIdentityWithProvider, identityDetail, identityStatus, recordManualIdentityCheck, revokeIdentityCheck } from '../services/identity.service';
import { partnerDispatchEvent } from '../services/dispatch.service';

// Section 13: care coordination and external integrations.
//   /api/v1/admin/integrations/...   partner register (CC09, CC12, CC13)
//   /api/v1/admin/insurers           insurer list (CC08)
//   /api/v1/insurers                 active insurers, for patients
//   /api/v1/insurance/...            coverages and their checks (CC08, CC09)
//   /api/v1/claims/...               claims and reconciliation (CC10)
//   /api/v1/sponsor-profile          the sponsor's own details (CC04)
//   /api/v1/admin/sponsors/...       sponsor verification (CC04)
//   /api/v1/identity/me, /api/v1/admin/identity/...  identity checks (CC12)
//   /api/v1/integrations/emergency/:partnerId/events  signed partner calls (CC13)
// Emergency dispatch requests are on the emergency router, next to the cases they belong to.

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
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
const created = (res: Response) => res.status(201);

const admin = [requireAuth, requireRole(['admin', 'super_admin'])];
const staffish = [requireAuth, requireRole(['admin', 'super_admin', 'staff', 'nurse', 'doctor'])];

export const careCoordinationRouter = Router();
const r = careCoordinationRouter;

// ------------------------------------------------------------------ partners
const partnerBody = z.object({
  kind: z.enum(['insurance_eligibility', 'identity', 'emergency_dispatch']).optional(),
  name: z.string().trim().min(2).max(200).optional(),
  channel: z.enum(['api', 'phone']).optional(),
  endpoint: z.string().trim().max(500).nullable().optional(),
  secretEnv: z.string().trim().max(100).nullable().optional(),
  contactPhone: z.string().trim().max(30).nullable().optional(),
});
r.get('/admin/integrations/partners', ...admin, wrap((req) =>
  listPartners(parse(z.enum(['insurance_eligibility', 'identity', 'emergency_dispatch']).optional(), req.query.kind))));
r.post('/admin/integrations/partners', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(partnerBody.extend({ kind: partnerBody.shape.kind.unwrap(), name: z.string().trim().min(2).max(200) }), req.body);
  created(res);
  return createPartner(actor(req), body);
}));
r.patch('/admin/integrations/partners/:partnerId', ...admin, auditActivity, wrap((req) =>
  updatePartner(id(req, 'partnerId'), parse(partnerBody.omit({ kind: true }), req.body))));
r.post('/admin/integrations/partners/:partnerId/activate', ...admin, auditActivity, wrap((req) =>
  activatePartner(actor(req), id(req, 'partnerId'), parse(z.object({ agreementReference: z.string().trim().min(3).max(200), password: z.string().max(200).optional() }), req.body) as { agreementReference: string; password?: string })));
r.post('/admin/integrations/partners/:partnerId/suspend', ...admin, auditActivity, wrap((req) =>
  suspendPartner(id(req, 'partnerId'), parse(z.object({ reason: z.string().trim().min(5).max(500) }), req.body).reason)));

// ------------------------------------------------------------------ insurers
const insurerBody = z.object({
  name: z.string().trim().min(2).max(200),
  kind: z.enum(['public', 'community', 'private', 'other']),
  active: z.boolean().optional(),
  eligibilityPartnerId: uuid.nullable().optional(),
  // 0030: a DRAFT co-payment rule (owners have not decided any); null removes it.
  copayRule: z.object({
    kind: z.enum(['patient_percent', 'patient_fixed']),
    value: z.number().min(0).max(100_000_000),
    note: z.string().trim().max(300).nullable().optional(),
  }).nullable().optional(),
});
type InsurerInput = Parameters<typeof saveInsurer>[0];
r.get('/insurers', requireAuth, wrap(() => listInsurers(false)));
r.get('/admin/insurers', ...admin, wrap(() => listInsurers(true)));
r.post('/admin/insurers', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(insurerBody, req.body) as InsurerInput;
  created(res);
  return saveInsurer(body);
}));
r.patch('/admin/insurers/:insurerId', ...admin, auditActivity, wrap((req) => saveInsurer({ ...(parse(insurerBody, req.body) as InsurerInput), insurerId: id(req, 'insurerId') })));

// ------------------------------------------------------------------ coverages
const coverageBody = z.object({
  insurerId: uuid,
  memberNumber: z.string().trim().min(2).max(100),
  policyNumber: z.string().trim().max(100).optional(),
  groupNumber: z.string().trim().max(100).optional(),
  holder: z.enum(['self', 'family_member', 'employer']).optional(),
  validFrom: date.optional(),
  validTo: date.optional(),
  // 0030: Mutuelle de Santé only (required there): the household head and the coverage year.
  householdHeadName: z.string().trim().max(200).nullable().optional(),
  coverageYear: z.string().trim().regex(/^\d{4}(\/\d{4})?$/, 'Use a year such as 2026 or 2026/2027').nullable().optional(),
});
const patientOnly = [requireAuth, requireRole(['patient'])];
r.get('/insurance/coverages', ...patientOnly, wrap((req) => patientCoverages(actor(req), req.user!.userId)));
r.post('/insurance/coverages', ...patientOnly, auditActivity, wrap(async (req, res) => {
  const body = parse(coverageBody, req.body);
  created(res);
  return addCoverage(req.user!.userId, body as Parameters<typeof addCoverage>[1]);
}));
r.patch('/insurance/coverages/:coverageId', ...patientOnly, auditActivity, wrap((req) =>
  updateCoverage(req.user!.userId, id(req, 'coverageId'), parse(coverageBody.partial().extend({ validFrom: date.nullable().optional(), validTo: date.nullable().optional() }), req.body) as Parameters<typeof updateCoverage>[2])));
r.delete('/insurance/coverages/:coverageId', ...patientOnly, auditActivity, wrap((req) => removeCoverage(req.user!.userId, id(req, 'coverageId'))));
// The patient or staff ask the insurer's approved eligibility service.
r.post('/insurance/coverages/:coverageId/check', requireAuth, auditActivity, wrap((req) =>
  checkWithInsurer(actor(req), id(req, 'coverageId'), parse(z.object({ serviceDate: date.optional() }), req.body ?? {}).serviceDate)));
r.get('/insurance/coverages/:coverageId/verifications', requireAuth, wrap((req) => coverageChecks(actor(req), id(req, 'coverageId'))));
// Staff: a patient's coverages, the queue of unverified ones, and recording a check made with the insurer.
r.get('/insurance/patients/:patientId/coverages', ...staffish, auditRead, wrap((req) => patientCoverages(actor(req), id(req, 'patientId'), true)));
r.get('/insurance/verification-queue', ...staffish, wrap((req) => verificationQueue(actor(req))));
r.post('/insurance/coverages/:coverageId/verifications', ...staffish, auditActivity, wrap((req) =>
  recordManualCheck(actor(req), id(req, 'coverageId'), parse(z.object({
    method: z.enum(['phone', 'insurer_portal', 'card_seen', 'letter']),
    result: z.enum(['eligible', 'not_eligible', 'unknown']),
    coveredFrom: date.optional(),
    coveredTo: date.optional(),
    reference: z.string().trim().max(200).optional(),
    note: z.string().trim().max(1000).optional(),
  }), req.body) as Parameters<typeof recordManualCheck>[2])));

// ------------------------------------------------------------------ claims
r.get('/claims', requireAuth, wrap((req) => {
  const q = parse(z.object({ status: z.string().max(30).optional(), facilityId: uuid.optional(), patientId: uuid.optional() }), req.query);
  return listClaims(actor(req), { status: q.status, facilityId: q.facilityId, patientUserId: q.patientId });
}));
r.get('/claims/claimable', requireAuth, wrap((req) => claimableInvoices(actor(req), parse(uuid, req.query.patientId))));
r.get('/claims/reconciliation', requireAuth, wrap((req) => reconciliation(actor(req), parse(uuid.optional(), req.query.facilityId))));
// 0030: a bill split between the insurer (for example Mutuelle de Santé) and the patient.
r.get('/claims/invoices/:invoiceId/cost-split', requireAuth, wrap((req) =>
  getCostSplit(actor(req), id(req, 'invoiceId'), parse(uuid.optional(), req.query.coverageId))));
r.put('/claims/invoices/:invoiceId/cost-split', requireAuth, auditActivity, wrap((req) =>
  setCostSplit(actor(req), id(req, 'invoiceId'), parse(z.object({
    coverageId: uuid.nullable(),
    insurerShare: z.number().min(0).max(99_999_999).nullable(),
    patientShare: z.number().min(0).max(99_999_999).nullable(),
    note: z.string().trim().max(300).optional(),
  }).strict(), req.body) as Parameters<typeof setCostSplit>[2])));
r.post('/claims', requireAuth, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({ invoiceId: uuid, coverageId: uuid, amountClaimed: z.number().positive().max(100_000_000) }), req.body);
  const claim = await createClaim(actor(req), body as Parameters<typeof createClaim>[1]);
  created(res);
  return claim;
}));
r.get('/claims/:claimId', requireAuth, wrap((req) => claimDetail(actor(req), id(req, 'claimId'))));
r.post('/claims/:claimId/actions', requireAuth, auditActivity, wrap((req) => actOnClaim(actor(req), id(req, 'claimId'), parse(z.discriminatedUnion('action', [
  z.object({ action: z.literal('submit'), insurerReference: z.string().trim().min(1).max(200) }),
  z.object({ action: z.literal('acknowledge'), note: z.string().trim().max(1000).optional() }),
  z.object({ action: z.literal('approve'), amountApproved: z.number().positive(), note: z.string().trim().max(1000).optional() }),
  z.object({ action: z.literal('reject'), note: z.string().trim().min(5).max(1000) }),
  z.object({ action: z.literal('record_payment'), amountPaid: z.number().positive(), note: z.string().trim().max(1000).optional() }),
  z.object({ action: z.literal('cancel'), note: z.string().trim().min(5).max(1000) }),
]), req.body) as ClaimAction)));

// ------------------------------------------------------------------ sponsors
const sponsorOnly = [requireAuth, requireRole(['sponsor'])];
r.get('/sponsor-profile', ...sponsorOnly, wrap((req) => myProfile(req.user!.userId)));
r.put('/sponsor-profile', ...sponsorOnly, auditActivity, wrap((req) => submitProfile(req.user!.userId, parse(z.object({
  sponsorType: z.enum(['individual', 'organization']),
  organizationName: z.string().trim().max(200).optional(),
  registrationNumber: z.string().trim().max(100).optional(),
  country: z.string().trim().length(2).optional(),
  evidenceReference: z.string().trim().max(300).optional(),
}), req.body) as Parameters<typeof submitProfile>[1])));
r.get('/admin/sponsors', ...admin, wrap((req) =>
  sponsorQueue(parse(z.enum(['unverified', 'pending', 'verified', 'rejected', 'suspended', 'all']).default('pending'), req.query.status))));
r.get('/admin/sponsors/:userId/history', ...admin, wrap((req) => sponsorHistory(id(req, 'userId'))));
r.post('/admin/sponsors/:userId/decision', ...admin, auditActivity, wrap((req) => {
  const body = parse(z.object({ decision: z.enum(['verify', 'reject', 'suspend', 'reinstate']), note: z.string().trim().max(1000).optional() }), req.body);
  return decideSponsor(req.user!.userId, id(req, 'userId'), body.decision, body.note);
}));

// ------------------------------------------------------------------ identity
const docBody = { documentType: z.enum(['national_id', 'passport', 'refugee_id']), documentNumber: z.string().trim().min(5).max(40) };
r.get('/identity/me', requireAuth, wrap((req) => identityStatus(req.user!.userId)));
r.get('/admin/identity/:userId', ...admin, auditRead, wrap((req) => identityDetail(id(req, 'userId'))));
r.post('/admin/identity/:userId/checks', ...admin, auditActivity, wrap((req) =>
  recordManualIdentityCheck(req.user!.userId, id(req, 'userId'), parse(z.object({
    ...docBody,
    result: z.enum(['verified', 'not_matched']),
    reference: z.string().trim().max(200).optional(),
    note: z.string().trim().max(1000).optional(),
  }), req.body) as Parameters<typeof recordManualIdentityCheck>[2])));
r.post('/admin/identity/:userId/provider-checks', ...admin, auditActivity, wrap((req) =>
  checkIdentityWithProvider(req.user!.userId, id(req, 'userId'), parse(z.object({ ...docBody, partnerId: uuid }), req.body) as Parameters<typeof checkIdentityWithProvider>[2])));
r.post('/admin/identity/checks/:verificationId/revoke', ...admin, auditActivity, wrap((req) =>
  revokeIdentityCheck(req.user!.userId, id(req, 'verificationId'), parse(z.object({ reason: z.string().trim().min(5).max(500) }), req.body).reason)));

// ------------------------------------------------------------------ signed partner calls
r.post('/integrations/emergency/:partnerId/events', wrap((req) =>
  partnerDispatchEvent(
    id(req, 'partnerId'),
    { timestamp: req.header('x-isanomed-timestamp') ?? undefined, signature: req.header('x-isanomed-signature') ?? undefined },
    ((req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from('')).toString('utf8'),
    (req.body ?? {}) as Record<string, unknown>,
  )));
