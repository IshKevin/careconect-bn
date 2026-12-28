import { appointmentCompleted } from './appointment-events';
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../config/database';
import {
  appointments,
  consultations,
  departments,
  doctors,
  facilityMemberships,
  facilityServices,
  invoices,
  queueEntries,
  refunds,
  userProfiles,
  users,
} from '../db/schemas';
import type { AppointmentStatus } from '../db/schemas/appointments';
import type { QueueStatus } from '../db/schemas/facility-workspace';
import { appointmentStart, notifyAppointmentChange } from './appointment-notify.service';
import {
  assertFacilityOperational,
  assertFacilityRole,
  FacilityActor,
  getFacilityOrThrow,
} from './facility-access.service';
import { notifyUsers } from './facility-notification.service';
import { billingStatusFor, type BillingStatus } from './booking-billing.service';
import { kigaliToday } from './facility-registry.service';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';

// FA07 appointment operations, FA08 queue, FA09 workload, FA10 performance, FA11 billing.
// Facility staff see who is booked and when, never why: no intake answers, notes or diagnoses.

const FRONT_DESK = ['facility_admin', 'receptionist'] as const;
const FLOOR = ['facility_admin', 'receptionist', 'nurse', 'doctor'] as const;
const OPEN_APPOINTMENT: AppointmentStatus[] = ['scheduled', 'confirmed', 'rescheduled'];

/** Below this many, a report group is not shown, so individual patients cannot be picked out. */
export const MIN_REPORT_GROUP = 5;

const fullName = (first?: string | null, last?: string | null) => [first, last].filter(Boolean).join(' ') || null;

// ---------------------------------------------------------------- FA07: appointments

const doctorProfiles = alias(userProfiles, 'doctor_profiles');

export const listFacilityAppointments = async (
  actor: FacilityActor,
  facilityId: string,
  filters: { from?: string; to?: string; status?: AppointmentStatus; departmentId?: string; doctorId?: string },
) => {
  const access = await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist', 'nurse']);
  // Booking and payment status is for the front desk and the facility admin (and platform admins), not nurses.
  const seesBilling = !access.actorMembership || access.actorMembership.role !== 'nurse';
  const from = filters.from ?? kigaliToday();
  const to = filters.to ?? from;
  const rows = await db
    .select({
      appointmentId: appointments.appointmentId,
      scheduledDate: appointments.scheduledDate,
      scheduledTime: appointments.scheduledTime,
      appointmentStatus: appointments.appointmentStatus,
      appointmentType: appointments.appointmentType,
      cancellationReason: appointments.cancellationReason,
      fee: appointments.consultationFee,
      patientUserId: appointments.patientId,
      patientFirstName: userProfiles.firstName,
      patientLastName: userProfiles.lastName,
      patientPhone: users.phoneNumber,
      doctorId: appointments.doctorId,
      doctorFirstName: doctorProfiles.firstName,
      doctorLastName: doctorProfiles.lastName,
      serviceId: facilityServices.serviceId,
      serviceName: facilityServices.name,
      departmentId: facilityServices.departmentId,
      departmentName: departments.name,
      queueEntryId: queueEntries.entryId,
      queueStatus: queueEntries.status,
      checkedInAt: queueEntries.checkedInAt,
    })
    .from(appointments)
    .innerJoin(users, eq(users.userId, appointments.patientId))
    .leftJoin(userProfiles, eq(userProfiles.userId, appointments.patientId))
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .leftJoin(doctorProfiles, eq(doctorProfiles.userId, doctors.userId))
    .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
    .leftJoin(departments, eq(departments.departmentId, facilityServices.departmentId))
    .leftJoin(queueEntries, eq(queueEntries.appointmentId, appointments.appointmentId))
    .where(and(
      eq(appointments.facilityId, facilityId),
      gte(appointments.scheduledDate, from),
      lte(appointments.scheduledDate, to),
      ...(filters.status ? [eq(appointments.appointmentStatus, filters.status)] : []),
      ...(filters.departmentId ? [eq(facilityServices.departmentId, filters.departmentId)] : []),
      ...(filters.doctorId ? [eq(appointments.doctorId, filters.doctorId)] : []),
    ))
    .orderBy(asc(appointments.scheduledDate), asc(appointments.scheduledTime))
    .limit(500);
  // One query for the whole page instead of one request per row (payer, booking fee, transfer, clinic invoice).
  const billing = seesBilling ? await billingStatusFor(rows.map((r) => r.appointmentId)) : new Map<string, BillingStatus>();
  return rows.map((r) => ({
    appointmentId: r.appointmentId,
    scheduledDate: r.scheduledDate,
    scheduledTime: r.scheduledTime,
    appointmentStatus: r.appointmentStatus,
    appointmentType: r.appointmentType,
    cancellationReason: r.cancellationReason,
    fee: r.fee,
    patient: { userId: r.patientUserId, name: fullName(r.patientFirstName, r.patientLastName), phoneNumber: r.patientPhone },
    doctor: { doctorId: r.doctorId, name: fullName(r.doctorFirstName, r.doctorLastName) },
    service: r.serviceId ? { serviceId: r.serviceId, name: r.serviceName } : null,
    department: r.departmentId ? { departmentId: r.departmentId, name: r.departmentName } : null,
    queue: r.queueEntryId ? { entryId: r.queueEntryId, status: r.queueStatus, checkedInAt: r.checkedInAt } : null,
    billing: billing.get(r.appointmentId) ?? null,
  }));
};

