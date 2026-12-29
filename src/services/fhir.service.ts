import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { db } from '../config/database';
import {
  appointments,
  clinicalAssessments,
  doctors,
  labOrderItems,
  labOrders,
  labResults,
  patientAllergies,
  patientMeasurements,
  patientMedicalHistory,
  patientMedications,
  patients,
  prescriptions,
  userProfiles,
  users,
} from '../db/schemas';
import { AuthorizationError, NotFoundError } from '../utils/errors';
import { assertCanReadMedicalRecord, type AccessRequester } from './access.service';
import { MEASUREMENT_TYPES } from './measurement.service';
import { currentHistory, isSuperseded } from './emr/current-history';
import { buildBundle, type DoctorHistoryInput, type AssessmentInput, type Bundle, type LabResultInput, type RecordInput } from './fhir-mapping';

// CC11 / PA09: export of one patient's record as a FHIR R4 Bundle (type "collection").
// Export only: no import and no exchange with partners.
//
// The bundle holds only what the patient can already see in the app:
//  - prescriptions: signed or cancelled, never drafts (as patientPrescriptions);
//  - assessments: the current version of each, never a superseded one (as patientAssessments);
//  - lab results: released only, never preliminary, superseded or discarded (as myLabOrders);
//  - consultation notes are not exported at all: interim notes are drafts, and a FHIR mapping
//    for the final notes (Composition/DocumentReference) has not been agreed.
// The pure mapping is in fhir-mapping.ts; this file loads rows and decides who may export.

/**
 * Who may export a patient's record.
 *  - A patient: their own record only.
 *  - A doctor or nurse: only where assertCanReadMedicalRecord allows it (treated the patient or on the care team).
 *  - Admins and super admins are refused: this is a clinical export, not admin tooling.
 *  - Guardians and caregivers are refused: they view the record in the app but take no full copy (DRAFT choice).
 *  - Anyone else (facility staff, etc.) is refused.
 * The routes also restrict roles; this check is repeated here so the service is safe on its own.
 */
export const assertCanExportRecord = async (
  actor: AccessRequester,
  patientUserId: string,
  canRead: (actor: AccessRequester, patientUserId: string) => Promise<void> = assertCanReadMedicalRecord,
): Promise<void> => {
  if (actor.userType === 'patient') {
    // A patient-type account may also be someone's guardian; that does not let them export another record.
    if (actor.userId !== patientUserId) throw new AuthorizationError('You can only export your own record');
    return;
  }
  if (actor.userType === 'doctor' || actor.userType === 'nurse') {
    await canRead(actor, patientUserId);
    return;
  }
  throw new AuthorizationError('Record export is available to the patient and to their clinicians only');
};

const fullName = (first?: string | null, last?: string | null) => [first, last].filter(Boolean).join(' ') || null;

