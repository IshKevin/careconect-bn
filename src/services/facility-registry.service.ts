import { and, asc, eq, gte, ilike, inArray, ne, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  appointments,
  departments,
  facilities,
  facilityMemberships,
  facilitySchedules,
  facilityServices,
  organizations,
  userProfiles,
  users,
  doctors,
} from '../db/schemas';
import type { FacilityType, OpeningHours } from '../db/schemas/facilities';
import { assertEmailVerified } from './access.service';
import { assertCanManageFacility, assertFacilityOperational, FacilityActor, getFacilityOrThrow, isPlatformAdmin } from './facility-access.service';
import { notifyFacilityRoles, notifyUsers } from './facility-notification.service';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { provinceOf } from '../utils/rwanda-locations';

// FA01 registration and review, FA02 profile, FA15 suspension, and the public facility directory.

const MAX_PENDING_REGISTRATIONS = 3;

export const kigaliToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Kigali' });

export interface RegistrationInput {
  organizationName: string;
  organizationRegistrationNumber: string;
  organizationType: string;
  facilityName: string;
  facilityType: FacilityType;
  facilityRegistrationNumber: string;
  district?: string;
  address?: string;
  contactEmail?: string;
  contactPhone?: string;
  description?: string;
  /** PH01/LAB01: required for pharmacies and laboratories. */
  licenceNumber?: string;
  licenceIssuer?: string;
  licenceExpiresOn?: string;
  licenceDocumentRef?: string;
}

export const needsOperatingLicence = (facilityType: string) => facilityType === 'pharmacy' || facilityType === 'laboratory';

const checkOperatingLicence = (input: { licenceNumber?: string | null; licenceIssuer?: string | null; licenceExpiresOn?: string | null }) => {
  if (!input.licenceNumber || !input.licenceIssuer || !input.licenceExpiresOn) {
    throw new ValidationError('A pharmacy or laboratory needs its operating licence number, issuer and expiry date');
  }
  if (input.licenceExpiresOn < kigaliToday()) throw new ValidationError('This operating licence has already expired');
};

/**
 * FA01: anyone with a verified, non-sponsor account can submit a facility for verification. It
 * creates a pending organization and facility, and a pending facility-admin membership for the
 * registrant. None of it gives access or can take bookings until a platform admin approves it.
 */