const getFacilityAppointment = async (facilityId: string, appointmentId: string) => {
  const [appointment] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.appointmentId, appointmentId), eq(appointments.facilityId, facilityId)))
    .limit(1);
  if (!appointment) throw new NotFoundError('Appointment');
  return appointment;
};

const doctorUserId = async (doctorId: string) =>
  (await db.select({ userId: doctors.userId }).from(doctors).where(eq(doctors.doctorId, doctorId)).limit(1))[0]?.userId;

/** Front desk confirms a booked appointment. */
export const confirmFacilityAppointment = async (actor: FacilityActor, facilityId: string, appointmentId: string) => {
  const context = await assertFacilityRole(actor, facilityId, [...FRONT_DESK]);
  assertFacilityOperational(context);
  await getFacilityAppointment(facilityId, appointmentId);
  const [updated] = await db
    .update(appointments)
    .set({ appointmentStatus: 'confirmed', updatedAt: new Date() })
    .where(and(eq(appointments.appointmentId, appointmentId), inArray(appointments.appointmentStatus, ['scheduled', 'rescheduled'])))
    .returning();
  if (!updated) throw new ConflictError('Only a scheduled appointment can be confirmed');
  return updated;
};

/**
 * Front desk cancels with a reason. It is the same appointment the patient sees: they are emailed,
 * the doctor is notified, and an open queue entry is closed.
 */
export const cancelFacilityAppointment = async (actor: FacilityActor, facilityId: string, appointmentId: string, reason: string) => {
  await assertFacilityRole(actor, facilityId, [...FRONT_DESK]);
  if (!reason.trim()) throw new ValidationError('Give a reason for cancelling');
  const appointment = await getFacilityAppointment(facilityId, appointmentId);
  const [updated] = await db
    .update(appointments)
    .set({ appointmentStatus: 'cancelled', cancellationReason: reason.trim(), cancelledBy: actor.userId, updatedAt: new Date() })
    .where(and(eq(appointments.appointmentId, appointmentId), inArray(appointments.appointmentStatus, OPEN_APPOINTMENT)))
    .returning();
  if (!updated) throw new ConflictError(`This appointment is ${appointment.appointmentStatus.replace('_', ' ')} and cannot be cancelled`);
  await syncQueueWithAppointment(appointmentId, 'cancelled');
  void notifyAppointmentChange(appointmentId, 'appointment-cancelled');
  const doctorUser = await doctorUserId(updated.doctorId);
  if (doctorUser && doctorUser !== actor.userId) {
    void notifyUsers(facilityId, [doctorUser], {
      kind: 'appointment_cancelled',
      title: 'An appointment was cancelled',
      body: `The appointment on ${updated.scheduledDate} at ${updated.scheduledTime.slice(0, 5)} was cancelled by the facility.`,
      path: '/doctor/appointments',
    });
  }
  return updated;
};

