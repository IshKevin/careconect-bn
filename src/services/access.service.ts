import { and, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { appointments, consultations, doctors, invoices, users } from '../db/schemas';
import { AuthorizationError } from '../utils/errors';
import { can, guardianScope, isPlatformAdminType, recordInScope } from './permission.service';

// Thin, long-standing helpers that every module already calls. Since the physician demo changes they
// all ask the permission engine (permission.service.ts), so the "who can see what" matrix lives in one
// place. Sponsor accounts no longer exist: a sponsor is only a payer named on a clinic invoice.
//
//  - Booking, paying and invoice access: the patient, their guardian or caregiver, platform admins.
//  - Medical records: the patient (view only), their guardian, the licensed treating doctor and nurses
//    at the facility or on the care team. Platform admins never.

export interface AccessRequester {
  userId: string;
  userType: string;
}

export const getDoctorIdForUser = async (userId: string): Promise<string | null> => {
  const [row] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, userId)).limit(1);
  return row?.doctorId ?? null;
};

// True when the doctor has an appointment or consultation with this patient (licence not checked:
// use canReadMedicalRecord / the permission engine for access decisions).
export const hasCareRelationship = async (doctorId: string, patientUserId: string): Promise<boolean> => {
  const [appt] = await db
    .select({ id: appointments.appointmentId })
    .from(appointments)
    .where(and(eq(appointments.doctorId, doctorId), eq(appointments.patientId, patientUserId)))
    .limit(1);
  if (appt) return true;

  const [consult] = await db
    .select({ id: consultations.consultationId })
    .from(consultations)
    .where(and(eq(consultations.doctorId, doctorId), eq(consultations.patientId, patientUserId)))
    .limit(1);
  return Boolean(consult);
};

// Booking, payments, invoices and appointment lists: the patient, a guardian or caregiver, platform admins.
export const canActForPatient = async (user: AccessRequester, patientUserId: string): Promise<boolean> => {
  if (isPlatformAdminType(user.userType)) return true;
  return (await can(user, 'booking.act', patientUserId)).allowed;
};

// Medical records, clinical summaries, consultation notes.
export const canReadMedicalRecord = async (user: AccessRequester, patientUserId: string): Promise<boolean> =>
  (await can(user, 'clinical.view', patientUserId)).allowed;

/** The licensed treating doctor only (ACC-6: the patient views but never changes the clinical file). */
export const canWriteMedicalRecord = async (user: AccessRequester, patientUserId: string): Promise<boolean> =>
  (await can(user, 'clinical.write', patientUserId)).allowed;

export const assertCanActForPatient = async (user: AccessRequester, patientUserId: string): Promise<void> => {
  if (!(await canActForPatient(user, patientUserId))) {
    throw new AuthorizationError('You do not have permission to act for this patient');
  }
};

export const assertCanReadMedicalRecord = async (user: AccessRequester, patientUserId: string): Promise<void> => {
  const decision = await can(user, 'clinical.view', patientUserId);
  if (!decision.allowed) {
    throw new AuthorizationError(decision.reason ?? 'You do not have permission to view this patient’s medical records');
  }
};

// Invoices: the patient (or guardian), platform admins, the doctor who issued the invoice, and the
// reception / billing staff or administrators of the issuing doctor's clinic.
export const canViewInvoice = async (
  user: AccessRequester,
  invoice: { patientId?: string | null; doctorId?: string | null },
): Promise<boolean> => {
  if (isPlatformAdminType(user.userType)) return true;
  if (user.userType === 'doctor') {
    const doctorId = await getDoctorIdForUser(user.userId);
    return Boolean(doctorId) && doctorId === invoice.doctorId;
  }
  if (!invoice.patientId) return false;
  if (user.userType === 'staff' && invoice.doctorId) {
    const [doc] = await db.select({ facilityId: doctors.facilityId }).from(doctors).where(eq(doctors.doctorId, invoice.doctorId)).limit(1);
    if (!doc?.facilityId) return false;
    return (await can(user, 'billing.view', invoice.patientId, { facilityId: doc.facilityId })).allowed;
  }
  return (await can(user, 'billing.view', invoice.patientId)).allowed;
};

export const assertCanViewInvoice = async (
  user: AccessRequester,
  invoice: { patientId?: string | null; doctorId?: string | null },
): Promise<void> => {
  if (!(await canViewInvoice(user, invoice))) {
    throw new AuthorizationError('You can only view your own invoices');
  }
};

// Consultations are part of the clinical file: the same rule as medical records.
// PF13: facility-only staff open the consultations of their own facilities only.
export const canViewConsultation = async (
  user: AccessRequester,
  consultation: { patientId?: string | null; doctorId?: string | null; facilityId?: string | null },
): Promise<boolean> => {
  if (!consultation.patientId) return false;
  return recordInScope(await can(user, 'clinical.view', consultation.patientId), consultation.facilityId);
};

export const assertCanViewConsultation = async (
  user: AccessRequester,
  consultation: { patientId?: string | null; doctorId?: string | null; facilityId?: string | null },
): Promise<void> => {
  if (!(await canViewConsultation(user, consultation))) {
    throw new AuthorizationError('You do not have permission to view this consultation');
  }
};

/** PD10: is this user an active guardian or caregiver of the patient? */
export const isGuardianOf = async (userId: string, patientUserId: string): Promise<boolean> =>
  (await guardianScope(userId, patientUserId)) !== null;

// Money-moving and booking actions need a verified way to reach the person (EML-04): a confirmed
// email address, or a confirmed phone number for people who signed up by SMS and have no email.
export const assertEmailVerified = async (userId: string): Promise<void> => {
  const [row] = await db
    .select({ emailVerified: users.emailVerified, phoneVerified: users.phoneVerified })
    .from(users)
    .where(eq(users.userId, userId))
    .limit(1);
  if (!row?.emailVerified && !row?.phoneVerified) {
    throw new AuthorizationError('EMAIL_NOT_VERIFIED: confirm your email address or phone number before this action');
  }
};

// One account holds one role (its user_type). Kept as a list for the clients that read it.
export const computeRoles = async (user: AccessRequester): Promise<string[]> => [user.userType];

export const findInvoiceAccess = async (invoiceId: string): Promise<{ patientId: string; doctorId: string } | null> => {
  const [row] = await db
    .select({ patientId: invoices.patientId, doctorId: invoices.doctorId })
    .from(invoices)
    .where(eq(invoices.invoiceId, invoiceId))
    .limit(1);
  return row ?? null;
};
