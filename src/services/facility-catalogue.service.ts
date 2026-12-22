import { and, asc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  appointments,
  departments,
  doctors,
  facilities,
  facilityMemberships,
  facilitySchedules,
  facilityServices,
  organizations,
  userProfiles,
  users,
} from '../db/schemas';
import type { FacilityService, ServiceMode } from '../db/schemas/facility-workspace';
import { appointmentStart } from './appointment-notify.service';
import { assertDepartmentInFacility } from './department.service';
import {
  assertCanManageFacility,
  assertCanViewFacility,
  assertFacilityOperational,
  FacilityActor,
  getEffectiveMembership,
  getFacilityOrThrow,
  isPlatformAdmin,
} from './facility-access.service';
import { notifyFacilityRoles, notifyUsers } from './facility-notification.service';
import { kigaliToday } from './facility-registry.service';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';

// FA06 service catalogue and FA05 staff schedules. A facility booking needs an approved service,
// a doctor who is an active member there, and a slot inside that doctor's approved hours.

// ---------------------------------------------------------------- FA06: services

export interface ServiceInput {
  name: string;
  code?: string | null;
  description?: string | null;
  specialty?: string | null;
  mode?: ServiceMode;
  durationMinutes?: number;
  price?: number;
  departmentId?: string | null;
}

// Changing any of these on an approved service sends it back for approval.
const MATERIAL_FIELDS: (keyof ServiceInput)[] = ['name', 'specialty', 'mode', 'durationMinutes', 'price', 'departmentId'];

const asRow = (input: Partial<ServiceInput>) => {
  const { price, ...rest } = input;
  return { ...rest, ...(price !== undefined ? { price: Number(price).toFixed(2) } : {}) };
};

const getServiceOrThrow = async (facilityId: string, serviceId: string) => {
  const [service] = await db
    .select()
    .from(facilityServices)
    .where(and(eq(facilityServices.serviceId, serviceId), eq(facilityServices.facilityId, facilityId)))
    .limit(1);
  if (!service) throw new NotFoundError('Service');
  return service;
};

const withUniqueName = async <T>(query: Promise<T>) => {
  try {
    return await query;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This facility already has a service with that name');
    throw error;
  }
};

export const listServices = async (actor: FacilityActor, facilityId: string, includeRetired = false) => {
  await assertCanViewFacility(actor, facilityId);
  return db
    .select({ service: facilityServices, departmentName: departments.name })
    .from(facilityServices)
    .leftJoin(departments, eq(departments.departmentId, facilityServices.departmentId))
    .where(and(eq(facilityServices.facilityId, facilityId), ...(includeRetired ? [] : [ne(facilityServices.status, 'retired')])))
    .orderBy(asc(facilityServices.name))
    .then((rows) => rows.map((r) => ({ ...r.service, departmentName: r.departmentName })));
};

export const createService = async (actor: FacilityActor, facilityId: string, input: ServiceInput) => {
  const context = await assertCanManageFacility(actor, facilityId);
  assertFacilityOperational(context);
  if (input.departmentId) await assertDepartmentInFacility(input.departmentId, facilityId);
  const [created] = await withUniqueName(
    db.insert(facilityServices).values({ ...asRow(input), name: input.name, facilityId, status: 'draft', submittedBy: actor.userId }).returning(),
  );
  return created;
};