/** Front desk marks a patient who never arrived. Only after the start time, and not once checked in. */
export const markFacilityNoShow = async (actor: FacilityActor, facilityId: string, appointmentId: string) => {
  await assertFacilityRole(actor, facilityId, [...FRONT_DESK]);
  const appointment = await getFacilityAppointment(facilityId, appointmentId);
  if (appointmentStart(appointment.scheduledDate, appointment.scheduledTime).getTime() > Date.now()) {
    throw new ValidationError('An appointment can only be marked as missed after it was due to start');
  }
  const [entry] = await db.select({ status: queueEntries.status }).from(queueEntries).where(eq(queueEntries.appointmentId, appointmentId)).limit(1);
  if (entry) throw new ConflictError('This patient checked in. Update their place in the queue instead.');
  const [updated] = await db
    .update(appointments)
    .set({ appointmentStatus: 'no_show', updatedAt: new Date() })
    .where(and(eq(appointments.appointmentId, appointmentId), inArray(appointments.appointmentStatus, OPEN_APPOINTMENT)))
    .returning();
  if (!updated) throw new ConflictError(`This appointment is ${appointment.appointmentStatus.replace('_', ' ')}`);
  return updated;
};

/** A patient cancelled a facility appointment: tell the doctor. */
export const notifyFacilityOfPatientCancellation = async (appointmentId: string) => {
  const [a] = await db
    .select({ facilityId: appointments.facilityId, doctorId: appointments.doctorId, date: appointments.scheduledDate, time: appointments.scheduledTime })
    .from(appointments)
    .where(eq(appointments.appointmentId, appointmentId))
    .limit(1);
  if (!a?.facilityId) return;
  const doctorUser = await doctorUserId(a.doctorId);
  if (!doctorUser) return;
  await notifyUsers(a.facilityId, [doctorUser], {
    kind: 'appointment_cancelled',
    title: 'A patient cancelled an appointment',
    body: `The appointment on ${a.date} at ${a.time.slice(0, 5)} was cancelled by the patient.`,
    path: '/doctor/appointments',
  });
};

// ---------------------------------------------------------------- FA08: queue

// Allowed moves. Each sets the matching appointment state, so patient and facility views agree.
const QUEUE_ACTIONS: Record<string, { from: QueueStatus[]; to: QueueStatus; appointment?: AppointmentStatus; roles: readonly string[] }> = {
  call: { from: ['waiting'], to: 'called', roles: ['facility_admin', 'receptionist', 'nurse', 'doctor'] },
  requeue: { from: ['called'], to: 'waiting', roles: ['facility_admin', 'receptionist', 'nurse', 'doctor'] },
  start: { from: ['waiting', 'called'], to: 'in_service', appointment: 'in_progress', roles: ['facility_admin', 'nurse', 'doctor'] },
  finish: { from: ['in_service'], to: 'done', appointment: 'completed', roles: ['facility_admin', 'nurse', 'doctor'] },
  left: { from: ['waiting', 'called'], to: 'left', appointment: 'no_show', roles: ['facility_admin', 'receptionist', 'nurse'] },
};
export type QueueAction = keyof typeof QUEUE_ACTIONS;
export const QUEUE_ACTION_NAMES = Object.keys(QUEUE_ACTIONS) as QueueAction[];

/**
 * FA08: checking in puts the patient in the queue. Only today's open appointments, at an operational
 * facility. The owner is the appointment's doctor; the department comes from the service, or else
 * from the doctor's membership.
 */
