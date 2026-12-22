import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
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
import { getFacilityOrThrow, assertCanViewFacility } from '../services/facility-access.service';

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
const handle = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await fn(req), requestId: req.requestId });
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

// The signed-in user's own memberships and invitations.
router.get('/memberships/mine', requireAuth, handle((req) => listMyMemberships(actor(req))));
router.post('/memberships/:membershipId/accept', requireAuth, auditActivity, handle((req) => acceptInvitation(actor(req), id(req, 'membershipId'))));
router.post('/memberships/:membershipId/leave', requireAuth, auditActivity, handle((req) => leaveMembership(actor(req), id(req, 'membershipId'))));

// One facility.
router.get('/:facilityId', requireAuth, handle(async (req) => {
  const facilityId = id(req, 'facilityId');
  await assertCanViewFacility(actor(req), facilityId);
  const { facility, organizationStatus } = await getFacilityOrThrow(facilityId);
  return { ...facility, organizationStatus };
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