export const updateService = async (actor: FacilityActor, facilityId: string, serviceId: string, input: Partial<ServiceInput>) => {
  const context = await assertCanManageFacility(actor, facilityId);
  assertFacilityOperational(context);
  const service = await getServiceOrThrow(facilityId, serviceId);
  if (service.status === 'retired') throw new ValidationError('A retired service cannot be changed');
  if (service.status === 'pending_approval') throw new ValidationError('This service is waiting for approval. Wait for the review before changing it.');
  if (input.departmentId) await assertDepartmentInFacility(input.departmentId, facilityId);
  const material = MATERIAL_FIELDS.some((f) => f in input && JSON.stringify(input[f] ?? null) !== JSON.stringify(f === 'price' ? Number(service.price) : service[f as keyof FacilityService] ?? null));
  const backToReview = service.status === 'approved' && material;
  const [updated] = await withUniqueName(
    db
      .update(facilityServices)
      .set({
        ...asRow(input),
        ...(backToReview ? { status: 'pending_approval' as const, submittedBy: actor.userId, reviewNote: null } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(facilityServices.serviceId, serviceId), eq(facilityServices.status, service.status)))
      .returning(),
  );
  if (!updated) throw new ConflictError('This service changed meanwhile. Reload it and try again.');
  return { ...updated, sentForReview: backToReview };
};

export const submitService = async (actor: FacilityActor, facilityId: string, serviceId: string) => {
  const context = await assertCanManageFacility(actor, facilityId);
  assertFacilityOperational(context);
  const [updated] = await db
    .update(facilityServices)
    .set({ status: 'pending_approval', submittedBy: actor.userId, updatedAt: new Date() })
    .where(and(eq(facilityServices.serviceId, serviceId), eq(facilityServices.facilityId, facilityId), inArray(facilityServices.status, ['draft', 'rejected'])))
    .returning();
  if (!updated) {
    await getServiceOrThrow(facilityId, serviceId);
    throw new ConflictError('Only a draft or rejected service can be submitted');
  }
  return updated;
};

/** Platform admins: services waiting for approval across all facilities. */
export const listPendingServices = async () =>
  db
    .select({ service: facilityServices, facilityName: facilities.name, departmentName: departments.name })
    .from(facilityServices)
    .innerJoin(facilities, eq(facilities.facilityId, facilityServices.facilityId))
    .leftJoin(departments, eq(departments.departmentId, facilityServices.departmentId))
    .where(eq(facilityServices.status, 'pending_approval'))
    .orderBy(asc(facilityServices.updatedAt))
    .then((rows) => rows.map((r) => ({ ...r.service, facilityName: r.facilityName, departmentName: r.departmentName })));

/** FA06: platform admins approve or reject a submitted service; nobody reviews their own submission. */
export const reviewService = async (actor: FacilityActor, serviceId: string, decision: 'approve' | 'reject', note?: string) => {
  if (!isPlatformAdmin(actor)) throw new AuthorizationError('Only platform administrators approve services');
  if (decision === 'reject' && !note?.trim()) throw new ValidationError('Give a reason for rejecting the service');
  const [service] = await db.select().from(facilityServices).where(eq(facilityServices.serviceId, serviceId)).limit(1);
  if (!service) throw new NotFoundError('Service');
  if (service.submittedBy === actor.userId) throw new AuthorizationError('You cannot review a service you submitted');
  const now = new Date();
  const [updated] = await db
    .update(facilityServices)
    .set({ status: decision === 'approve' ? 'approved' : 'rejected', reviewNote: note?.trim() || null, reviewedBy: actor.userId, reviewedAt: now, updatedAt: now })
    .where(and(eq(facilityServices.serviceId, serviceId), eq(facilityServices.status, 'pending_approval')))
    .returning();
  if (!updated) throw new ConflictError('This service is not waiting for approval');
  void notifyFacilityRoles(updated.facilityId, {
    kind: decision === 'approve' ? 'service_approved' : 'service_rejected',
    title: decision === 'approve' ? `Service approved: ${updated.name}` : `Service not approved: ${updated.name}`,
    body: decision === 'approve' ? `${updated.name} can now be booked.` : `${updated.name} was not approved: ${note?.trim()}`,
    path: `/facility/${updated.facilityId}/services`,
  }, ['facility_admin']);
  return updated;
};

/** Retiring stops new bookings; appointments already booked for the service are kept. */
export const retireService = async (actor: FacilityActor, facilityId: string, serviceId: string) => {
  await assertCanManageFacility(actor, facilityId);
  const [updated] = await db
    .update(facilityServices)
    .set({ status: 'retired', updatedAt: new Date() })
    .where(and(eq(facilityServices.serviceId, serviceId), eq(facilityServices.facilityId, facilityId), ne(facilityServices.status, 'retired')))
    .returning();
  if (!updated) {
    await getServiceOrThrow(facilityId, serviceId);
    throw new ConflictError('This service is already retired');
  }
  const [{ upcoming }] = await db
    .select({ upcoming: sql<number>`count(*)::int` })
    .from(appointments)
    .where(and(
      eq(appointments.serviceId, serviceId),
      gte(appointments.scheduledDate, kigaliToday()),
      inArray(appointments.appointmentStatus, ['scheduled', 'confirmed', 'rescheduled']),
    ));
  return { ...updated, upcomingAppointmentsKept: upcoming };
};

// ---------------------------------------------------------------- FA05: schedules

export interface ScheduleInput {
  membershipId: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  slotMinutes?: number;
}

const getMembershipInFacility = async (facilityId: string, membershipId: string) => {
  const [membership] = await db
    .select()
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.facilityId, facilityId)))
    .limit(1);
  if (!membership) throw new NotFoundError('Staff member');
  return membership;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Hours of one person at one facility must not overlap on the same day (approved or proposed).