export const checkIn = async (actor: FacilityActor, facilityId: string, appointmentId: string) => {
  const context = await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist', 'nurse']);
  assertFacilityOperational(context);
  const appointment = await getFacilityAppointment(facilityId, appointmentId);
  if (!OPEN_APPOINTMENT.includes(appointment.appointmentStatus)) {
    throw new ConflictError(`This appointment is ${appointment.appointmentStatus.replace('_', ' ')}`);
  }
  if (appointment.scheduledDate !== kigaliToday()) throw new ValidationError('Patients can only check in on the day of their appointment');

  const [owner] = await db
    .select({ membershipId: facilityMemberships.membershipId, departmentId: facilityMemberships.departmentId })
    .from(facilityMemberships)
    .innerJoin(doctors, eq(doctors.userId, facilityMemberships.userId))
    .where(and(eq(doctors.doctorId, appointment.doctorId), eq(facilityMemberships.facilityId, facilityId), eq(facilityMemberships.status, 'active')))
    .limit(1);
  if (!owner) throw new ConflictError('The appointment’s doctor is no longer active at this facility. Assign another doctor first.');
  const [service] = appointment.serviceId
    ? await db.select({ departmentId: facilityServices.departmentId }).from(facilityServices).where(eq(facilityServices.serviceId, appointment.serviceId)).limit(1)
    : [];

  return db.transaction(async (tx) => {
    const [entry] = await tx
      .insert(queueEntries)
      .values({
        facilityId,
        appointmentId,
        departmentId: service?.departmentId ?? owner.departmentId ?? null,
        ownerMembershipId: owner.membershipId,
        status: 'waiting',
        checkedInBy: actor.userId,
      })
      .onConflictDoNothing({ target: queueEntries.appointmentId })
      .returning();
    if (!entry) throw new ConflictError('This patient is already checked in');
    const [moved] = await tx
      .update(appointments)
      .set({ appointmentStatus: 'confirmed', updatedAt: new Date() })
      .where(and(eq(appointments.appointmentId, appointmentId), inArray(appointments.appointmentStatus, OPEN_APPOINTMENT)))
      .returning({ id: appointments.appointmentId });
    if (!moved) throw new ConflictError('This appointment changed meanwhile. Reload it.');
    return entry;
  });
};

const ownerProfiles = alias(userProfiles, 'owner_profiles');

export const listQueue = async (actor: FacilityActor, facilityId: string, filters: { departmentId?: string; includeClosed?: boolean }) => {
  const { actorMembership } = await assertFacilityRole(actor, facilityId, [...FLOOR]);
  const rows = await db
    .select({
      entry: queueEntries,
      scheduledTime: appointments.scheduledTime,
      patientFirstName: userProfiles.firstName,
      patientLastName: userProfiles.lastName,
      ownerUserId: facilityMemberships.userId,
      ownerRole: facilityMemberships.role,
      ownerFirstName: ownerProfiles.firstName,
      ownerLastName: ownerProfiles.lastName,
      departmentName: departments.name,
      serviceName: facilityServices.name,
    })
    .from(queueEntries)
    .innerJoin(appointments, eq(appointments.appointmentId, queueEntries.appointmentId))
    .leftJoin(userProfiles, eq(userProfiles.userId, appointments.patientId))
    .innerJoin(facilityMemberships, eq(facilityMemberships.membershipId, queueEntries.ownerMembershipId))
    .leftJoin(ownerProfiles, eq(ownerProfiles.userId, facilityMemberships.userId))
    .leftJoin(departments, eq(departments.departmentId, queueEntries.departmentId))
    .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
    .where(and(
      eq(queueEntries.facilityId, facilityId),
      filters.includeClosed
        ? sql`${queueEntries.checkedInAt} >= (now() - interval '1 day')`
        : inArray(queueEntries.status, ['waiting', 'called', 'in_service']),
      ...(filters.departmentId ? [eq(queueEntries.departmentId, filters.departmentId)] : []),
    ))
    .orderBy(asc(queueEntries.checkedInAt));
  const now = Date.now();
  let position = 0;
  return rows.map((r) => ({
    ...r.entry,
    position: r.entry.status === 'waiting' ? ++position : null,
    waitingMinutes: Math.floor(((r.entry.calledAt?.getTime() ?? now) - r.entry.checkedInAt.getTime()) / 60000),
    scheduledTime: r.scheduledTime,
    patientName: fullName(r.patientFirstName, r.patientLastName),
    owner: { membershipId: r.entry.ownerMembershipId, userId: r.ownerUserId, role: r.ownerRole, name: fullName(r.ownerFirstName, r.ownerLastName) },
    isMine: actorMembership?.membershipId === r.entry.ownerMembershipId,
    departmentName: r.departmentName,
    serviceName: r.serviceName,
  }));
};