export const registerFacility = async (actor: FacilityActor, input: RegistrationInput) => {
  if (actor.userType === 'sponsor') throw new AuthorizationError('Sponsor accounts cannot register a facility');
  await assertEmailVerified(actor.userId);
  if (needsOperatingLicence(input.facilityType)) checkOperatingLicence(input);

  const [{ pending }] = await db
    .select({ pending: sql<number>`count(*)::int` })
    .from(facilities)
    .where(and(eq(facilities.registeredBy, actor.userId), eq(facilities.verificationStatus, 'pending')));
  if (pending >= MAX_PENDING_REGISTRATIONS) {
    throw new ValidationError(`You already have ${pending} registrations waiting for review`);
  }

  try {
    return await db.transaction(async (tx) => {
      const [organization] = await tx
        .insert(organizations)
        .values({
          name: input.organizationName,
          registrationNumber: input.organizationRegistrationNumber.trim(),
          organizationType: input.organizationType,
          status: 'pending',
          district: input.district,
          contactEmail: input.contactEmail,
          contactPhone: input.contactPhone,
          registeredBy: actor.userId,
        })
        .returning();
      const [facility] = await tx
        .insert(facilities)
        .values({
          organizationId: organization.organizationId,
          name: input.facilityName,
          facilityType: input.facilityType,
          registrationNumber: input.facilityRegistrationNumber.trim(),
          district: input.district,
          address: input.address,
          contactEmail: input.contactEmail,
          contactPhone: input.contactPhone,
          description: input.description,
          verificationStatus: 'pending',
          registeredBy: actor.userId,
          ...(needsOperatingLicence(input.facilityType)
            ? {
                licenceNumber: input.licenceNumber!.trim(),
                licenceIssuer: input.licenceIssuer!.trim(),
                licenceExpiresOn: input.licenceExpiresOn,
                licenceDocumentRef: input.licenceDocumentRef ?? null,
              }
            : {}),
        })
        .returning();
      await tx.insert(facilityMemberships).values({
        facilityId: facility.facilityId,
        userId: actor.userId,
        role: 'facility_admin',
        status: 'pending_approval',
      });
      return { organization, facility };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ConflictError('An organization or facility with this registration number is already registered. Ask its administrator to invite you.');
    }
    throw error;
  }
};

/** The registrant's own submissions and where each stands. */
export const myRegistrations = async (actor: FacilityActor) =>
  db
    .select({
      facilityId: facilities.facilityId,
      name: facilities.name,
      facilityType: facilities.facilityType,
      registrationNumber: facilities.registrationNumber,
      verificationStatus: facilities.verificationStatus,
      reviewNote: facilities.reviewNote,
      reviewedAt: facilities.reviewedAt,
      createdAt: facilities.createdAt,
      organizationName: organizations.name,
      organizationStatus: organizations.status,
    })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(eq(facilities.registeredBy, actor.userId))
    .orderBy(sql`${facilities.createdAt} desc`);

/** Platform admins: facilities waiting for review, oldest first. */
export const listPendingRegistrations = async () =>
  db
    .select({
      facility: facilities,
      organizationName: organizations.name,
      organizationRegistrationNumber: organizations.registrationNumber,
      organizationStatus: organizations.status,
      registrantEmail: users.email,
      registrantFirstName: userProfiles.firstName,
      registrantLastName: userProfiles.lastName,
    })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .leftJoin(users, eq(users.userId, facilities.registeredBy))
    .leftJoin(userProfiles, eq(userProfiles.userId, facilities.registeredBy))
    .where(eq(facilities.verificationStatus, 'pending'))
    .orderBy(asc(facilities.createdAt))
    .then((rows) => rows.map(({ facility, ...rest }) => ({ ...facility, ...rest })));

type ReviewDecision = 'approve' | 'reject';

/**
 * FA01: approving verifies the facility, activates an organization created by the same
 * registration, and activates the registrant's facility-admin membership. Rejecting needs a reason.
 * A platform admin cannot approve a facility they registered themselves.
 */
export const reviewRegistration = async (actor: FacilityActor, facilityId: string, decision: ReviewDecision, note?: string) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators review facility registrations');
  if (decision === 'reject' && !note?.trim()) throw new ValidationError('Give a reason for rejecting the registration');
  const { facility } = await getFacilityOrThrow(facilityId);
  if (facility.registeredBy === actor.userId) throw new AuthorizationError('You cannot review a facility you registered');
  if (facility.verificationStatus !== 'pending') {
    throw new ConflictError(`This facility is already ${facility.verificationStatus}`);
  }
  if (decision === 'approve' && needsOperatingLicence(facility.facilityType)) checkOperatingLicence(facility);

  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(facilities)
      .set({
        verificationStatus: decision === 'approve' ? 'verified' : 'rejected',
        reviewNote: note?.trim() || null,
        reviewedBy: actor.userId,
        reviewedAt: now,
        updatedAt: now,
      })
      .where(and(eq(facilities.facilityId, facilityId), eq(facilities.verificationStatus, 'pending')))
      .returning();
    if (!row) throw new ConflictError('This registration was reviewed meanwhile');
    await settleRegistrant(tx, row, decision, actor.userId, now);
    return row;
  });

  if (updated.registeredBy) {
    void notifyUsers(facilityId, [updated.registeredBy], {
      kind: decision === 'approve' ? 'registration_approved' : 'registration_rejected',
      title: decision === 'approve' ? 'Facility registration approved' : 'Facility registration not approved',
      body: decision === 'approve'
        ? `${updated.name} is verified. You can now manage it on IsanoMed.`
        : `${updated.name} was not approved: ${note?.trim()}`,
      path: decision === 'approve' ? `/facility/${facilityId}` : '/facility/register',
    });
  }
  return updated;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// What happens to the organization and the registrant's membership when a registration is settled.
