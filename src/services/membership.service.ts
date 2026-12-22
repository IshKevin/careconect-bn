import { and, desc, eq, ne } from 'drizzle-orm';
import { db } from '../config/database';
import { departments, facilities, facilityMemberships, organizations, userProfiles, users } from '../db/schemas';
import type { FacilityMembership, MembershipRole, MembershipStatus } from '../db/schemas/organizations';
import {
  assertCanManageFacility,
  assertCanViewFacility,
  FacilityActor,
  getFacilityOrThrow,
  isPlatformAdmin,
} from './facility-access.service';
import { assertDepartmentInFacility } from './department.service';
import { emailMatches } from './auth.service';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';

// PF10: staff membership of a facility.
//
//   invite (facility admin)  -> invited          -> accept (invitee) -> active
//   request (staff member)   -> pending_approval -> approve (admin)  -> active
//   active <-> suspended (admin);  any -> removed (admin, or the member leaving)
//
// Facility admins manage their own facility, but cannot grant or change the facility_admin role,
// nor act on their own membership: only platform admins can, so nobody raises their own privileges.

export type MembershipAction = 'approve' | 'suspend' | 'reactivate' | 'remove';

const TRANSITIONS: Record<MembershipAction, { from: MembershipStatus[]; to: MembershipStatus }> = {
  approve: { from: ['pending_approval'], to: 'active' },
  suspend: { from: ['active'], to: 'suspended' },
  reactivate: { from: ['suspended'], to: 'active' },
  remove: { from: ['invited', 'pending_approval', 'active', 'suspended'], to: 'removed' },
};

const memberColumns = {
  membership: facilityMemberships,
  email: users.email,
  userType: users.userType,
  accountStatus: users.accountStatus,
  firstName: userProfiles.firstName,
  lastName: userProfiles.lastName,
  departmentName: departments.name,
};

export const listMemberships = async (actor: FacilityActor, facilityId: string, status?: MembershipStatus) => {
  await assertCanViewFacility(actor, facilityId);
  const conditions = [eq(facilityMemberships.facilityId, facilityId)];
  conditions.push(status ? eq(facilityMemberships.status, status) : ne(facilityMemberships.status, 'removed'));
  const rows = await db
    .select(memberColumns)
    .from(facilityMemberships)
    .innerJoin(users, eq(users.userId, facilityMemberships.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, facilityMemberships.userId))
    .leftJoin(departments, eq(departments.departmentId, facilityMemberships.departmentId))
    .where(and(...conditions))
    .orderBy(desc(facilityMemberships.updatedAt));
  return rows.map(({ membership, ...person }) => ({ ...membership, ...person }));
};

/** The signed-in user's memberships and invitations, with whether each currently gives access. */
export const listMyMemberships = async (actor: FacilityActor) => {
  const rows = await db
    .select({
      membership: facilityMemberships,
      facilityName: facilities.name,
      facilityType: facilities.facilityType,
      facilityStatus: facilities.verificationStatus,
      organizationName: organizations.name,
      organizationStatus: organizations.status,
      departmentName: departments.name,
    })
    .from(facilityMemberships)
    .innerJoin(facilities, eq(facilities.facilityId, facilityMemberships.facilityId))
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .leftJoin(departments, eq(departments.departmentId, facilityMemberships.departmentId))
    .where(and(eq(facilityMemberships.userId, actor.userId), ne(facilityMemberships.status, 'removed')))
    .orderBy(facilities.name);
  return rows.map(({ membership, ...rest }) => ({
    ...membership,
    ...rest,
    givesAccess: membership.status === 'active' && rest.facilityStatus === 'verified' && rest.organizationStatus === 'active',
  }));
};

const assertRoleFitsAccount = (role: MembershipRole, userType: string) => {
  // A doctor membership is only for an account that is a registered doctor (licence checked at creation).
  if (role === 'doctor' && userType !== 'doctor') {
    throw new ValidationError('Only a registered doctor account can hold the doctor role');
  }
  if (userType === 'sponsor') {
    throw new ValidationError('Sponsor accounts cannot be facility staff');
  }
};