/**
 * Moves a queue entry, with the appointment, in one transaction. Doctors only move their own
 * entries. A conditional update makes two people pressing at once safe: one wins, the other gets 409.
 */
export const moveQueueEntry = async (actor: FacilityActor, facilityId: string, entryId: string, action: QueueAction) => {
  const rule = QUEUE_ACTIONS[action];
  if (!rule) throw new ValidationError('Unknown queue action');
  const context = await assertFacilityRole(actor, facilityId, rule.roles as never);
  assertFacilityOperational(context);
  const [entry] = await db.select().from(queueEntries).where(and(eq(queueEntries.entryId, entryId), eq(queueEntries.facilityId, facilityId))).limit(1);
  if (!entry) throw new NotFoundError('Queue entry');
  if (context.actorMembership?.role === 'doctor' && context.actorMembership.membershipId !== entry.ownerMembershipId) {
    throw new AuthorizationError('Doctors can only move patients in their own queue');
  }
  const now = new Date();
  const stamp: Partial<typeof queueEntries.$inferInsert> =
    rule.to === 'called' ? { calledAt: now }
      : rule.to === 'waiting' ? { calledAt: null }
        : rule.to === 'in_service' ? { serviceStartedAt: now, calledAt: entry.calledAt ?? now }
          : { finishedAt: now };
  return db.transaction(async (tx) => {
    const [moved] = await tx
      .update(queueEntries)
      .set({ status: rule.to, ...stamp, updatedAt: now })
      .where(and(eq(queueEntries.entryId, entryId), inArray(queueEntries.status, rule.from)))
      .returning();
    if (!moved) throw new ConflictError(`This patient is ${entry.status.replace('_', ' ')} and cannot be moved that way`);
    if (rule.appointment) {
      await tx
        .update(appointments)
        .set({ appointmentStatus: rule.appointment, updatedAt: now })
        .where(eq(appointments.appointmentId, entry.appointmentId));
      if (rule.appointment === 'completed') await appointmentCompleted(entry.appointmentId, tx);
    }
    return moved;
  });
};

/** Hands a waiting or called patient to another active doctor or nurse of the facility. */
export const reassignQueueEntry = async (actor: FacilityActor, facilityId: string, entryId: string, membershipId: string) => {
  const context = await assertFacilityRole(actor, facilityId, ['facility_admin', 'receptionist', 'nurse']);
  assertFacilityOperational(context);
  const [target] = await db
    .select({ userId: facilityMemberships.userId, role: facilityMemberships.role, status: facilityMemberships.status })
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.membershipId, membershipId), eq(facilityMemberships.facilityId, facilityId)))
    .limit(1);
  if (!target || target.status !== 'active' || !['doctor', 'nurse'].includes(target.role)) {
    throw new ValidationError('Choose an active doctor or nurse of this facility');
  }
  const [moved] = await db
    .update(queueEntries)
    .set({ ownerMembershipId: membershipId, updatedAt: new Date() })
    .where(and(eq(queueEntries.entryId, entryId), eq(queueEntries.facilityId, facilityId), inArray(queueEntries.status, ['waiting', 'called'])))
    .returning();
  if (!moved) throw new ConflictError('Only a waiting or called patient can be handed over');
  void notifyUsers(facilityId, [target.userId], {
    kind: 'queue_assigned',
    title: 'A patient was added to your queue',
    body: 'A checked-in patient is now waiting for you.',
    path: `/facility/${facilityId}/queue`,
  });
  return moved;
};

/**
 * Called whenever an appointment changes outside the queue (patient cancels, doctor updates it), so
 * an open queue entry never disagrees with its appointment.
 */