const assertNoOverlap = async (tx: Tx, s: { membershipId: string; dayOfWeek: number; startTime: string; endTime: string }, exceptId?: string) => {
  // Lock the member's row so two overlapping proposals cannot both pass this check.
  await tx.execute(sql`SELECT 1 FROM facility_memberships WHERE membership_id = ${s.membershipId} FOR UPDATE`);
  const clash = await tx
    .select({ scheduleId: facilitySchedules.scheduleId })
    .from(facilitySchedules)
    .where(and(
      eq(facilitySchedules.membershipId, s.membershipId),
      eq(facilitySchedules.dayOfWeek, s.dayOfWeek),
      inArray(facilitySchedules.status, ['approved', 'proposed']),
      sql`${facilitySchedules.startTime} < ${s.endTime}::time AND ${facilitySchedules.endTime} > ${s.startTime}::time`,
      ...(exceptId ? [ne(facilitySchedules.scheduleId, exceptId)] : []),
    ))
    .limit(1);
  if (clash.length) throw new ConflictError('These hours overlap hours already set for this person on that day');
};

/**
 * FA05: a member proposes their own hours, or a facility admin sets someone's hours. Hours a facility
 * admin sets for someone else are approved at once; a person's own hours wait for another admin.
 */
export const proposeSchedule = async (actor: FacilityActor, facilityId: string, input: ScheduleInput) => {
  const context = await getFacilityOrThrow(facilityId);
  assertFacilityOperational(context);
  const target = await getMembershipInFacility(facilityId, input.membershipId);
  if (target.status !== 'active') throw new ValidationError('Hours can only be set for an active staff member');
  if (input.endTime <= input.startTime) throw new ValidationError('The end time must be after the start time');

  const platformAdmin = isPlatformAdmin(actor);
  const actorMembership = platformAdmin ? null : await getEffectiveMembership(actor.userId, facilityId);
  const isSelf = target.userId === actor.userId;
  const isFacilityAdmin = actorMembership?.role === 'facility_admin';
  if (!platformAdmin && !isSelf && !isFacilityAdmin) {
    throw new AuthorizationError('Only facility administrators can set other people’s hours');
  }
  if (!platformAdmin && !actorMembership) throw new AuthorizationError('You are not an active member of this facility');
  const approveNow = !isSelf && (platformAdmin || isFacilityAdmin);
  const now = new Date();

  const created = await db.transaction(async (tx) => {
    await assertNoOverlap(tx, input);
    const [row] = await tx
      .insert(facilitySchedules)
      .values({
        facilityId,
        membershipId: input.membershipId,
        dayOfWeek: input.dayOfWeek,
        startTime: input.startTime,
        endTime: input.endTime,
        slotMinutes: input.slotMinutes ?? 30,
        status: approveNow ? 'approved' : 'proposed',
        proposedBy: actor.userId,
        ...(approveNow ? { reviewedBy: actor.userId, reviewedAt: now } : {}),
      })
      .returning();
    return row;
  });

  if (approveNow) {
    void notifyUsers(facilityId, [target.userId], {
      kind: 'schedule_set',
      title: 'Your working hours were updated',
      body: `New approved hours: ${dayName(created.dayOfWeek)} ${created.startTime.slice(0, 5)}–${created.endTime.slice(0, 5)}.`,
      path: `/facility/${facilityId}/schedules`,
    });
  } else {
    void notifyFacilityRoles(facilityId, {
      kind: 'schedule_proposed',
      title: 'Working hours waiting for approval',
      body: `A staff member proposed ${dayName(created.dayOfWeek)} ${created.startTime.slice(0, 5)}–${created.endTime.slice(0, 5)}.`,
      path: `/facility/${facilityId}/schedules`,
    }, ['facility_admin']);
  }
  return created;
};

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayName = (d: number) => DAYS[d] ?? `day ${d}`;