const settleRegistrant = async (tx: Tx, facility: typeof facilities.$inferSelect, decision: ReviewDecision, actorUserId: string, now: Date) => {
  if (!facility.registeredBy) return;
  if (decision === 'approve') {
    await tx
      .update(organizations)
      .set({ status: 'active', updatedAt: now })
      .where(and(
        eq(organizations.organizationId, facility.organizationId),
        eq(organizations.status, 'pending'),
        eq(organizations.registeredBy, facility.registeredBy),
      ));
    await tx
      .update(facilityMemberships)
      .set({ status: 'active', approvedBy: actorUserId, approvedAt: now, statusChangedBy: actorUserId, statusChangedAt: now, updatedAt: now })
      .where(and(
        eq(facilityMemberships.facilityId, facility.facilityId),
        eq(facilityMemberships.userId, facility.registeredBy),
        eq(facilityMemberships.role, 'facility_admin'),
        eq(facilityMemberships.status, 'pending_approval'),
      ));
  } else {
    await tx
      .update(facilityMemberships)
      .set({ status: 'removed', statusChangedBy: actorUserId, statusChangedAt: now, statusReason: 'Registration not approved', updatedAt: now })
      .where(and(
        eq(facilityMemberships.facilityId, facility.facilityId),
        eq(facilityMemberships.userId, facility.registeredBy),
        eq(facilityMemberships.status, 'pending_approval'),
      ));
    // An organization that only existed for this registration is closed with it.
    const [others] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(facilities)
      .where(and(eq(facilities.organizationId, facility.organizationId), ne(facilities.verificationStatus, 'rejected')));
    if (others.count === 0) {
      await tx
        .update(organizations)
        .set({ status: 'closed', updatedAt: now })
        .where(and(
          eq(organizations.organizationId, facility.organizationId),
          eq(organizations.status, 'pending'),
          eq(organizations.registeredBy, facility.registeredBy),
        ));
    }
  }
};

// ---------------------------------------------------------------- FA02: profile

export interface ProfileInput {
  district?: string | null;
  // 0030: below the district; text until the NISR list is imported.
  sector?: string | null;
  cell?: string | null;
  village?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  openingHours?: OpeningHours | null;
  description?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  /** PH02: pharmacies only. */
  offersCollection?: boolean;
  offersDelivery?: boolean;
  deliveryDistricts?: string[] | null;
}

const PROFILE_FIELDS: (keyof ProfileInput)[] = [
  'district', 'sector', 'cell', 'village', 'address', 'latitude', 'longitude', 'openingHours', 'description', 'contactEmail', 'contactPhone',
  'offersCollection', 'offersDelivery', 'deliveryDistricts',
];
const PHARMACY_FIELDS: (keyof ProfileInput)[] = ['offersCollection', 'offersDelivery', 'deliveryDistricts'];

/** The facility's profile with its approval state, for its members. */
export const getFacilityProfile = async (facilityId: string) => {
  const { facility, organizationStatus } = await getFacilityOrThrow(facilityId);
  const [organization] = await db
    .select({ name: organizations.name, status: organizations.status })
    .from(organizations)
    .where(eq(organizations.organizationId, facility.organizationId))
    .limit(1);
  // 0030: the province follows from the district (null while an older value waits for review).
  return { ...facility, province: provinceOf(facility.district), organizationName: organization?.name, organizationStatus };
};

/**
 * FA02: facility admins edit the public profile. Name, type and registration number are verified
 * details that only platform admins change. Returns the changed fields for the audit record.
 */