const assertMayGrantRole = (actor: FacilityActor, role: MembershipRole) => {
  if (role === 'facility_admin' && !isPlatformAdmin(actor)) {
    throw new AuthorizationError('Only platform administrators can grant the facility admin role');
  }
};

const insertMembership = async (values: typeof facilityMemberships.$inferInsert) => {
  try {
    const [created] = await db.insert(facilityMemberships).values(values).returning();
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This person already has a membership or invitation at this facility');
    throw error;
  }
};

export const inviteMember = async (
  actor: FacilityActor,
  facilityId: string,
  input: { email: string; role: MembershipRole; departmentId?: string },
) => {
  const { facility } = await assertCanManageFacility(actor, facilityId);
  if (facility.verificationStatus === 'rejected' || facility.verificationStatus === 'suspended') {
    throw new ValidationError(`Staff cannot be invited to a ${facility.verificationStatus} facility`);
  }
  assertMayGrantRole(actor, input.role);
  if (input.departmentId) await assertDepartmentInFacility(input.departmentId, facilityId);

  const [invitee] = await db
    .select({ userId: users.userId, userType: users.userType, accountStatus: users.accountStatus })
    .from(users)
    .where(emailMatches(input.email))
    .limit(1);
  if (!invitee || invitee.accountStatus !== 'active') {
    throw new NotFoundError('An active account with this email');
  }
  assertRoleFitsAccount(input.role, invitee.userType);

  return insertMembership({
    facilityId,
    userId: invitee.userId,
    departmentId: input.departmentId ?? null,
    role: input.role,
    status: 'invited',
    invitedBy: actor.userId,
    invitedAt: new Date(),
  });
};

/** A staff member asks to join a facility; a facility admin approves it. */
export const requestMembership = async (
  actor: FacilityActor,
  facilityId: string,
  input: { role: MembershipRole; departmentId?: string },
) => {
  const { facility, organizationStatus } = await getFacilityOrThrow(facilityId);
  if (facility.verificationStatus !== 'verified' || organizationStatus !== 'active') {
    throw new ValidationError('You can only ask to join a verified facility of an active organization');
  }
  if (input.role === 'facility_admin') {
    throw new AuthorizationError('The facility admin role is granted by platform administrators');
  }
  assertRoleFitsAccount(input.role, actor.userType);
  if (input.departmentId) await assertDepartmentInFacility(input.departmentId, facilityId);

  return insertMembership({
    facilityId,
    userId: actor.userId,
    departmentId: input.departmentId ?? null,
    role: input.role,
    status: 'pending_approval',
  });
};

const loadMembership = async (facilityId: string, membershipId: string) => {
  const [membership] = await db
    .select()
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.facilityId, facilityId)))
    .limit(1);
  if (!membership) throw new NotFoundError('Membership');
  return membership;
};

// Facility admins may not act on themselves or on other facility admins; platform admins may.
const assertMayActOn = (actor: FacilityActor, membership: FacilityMembership) => {
  if (isPlatformAdmin(actor)) return;
  if (membership.userId === actor.userId) {
    throw new AuthorizationError('You cannot change your own membership; ask a platform administrator');
  }
  if (membership.role === 'facility_admin') {
    throw new AuthorizationError('Only platform administrators can change a facility admin’s membership');
  }
};

/** Applies an admin action; conditional on the current status, so two admins cannot race past each other. */
export const changeMembershipStatus = async (
  actor: FacilityActor,
  facilityId: string,
  membershipId: string,
  action: MembershipAction,
  reason?: string,
) => {
  await assertCanManageFacility(actor, facilityId);
  const membership = await loadMembership(facilityId, membershipId);
  assertMayActOn(actor, membership);

  const transition = TRANSITIONS[action];
  if (!transition.from.includes(membership.status)) {
    throw new ConflictError(`A membership that is ${membership.status.replace(/_/g, ' ')} cannot be ${action === 'remove' ? 'removed' : `${action}d`}`);
  }

  const now = new Date();
  const [updated] = await db
    .update(facilityMemberships)
    .set({
      status: transition.to,
      statusChangedBy: actor.userId,
      statusChangedAt: now,
      statusReason: reason ?? null,
      ...(action === 'approve' && { approvedBy: actor.userId, approvedAt: now }),
      updatedAt: now,
    })
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.status, membership.status)))
    .returning();
  if (!updated) throw new ConflictError('The membership changed in the meantime; reload and try again');
  return updated;
};