export const listSchedules = async (actor: FacilityActor, facilityId: string, filters: { membershipId?: string; status?: string }) => {
  await assertCanViewFacility(actor, facilityId);
  return db
    .select({
      schedule: facilitySchedules,
      userId: facilityMemberships.userId,
      role: facilityMemberships.role,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(facilitySchedules)
    .innerJoin(facilityMemberships, eq(facilityMemberships.membershipId, facilitySchedules.membershipId))
    .leftJoin(userProfiles, eq(userProfiles.userId, facilityMemberships.userId))
    .where(and(
      eq(facilitySchedules.facilityId, facilityId),
      ...(filters.membershipId ? [eq(facilitySchedules.membershipId, filters.membershipId)] : []),
      ...(filters.status ? [eq(facilitySchedules.status, filters.status as 'approved')] : [inArray(facilitySchedules.status, ['approved', 'proposed'])]),
    ))
    .orderBy(asc(facilitySchedules.dayOfWeek), asc(facilitySchedules.startTime))
    .then((rows) => rows.map(({ schedule, ...who }) => ({
      ...schedule,
      userId: who.userId,
      role: who.role,
      memberName: [who.firstName, who.lastName].filter(Boolean).join(' ') || null,
    })));
};

/** A facility admin (not the person whose hours they are) approves or rejects proposed hours. */
export const reviewSchedule = async (actor: FacilityActor, facilityId: string, scheduleId: string, decision: 'approve' | 'reject', note?: string) => {
  const context = await assertCanManageFacility(actor, facilityId);
  assertFacilityOperational(context);
  const [schedule] = await db
    .select({ schedule: facilitySchedules, userId: facilityMemberships.userId })
    .from(facilitySchedules)
    .innerJoin(facilityMemberships, eq(facilityMemberships.membershipId, facilitySchedules.membershipId))
    .where(and(eq(facilitySchedules.scheduleId, scheduleId), eq(facilitySchedules.facilityId, facilityId)))
    .limit(1);
  if (!schedule) throw new NotFoundError('Working hours');
  if (schedule.userId === actor.userId) throw new AuthorizationError('Another administrator must approve your own hours');
  if (decision === 'reject' && !note?.trim()) throw new ValidationError('Give a reason for rejecting these hours');
  const now = new Date();
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(facilitySchedules)
      .set({ status: decision === 'approve' ? 'approved' : 'rejected', reviewedBy: actor.userId, reviewedAt: now, reviewNote: note?.trim() || null, updatedAt: now })
      .where(and(eq(facilitySchedules.scheduleId, scheduleId), eq(facilitySchedules.status, 'proposed')))
      .returning();
    if (!row) throw new ConflictError('These hours are not waiting for approval');
    return row;
  });
  void notifyUsers(facilityId, [schedule.userId], {
    kind: decision === 'approve' ? 'schedule_approved' : 'schedule_rejected',
    title: decision === 'approve' ? 'Your working hours were approved' : 'Your working hours were not approved',
    body: `${dayName(updated.dayOfWeek)} ${updated.startTime.slice(0, 5)}–${updated.endTime.slice(0, 5)}${decision === 'reject' ? `: ${note?.trim()}` : ''}.`,
    path: `/facility/${facilityId}/schedules`,
  });
  return updated;
};

/**
 * Facility admins retire approved hours; a member may withdraw hours still waiting for approval.
 * Appointments already booked in those hours are kept and counted so they can be followed up.
 */
export const retireSchedule = async (actor: FacilityActor, facilityId: string, scheduleId: string) => {
  const [schedule] = await db
    .select({ schedule: facilitySchedules, userId: facilityMemberships.userId })
    .from(facilitySchedules)
    .innerJoin(facilityMemberships, eq(facilityMemberships.membershipId, facilitySchedules.membershipId))
    .where(and(eq(facilitySchedules.scheduleId, scheduleId), eq(facilitySchedules.facilityId, facilityId)))
    .limit(1);
  if (!schedule) throw new NotFoundError('Working hours');
  const ownProposal = schedule.userId === actor.userId && schedule.schedule.status === 'proposed';
  if (!ownProposal) await assertCanManageFacility(actor, facilityId);
  const [updated] = await db
    .update(facilitySchedules)
    .set({ status: 'retired', updatedAt: new Date() })
    .where(and(eq(facilitySchedules.scheduleId, scheduleId), inArray(facilitySchedules.status, ['approved', 'proposed'])))
    .returning();
  if (!updated) throw new ConflictError('These hours are no longer active');

  // Upcoming facility appointments of this person, on this weekday, inside the retired hours.
  const [doctor] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, schedule.userId)).limit(1);
  let affected = 0;
  if (doctor) {
    const [{ count }] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(appointments)
      .where(and(
        eq(appointments.doctorId, doctor.doctorId),
        eq(appointments.facilityId, facilityId),
        gte(appointments.scheduledDate, kigaliToday()),
        inArray(appointments.appointmentStatus, ['scheduled', 'confirmed', 'rescheduled']),
        sql`extract(dow from ${appointments.scheduledDate}) = ${updated.dayOfWeek}`,
        sql`${appointments.scheduledTime} >= ${updated.startTime}::time AND ${appointments.scheduledTime} < ${updated.endTime}::time`,
      ));
    affected = count;
  }
  if (!ownProposal) {
    void notifyUsers(facilityId, [schedule.userId], {
      kind: 'schedule_retired',
      title: 'Some of your working hours were removed',
      body: `${dayName(updated.dayOfWeek)} ${updated.startTime.slice(0, 5)}–${updated.endTime.slice(0, 5)} can no longer be booked.${affected ? ` ${affected} booked appointment(s) in those hours are kept.` : ''}`,
      path: `/facility/${facilityId}/schedules`,
    });
  }
  return { ...updated, upcomingAppointmentsKept: affected };
};