export const syncQueueWithAppointment = async (appointmentId: string, status: AppointmentStatus) => {
  const target: QueueStatus | null =
    status === 'in_progress' ? 'in_service'
      : status === 'completed' ? 'done'
        : status === 'cancelled' || status === 'no_show' ? 'left'
          : null;
  if (!target) return;
  const now = new Date();
  await db
    .update(queueEntries)
    .set({
      status: target,
      ...(target === 'in_service' ? { serviceStartedAt: now, calledAt: sql`coalesce(${queueEntries.calledAt}, now())` } : { finishedAt: now }),
      updatedAt: now,
    })
    .where(and(
      eq(queueEntries.appointmentId, appointmentId),
      inArray(queueEntries.status, target === 'done' ? ['waiting', 'called', 'in_service'] : target === 'in_service' ? ['waiting', 'called'] : ['waiting', 'called', 'in_service']),
    ));
};

// ---------------------------------------------------------------- FA09: workload

/**
 * FA09: per-department counts for one day. Every appointment is counted once: in its service's
 * department, else its doctor's department, else "No department"; the totals are computed
 * separately and must equal the sum of the rows (reconciles: true).
 */
export const departmentWorkload = async (actor: FacilityActor, facilityId: string, date?: string) => {
  await assertFacilityRole(actor, facilityId, [...FRONT_DESK]);
  const day = date ?? kigaliToday();
  const deptExpr = sql<string | null>`coalesce(${facilityServices.departmentId}, ${facilityMemberships.departmentId})`;
  const rows = await db
    .select({
      departmentId: deptExpr,
      status: appointments.appointmentStatus,
      queueStatus: queueEntries.status,
      count: sql<number>`count(*)::int`,
    })
    .from(appointments)
    .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .leftJoin(facilityMemberships, and(
      eq(facilityMemberships.userId, doctors.userId),
      eq(facilityMemberships.facilityId, facilityId),
      inArray(facilityMemberships.status, ['active', 'suspended']),
    ))
    .leftJoin(queueEntries, eq(queueEntries.appointmentId, appointments.appointmentId))
    .where(and(eq(appointments.facilityId, facilityId), eq(appointments.scheduledDate, day)))
    .groupBy(deptExpr, appointments.appointmentStatus, queueEntries.status);

  const deptRows = await db.select({ departmentId: departments.departmentId, name: departments.name }).from(departments).where(eq(departments.facilityId, facilityId));
  const staff = await db
    .select({ departmentId: facilityMemberships.departmentId, count: sql<number>`count(*)::int` })
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.facilityId, facilityId), eq(facilityMemberships.status, 'active')))
    .groupBy(facilityMemberships.departmentId);

  const blank = () => ({ appointments: 0, byStatus: {} as Record<string, number>, waiting: 0, called: 0, inService: 0, done: 0, left: 0, activeStaff: 0 });
  const byDept = new Map<string, ReturnType<typeof blank> & { departmentId: string | null; name: string }>();
  const key = (id: string | null) => id ?? 'none';
  for (const d of deptRows) byDept.set(d.departmentId, { departmentId: d.departmentId, name: d.name, ...blank() });
  byDept.set('none', { departmentId: null, name: 'No department', ...blank() });
  for (const r of rows) {
    const row = byDept.get(key(r.departmentId)) ?? byDept.get('none')!;
    row.appointments += r.count;
    row.byStatus[r.status] = (row.byStatus[r.status] ?? 0) + r.count;
    if (r.queueStatus === 'waiting') row.waiting += r.count;
    if (r.queueStatus === 'called') row.called += r.count;
    if (r.queueStatus === 'in_service') row.inService += r.count;
    if (r.queueStatus === 'done') row.done += r.count;
    if (r.queueStatus === 'left') row.left += r.count;
  }
  for (const s of staff) (byDept.get(key(s.departmentId)) ?? byDept.get('none')!).activeStaff += s.count;

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(appointments)
    .where(and(eq(appointments.facilityId, facilityId), eq(appointments.scheduledDate, day)));
  const departmentsOut = [...byDept.values()].filter((d) => d.departmentId !== null || d.appointments > 0 || d.activeStaff > 0);
  const sum = departmentsOut.reduce((n, d) => n + d.appointments, 0);
  return { date: day, departments: departmentsOut, totalAppointments: total, reconciles: sum === total };
};

// ---------------------------------------------------------------- FA10: performance

/**
 * FA10: attendance and waiting times over a period, per department and for the whole facility.
 * Aggregates only; a group with fewer than MIN_REPORT_GROUP finished appointments shows no rates.
 */
