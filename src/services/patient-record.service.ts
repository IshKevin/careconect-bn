import { and, desc, eq, lt, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  appointments,
  auditLogs,
  carePlans,
  carePlanVersions,
  consultations,
  doctors,
  patientAllergies,
  patientMeasurements,
  patientMedicalHistory,
  patientMedications,
  patients,
  patientSymptomCheckins,
  userProfiles,
  users,
} from '../db/schemas';
import { NotFoundError, ValidationError } from '../utils/errors';
import { MEASUREMENT_TYPES } from './measurement.service';
import { currentHistory } from './emr/current-history';
import { LIFESTYLE_SPEC, lifestyleForTimeline } from './patient-wellbeing.service';

// PA02/PA03: a clinician confirms (or un-confirms) an item the patient recorded.
// PB02: the patient's health timeline.  PA07: who accessed the patient's record.

export type RecordKind = 'allergy' | 'medication' | 'history';

const recordTables = {
  allergy: { table: patientAllergies, id: patientAllergies.allergyId, patientId: patientAllergies.patientId, label: 'Allergy' },
  medication: { table: patientMedications, id: patientMedications.medicationId, patientId: patientMedications.patientId, label: 'Medication' },
  history: { table: patientMedicalHistory, id: patientMedicalHistory.historyId, patientId: patientMedicalHistory.patientId, label: 'Medical history entry' },
} as const;

/** Route middleware has already checked the clinician may read this patient's record. */
export const setRecordVerification = async (
  clinicianUserId: string,
  patientUserId: string,
  kind: RecordKind,
  recordId: string,
  verified: boolean,
) => {
  const config = recordTables[kind];
  if (!config) throw new ValidationError('Unknown record type');
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  if (!patient) throw new NotFoundError('Patient profile');

  const values = {
    verificationStatus: verified ? ('verified' as const) : ('unverified' as const),
    verifiedBy: verified ? clinicianUserId : null,
    verifiedAt: verified ? new Date() : null,
    updatedAt: new Date(),
    ...(kind === 'allergy' ? { verifiedByDoctor: verified } : {}),
  };
  const [updated] = await db
    .update(config.table)
    .set(values as any)
    .where(and(eq(config.id, recordId), eq(config.patientId, patient.patientId)))
    .returning({ id: config.id, verificationStatus: (config.table as typeof patientAllergies).verificationStatus });
  if (!updated) throw new NotFoundError(config.label);
  return { recordId, kind, verificationStatus: updated.verificationStatus };
};

// ---------------- PB02: health timeline ----------------

export interface TimelineEvent {
  /** Stable and unique: the kind of record and its ID, so an event never appears twice. */
  id: string;
  kind: 'appointment' | 'consultation' | 'measurement' | 'symptom_checkin' | 'care_plan' | 'condition' | 'allergy' | 'medication' | 'lifestyle';
  occurredAt: string;
  title: string;
  detail: string | null;
  source: string;
  link: string | null;
}

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : new Date(0).toISOString());
const doctorName = (first?: string | null, last?: string | null) => (first || last ? `Dr. ${[first, last].filter(Boolean).join(' ')}` : 'your doctor');

/**
 * audience: PB06 lifestyle records appear only for kinds the patient turned on, and for clinicians
 * only when the patient shared them. Defaults to 'clinician' (the stricter view).
 */
