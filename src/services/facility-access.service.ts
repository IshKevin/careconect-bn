import { and, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { facilities, facilityMemberships, organizations, users } from '../db/schemas';
import type { FacilityMembership, MembershipRole } from '../db/schemas/organizations';
import { AuthorizationError, NotFoundError, ValidationError } from '../utils/errors';

// Who may act inside a facility. Read from the database on every call (never cached or put in a
// token), so suspending a member, a facility or an organization takes effect on the next request.

export interface FacilityActor {
  userId: string;
  userType: string;
}

export const isPlatformAdmin = (actor: FacilityActor) => actor.userType === 'admin' || actor.userType === 'super_admin';

export const getFacilityOrThrow = async (facilityId: string) => {
  const [row] = await db
    .select({ facility: facilities, organizationStatus: organizations.status })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(eq(facilities.facilityId, facilityId))
    .limit(1);
  if (!row) throw new NotFoundError('Facility');
  return row;
};

/**
 * The membership that currently gives this user access to the facility, or null. A membership only
 * counts while it, the account, the facility (verified) and the organization (active) are all in good standing.
 */
export const getEffectiveMembership = async (userId: string, facilityId: string): Promise<FacilityMembership | null> => {
  const [row] = await db
    .select({ membership: facilityMemberships })
    .from(facilityMemberships)
    .innerJoin(facilities, eq(facilities.facilityId, facilityMemberships.facilityId))
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .innerJoin(users, eq(users.userId, facilityMemberships.userId))
    .where(and(
      eq(facilityMemberships.userId, userId),
      eq(facilityMemberships.facilityId, facilityId),
      eq(facilityMemberships.status, 'active'),
      eq(facilities.verificationStatus, 'verified'),
      eq(organizations.status, 'active'),
      eq(users.accountStatus, 'active'),
    ))
    .limit(1);
  return row?.membership ?? null;
};

/** Platform admins, or an active facility admin of this facility, may manage its departments and staff. */
export const assertCanManageFacility = async (actor: FacilityActor, facilityId: string) => {
  const context = await getFacilityOrThrow(facilityId);
  if (isPlatformAdmin(actor)) return { ...context, actorMembership: null };

  const membership = await getEffectiveMembership(actor.userId, facilityId);
  if (membership?.role !== 'facility_admin') {
    throw new AuthorizationError('Only this facility’s administrators can manage it');
  }
  return { ...context, actorMembership: membership };
};

/** Any active member (or a platform admin) may see the facility's departments and staff list. */
export const assertCanViewFacility = async (actor: FacilityActor, facilityId: string) => {
  const context = await getFacilityOrThrow(facilityId);
  if (isPlatformAdmin(actor)) return context;
  if (!(await getEffectiveMembership(actor.userId, facilityId))) {
    throw new AuthorizationError('You are not an active member of this facility');
  }
  return context;
};

/**
 * Section 9: platform admins, or an active member of the facility holding one of these roles.
 * Returns the actor's membership (null for platform admins).
 */
export const assertFacilityRole = async (actor: FacilityActor, facilityId: string, roles: MembershipRole[]) => {
  const context = await getFacilityOrThrow(facilityId);
  if (isPlatformAdmin(actor)) return { ...context, actorMembership: null as FacilityMembership | null };
  const membership = await getEffectiveMembership(actor.userId, facilityId);
  if (!membership) throw new AuthorizationError('You are not an active member of this facility');
  if (!roles.includes(membership.role)) throw new AuthorizationError('Your role at this facility does not allow this');
  return { ...context, actorMembership: membership as FacilityMembership | null };
};

/** FA01/FA15: new operations (bookings, services, schedules, check-ins) need a verified facility of an active organization. */
export const assertFacilityOperational = (context: { facility: { verificationStatus: string; name: string }; organizationStatus: string }) => {
  if (context.facility.verificationStatus !== 'verified' || context.organizationStatus !== 'active') {
    throw new ValidationError(
      context.facility.verificationStatus === 'suspended' || context.organizationStatus === 'suspended'
        ? `${context.facility.name} is suspended. Existing records are kept, but new operations are blocked.`
        : `${context.facility.name} is not approved yet`,
    );
  }
};