export const updateFacilityProfile = async (actor: FacilityActor, facilityId: string, input: ProfileInput) => {
  const { facility } = await assertCanManageFacility(actor, facilityId);
  if (facility.facilityType !== 'pharmacy' && PHARMACY_FIELDS.some((f) => f in input)) {
    throw new ValidationError('Collection and delivery settings are for pharmacies');
  }
  const offersCollection = input.offersCollection ?? facility.offersCollection;
  const offersDelivery = input.offersDelivery ?? facility.offersDelivery;
  if (facility.facilityType === 'pharmacy' && !offersCollection && !offersDelivery) {
    throw new ValidationError('A pharmacy must offer collection, delivery or both');
  }
  if (input.deliveryDistricts) input.deliveryDistricts = [...new Set(input.deliveryDistricts.map((d) => d.trim()).filter(Boolean))];
  if (input.openingHours) {
    for (const [day, hours] of Object.entries(input.openingHours)) {
      if (!/^[0-6]$/.test(day) || !hours || hours.close <= hours.open) {
        throw new ValidationError(`Opening hours for day ${day} must close after they open`);
      }
    }
  }
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const set: Record<string, unknown> = {};
  for (const field of PROFILE_FIELDS) {
    if (!(field in input)) continue;
    const next = input[field] === undefined ? null : input[field];
    const stored = next !== null && (field === 'latitude' || field === 'longitude') ? Number(next).toFixed(6) : next;
    const current = facility[field as keyof typeof facility] ?? null;
    if (JSON.stringify(current) === JSON.stringify(stored)) continue;
    changes[field] = { from: current, to: stored };
    set[field] = stored;
  }
  if (Object.keys(set).length === 0) return { facility, changes };
  const [updated] = await db
    .update(facilities)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(facilities.facilityId, facilityId))
    .returning();
  return { facility: updated, changes };
};

/**
 * PH01/LAB01: a platform admin records a pharmacy's or laboratory's renewed operating licence after
 * checking it with the regulator. Facility admins cannot change it themselves.
 */
export const recordOperatingLicence = async (
  actor: FacilityActor,
  facilityId: string,
  input: { licenceNumber: string; licenceIssuer: string; licenceExpiresOn: string; licenceDocumentRef?: string },
) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators record operating licences');
  const { facility } = await getFacilityOrThrow(facilityId);
  if (!needsOperatingLicence(facility.facilityType)) throw new ValidationError('Only pharmacies and laboratories hold an operating licence here');
  checkOperatingLicence(input);
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of ['licenceNumber', 'licenceIssuer', 'licenceExpiresOn', 'licenceDocumentRef'] as const) {
    const to = input[key] ?? null;
    if ((facility[key] ?? null) !== to) changes[key] = { from: facility[key] ?? null, to };
  }
  const [updated] = await db
    .update(facilities)
    .set({
      licenceNumber: input.licenceNumber.trim(),
      licenceIssuer: input.licenceIssuer.trim(),
      licenceExpiresOn: input.licenceExpiresOn,
      licenceDocumentRef: input.licenceDocumentRef ?? null,
      updatedAt: new Date(),
    })
    .where(eq(facilities.facilityId, facilityId))
    .returning();
  return { facility: updated, changes };
};

/** PH01/LAB01: a pharmacy or laboratory takes live orders only while verified, active and licensed. */
export const assertLicensedOperational = (
  context: { facility: { verificationStatus: string; name: string; facilityType: string; licenceExpiresOn: string | null }; organizationStatus: string },
  facilityType: 'pharmacy' | 'laboratory',
) => {
  if (context.facility.facilityType !== facilityType) throw new ValidationError(`${context.facility.name} is not a ${facilityType}`);
  assertFacilityOperational(context);
  if (!context.facility.licenceExpiresOn || context.facility.licenceExpiresOn < kigaliToday()) {
    throw new ValidationError(`${context.facility.name}'s operating licence has expired. It cannot take new orders until the renewal is recorded.`);
  }
};

// ---------------------------------------------------------------- FA15: suspension

/**
 * FA15: platform admins suspend a facility with a reason. Staff lose access to it at once (see
 * getEffectiveMembership) and new bookings, check-ins, services and schedules are refused. Nothing
 * is deleted: existing appointments stay, and their patients can still see and cancel them.
 */