/** Loads the patient's record and maps it. Authorization must already have passed. */
export const loadRecord = async (patientUserId: string): Promise<RecordInput> => {
  const [person] = await db
    .select({
      userId: users.userId,
      userType: users.userType,
      email: users.email,
      phoneNumber: users.phoneNumber,
      userUpdatedAt: users.updatedAt,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      dateOfBirth: userProfiles.dateOfBirth,
      gender: userProfiles.gender,
      address: userProfiles.address,
      profileUpdatedAt: userProfiles.updatedAt,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(eq(users.userId, patientUserId))
    .limit(1);
  if (!person || person.userType !== 'patient') throw new NotFoundError('Patient');

  const [patientRow] = await db.select().from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  const pid = patientRow?.patientId;

  const [allergies, history, medications, assessmentRows, prescriptionRows, measurements, labOrderRows, appointmentRows] = await Promise.all([
    pid ? db.select().from(patientAllergies).where(eq(patientAllergies.patientId, pid)) : Promise.resolve([]),
    pid ? db.select().from(patientMedicalHistory).where(eq(patientMedicalHistory.patientId, pid)) : Promise.resolve([]),
    pid ? db.select().from(patientMedications).where(eq(patientMedications.patientId, pid)) : Promise.resolve([]),
    db.select().from(clinicalAssessments).where(eq(clinicalAssessments.patientUserId, patientUserId)).orderBy(desc(clinicalAssessments.createdAt)),
    db.select().from(prescriptions).where(and(eq(prescriptions.patientUserId, patientUserId), ne(prescriptions.status, 'draft'))).orderBy(desc(prescriptions.createdAt)),
    db.select().from(patientMeasurements).where(eq(patientMeasurements.patientUserId, patientUserId)).orderBy(desc(patientMeasurements.measuredAt)),
    db.select().from(labOrders).where(eq(labOrders.patientUserId, patientUserId)).orderBy(desc(labOrders.createdAt)),
    db
      .select({
        appointmentId: appointments.appointmentId,
        appointmentType: appointments.appointmentType,
        appointmentStatus: appointments.appointmentStatus,
        scheduledDate: appointments.scheduledDate,
        scheduledTime: appointments.scheduledTime,
        updatedAt: appointments.updatedAt,
        first: userProfiles.firstName,
        last: userProfiles.lastName,
      })
      .from(appointments)
      .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
      .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
      .where(eq(appointments.patientId, patientUserId))
      .orderBy(desc(appointments.scheduledDate)),
  ]);

  // Released lab results only.
  const orderIds = labOrderRows.map((o) => o.orderId);
  const resultRows = orderIds.length
    ? await db
        .select({ result: labResults, orderId: labOrderItems.orderId, testCode: labOrderItems.testCode, testName: labOrderItems.testName, specimenType: labOrderItems.specimenType })
        .from(labResults)
        .innerJoin(labOrderItems, eq(labOrderItems.itemId, labResults.itemId))
        .where(and(inArray(labOrderItems.orderId, orderIds), eq(labResults.status, 'released')))
    : [];
  const resultsByOrder = new Map<string, LabResultInput[]>();
  for (const row of resultRows) {
    const list = resultsByOrder.get(row.orderId) ?? [];
    list.push({ result: row.result, testCode: row.testCode, testName: row.testName, specimenType: row.specimenType });
    resultsByOrder.set(row.orderId, list);
  }

  // Names of prescribers and assessment authors, shown as display text (no Practitioner resources).
  const authorIds = [...new Set([...assessmentRows.map((a) => a.authorUserId), ...prescriptionRows.map((p) => p.prescriberUserId)])];
  const names = new Map<string, string | null>();
  if (authorIds.length) {
    const rows = await db
      .select({ userId: userProfiles.userId, first: userProfiles.firstName, last: userProfiles.lastName })
      .from(userProfiles)
      .where(inArray(userProfiles.userId, authorIds));
    for (const r of rows) names.set(r.userId, fullName(r.first, r.last));
  }

  const assessments: AssessmentInput[] = currentAssessments(assessmentRows).map((a) => ({
    assessmentId: a.assessmentId,
    createdAt: a.createdAt,
    diagnoses: a.diagnoses,
    authorName: names.get(a.authorUserId) ?? null,
  }));

  const updatedTimes = [person.userUpdatedAt, person.profileUpdatedAt, patientRow?.updatedAt].filter(Boolean).map((d) => new Date(d as Date).getTime());

  // One source of truth (emr/current-history.ts): the doctor's history, with the old rows it replaced left out.
  const current = await currentHistory(patientUserId);
  const doctorHistory: DoctorHistoryInput[] = current.doctorItems
    .filter((i) => i.status !== 'entered_in_error' && i.type !== 'sexual')
    .map((i) => ({
      itemId: i.itemId,
      type: i.type as DoctorHistoryInput['type'],
      detail: i.detail,
      status: i.status as 'active' | 'resolved',
      signed: current.signedItemIds.has(i.itemId),
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    }));

  return {
    patient: {
      userId: person.userId,
      email: person.email,
      phoneNumber: person.phoneNumber,
      firstName: person.firstName,
      lastName: person.lastName,
      dateOfBirth: person.dateOfBirth,
      gender: person.gender,
      address: person.address,
      medicalRecordNumber: patientRow?.medicalRecordNumber ?? null,
      updatedAt: updatedTimes.length ? new Date(Math.max(...updatedTimes)) : null,
    },
    allergies: allergies.filter((a) => !isSuperseded(current, 'patient_allergies', a.allergyId)),
    history: history.filter((h) => !isSuperseded(current, 'patient_medical_history', h.historyId)),
    assessments,
    medications: medications.filter((m) => !isSuperseded(current, 'patient_medications', m.medicationId)),
    doctorHistory,
    prescriptions: prescriptionRows.map((p) => ({ ...p, prescriberName: names.get(p.prescriberUserId) ?? null })),
    measurements,
    measurementLabels: Object.fromEntries(Object.entries(MEASUREMENT_TYPES).map(([k, v]) => [k, v.label])),
    labOrders: labOrderRows.map((order) => ({ order, results: resultsByOrder.get(order.orderId) ?? [] })),
    appointments: appointmentRows.map((a) => ({
      appointmentId: a.appointmentId,
      appointmentType: a.appointmentType,
      appointmentStatus: a.appointmentStatus,
      scheduledDate: a.scheduledDate,
      scheduledTime: a.scheduledTime,
      updatedAt: a.updatedAt,
      doctorName: a.first || a.last ? `Dr. ${fullName(a.first, a.last)}` : null,
    })),
  };
};

/** The current version of each assessment: rows replaced by an amendment are dropped. */
export const currentAssessments = <T extends { assessmentId: string; supersedes: string | null }>(rows: T[]): T[] => {
  const superseded = new Set(rows.map((r) => r.supersedes).filter(Boolean));
  return rows.filter((r) => !superseded.has(r.assessmentId));
};

/** Checks the actor may export, then builds the bundle. */
export const exportPatientRecord = async (actor: AccessRequester, patientUserId: string): Promise<Bundle> => {
  await assertCanExportRecord(actor, patientUserId);
  return buildBundle(await loadRecord(patientUserId));
};