export const getTimeline = async (
  patientUserId: string,
  options: { before?: Date; limit?: number; audience?: 'patient' | 'clinician' } = {},
) => {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const before = options.before ?? new Date(Date.now() + 366 * 86_400_000);
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);

  // Each source returns at most `limit` rows older than `before`; merging and cutting gives the page.
  const [appts, consults, readings, checkins, plans, history, allergies, medications] = await Promise.all([
    db
      .select({
        id: appointments.appointmentId,
        at: sql<string>`(${appointments.scheduledDate}::text || 'T' || ${appointments.scheduledTime}::text || '+02:00')::timestamptz`,
        status: appointments.appointmentStatus,
        type: appointments.appointmentType,
        first: userProfiles.firstName,
        last: userProfiles.lastName,
      })
      .from(appointments)
      .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
      .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
      .where(
        and(
          eq(appointments.patientId, patientUserId),
          sql`(${appointments.scheduledDate}::text || 'T' || ${appointments.scheduledTime}::text || '+02:00')::timestamptz < ${before.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(desc(appointments.scheduledDate), desc(appointments.scheduledTime))
      .limit(limit),
    db
      .select({ id: consultations.consultationId, at: consultations.createdAt, first: userProfiles.firstName, last: userProfiles.lastName })
      .from(consultations)
      .innerJoin(doctors, eq(doctors.doctorId, consultations.doctorId))
      .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
      .where(and(eq(consultations.patientId, patientUserId), lt(consultations.createdAt, before)))
      .orderBy(desc(consultations.createdAt))
      .limit(limit),
    db
      .select()
      .from(patientMeasurements)
      .where(and(eq(patientMeasurements.patientUserId, patientUserId), lt(patientMeasurements.measuredAt, before)))
      .orderBy(desc(patientMeasurements.measuredAt))
      .limit(limit),
    db
      .select()
      .from(patientSymptomCheckins)
      .where(and(eq(patientSymptomCheckins.patientUserId, patientUserId), lt(patientSymptomCheckins.createdAt, before)))
      .orderBy(desc(patientSymptomCheckins.createdAt))
      .limit(limit),
    db
      .select({ id: carePlanVersions.versionId, planId: carePlans.planId, title: carePlans.title, version: carePlanVersions.version, at: carePlanVersions.approvedAt })
      .from(carePlanVersions)
      .innerJoin(carePlans, eq(carePlans.planId, carePlanVersions.planId))
      .where(and(eq(carePlans.patientUserId, patientUserId), lt(carePlanVersions.approvedAt, before)))
      .orderBy(desc(carePlanVersions.approvedAt))
      .limit(limit),
    patient
      ? db
          .select()
          .from(patientMedicalHistory)
          .where(and(eq(patientMedicalHistory.patientId, patient.patientId), lt(patientMedicalHistory.createdAt, before)))
          .orderBy(desc(patientMedicalHistory.createdAt))
          .limit(limit)
      : Promise.resolve([]),
    patient
      ? db
          .select()
          .from(patientAllergies)
          .where(and(eq(patientAllergies.patientId, patient.patientId), lt(patientAllergies.createdAt, before)))
          .orderBy(desc(patientAllergies.createdAt))
          .limit(limit)
      : Promise.resolve([]),
    patient
      ? db
          .select()
          .from(patientMedications)
          .where(and(eq(patientMedications.patientId, patient.patientId), lt(patientMedications.createdAt, before)))
          .orderBy(desc(patientMedications.createdAt))
          .limit(limit)
      : Promise.resolve([]),
  ]);
  // The doctor's consultation history (one source of truth, emr/current-history.ts); never sexual history
  // and never entries the doctor marked as entered in error.
  const doctorItems = (await currentHistory(patientUserId)).doctorItems
    .filter((i) => i.status !== 'entered_in_error' && new Date(i.createdAt) < before)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit);
  const lifestyle = await lifestyleForTimeline(patientUserId, options.audience ?? 'clinician', before, limit).catch(() => []);


  const statusWord: Record<string, string> = {
    scheduled: 'Appointment booked',
    confirmed: 'Appointment confirmed',
    rescheduled: 'Appointment (rescheduled)',
    in_progress: 'Appointment in progress',
    completed: 'Appointment attended',
    cancelled: 'Appointment cancelled',
    no_show: 'Appointment missed',
  };

  const events: TimelineEvent[] = [
    ...appts.map((a) => ({
      id: `appointment:${a.id}`,
      kind: 'appointment' as const,
      occurredAt: iso(a.at),
      title: statusWord[a.status] ?? 'Appointment',
      detail: `${doctorName(a.first, a.last)} · ${a.type.replace(/_/g, ' ')}`,
      source: 'booking',
      link: '/patient/appointments',
    })),
    ...consults.map((c) => ({
      id: `consultation:${c.id}`,
      kind: 'consultation' as const,
      occurredAt: iso(c.at),
      title: 'Consultation notes',
      detail: doctorName(c.first, c.last),
      source: 'clinician',
      link: '/patient/consultations',
    })),
    ...readings.map((m) => ({
      id: `measurement:${m.measurementId}`,
      kind: 'measurement' as const,
      occurredAt: iso(m.measuredAt),
      title: MEASUREMENT_TYPES[m.type]?.label ?? m.type,
      detail: `${Number(m.value)}${m.value2 !== null ? `/${Number(m.value2)}` : ''} ${m.unit}${m.flag !== 'normal' ? ` · ${m.flag}` : ''}`,
      source: m.source,
      link: '/patient/measurements',
    })),
    ...checkins.map((c) => ({
      id: `symptom_checkin:${c.checkinId}`,
      kind: 'symptom_checkin' as const,
      occurredAt: iso(c.createdAt),
      title: 'Symptom check-in',
      detail: `${c.symptoms.join(', ')} · severity ${c.severity}/10 · ${c.trend}`,
      source: 'patient',
      link: '/patient/symptoms',
    })),
    ...plans.map((p) => ({
      id: `care_plan:${p.id}`,
      kind: 'care_plan' as const,
      occurredAt: iso(p.at),
      title: p.version === 1 ? 'Care plan created' : 'Care plan updated',
      detail: `${p.title} (version ${p.version})`,
      source: 'clinician',
      link: '/patient/care-plans',
    })),
    ...history.map((h) => ({
      id: `condition:${h.historyId}`,
      kind: 'condition' as const,
      occurredAt: iso(h.createdAt),
      title: 'Health history added',
      detail: `${h.conditionName}${h.verificationStatus === 'verified' ? ' · checked by a clinician' : ''}`,
      source: h.source,
      link: '/patient/medical-history',
    })),
    ...allergies.map((a) => ({
      id: `allergy:${a.allergyId}`,
      kind: 'allergy' as const,
      occurredAt: iso(a.createdAt),
      title: 'Allergy recorded',
      detail: `${a.allergenName}${a.verificationStatus === 'verified' ? ' · checked by a clinician' : ''}`,
      source: a.source,
      link: '/patient/allergies',
    })),
    ...medications.map((m) => ({
      id: `medication:${m.medicationId}`,
      kind: 'medication' as const,
      occurredAt: iso(m.createdAt),
      title: m.isActive ? 'Medicine added' : 'Medicine (stopped)',
      detail: [m.medicationName, m.dosage].filter(Boolean).join(' · '),
      source: m.source,
      link: '/patient/medications',
    })),
    ...doctorItems.map((i) => {
      const kind = i.type === 'allergy' ? ('allergy' as const) : i.type === 'medication' ? ('medication' as const) : ('condition' as const);
      const word = i.type === 'allergy' ? 'Allergy' : i.type === 'medication' ? 'Medicine' : i.type === 'surgical' ? 'Operation' : 'Health history';
      return {
        id: `history_item:${i.itemId}`,
        kind,
        occurredAt: iso(i.createdAt),
        title: `${word} recorded by your doctor${i.status === 'resolved' ? ' (no longer current)' : ''}`,
        detail: i.detail,
        source: 'clinician',
        link: '/patient/medical-history',
      };
    }),
    ...lifestyle.map((e) => ({
      id: `lifestyle:${e.entryId}`,
      kind: 'lifestyle' as const,
      occurredAt: iso(e.createdAt),
      title: LIFESTYLE_SPEC[e.kind]?.label ?? 'Wellbeing record',
      detail: `${Number(e.value)} ${LIFESTYLE_SPEC[e.kind]?.unitLabel ?? e.unit} · ${String(e.recordedOn)}`,
      source: 'patient',
      // Recorded in the mobile app only; the web apps have no page for them.
      link: null,
    })),
  ];

  events.sort((a, b) => (a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : a.id.localeCompare(b.id)));
  const page = events.slice(0, limit);
  return {
    events: page,
    nextBefore: events.length > limit ? page[page.length - 1].occurredAt : null,
  };
};

// ---------------- PA07: access history ----------------

const describeAction = (action: string): string => {
  const [method, path = ''] = action.split(' ');
  const last = path.split('/').filter(Boolean).pop() ?? '';
  const viewed: Record<string, string> = {
    profile: 'your health profile',
    'medical-summary': 'your health summary',
    'medical-history': 'your health history',
    allergies: 'your allergies',
    medications: 'your medicines',
    preferences: 'your preferences',
    measurements: 'your measurements',
    symptoms: 'your symptom check-ins',
    'care-plans': 'your care plans',
    timeline: 'your health timeline',
    ':patientId': 'your consultation history',
    ':consultation_id': 'a consultation record',
    summary: 'a consultation summary',
  };
  if (method === 'GET') return `Viewed ${viewed[last] ?? 'your record'}`;
  if (path.includes('/verify')) return 'Confirmed or un-confirmed an item in your record';
  if (path.includes('care-plans')) return 'Wrote or changed a care plan';
  if (path.includes('measurements')) return 'Added a measurement';
  if (path.includes('consultation')) return 'Wrote or changed consultation notes';
  return 'Changed your record';
};

/** Events by other people about this patient's record, newest first. */
export const getAccessHistory = async (patientUserId: string, options: { before?: Date; limit?: number } = {}) => {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = await db
    .select({
      logId: auditLogs.logId,
      at: auditLogs.timestamp,
      action: auditLogs.action,
      details: auditLogs.details,
      actorType: users.userType,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(auditLogs)
    .leftJoin(users, eq(users.userId, auditLogs.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, auditLogs.userId))
    .where(
      and(
        sql`${auditLogs.details}->>'subjectUserId' = ${patientUserId}`,
        // The patient's own views are not "access by others".
        sql`(${auditLogs.userId} IS NULL OR ${ne(auditLogs.userId, patientUserId)})`,
        options.before ? lt(auditLogs.timestamp, options.before) : undefined,
      ),
    )
    .orderBy(desc(auditLogs.timestamp))
    .limit(limit);

  return rows.map((row) => {
    const outcome = (row.details as Record<string, unknown>)?.outcome;
    const role = row.actorType ?? 'unknown';
    const name = [row.firstName, row.lastName].filter(Boolean).join(' ');
    return {
      id: row.logId,
      at: row.at,
      who: role === 'admin' || role === 'super_admin' ? 'IsanoMed administrator' : name ? (role === 'doctor' ? `Dr. ${name}` : name) : 'Unknown user',
      role,
      what: describeAction(row.action),
      outcome: outcome === 'success' ? 'allowed' : outcome === 'failed' ? 'refused' : 'in progress',
    };
  });
};