// ---------------------------------------------------------------- booking at a facility

/**
 * Everything a facility booking depends on, checked together: the service is approved, the facility
 * is verified and its organization active, and the doctor is an active doctor-member of the facility
 * (in the service's department, when it has one). Returns the service and the doctor's membership.
 */
export const facilityBookingContext = async (serviceId: string, doctorId: string) => {
  const [row] = await db
    .select({
      service: facilityServices,
      facilityName: facilities.name,
      verificationStatus: facilities.verificationStatus,
      organizationStatus: organizations.status,
    })
    .from(facilityServices)
    .innerJoin(facilities, eq(facilities.facilityId, facilityServices.facilityId))
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .where(eq(facilityServices.serviceId, serviceId))
    .limit(1);
  if (!row) throw new NotFoundError('Service');
  assertFacilityOperational({ facility: { verificationStatus: row.verificationStatus, name: row.facilityName }, organizationStatus: row.organizationStatus });
  if (row.service.status !== 'approved') throw new ValidationError('This service cannot be booked');

  const [doctor] = await db
    .select({ userId: doctors.userId, isActive: doctors.isActive })
    .from(doctors)
    .innerJoin(users, eq(users.userId, doctors.userId))
    .where(and(eq(doctors.doctorId, doctorId), eq(users.accountStatus, 'active')))
    .limit(1);
  if (!doctor?.isActive) throw new NotFoundError('Active doctor');
  const membership = await getEffectiveMembership(doctor.userId, row.service.facilityId);
  if (membership?.role !== 'doctor') throw new ValidationError('This doctor does not offer appointments at this facility');
  if (row.service.departmentId && membership.departmentId !== row.service.departmentId) {
    throw new ValidationError('This doctor does not offer this service');
  }
  return { service: row.service, membership };
};

/** Open slots for a facility booking: the doctor's approved hours there, minus booked and past times. */
export const facilitySlots = async (serviceId: string, doctorId: string, date: string): Promise<string[]> => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const { membership } = await facilityBookingContext(serviceId, doctorId);
  const dayOfWeek = new Date(`${date}T12:00:00Z`).getUTCDay();
  const periods = await db
    .select({ startTime: facilitySchedules.startTime, endTime: facilitySchedules.endTime, slotMinutes: facilitySchedules.slotMinutes })
    .from(facilitySchedules)
    .where(and(eq(facilitySchedules.membershipId, membership.membershipId), eq(facilitySchedules.dayOfWeek, dayOfWeek), eq(facilitySchedules.status, 'approved')));
  const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
  const slots = new Set<string>();
  for (const p of periods) {
    for (let m = toMinutes(p.startTime); m + p.slotMinutes <= toMinutes(p.endTime); m += p.slotMinutes) slots.add(toTime(m));
  }
  const booked = await db
    .select({ scheduledTime: appointments.scheduledTime })
    .from(appointments)
    .where(and(
      eq(appointments.doctorId, doctorId),
      eq(appointments.scheduledDate, date),
      sql`${appointments.appointmentStatus} NOT IN ('cancelled', 'no_show')`,
    ));
  const taken = new Set(booked.map((b) => b.scheduledTime));
  const now = Date.now();
  return [...slots].filter((s) => !taken.has(s) && appointmentStart(date, s).getTime() > now).sort();
};