export const suspendFacility = async (actor: FacilityActor, facilityId: string, reason: string) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators can suspend a facility');
  if (!reason.trim()) throw new ValidationError('Give a reason for the suspension');
  const now = new Date();
  const [updated] = await db
    .update(facilities)
    .set({ verificationStatus: 'suspended', suspensionReason: reason.trim(), suspendedBy: actor.userId, suspendedAt: now, updatedAt: now })
    .where(and(eq(facilities.facilityId, facilityId), eq(facilities.verificationStatus, 'verified')))
    .returning();
  if (!updated) {
    await getFacilityOrThrow(facilityId);
    throw new ConflictError('Only a verified facility can be suspended');
  }
  const [{ upcoming }] = await db
    .select({ upcoming: sql<number>`count(*)::int` })
    .from(appointments)
    .where(and(
      eq(appointments.facilityId, facilityId),
      gte(appointments.scheduledDate, kigaliToday()),
      inArray(appointments.appointmentStatus, ['scheduled', 'confirmed', 'rescheduled']),
    ));
  void notifyFacilityRoles(facilityId, {
    kind: 'facility_suspended',
    title: 'Facility suspended',
    body: `${updated.name} has been suspended: ${reason.trim()}. Access is paused until it is reinstated.`,
  });
  return { facility: updated, upcomingAppointmentsKept: upcoming };
};

export const reinstateFacility = async (actor: FacilityActor, facilityId: string, note?: string) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators can reinstate a facility');
  const now = new Date();
  const [updated] = await db
    .update(facilities)
    .set({
      verificationStatus: 'verified',
      suspensionReason: null,
      suspendedBy: null,
      suspendedAt: null,
      reviewNote: note?.trim() || null,
      reviewedBy: actor.userId,
      reviewedAt: now,
      updatedAt: now,
    })
    .where(and(eq(facilities.facilityId, facilityId), eq(facilities.verificationStatus, 'suspended')))
    .returning();
  if (!updated) {
    await getFacilityOrThrow(facilityId);
    throw new ConflictError('Only a suspended facility can be reinstated');
  }
  void notifyFacilityRoles(facilityId, {
    kind: 'facility_reinstated',
    title: 'Facility reinstated',
    body: `${updated.name} is active again on IsanoMed.`,
  });
  return updated;
};

/**
 * The older admin route changes verificationStatus directly. It goes through the same rules:
 * verifying a pending registration activates its registrant; suspending records who and why.
 */
export const setFacilityStatus = async (actor: FacilityActor, facilityId: string, status: 'pending' | 'verified' | 'rejected' | 'suspended', reason?: string) => {
  const { facility } = await getFacilityOrThrow(facilityId);
  if (facility.verificationStatus === status) return facility;
  if (facility.verificationStatus === 'pending' && (status === 'verified' || status === 'rejected')) {
    return reviewRegistration(actor, facilityId, status === 'verified' ? 'approve' : 'reject', reason ?? (status === 'rejected' ? 'Not approved by a platform administrator' : undefined));
  }
  if (status === 'suspended') return (await suspendFacility(actor, facilityId, reason ?? 'Suspended by a platform administrator')).facility;
  if (facility.verificationStatus === 'suspended' && status === 'verified') return reinstateFacility(actor, facilityId, reason);
  const [updated] = await db
    .update(facilities)
    .set({ verificationStatus: status, reviewedBy: actor.userId, reviewedAt: new Date(), reviewNote: reason ?? null, updatedAt: new Date() })
    .where(eq(facilities.facilityId, facilityId))
    .returning();
  return updated;
};

// ---------------------------------------------------------------- public directory

const operational = and(eq(facilities.verificationStatus, 'verified'), eq(organizations.status, 'active'));

