import { appointmentBooked, appointmentCompleted } from './appointment-events';
import { assertBookableDoctor } from './professional.service';
import { eq, and, like, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../config/database';
import { users, userProfiles, doctors, appointments, doctorAvailability, facilities, facilityServices } from '../db/schemas';
import { appointmentStart, notifyAppointmentChange } from './appointment-notify.service';
import { patientChangeCutoffFor, patientChangeCutoffs } from './facility-rules.service';
import { isUniqueViolation } from '../utils/errors';
import {
  AppointmentFilters,
  UpdateAppointment,
  BookAppointmentRequest,
  DoctorBookAppointmentRequest,
  AppointmentWithDetails,
  UpdateAppointmentStatusRequest,
  RescheduleAppointmentRequest,
  CheckAvailabilityRequest,
  AppointmentStatus,
} from '../db/schemas/appointments';
import { NotFoundError, ConflictError, ValidationError, AuthorizationError } from '../utils/errors';
import { v4 as uuidv4 } from 'uuid';
import { AccessRequester, canActForPatient, hasCareRelationship } from './access.service';
import { facilityBookingContext, facilitySlots } from './facility-catalogue.service';
import { notifyFacilityOfPatientCancellation, syncQueueWithAppointment } from './facility-operations.service';
import { afterBooking, billingStatusFor, onAppointmentCancelled, onAppointmentConfirmed, onAppointmentMovedByPatient, resolvePayer } from './booking-billing.service';

// A clash on the active-slot unique index (two bookings at the same moment) becomes a 409.
const insertOrConflict = async <T>(query: PromiseLike<T>, message = 'Time slot is not available'): Promise<T> => {
  try {
    return await query;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(message);
    throw error;
  }
};

export class AppointmentService {
  // Book an appointment for a patient under the authenticated doctor's own profile.
  async bookAppointmentForDoctor(userId: string, data: DoctorBookAppointmentRequest): Promise<AppointmentWithDetails> {
    const [doctor] = await db
      .select({ doctorId: doctors.doctorId })
      .from(doctors)
      .where(eq(doctors.userId, userId))
      .limit(1);

    if (!doctor) {
      throw new NotFoundError('Doctor profile');
    }

    // PF14: an appointment is a care relationship and opens the patient's records, so a doctor may
    // only book follow-ups for patients already in their care. New patients book with the doctor.
    if (!(await hasCareRelationship(doctor.doctorId, data.patientId))) {
      throw new AuthorizationError('You can only book appointments for patients already in your care');
    }

    const availableSlots = await this.getAvailableTimeSlots(doctor.doctorId, data.scheduledDate);
    if (!availableSlots.includes(data.scheduledTime)) {
      throw new ConflictError('Selected time slot is not available');
    }

    return this.bookAppointment(data.patientId, {
      doctorId: doctor.doctorId,
      appointmentType: data.appointmentType,
      scheduledDate: data.scheduledDate,
      scheduledTime: data.scheduledTime,
      payerType: data.payerType,
      insurerId: data.insurerId,
      memberNumber: data.memberNumber,
    }, { bookedBy: 'doctor' });
  }

  // Book appointment (patient)
  async bookAppointment(patientId: string, data: BookAppointmentRequest, opts: { bookedBy?: 'patient' | 'doctor' } = {}): Promise<AppointmentWithDetails> {
    const { doctorId, appointmentType, scheduledDate, scheduledTime } = data;
    const bookedBy = opts.bookedBy ?? 'patient';
    // BOOK-1: the patient chooses private, insured (insurer and member number) or mutuelle. A doctor
    // booking a follow-up may leave it empty.
    if (bookedBy === 'patient' && !data.payerType) {
      throw new ValidationError('Choose who pays: private, insured or mutuelle', [{ field: 'payerType', message: 'Choose who pays' }]);
    }
    const payer = data.payerType ? await resolvePayer({ payerType: data.payerType, insurerId: data.insurerId, memberNumber: data.memberNumber }) : null;

    // Verify patient exists
    const patient = await db
      .select()
      .from(users)
      .where(eq(users.userId, patientId))
      .limit(1);

    if (!patient[0] || patient[0].userType !== 'patient') {
      throw new NotFoundError('Patient');
    }

    // Verify doctor exists and is active
    const doctor = await db
      .select()
      .from(doctors)
      .leftJoin(users, eq(doctors.userId, users.userId))
      .where(eq(doctors.doctorId, doctorId))
      .limit(1);

    if (!doctor[0] || !doctor[0].doctors.isActive) {
      throw new NotFoundError('Active doctor');
    }
    // DOC-3/DOC-4: an unapproved doctor, or one whose licence expired, cannot be booked.
    await assertBookableDoctor(doctor[0].doctors.userId);

    // FA06/FA07: a facility booking is for an approved service, with a doctor who works there, inside
    // their approved hours. Otherwise (PC02) the time must be one of the doctor's own open slots.
    const facilityContext = data.serviceId ? await facilityBookingContext(data.serviceId, doctorId) : null;
    const openSlots = facilityContext
      ? await facilitySlots(data.serviceId!, doctorId, scheduledDate)
      : await this.getAvailableTimeSlots(doctorId, scheduledDate);
    if (!openSlots.includes(scheduledTime)) {
      throw new ConflictError('Time slot is not available');
    }

    // Create appointment. The unique index on active slots stops two simultaneous bookings.
    const appointmentId = uuidv4();
    await insertOrConflict(db.insert(appointments).values({
      appointmentId,
      patientId,
      doctorId,
      appointmentType,
      appointmentStatus: 'scheduled',
      scheduledDate,
      scheduledTime,
      consultationFee: facilityContext ? facilityContext.service.price : doctor[0].doctors.consultationFee,
      // The clinic the visit belongs to: the booked service's facility, else (direct booking) the doctor's
      // facility at booking time. Billing (clinicOf) and the permission engine use the same rule, and stamping it
      // keeps the visit at that clinic if the doctor later moves.
      facilityId: facilityContext?.service.facilityId ?? doctor[0].doctors.facilityId ?? null,
      serviceId: facilityContext?.service.serviceId ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));

    await appointmentBooked(appointmentId);
    await afterBooking(appointmentId, payer, { bookedBy, serviceId: data.serviceId ?? null });
    void notifyAppointmentChange(appointmentId, 'appointment-confirmed');
    return this.getAppointment(appointmentId);
  }

  // Check time slot availability
  async checkTimeSlotAvailability(doctorId: string, scheduledDate: string, scheduledTime: string): Promise<boolean> {
    const existingAppointment = await db
      .select()
      .from(appointments)
      .where(
        and(
          eq(appointments.doctorId, doctorId),
          eq(appointments.scheduledDate, scheduledDate),
          eq(appointments.scheduledTime, scheduledTime),
          sql`${appointments.appointmentStatus} NOT IN ('cancelled', 'no_show')`
        )
      )
      .limit(1);

    return !existingAppointment[0];
  }

  // Open slots for a doctor on a date (Kigali time). Uses the doctor's weekly availability; a doctor
  // who has never set any availability gets the default 09:00-17:00 in 30-minute slots.
  // Booked slots, and slots that have already started, are left out.
  async getAvailableTimeSlots(doctorId: string, date: string): Promise<string[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const dayOfWeek = new Date(`${date}T12:00:00Z`).getUTCDay();

    const periods = await db
      .select({
        dayOfWeek: doctorAvailability.dayOfWeek,
        startTime: doctorAvailability.startTime,
        endTime: doctorAvailability.endTime,
        slotDuration: doctorAvailability.slotDuration,
        isActive: doctorAvailability.isActive,
      })
      .from(doctorAvailability)
      .where(eq(doctorAvailability.doctorId, doctorId));

    const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
    const allSlots = new Set<string>();
    const todays = periods.length
      ? periods.filter((p) => p.isActive && p.dayOfWeek === dayOfWeek)
      : [{ startTime: '09:00:00', endTime: '17:00:00', slotDuration: 30 }];
    for (const period of todays) {
      const end = toMinutes(period.endTime);
      for (let m = toMinutes(period.startTime); m + period.slotDuration <= end; m += period.slotDuration) allSlots.add(toTime(m));
    }

    const bookedSlots = await db
      .select({ scheduledTime: appointments.scheduledTime })
      .from(appointments)
      .where(
        and(
          eq(appointments.doctorId, doctorId),
          eq(appointments.scheduledDate, date),
          sql`${appointments.appointmentStatus} NOT IN ('cancelled', 'no_show')`
        )
      );
    const booked = new Set(bookedSlots.map((slot) => slot.scheduledTime));
    const now = Date.now();
    return [...allSlots]
      .filter((slot) => !booked.has(slot) && appointmentStart(date, slot).getTime() > now)
      .sort();
  }

  // Open slots to move an existing appointment to: a facility appointment stays inside the doctor's
  // approved hours at that facility (and is refused while the facility is suspended).
  private async slotsForMove(appointment: { doctorId: string; serviceId: string | null }, date: string) {
    return appointment.serviceId
      ? facilitySlots(appointment.serviceId, appointment.doctorId, date)
      : this.getAvailableTimeSlots(appointment.doctorId, date);
  }

  // List appointments with filters
  async listAppointments(filters: AppointmentFilters) {
    const {
      patientId,
      doctorId,
      appointmentType,
      appointmentStatus,
      startDate,
      endDate,
      page = 1,
      limit = 10,
    } = filters;

    // The doctor's name lives in user_profiles too, so it needs a second, aliased join.
    const doctorProfiles = alias(userProfiles, 'doctor_profiles');

    const baseQuery = db
      .select({
        appointmentId: appointments.appointmentId,
        patientId: appointments.patientId,
        doctorId: appointments.doctorId,
        appointmentType: appointments.appointmentType,
        appointmentStatus: appointments.appointmentStatus,
        scheduledDate: appointments.scheduledDate,
        scheduledTime: appointments.scheduledTime,
        consultationFee: appointments.consultationFee,
        facilityId: appointments.facilityId,
        facilityName: facilities.name,
        facilityStatus: facilities.verificationStatus,
        serviceId: appointments.serviceId,
        serviceName: facilityServices.name,
        cancellationReason: appointments.cancellationReason,
        createdAt: appointments.createdAt,
        updatedAt: appointments.updatedAt,
        // Patient info
        patientEmail: users.email,
        patientPhone: users.phoneNumber,
        patientFirstName: userProfiles.firstName,
        patientLastName: userProfiles.lastName,
        // Doctor info
        doctorSpecialty: doctors.specialty,
        doctorConsultationFee: doctors.consultationFee,
        doctorFirstName: doctorProfiles.firstName,
        doctorLastName: doctorProfiles.lastName,
      })
      .from(appointments)
      .leftJoin(users, eq(appointments.patientId, users.userId))
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId))
      .leftJoin(doctors, eq(appointments.doctorId, doctors.doctorId))
      .leftJoin(doctorProfiles, eq(doctors.userId, doctorProfiles.userId))
      .leftJoin(facilities, eq(facilities.facilityId, appointments.facilityId))
      .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId));

    // Build conditions
    const conditions: any[] = [];

    if (patientId) {
      conditions.push(eq(appointments.patientId, patientId));
    }

    if (doctorId) {
      conditions.push(eq(appointments.doctorId, doctorId));
    }

    if (appointmentType) {
      conditions.push(eq(appointments.appointmentType, appointmentType));
    }

    if (appointmentStatus) {
      conditions.push(eq(appointments.appointmentStatus, appointmentStatus));
    }

    if (startDate) {
      conditions.push(sql`${appointments.scheduledDate} >= ${startDate}`);
    }

    if (endDate) {
      conditions.push(sql`${appointments.scheduledDate} <= ${endDate}`);
    }

    // Apply filters and execute query
    const offset = (page - 1) * limit;
    const results = conditions.length > 0
      ? await baseQuery.where(and(...conditions)).limit(limit).offset(offset).orderBy(appointments.scheduledDate, appointments.scheduledTime)
      : await baseQuery.limit(limit).offset(offset).orderBy(appointments.scheduledDate, appointments.scheduledTime);

    // Get total count
    const countQueryBase = db.select({ count: sql<number>`count(*)` }).from(appointments);
    const totalResult = conditions.length > 0
      ? await countQueryBase.where(and(...conditions))
      : await countQueryBase;
    const total = totalResult[0].count;
    // BOOK-5: payer, transfer and booking fee status, shown on the doctor's schedule and the patient's list.
    const billing = await billingStatusFor(results.map((r) => r.appointmentId));
    // PC03: the cut-off for patient changes that applies to each appointment (the facility's own, else the platform's).
    const cutoffOf = await patientChangeCutoffs(results.map((r) => r.facilityId));

    return {
      appointments: results.map((appointment) => ({
        billing: billing.get(appointment.appointmentId) ?? null,
        patientChangeCutoffHours: cutoffOf(appointment.facilityId),
        appointmentId: appointment.appointmentId,
        patientId: appointment.patientId,
        doctorId: appointment.doctorId,
        appointmentType: appointment.appointmentType,
        appointmentStatus: appointment.appointmentStatus,
        scheduledDate: appointment.scheduledDate,
        scheduledTime: appointment.scheduledTime,
        consultationFee: appointment.consultationFee,
        facility: appointment.facilityId
          ? { facilityId: appointment.facilityId, name: appointment.facilityName, status: appointment.facilityStatus }
          : null,
        service: appointment.serviceId ? { serviceId: appointment.serviceId, name: appointment.serviceName } : null,
        cancellationReason: appointment.cancellationReason,
        createdAt: appointment.createdAt,
        updatedAt: appointment.updatedAt,
        patient: {
          email: appointment.patientEmail,
          phoneNumber: appointment.patientPhone,
          profile: appointment.patientFirstName
            ? {
                firstName: appointment.patientFirstName,
                lastName: appointment.patientLastName,
              }
            : undefined,
        },
        doctor: {
          firstName: appointment.doctorFirstName,
          lastName: appointment.doctorLastName,
          specialty: appointment.doctorSpecialty,
          consultationFee: appointment.doctorConsultationFee,
          user: {
            email: '',
            profile: appointment.doctorFirstName
              ? { firstName: appointment.doctorFirstName, lastName: appointment.doctorLastName }
              : undefined,
          },
        },
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
        hasNext: page < Math.ceil(total / limit),
        hasPrev: page > 1,
      },
    };
  }

  // Get appointment by ID with full details
  async getAppointment(appointmentId: string): Promise<AppointmentWithDetails> {
    const result = await db
      .select({
        appointmentId: appointments.appointmentId,
        patientId: appointments.patientId,
        doctorId: appointments.doctorId,
        appointmentType: appointments.appointmentType,
        appointmentStatus: appointments.appointmentStatus,
        scheduledDate: appointments.scheduledDate,
        scheduledTime: appointments.scheduledTime,
        consultationFee: appointments.consultationFee,
        facilityId: appointments.facilityId,
        facilityName: facilities.name,
        facilityStatus: facilities.verificationStatus,
        serviceId: appointments.serviceId,
        serviceName: facilityServices.name,
        cancellationReason: appointments.cancellationReason,
        createdAt: appointments.createdAt,
        updatedAt: appointments.updatedAt,
        // Patient info
        patientEmail: users.email,
        patientPhone: users.phoneNumber,
        patientFirstName: userProfiles.firstName,
        patientLastName: userProfiles.lastName,
        // Doctor info
        doctorSpecialty: doctors.specialty,
        doctorConsultationFee: doctors.consultationFee,
      })
      .from(appointments)
      .leftJoin(users, eq(appointments.patientId, users.userId))
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId))
      .leftJoin(doctors, eq(appointments.doctorId, doctors.doctorId))
      .leftJoin(facilities, eq(facilities.facilityId, appointments.facilityId))
      .leftJoin(facilityServices, eq(facilityServices.serviceId, appointments.serviceId))
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);

    if (!result[0]) {
      throw new NotFoundError('Appointment');
    }

    const appointment = result[0];
    // FA07: where and for what the appointment is, so patient and facility see the same booking.
    const facilityDetails = {
      facility: appointment.facilityId
        ? { facilityId: appointment.facilityId, name: appointment.facilityName, status: appointment.facilityStatus }
        : null,
      service: appointment.serviceId ? { serviceId: appointment.serviceId, name: appointment.serviceName } : null,
      cancellationReason: appointment.cancellationReason,
    };
    const billing = (await billingStatusFor([appointment.appointmentId])).get(appointment.appointmentId) ?? null;
    return {
      ...facilityDetails,
      ...{ billing },
      appointmentId: appointment.appointmentId,
      patientId: appointment.patientId,
      doctorId: appointment.doctorId,
      appointmentType: appointment.appointmentType,
      appointmentStatus: appointment.appointmentStatus,
      scheduledDate: appointment.scheduledDate,
      scheduledTime: appointment.scheduledTime,
      consultationFee: appointment.consultationFee,
      createdAt: appointment.createdAt,
      updatedAt: appointment.updatedAt,
      patient: {
        email: appointment.patientEmail,
        phoneNumber: appointment.patientPhone,
        profile: appointment.patientFirstName
          ? {
              firstName: appointment.patientFirstName,
              lastName: appointment.patientLastName,
            }
          : undefined,
      },
      doctor: {
        specialty: appointment.doctorSpecialty,
        consultationFee: appointment.doctorConsultationFee,
        user: {
          email: '',
          profile: undefined,
        },
      },
    };
  }

  // Update appointment
  async updateAppointment(appointmentId: string, data: UpdateAppointment): Promise<AppointmentWithDetails> {
    const appointment = await db
      .select()
      .from(appointments)
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);

    if (!appointment[0]) {
      throw new NotFoundError('Appointment');
    }

    await db
      .update(appointments)
      .set({
        ...data,
        updatedAt: new Date(),
      })
      .where(eq(appointments.appointmentId, appointmentId));

    return this.getAppointment(appointmentId);
  }

  // Update appointment status
  async updateAppointmentStatus(appointmentId: string, data: UpdateAppointmentStatusRequest): Promise<AppointmentWithDetails> {
    const appointment = await db
      .select()
      .from(appointments)
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);

    if (!appointment[0]) {
      throw new NotFoundError('Appointment');
    }

    await db
      .update(appointments)
      .set({
        appointmentStatus: data.appointmentStatus,
        updatedAt: new Date(),
      })
      .where(eq(appointments.appointmentId, appointmentId));

    if (data.appointmentStatus === 'completed') await appointmentCompleted(appointmentId);
    return this.getAppointment(appointmentId);
  }

  async updateDoctorAppointmentStatus(
    appointmentId: string,
    userId: string,
    data: UpdateAppointmentStatusRequest,
  ): Promise<AppointmentWithDetails> {
    const appointment = await this.getDoctorOwnedAppointment(appointmentId, userId);
    const allowedTransitions: Record<AppointmentStatus, AppointmentStatus[]> = {
      scheduled: ['confirmed', 'in_progress', 'cancelled', 'no_show'],
      confirmed: ['in_progress', 'cancelled', 'no_show'],
      in_progress: ['completed', 'cancelled'],
      rescheduled: ['confirmed', 'in_progress', 'cancelled', 'no_show'],
      completed: [],
      cancelled: [],
      no_show: [],
    };

    if (!allowedTransitions[appointment.appointmentStatus]?.includes(data.appointmentStatus)) {
      throw new ValidationError(`Cannot change an appointment from ${appointment.appointmentStatus} to ${data.appointmentStatus}`);
    }

    await db
      .update(appointments)
      .set({
        appointmentStatus: data.appointmentStatus,
        ...(data.appointmentStatus === 'cancelled' ? { cancelledBy: userId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(appointments.appointmentId, appointmentId));

    // FA07/FA08: the facility queue follows the doctor's changes, so both views agree.
    await syncQueueWithAppointment(appointmentId, data.appointmentStatus);
    if (data.appointmentStatus === 'completed') await appointmentCompleted(appointmentId);
    if (data.appointmentStatus === 'cancelled') void notifyAppointmentChange(appointmentId, 'appointment-cancelled');
    // PAY-14: confirming asks the patient for the booking service fee; PAY-18: cancelling offers a refund or new date.
    if (['confirmed', 'in_progress', 'completed'].includes(data.appointmentStatus)) await onAppointmentConfirmed(appointmentId);
    if (data.appointmentStatus === 'cancelled' || data.appointmentStatus === 'no_show') await onAppointmentCancelled(appointmentId);
    return this.getAppointment(appointmentId);
  }

  async rescheduleDoctorAppointment(
    appointmentId: string,
    userId: string,
    data: RescheduleAppointmentRequest,
  ): Promise<AppointmentWithDetails> {
    const appointment = await this.getDoctorOwnedAppointment(appointmentId, userId);
    if (!['scheduled', 'confirmed', 'rescheduled'].includes(appointment.appointmentStatus)) {
      throw new ValidationError('Only scheduled appointments can be rescheduled');
    }

    const hasChangedSlot =
      appointment.scheduledDate !== data.scheduledDate || appointment.scheduledTime !== data.scheduledTime;
    if (hasChangedSlot) {
      const availableSlots = await this.slotsForMove(appointment, data.scheduledDate);
      if (!availableSlots.includes(data.scheduledTime)) {
        throw new ConflictError('New time slot is not available');
      }
    }

    await this.moveAppointment(appointmentId, data, hasChangedSlot);
    return this.getAppointment(appointmentId);
  }

  // Moves an appointment; the reminder is sent again for the new time, and the patient is told.
  private async moveAppointment(appointmentId: string, data: RescheduleAppointmentRequest, changed: boolean) {
    await insertOrConflict(
      db
        .update(appointments)
        .set({
          scheduledDate: data.scheduledDate,
          scheduledTime: data.scheduledTime,
          appointmentStatus: 'rescheduled',
          ...(changed ? { reminderSentAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(appointments.appointmentId, appointmentId)),
      'New time slot is not available',
    );
    if (changed) void notifyAppointmentChange(appointmentId, 'appointment-rescheduled');
  }

  private async getDoctorOwnedAppointment(appointmentId: string, userId: string) {
    const [doctor] = await db
      .select({ doctorId: doctors.doctorId })
      .from(doctors)
      .where(eq(doctors.userId, userId))
      .limit(1);
    if (!doctor) {
      throw new NotFoundError('Doctor profile');
    }

    const [appointment] = await db
      .select()
      .from(appointments)
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);
    if (!appointment) {
      throw new NotFoundError('Appointment');
    }
    if (appointment.doctorId !== doctor.doctorId) {
      throw new AuthorizationError('You can only manage your own appointments');
    }

    return appointment;
  }

  // PC03: a patient (or their guardian or caregiver) changes their own appointment, within the
  // facility policy: only active appointments, and not within patientChangeCutoffHours of the start.
  private async getChangeableAppointment(actor: AccessRequester, appointmentId: string) {
    const [appointment] = await db.select().from(appointments).where(eq(appointments.appointmentId, appointmentId)).limit(1);
    if (!appointment) throw new NotFoundError('Appointment');
    if (!(await canActForPatient(actor, appointment.patientId))) {
      // Same answer as a missing appointment, so IDs of other people's appointments are not confirmed.
      throw new NotFoundError('Appointment');
    }
    if (!['scheduled', 'confirmed', 'rescheduled'].includes(appointment.appointmentStatus)) {
      throw new ValidationError(`This appointment is ${appointment.appointmentStatus.replace('_', ' ')} and can no longer be changed`);
    }
    // PC03: the facility's own cut-off when it set one, else the platform default.
    const facilityId =
      appointment.facilityId ??
      (await db.select({ f: doctors.facilityId }).from(doctors).where(eq(doctors.doctorId, appointment.doctorId)).limit(1))[0]?.f ??
      null;
    const { hours: patientChangeCutoffHours } = await patientChangeCutoffFor(facilityId);
    const startsInMs = appointmentStart(appointment.scheduledDate, appointment.scheduledTime).getTime() - Date.now();
    if (startsInMs < patientChangeCutoffHours * 3_600_000) {
      throw new ValidationError(
        patientChangeCutoffHours > 0
          ? `Appointments can only be changed up to ${patientChangeCutoffHours} hour(s) before they start. Please contact the doctor or facility.`
          : 'This appointment has already started',
      );
    }
    return appointment;
  }

  async rescheduleAppointment(actor: AccessRequester, appointmentId: string, data: RescheduleAppointmentRequest): Promise<AppointmentWithDetails> {
    const appointment = await this.getChangeableAppointment(actor, appointmentId);
    const changed = appointment.scheduledDate !== data.scheduledDate || appointment.scheduledTime !== data.scheduledTime;
    if (!changed) throw new ValidationError('Choose a different date or time');

    const openSlots = await this.slotsForMove(appointment, data.scheduledDate);
    if (!openSlots.includes(data.scheduledTime)) {
      throw new ConflictError('New time slot is not available');
    }

    await this.moveAppointment(appointmentId, data, true);
    // PAY-18: one change of date is free; after that a new booking fee is asked when the doctor confirms.
    await onAppointmentMovedByPatient(appointmentId);
    return this.getAppointment(appointmentId);
  }

  async cancelAppointment(actor: AccessRequester, appointmentId: string, reason?: string): Promise<AppointmentWithDetails> {
    await this.getChangeableAppointment(actor, appointmentId);
    const [updated] = await db
      .update(appointments)
      .set({ appointmentStatus: 'cancelled', cancelledBy: actor.userId, cancellationReason: reason?.trim() || null, updatedAt: new Date() })
      .where(and(eq(appointments.appointmentId, appointmentId), sql`${appointments.appointmentStatus} IN ('scheduled', 'confirmed', 'rescheduled')`))
      .returning({ id: appointments.appointmentId });
    if (!updated) throw new ConflictError('This appointment changed meanwhile. Please reload it.');

    await syncQueueWithAppointment(appointmentId, 'cancelled');
    void notifyAppointmentChange(appointmentId, 'appointment-cancelled');
    void notifyFacilityOfPatientCancellation(appointmentId);
    // PAY-17/18: an unpaid fee is cancelled; a paid one becomes a credit if cancelled 24 hours or more before.
    await onAppointmentCancelled(appointmentId);
    return this.getAppointment(appointmentId);
  }

  // Get patient's appointments
  async getPatientAppointments(patientId: string, filters: Pick<AppointmentFilters, 'appointmentStatus' | 'startDate' | 'endDate' | 'page' | 'limit'>) {
    return this.listAppointments({
      ...filters,
      patientId,
    });
  }

  // Get doctor's appointments  
  async getDoctorAppointments(doctorId: string, filters: Pick<AppointmentFilters, 'appointmentStatus' | 'startDate' | 'endDate' | 'page' | 'limit'>) {
    return this.listAppointments({
      ...filters,
      doctorId,
    });
  }

  // Delete appointment (admin only)
  async deleteAppointment(appointmentId: string): Promise<void> {
    const appointment = await db
      .select()
      .from(appointments)
      .where(eq(appointments.appointmentId, appointmentId))
      .limit(1);

    if (!appointment[0]) {
      throw new NotFoundError('Appointment');
    }

    await db.delete(appointments).where(eq(appointments.appointmentId, appointmentId));
  }
}