export const updateMembership = async (
  actor: FacilityActor,
  facilityId: string,
  membershipId: string,
  input: { role?: MembershipRole; departmentId?: string | null },
) => {
  await assertCanManageFacility(actor, facilityId);
  const membership = await loadMembership(facilityId, membershipId);
  assertMayActOn(actor, membership);
  if (membership.status === 'removed') throw new ConflictError('A removed membership cannot be changed');

  if (input.role) {
    assertMayGrantRole(actor, input.role);
    const [member] = await db.select({ userType: users.userType }).from(users).where(eq(users.userId, membership.userId)).limit(1);
    assertRoleFitsAccount(input.role, member?.userType ?? '');
  }
  if (input.departmentId) await assertDepartmentInFacility(input.departmentId, facilityId);

  const [updated] = await db
    .update(facilityMemberships)
    .set({
      ...(input.role && { role: input.role }),
      ...(input.departmentId !== undefined && { departmentId: input.departmentId }),
      updatedAt: new Date(),
    })
    .where(eq(facilityMemberships.membershipId, membershipId))
    .returning();
  return updated;
};

const loadOwnMembership = async (actor: FacilityActor, membershipId: string) => {
  const [membership] = await db
    .select()
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.userId, actor.userId)))
    .limit(1);
  if (!membership) throw new NotFoundError('Membership');
  return membership;
};

/** The invited person accepts. */
export const acceptInvitation = async (actor: FacilityActor, membershipId: string) => {
  const membership = await loadOwnMembership(actor, membershipId);
  if (membership.status !== 'invited') throw new ConflictError('There is no open invitation to accept');
  const { facility } = await getFacilityOrThrow(membership.facilityId);
  if (facility.verificationStatus === 'rejected' || facility.verificationStatus === 'suspended') {
    throw new ValidationError(`This facility is ${facility.verificationStatus}`);
  }

  const now = new Date();
  const [updated] = await db
    .update(facilityMemberships)
    .set({ status: 'active', approvedBy: membership.invitedBy, approvedAt: now, statusChangedBy: actor.userId, statusChangedAt: now, updatedAt: now })
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.status, 'invited')))
    .returning();
  if (!updated) throw new ConflictError('There is no open invitation to accept');
  return updated;
};

/** The member declines an invitation, withdraws a request, or leaves the facility. */
export const leaveMembership = async (actor: FacilityActor, membershipId: string) => {
  const membership = await loadOwnMembership(actor, membershipId);
  if (membership.status === 'removed') throw new ConflictError('This membership has already ended');
  const now = new Date();
  const [updated] = await db
    .update(facilityMemberships)
    .set({ status: 'removed', statusChangedBy: actor.userId, statusChangedAt: now, statusReason: 'left by member', updatedAt: now })
    .where(eq(facilityMemberships.membershipId, membershipId))
    .returning();
  return updated;
};

/** Keeps the doctor's settlement facility and their membership in step: assigning makes them an active member. */
export const ensureDoctorMembership = async (userId: string, facilityId: string, actorUserId: string) => {
  const [open] = await db
    .select()
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.facilityId, facilityId), eq(facilityMemberships.userId, userId), ne(facilityMemberships.status, 'removed')))
    .limit(1);
  const now = new Date();
  if (!open) {
    await insertMembership({
      facilityId, userId, role: 'doctor', status: 'active',
      approvedBy: actorUserId, approvedAt: now, statusChangedBy: actorUserId, statusChangedAt: now,
    });
  } else if (open.status !== 'active') {
    await db
      .update(facilityMemberships)
      .set({ status: 'active', approvedBy: actorUserId, approvedAt: now, statusChangedBy: actorUserId, statusChangedAt: now, updatedAt: now })
      .where(eq(facilityMemberships.membershipId, open.membershipId));
  }
};