export const performanceReport = async (actor: FacilityActor, facilityId: string, from: string, to: string) => {
  await assertFacilityRole(actor, facilityId, ['facility_admin']);
  if (from > to) throw new ValidationError('The start date must be before the end date');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
  if (days > 366) throw new ValidationError('Choose a period of at most one year');

  const deptExpr = sql<string | null>`coalesce(${queueEntries.departmentId}, ${facilityServices.departmentId})`;
  const rows = await db
    .select({
      departmentId: deptExpr,
      booked: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'completed')::int`,
      noShow: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'no_show')::int`,
      cancelled: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'cancelled')::int`,
      waits: sql<number>`count(${queueEntries.calledAt})::int`,
      avgWait: sql<number | null>`avg(extract(epoch from (${queueEntries.calledAt} - ${queueEntries.checkedInAt})) / 60)`,
      medianWait: sql<number | null>`percentile_cont(0.5) within group (order by extract(epoch from (${queueEntries.calledAt} - ${queueEntries.checkedInAt})) / 60)`,
    })
    .from(appointments)
    .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
    .leftJoin(queueEntries, eq(queueEntries.appointmentId, appointments.appointmentId))
    .where(and(eq(appointments.facilityId, facilityId), gte(appointments.scheduledDate, from), lte(appointments.scheduledDate, to)))
    .groupBy(deptExpr);
  const names = new Map(
    (await db.select({ id: departments.departmentId, name: departments.name }).from(departments).where(eq(departments.facilityId, facilityId))).map((d) => [d.id, d.name]),
  );

  const shape = (r: { booked: number; completed: number; noShow: number; cancelled: number; waits: number; avgWait: number | null; medianWait: number | null }) => {
    const attended = r.completed + r.noShow;
    const enough = attended >= MIN_REPORT_GROUP;
    const enoughWaits = r.waits >= MIN_REPORT_GROUP;
    return {
      booked: r.booked,
      completed: r.completed,
      noShow: r.noShow,
      cancelled: r.cancelled,
      attendanceRate: enough ? Math.round((r.completed / attended) * 1000) / 10 : null,
      averageWaitMinutes: enoughWaits && r.avgWait !== null ? Math.round(Number(r.avgWait)) : null,
      medianWaitMinutes: enoughWaits && r.medianWait !== null ? Math.round(Number(r.medianWait)) : null,
      suppressed: !enough || !enoughWaits,
    };
  };
  // The facility line is computed from all rows together, not averaged from departments.
  const [all] = await db
    .select({
      booked: sql<number>`count(*)::int`,
      completed: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'completed')::int`,
      noShow: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'no_show')::int`,
      cancelled: sql<number>`count(*) filter (where ${appointments.appointmentStatus} = 'cancelled')::int`,
      waits: sql<number>`count(${queueEntries.calledAt})::int`,
      avgWait: sql<number | null>`avg(extract(epoch from (${queueEntries.calledAt} - ${queueEntries.checkedInAt})) / 60)`,
      medianWait: sql<number | null>`percentile_cont(0.5) within group (order by extract(epoch from (${queueEntries.calledAt} - ${queueEntries.checkedInAt})) / 60)`,
    })
    .from(appointments)
    .leftJoin(queueEntries, eq(queueEntries.appointmentId, appointments.appointmentId))
    .where(and(eq(appointments.facilityId, facilityId), gte(appointments.scheduledDate, from), lte(appointments.scheduledDate, to)));

  return {
    from,
    to,
    minimumGroupSize: MIN_REPORT_GROUP,
    facility: shape(all),
    departments: rows.map((r) => ({ departmentId: r.departmentId, name: r.departmentId ? names.get(r.departmentId) ?? 'Department' : 'No department', ...shape(r) })),
  };
};

// ---------------------------------------------------------------- FA11: billing

/**
 * The invoices that belong to a facility: those for its appointments, plus (for bookings made before
 * appointments carried a facility, and standalone invoices) those of doctors assigned to it. Each
 * invoice therefore counts for exactly one facility.
 */
const facilityInvoiceCondition = (facilityId: string): SQL =>
  or(
    eq(appointments.facilityId, facilityId),
    and(isNull(appointments.facilityId), eq(doctors.facilityId, facilityId))!,
  )!;

const money = (cents: number) => (cents / 100).toFixed(2);
const cents = (value: string | number | null | undefined) => Math.round(Number(value ?? 0) * 100);

export const facilityInvoices = async (facilityId: string, filters: { from?: string; to?: string; status?: string } = {}) => {
  const patientProfiles = alias(userProfiles, 'patient_profiles');
  const rows = await db
    .select({
      invoiceId: invoices.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      status: invoices.invoiceStatus,
      total: invoices.totalAmount,
      paidAt: invoices.paidAt,
      doctorId: invoices.doctorId,
      // Rwanda: the patient, and the insurer / patient shares when staff split the bill (Mutuelle, RSSB, private).
      patientId: invoices.patientId,
      insurerShare: invoices.insurerShare,
      patientShare: invoices.patientShare,
      doctorFirstName: doctorProfiles.firstName,
      doctorLastName: doctorProfiles.lastName,
      patientFirstName: patientProfiles.firstName,
      patientLastName: patientProfiles.lastName,
      serviceName: facilityServices.name,
      appointmentId: appointments.appointmentId,
    })
    .from(invoices)
    .innerJoin(doctors, eq(doctors.doctorId, invoices.doctorId))
    .leftJoin(doctorProfiles, eq(doctorProfiles.userId, doctors.userId))
    .leftJoin(patientProfiles, eq(patientProfiles.userId, invoices.patientId))
    .leftJoin(consultations, eq(consultations.consultationId, invoices.consultationId))
    .leftJoin(appointments, eq(appointments.appointmentId, consultations.appointmentId))
    .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
    .where(and(
      facilityInvoiceCondition(facilityId),
      ...(filters.from ? [gte(invoices.invoiceDate, filters.from)] : []),
      ...(filters.to ? [lte(invoices.invoiceDate, filters.to)] : []),
      ...(filters.status ? [eq(invoices.invoiceStatus, filters.status as 'paid')] : []),
    ))
    .orderBy(desc(invoices.invoiceDate));
  const refunded = rows.length
    ? await db
      .select({ invoiceId: refunds.invoiceId, amount: sql<string>`sum(${refunds.amount})` })
      .from(refunds)
      .where(and(eq(refunds.status, 'processed'), inArray(refunds.invoiceId, rows.map((r) => r.invoiceId))))
      .groupBy(refunds.invoiceId)
    : [];
  const refundOf = new Map(refunded.map((r) => [r.invoiceId, cents(r.amount)]));
  return rows.map((r) => ({ ...r, refundedCents: refundOf.get(r.invoiceId) ?? 0 }));
};

/**
 * FA11: a facility admin's billing view. Totals are summed from the same rows that are listed, in
 * whole cents, so the list and the totals always reconcile.
 */
export const facilityBilling = async (actor: FacilityActor, facilityId: string, filters: { from?: string; to?: string; status?: string }) => {
  await assertFacilityRole(actor, facilityId, ['facility_admin']);
  const { facility } = await getFacilityOrThrow(facilityId);
  const rows = await facilityInvoices(facilityId, filters);
  let paid = 0;
  let refunded = 0;
  let pending = 0;
  let other = 0;
  for (const r of rows) {
    const total = cents(r.total);
    if (r.status === 'paid' || r.status === 'refunded') {
      paid += total;
      refunded += r.refundedCents;
    } else if (r.status === 'pending') pending += total;
    else other += total;
  }
  return {
    facility: { facilityId, name: facility.name, settlementAccountRef: facility.settlementAccountRef },
    invoices: rows.map(({ refundedCents, doctorFirstName, doctorLastName, patientFirstName, patientLastName, ...r }) => ({
      ...r,
      doctorName: fullName(doctorFirstName, doctorLastName),
      patientName: fullName(patientFirstName, patientLastName),
      refunded: money(refundedCents),
    })),
    totals: {
      count: rows.length,
      paidGross: money(paid),
      refunded: money(refunded),
      net: money(paid - refunded),
      pending: money(pending),
      other: money(other),
    },
  };
};