/** Verified facilities of active organizations, with their approved services. Public: no staff or patient data. */
export const facilityDirectory = async (filters: { district?: string; facilityType?: string; q?: string; specialty?: string }) => {
  const rows = await db
    .select({
      facilityId: facilities.facilityId,
      name: facilities.name,
      facilityType: facilities.facilityType,
      district: facilities.district,
      address: facilities.address,
      latitude: facilities.latitude,
      longitude: facilities.longitude,
      openingHours: facilities.openingHours,
      description: facilities.description,
      contactPhone: facilities.contactPhone,
      organizationName: organizations.name,
    })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(and(
      operational,
      ...(filters.district ? [ilike(facilities.district, filters.district)] : []),
      ...(filters.facilityType ? [eq(facilities.facilityType, filters.facilityType)] : []),
      ...(filters.q ? [or(ilike(facilities.name, `%${filters.q}%`), ilike(organizations.name, `%${filters.q}%`))!] : []),
    ))
    .orderBy(asc(facilities.name))
    .limit(200);
  if (rows.length === 0) return [];
  const services = await db
    .select({
      serviceId: facilityServices.serviceId,
      facilityId: facilityServices.facilityId,
      name: facilityServices.name,
      specialty: facilityServices.specialty,
      mode: facilityServices.mode,
      durationMinutes: facilityServices.durationMinutes,
      price: facilityServices.price,
      departmentName: departments.name,
    })
    .from(facilityServices)
    .leftJoin(departments, eq(departments.departmentId, facilityServices.departmentId))
    .where(and(eq(facilityServices.status, 'approved'), inArray(facilityServices.facilityId, rows.map((r) => r.facilityId))))
    .orderBy(asc(facilityServices.name));
  const byFacility = new Map<string, typeof services>();
  for (const s of services) byFacility.set(s.facilityId, [...(byFacility.get(s.facilityId) ?? []), s]);
  return rows
    .map((r) => ({ ...r, services: (byFacility.get(r.facilityId) ?? []).map(({ facilityId: _f, ...s }) => s) }))
    .filter((r) => !filters.specialty || r.services.some((s) => s.specialty?.toLowerCase() === filters.specialty!.toLowerCase()));
};

/** One facility with each approved service and the doctors who offer it on approved hours. */
export const facilityDirectoryEntry = async (facilityId: string) => {
  const [entry] = (await facilityDirectory({})).filter((f) => f.facilityId === facilityId);
  if (!entry) throw new NotFoundError('Facility');
  const doctorRows = await db
    .selectDistinct({
      doctorId: doctors.doctorId,
      membershipDepartmentId: facilityMemberships.departmentId,
      specialty: doctors.specialty,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(facilityMemberships)
    .innerJoin(doctors, eq(doctors.userId, facilityMemberships.userId))
    .innerJoin(users, eq(users.userId, facilityMemberships.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, facilityMemberships.userId))
    .innerJoin(facilitySchedules, and(eq(facilitySchedules.membershipId, facilityMemberships.membershipId), eq(facilitySchedules.status, 'approved')))
    .where(and(
      eq(facilityMemberships.facilityId, facilityId),
      eq(facilityMemberships.status, 'active'),
      eq(facilityMemberships.role, 'doctor'),
      eq(doctors.isActive, true),
      eq(users.accountStatus, 'active'),
    ));
  const serviceRows = await db
    .select({ serviceId: facilityServices.serviceId, departmentId: facilityServices.departmentId })
    .from(facilityServices)
    .where(and(eq(facilityServices.facilityId, facilityId), eq(facilityServices.status, 'approved')));
  const deptOf = new Map(serviceRows.map((s) => [s.serviceId, s.departmentId]));
  return {
    ...entry,
    services: entry.services.map((s) => ({
      ...s,
      doctors: doctorRows
        .filter((d) => !deptOf.get(s.serviceId) || d.membershipDepartmentId === deptOf.get(s.serviceId))
        .map((d) => ({ doctorId: d.doctorId, name: [d.firstName, d.lastName].filter(Boolean).join(' ') || 'Doctor', specialty: d.specialty })),
    })),
  };
};
