import { grantAllForDemo } from '../services/consent.service';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { appointments, departments, labOrderItems, labOrders, labTests, pharmacyProducts, stockMovements, facilitySchedules, facilityServices, carePlans, carePlanVersions, emergencyResponders, patientConsents, patientEmergencyContacts, patientGuardians, patientPreferences, consultations, doctorAvailability, doctors, facilities, facilityMemberships, invoices, organizations, patientMeasurements, patients, professionalCredentials, userProfiles, users } from '../db/schemas';
import { DEMO_ACCOUNTS, DEMO_DEPENDENT, DEMO_PASSWORD, DEMO_PATIENT_IDENTITY } from './demo-accounts';
import { idDigest, GUARDIAN_CONSENT_VERSION } from '../services/patient-identity.service';
import { CONSENT_PURPOSES } from '../services/consent.service';
import { licenceYearEnd } from '../services/professional.service';
import { saveDraft, signConsultation, startConsultation } from '../services/emr/emr.service';

// Demo accounts for showing the app: an admin, doctors, a patient (with a child they are guardian for),
// clinic staff, with sample data (a verified demo clinic, doctor availability, a past consultation with an
// unpaid invoice, an upcoming video appointment). Sponsor accounts no longer exist (physician demo changes):
// the old demo sponsor is closed by migration 0034. Safe to run more than once: existing data are kept.
//
//   node dist/db/seed-demo.js             create or re-activate the demo accounts
//   node dist/db/seed-demo.js --disable   suspend them (they can no longer log in); run before real launch
//
// On a production database, creating them is refused unless ALLOW_DEMO_SEED=true or SEED_DEMO_ACCOUNTS=true.
// --disable always works. With SEED_DEMO_ACCOUNTS=true every deploy runs this script automatically.

type Role = 'admin' | 'doctor' | 'nurse' | 'staff' | 'patient';

const ensureUser = async (
  account: { email: string; phone: string; firstName: string; lastName: string },
  userType: Role,
  passwordHash: string,
): Promise<string> => {
  const [existing] = await db.select({ userId: users.userId }).from(users).where(eq(users.email, account.email)).limit(1);
  if (existing) {
    await db.update(users).set({ accountStatus: 'active', passwordHash, updatedAt: new Date() }).where(eq(users.userId, existing.userId));
    return existing.userId;
  }

  const userId = randomUUID();
  await db.insert(users).values({
    userId,
    email: account.email,
    phoneNumber: account.phone,
    passwordHash,
    userType,
    accountStatus: 'active',
    emailVerified: new Date().toISOString(),
    // REG-1: the telephone is confirmed (by code in real use).
    phoneVerified: new Date().toISOString(),
  });
  await db.insert(userProfiles).values({ profileId: randomUUID(), userId, firstName: account.firstName, lastName: account.lastName });
  return userId;
};

const DEMO_FACILITY_REG = 'DEMO-FAC-0001';

const DEMO_ORGANIZATION_REG = 'DEMO-ORG-0001';

// Every facility belongs to an organization (PF08), so the demo clinic gets an active one.
const ensureOrganization = async (): Promise<string> => {
  const [existing] = await db.select({ organizationId: organizations.organizationId }).from(organizations).where(eq(organizations.registrationNumber, DEMO_ORGANIZATION_REG)).limit(1);
  if (existing) return existing.organizationId;
  const [organization] = await db
    .insert(organizations)
    .values({ name: 'IsanoMed Demo Health Group', registrationNumber: DEMO_ORGANIZATION_REG, organizationType: 'private', district: 'Gasabo', status: 'active' })
    .returning();
  return organization.organizationId;
};

const ensureFacility = async (): Promise<string> => {
  const [existing] = await db.select({ facilityId: facilities.facilityId }).from(facilities).where(eq(facilities.registrationNumber, DEMO_FACILITY_REG)).limit(1);
  if (existing) return existing.facilityId;
  const organizationId = await ensureOrganization();
  const [facility] = await db
    .insert(facilities)
    .values({ organizationId, name: 'IsanoMed Demo Clinic', facilityType: 'clinic', registrationNumber: DEMO_FACILITY_REG, district: 'Gasabo', verificationStatus: 'verified' })
    .returning();
  return facility.facilityId;
};

/** A second verified demo clinic (made up), used only for isolation checks. */
const ensureOtherClinic = async (): Promise<string> => {
  const reg = 'DEMO-FAC-0002';
  const [existing] = await db.select({ facilityId: facilities.facilityId }).from(facilities).where(eq(facilities.registrationNumber, reg)).limit(1);
  if (existing) return existing.facilityId;
  const organizationId = await ensureOrganization();
  const [facility] = await db
    .insert(facilities)
    .values({ organizationId, name: 'IsanoMed Demo Health Centre (other clinic)', facilityType: 'clinic', registrationNumber: reg, district: 'Kicukiro', verificationStatus: 'verified' })
    .returning();
  return facility.facilityId;
};

// Demo doctors work at the demo clinic as active members (PF10).
// Section 9: a member of the demo clinic in a given role (and department).
const ensureMembership = async (userId: string, facilityId: string, role: 'facility_admin' | 'receptionist' | 'nurse' | 'doctor' | 'pharmacist' | 'lab_technician', departmentId?: string): Promise<string> => {
  const [existing] = await db
    .select({ id: facilityMemberships.membershipId })
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.facilityId, facilityId), eq(facilityMemberships.userId, userId), ne(facilityMemberships.status, 'removed')))
    .limit(1);
  if (existing) {
    if (departmentId) await db.update(facilityMemberships).set({ departmentId }).where(eq(facilityMemberships.membershipId, existing.id));
    return existing.id;
  }
  const [row] = await db
    .insert(facilityMemberships)
    .values({ facilityId, userId, role, departmentId, status: 'active', approvedAt: new Date(), statusChangedAt: new Date() })
    .returning({ id: facilityMemberships.membershipId });
  return row.id;
};

const ensureDepartment = async (facilityId: string, name: string, code: string): Promise<string> => {
  const [existing] = await db
    .select({ id: departments.departmentId })
    .from(departments)
    .where(and(eq(departments.facilityId, facilityId), eq(departments.name, name)))
    .limit(1);
  if (existing) return existing.id;
  const [row] = await db.insert(departments).values({ facilityId, name, code }).returning({ id: departments.departmentId });
  return row.id;
};

// Approved services, so the demo clinic can be booked (marked as demo data).
const ensureService = async (facilityId: string, departmentId: string, name: string, specialty: string, price: string) => {
  const [existing] = await db
    .select({ id: facilityServices.serviceId })
    .from(facilityServices)
    .where(and(eq(facilityServices.facilityId, facilityId), eq(facilityServices.name, name)))
    .limit(1);
  if (existing) return existing.id;
  const [row] = await db
    .insert(facilityServices)
    .values({ facilityId, departmentId, name, specialty, price, durationMinutes: 30, status: 'approved', reviewedAt: new Date(), reviewNote: 'Demo data' })
    .returning({ id: facilityServices.serviceId });
  return row.id;
};

// Approved working hours at the clinic: Monday to Friday, 09:00 to 16:00, 30-minute slots.
const ensureSchedules = async (facilityId: string, membershipId: string) => {
  const [existing] = await db
    .select({ id: facilitySchedules.scheduleId })
    .from(facilitySchedules)
    .where(and(eq(facilitySchedules.membershipId, membershipId), eq(facilitySchedules.status, 'approved')))
    .limit(1);
  if (existing) return;
  await db.insert(facilitySchedules).values(
    [1, 2, 3, 4, 5].map((dayOfWeek) => ({ facilityId, membershipId, dayOfWeek, startTime: '09:00', endTime: '16:00', slotMinutes: 30, status: 'approved' as const, reviewedAt: new Date() })),
  );
};

const ensureDoctorMembership = async (userId: string, facilityId: string): Promise<void> => {
  const [existing] = await db
    .select({ id: facilityMemberships.membershipId })
    .from(facilityMemberships)
    .where(and(eq(facilityMemberships.facilityId, facilityId), eq(facilityMemberships.userId, userId), ne(facilityMemberships.status, 'removed')))
    .limit(1);
  if (existing) return;
  await db.insert(facilityMemberships).values({ facilityId, userId, role: 'doctor', status: 'active', approvedAt: new Date(), statusChangedAt: new Date() });
};

const ensureDoctor = async (userId: string, license: string, specialty: string, fee: string, facilityId: string): Promise<string> => {
  const [existing] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, userId)).limit(1);
  if (existing) {
    await db.update(doctors).set({ facilityId }).where(eq(doctors.doctorId, existing.doctorId));
    return existing.doctorId;
  }

  const [doctor] = await db.insert(doctors).values({ userId, medicalLicenseNumber: license, specialty, consultationFee: fee, facilityId }).returning();
  // Monday to Friday, 08:00 to 17:00, 30-minute slots.
  await db.insert(doctorAvailability).values(
    [1, 2, 3, 4, 5].map((dayOfWeek) => ({ doctorId: doctor.doctorId, dayOfWeek, startTime: '08:00', endTime: '17:00', slotDuration: 30 })),
  );
  return doctor.doctorId;
};

// Section 8: demo clinicians hold a verified licence (marked as demo data), valid for a year.
const ensureVerifiedLicence = async (userId: string, kind: 'medical_licence' | 'nursing_licence' | 'pharmacy_licence' | 'laboratory_licence', number: string) => {
  const [existing] = await db
    .select({ id: professionalCredentials.credentialId })
    .from(professionalCredentials)
    .where(and(eq(professionalCredentials.userId, userId), eq(professionalCredentials.kind, kind), eq(professionalCredentials.status, 'verified')))
    .limit(1);
  if (existing) return;
  // Migration 0014 records existing doctors' licences as pending; the demo replaces that with a verified one.
  await db.delete(professionalCredentials).where(and(eq(professionalCredentials.userId, userId), eq(professionalCredentials.kind, kind)));
  await db.insert(professionalCredentials).values({
    userId,
    kind,
    issuer: { medical_licence: 'Demo medical council', nursing_licence: 'Demo nursing council', pharmacy_licence: 'Demo pharmacy council', laboratory_licence: 'Demo laboratory council' }[kind],
    number,
    // DOC-4: a medical licence runs to 30 June at the latest (RMDC cut-off 1 July).
    expiresOn: kind === 'medical_licence' ? licenceYearEnd(kigaliDate(0)) : new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10),
    ...(kind === 'medical_licence' ? { rmdcCheckedAt: new Date(), rmdcReference: 'Demo: not checked with RMDC (made-up licence)' } : {}),
    details: 'Demo data, not a real licence',
    status: 'verified',
    reviewedAt: new Date(),
    reviewNotes: 'Demo account',
  });
};

// Section 10: a licensed demo pharmacy and laboratory under the demo organization.
const ensureLicensedFacility = async (registrationNumber: string, name: string, facilityType: 'pharmacy' | 'laboratory'): Promise<string> => {
  const [existing] = await db.select({ facilityId: facilities.facilityId }).from(facilities).where(eq(facilities.registrationNumber, registrationNumber)).limit(1);
  if (existing) return existing.facilityId;
  const organizationId = await ensureOrganization();
  const [facility] = await db
    .insert(facilities)
    .values({
      organizationId,
      name,
      facilityType,
      registrationNumber,
      district: 'Gasabo',
      address: 'KG 11 Ave, Kigali (demo)',
      verificationStatus: 'verified',
      licenceNumber: `${registrationNumber}-LIC`,
      licenceIssuer: facilityType === 'pharmacy' ? 'Demo pharmacy regulator' : 'Demo laboratory regulator',
      licenceExpiresOn: new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10),
      offersCollection: true,
      offersDelivery: facilityType === 'pharmacy',
      deliveryDistricts: facilityType === 'pharmacy' ? ['Gasabo', 'Kicukiro', 'Nyarugenge'] : null,
    })
    .returning();
  return facility.facilityId;
};

// Products from the medicines list, with a demo delivery in stock. Brand names are placeholders.
const ensurePharmacyStock = async (facilityId: string, userId: string) => {
  const products = [
    { medicineCode: 'paracetamol-500mg-tab', brandName: 'Paracetamol 500 (demo brand)', packSize: '100 tablets', unitPrice: '20.00' },
    { medicineCode: 'amoxicillin-500mg-cap', brandName: 'Amoxicillin 500 (demo brand)', packSize: '21 capsules', unitPrice: '80.00' },
    { medicineCode: 'ibuprofen-400mg-tab', brandName: 'Ibuprofen 400 (demo brand)', packSize: '30 tablets', unitPrice: '40.00' },
    { medicineCode: 'amlodipine-5mg-tab', brandName: 'Amlodipine 5 (demo brand)', packSize: '30 tablets', unitPrice: '60.00' },
  ];
  for (const product of products) {
    const [existing] = await db
      .select({ id: pharmacyProducts.productId })
      .from(pharmacyProducts)
      .where(and(eq(pharmacyProducts.facilityId, facilityId), eq(pharmacyProducts.medicineCode, product.medicineCode)))
      .limit(1);
    if (existing) continue;
    const [row] = await db.insert(pharmacyProducts).values({ facilityId, ...product, createdBy: userId, updatedBy: userId }).returning({ id: pharmacyProducts.productId });
    await db.insert(stockMovements).values({
      facilityId,
      productId: row.id,
      kind: 'receive',
      quantity: 500,
      batchNumber: 'DEMO-BATCH-1',
      expiryDate: new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10),
      reason: 'Demo opening stock',
      createdBy: userId,
    });
  }
};

// Approved demo tests. Reference ranges are left for the laboratory to enter with each result:
// they depend on the method and population and are not ours to invent.
const ensureLabTests = async (facilityId: string, userId: string) => {
  const tests = [
    { code: 'FBC', name: 'Full blood count', specimenType: 'blood', unit: null, turnaroundHours: 24, price: '5000.00' },
    { code: 'MRDT', name: 'Malaria rapid diagnostic test', specimenType: 'blood', unit: null, turnaroundHours: 2, price: '2000.00' },
    { code: 'UA', name: 'Urinalysis', specimenType: 'urine', unit: null, turnaroundHours: 24, price: '3000.00' },
  ];
  for (const test of tests) {
    const [existing] = await db.select({ id: labTests.testId }).from(labTests).where(and(eq(labTests.facilityId, facilityId), eq(labTests.code, test.code))).limit(1);
    if (existing) continue;
    await db.insert(labTests).values({ facilityId, ...test, status: 'approved', submittedBy: userId, reviewNote: 'Demo data', reviewedAt: new Date() });
  }
};

// Kigali is UTC+2 all year. Returns the local date (YYYY-MM-DD) a number of days from today.
const kigaliDate = (daysFromToday: number): string =>
  new Date(Date.now() + daysFromToday * 86_400_000).toLocaleDateString('sv-SE', { timeZone: config.rwanda.timezone });

const create = async (): Promise<void> => {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, config.encryption.saltRounds);

  const adminUserId = await ensureUser(DEMO_ACCOUNTS.admin, 'admin', passwordHash);
  const doctorUserId = await ensureUser(DEMO_ACCOUNTS.doctor, 'doctor', passwordHash);
  const doctorTwoUserId = await ensureUser(DEMO_ACCOUNTS.doctorTwo, 'doctor', passwordHash);
  const patientUserId = await ensureUser(DEMO_ACCOUNTS.patient, 'patient', passwordHash);

  // Emergency demo: the admin is the tier-1 responder and the patient has one confirmed contact,
  // so an SOS raised in a local run sends real alerts (to the demo mailbox, or the log).
  await db.insert(emergencyResponders).values({ userId: adminUserId, tier: 1, addedBy: adminUserId }).onConflictDoNothing();
  const [contact] = await db.select({ id: patientEmergencyContacts.contactId }).from(patientEmergencyContacts).where(eq(patientEmergencyContacts.patientUserId, patientUserId)).limit(1);
  if (!contact) {
    await db.insert(patientEmergencyContacts).values({
      patientUserId, name: 'Demo Contact', phone: '+250780000999', email: 'contact@demo.isanomed.org',
      relationship: 'Sibling', isPrimary: true, verificationStatus: 'verified', verifiedAt: new Date(),
    });
  }

  const facilityId = await ensureFacility();
  const doctorId = await ensureDoctor(doctorUserId, 'DEMO-MD-0001', 'General Practice', '5000.00', facilityId);
  await ensureDoctor(doctorTwoUserId, 'DEMO-MD-0002', 'Pediatrics', '7000.00', facilityId);
  await ensureDoctorMembership(doctorUserId, facilityId);
  await ensureDoctorMembership(doctorTwoUserId, facilityId);

  // Section 9: departments, services, working hours and front-office staff of the demo clinic.
  const generalDept = await ensureDepartment(facilityId, 'General Practice', 'GP');
  const childDept = await ensureDepartment(facilityId, 'Child Health', 'PED');
  const doctorMembership = await ensureMembership(doctorUserId, facilityId, 'doctor', generalDept);
  const doctorTwoMembership = await ensureMembership(doctorTwoUserId, facilityId, 'doctor', childDept);
  await ensureService(facilityId, generalDept, 'General consultation', 'General Practice', '5000.00');
  await ensureService(facilityId, childDept, 'Child health visit', 'Pediatrics', '7000.00');
  await ensureSchedules(facilityId, doctorMembership);
  await ensureSchedules(facilityId, doctorTwoMembership);
  const facilityAdminUserId = await ensureUser(DEMO_ACCOUNTS.facilityAdmin, 'staff', passwordHash);
  const receptionistUserId = await ensureUser(DEMO_ACCOUNTS.receptionist, 'staff', passwordHash);
  await ensureMembership(facilityAdminUserId, facilityId, 'facility_admin');
  await ensureMembership(receptionistUserId, facilityId, 'receptionist');
  await ensureVerifiedLicence(doctorUserId, 'medical_licence', 'DEMO-MD-0001');
  await ensureVerifiedLicence(doctorTwoUserId, 'medical_licence', 'DEMO-MD-0002');
  const nurseUserId = await ensureUser(DEMO_ACCOUNTS.nurse, 'nurse', passwordHash);
  await ensureVerifiedLicence(nurseUserId, 'nursing_licence', 'DEMO-RN-0001');
  await ensureMembership(nurseUserId, facilityId, 'nurse', generalDept);
  // A second demo clinic with one licensed nurse, who has no relation with the demo patient.
  const otherClinicId = await ensureOtherClinic();
  const nurseOtherUserId = await ensureUser(DEMO_ACCOUNTS.nurseOther, 'nurse', passwordHash);
  await ensureVerifiedLicence(nurseOtherUserId, 'nursing_licence', 'DEMO-RN-0002');
  await ensureMembership(nurseOtherUserId, otherClinicId, 'nurse');

  // Section 10: the demo pharmacy and laboratory, their licensed staff, stock and tests.
  const pharmacyId = await ensureLicensedFacility('DEMO-PHA-0001', 'IsanoMed Demo Pharmacy', 'pharmacy');
  const pharmacistUserId = await ensureUser(DEMO_ACCOUNTS.pharmacist, 'staff', passwordHash);
  await ensureVerifiedLicence(pharmacistUserId, 'pharmacy_licence', 'DEMO-PH-0001');
  await ensureMembership(pharmacistUserId, pharmacyId, 'pharmacist');
  await ensurePharmacyStock(pharmacyId, pharmacistUserId);
  const laboratoryId = await ensureLicensedFacility('DEMO-LAB-0001', 'IsanoMed Demo Laboratory', 'laboratory');
  const labTechUserId = await ensureUser(DEMO_ACCOUNTS.labTech, 'staff', passwordHash);
  const labTechTwoUserId = await ensureUser(DEMO_ACCOUNTS.labTechTwo, 'staff', passwordHash);
  await ensureVerifiedLicence(labTechUserId, 'laboratory_licence', 'DEMO-LAB-0001');
  await ensureVerifiedLicence(labTechTwoUserId, 'laboratory_licence', 'DEMO-LAB-0002');
  await ensureMembership(labTechUserId, laboratoryId, 'lab_technician');
  await ensureMembership(labTechTwoUserId, laboratoryId, 'lab_technician');
  await ensureLabTests(laboratoryId, labTechUserId);

  const [patientRecord] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  if (!patientRecord) {
    await db.insert(patients).values({ userId: patientUserId, medicalRecordNumber: `MRN-DEMO-${patientUserId.slice(0, 8)}` });
  }
  // The demo patient allows their contact to be told in an emergency (a patient's own choice in real use).
  const [demoPatient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  await db.insert(patientPreferences).values({ patientId: demoPatient.patientId, notifyContactsInEmergency: true }).onConflictDoNothing();

  // REG-1: made-up identification for the demo patient (only a digest and the last four characters are kept).
  await db
    .update(patients)
    .set({ idType: DEMO_PATIENT_IDENTITY.idType, idNumberDigest: idDigest(DEMO_PATIENT_IDENTITY.idType, DEMO_PATIENT_IDENTITY.idNumber), idNumberLast4: DEMO_PATIENT_IDENTITY.idNumber.slice(-4) })
    .where(eq(patients.userId, patientUserId));
  await db.update(userProfiles).set({ dateOfBirth: DEMO_PATIENT_IDENTITY.dateOfBirth, gender: DEMO_PATIENT_IDENTITY.sex }).where(eq(userProfiles.userId, patientUserId));
  await db.update(users).set({ phoneVerified: new Date().toISOString() }).where(and(eq(users.userId, patientUserId), isNull(users.phoneVerified)));

  // PD10: the demo patient is guardian of a child under 16, registered from their account.
  const [guarded] = await db
    .select({ id: patientGuardians.patientUserId })
    .from(patientGuardians)
    .where(and(eq(patientGuardians.guardianUserId, patientUserId), eq(patientGuardians.kind, 'guardian'), eq(patientGuardians.status, 'active')))
    .limit(1);
  if (!guarded) {
    const childUserId = randomUUID();
    await db.insert(users).values({ userId: childUserId, email: null, phoneNumber: null, passwordHash: await bcrypt.hash(randomUUID(), config.encryption.saltRounds), userType: 'patient', accountStatus: 'active' });
    await db.insert(userProfiles).values({ userId: childUserId, firstName: DEMO_DEPENDENT.firstName, lastName: DEMO_DEPENDENT.lastName, dateOfBirth: DEMO_DEPENDENT.dateOfBirth, gender: DEMO_DEPENDENT.sex });
    await db.insert(patients).values({
      userId: childUserId,
      medicalRecordNumber: `MRN-DEMO-${childUserId.slice(0, 8)}`,
      idType: DEMO_DEPENDENT.idType,
      idNumberDigest: idDigest(DEMO_DEPENDENT.idType, DEMO_DEPENDENT.idNumber),
      idNumberLast4: DEMO_DEPENDENT.idNumber.slice(-4),
    });
    await db.insert(patientGuardians).values({ patientUserId: childUserId, guardianUserId: patientUserId, kind: 'guardian', relationship: 'parent', scope: 'full', consentVersion: GUARDIAN_CONSENT_VERSION, grantedBy: patientUserId });
    await db.insert(patientConsents).values({ patientUserId: childUserId, purpose: 'privacy_notice', status: 'granted', policyVersion: CONSENT_PURPOSES.privacy_notice.version, recordedBy: patientUserId });
  }

  // DOC-3/DOC-4 demo: a doctor waiting for the RMDC check, and one whose licence expired on 30 June. Each
  // has a past booking with the demo patient, to show that a booking alone does not open the file.
  const pendingDoctorUserId = await ensureUser(DEMO_ACCOUNTS.doctorPending, 'doctor', passwordHash);
  const expiredDoctorUserId = await ensureUser(DEMO_ACCOUNTS.doctorExpired, 'doctor', passwordHash);
  const pendingDoctorId = await ensureDoctor(pendingDoctorUserId, 'DEMO-MD-0003', 'General Practice', '5000.00', facilityId);
  const expiredDoctorId = await ensureDoctor(expiredDoctorUserId, 'DEMO-MD-0004', 'General Practice', '5000.00', facilityId);
  await db.update(doctors).set({ isActive: false }).where(eq(doctors.doctorId, pendingDoctorId));
  for (const [userId, status, expiresOn, number] of [
    [pendingDoctorUserId, 'pending', licenceYearEnd(kigaliDate(0)), 'DEMO-MD-0003'],
    [expiredDoctorUserId, 'verified', '2026-06-30', 'DEMO-MD-0004'],
  ] as const) {
    const [cred] = await db.select({ id: professionalCredentials.credentialId }).from(professionalCredentials).where(and(eq(professionalCredentials.userId, userId), eq(professionalCredentials.kind, 'medical_licence'))).limit(1);
    if (!cred) {
      await db.insert(professionalCredentials).values({
        userId, kind: 'medical_licence', issuer: 'Demo medical council', number, validFrom: '2025-07-01', expiresOn, status,
        details: 'Demo data, not a real licence', ...(status === 'verified' ? { reviewedAt: new Date('2025-07-02'), reviewNotes: 'Demo account' } : {}),
      });
    }
  }
  for (const otherDoctorId of [pendingDoctorId, expiredDoctorId]) {
    const [booked] = await db.select({ id: appointments.appointmentId }).from(appointments).where(and(eq(appointments.patientId, patientUserId), eq(appointments.doctorId, otherDoctorId))).limit(1);
    if (!booked) {
      await db.insert(appointments).values({ patientId: patientUserId, doctorId: otherDoctorId, facilityId, appointmentType: 'consultation', appointmentStatus: 'completed', scheduledDate: kigaliDate(-10), scheduledTime: '11:00:00', consultationFee: '5000.00' });
    }
  }

  // Demo patient: agreed to every consent purpose, so video calls and the rest can be tried.
  await grantAllForDemo(patientUserId);

  // PAY-8/PAY-12: the demo clinic gets a verified DEMO merchant account and a DEMO bank account, so every way
  // to pay can be tried locally. Made-up values, clearly marked; set only while the clinic has none, so changes
  // made in the app are kept.
  await db
    .update(facilities)
    .set({
      merchantProvider: 'pesapal',
      merchantAccountRef: 'DEMO-PESAPAL-MERCHANT-0001 (demo, not a real account)',
      merchantStatus: 'verified',
      merchantVerifiedBy: adminUserId,
      merchantVerifiedAt: new Date(),
      bankName: 'DEMO Bank (not a real bank)',
      bankAccountName: 'IsanoMed Demo Clinic (DEMO)',
      bankAccountNumber: 'DEMO-0000000001',
      bankBranch: 'Demo branch, Kigali',
    })
    .where(and(eq(facilities.facilityId, facilityId), isNull(facilities.merchantAccountRef), isNull(facilities.bankAccountNumber)));

  // Sample history with doctor@demo only on the first run, so repeated runs do not pile up appointments.
  // The check is for THIS doctor: the DOC-3/DOC-4 bookings above (other doctors) must not make a fresh
  // database skip it.
  const [anyAppointment] = await db
    .select({ id: appointments.appointmentId })
    .from(appointments)
    .where(and(eq(appointments.patientId, patientUserId), eq(appointments.doctorId, doctorId)))
    .limit(1);
  if (!anyAppointment) {
    const [past] = await db
      .insert(appointments)
      .values({
        patientId: patientUserId,
        doctorId,
        facilityId,
        appointmentType: 'consultation',
        appointmentStatus: 'completed',
        scheduledDate: kigaliDate(-3),
        scheduledTime: '10:00:00',
        consultationFee: '5000.00',
      })
      .returning();

    // EMR-1..7: a consultation filled in and signed by doctor@demo through the same service the portal uses
    // (sealed snapshot, licence number). Made-up demo content.
    const doctorActor = { userId: doctorUserId, userType: 'doctor' as const };
    const started = await startConsultation(doctorActor, past.appointmentId);
    await saveDraft(doctorActor, started.consultationId, {
      chiefComplaints: [{ complaint: 'Demo: routine check-up', duration: '1 day' }],
      vitals: { notTakenReason: 'Demo data: vital signs not recorded' },
      examNotDoneReason: 'Demo data: examination not recorded',
      allergyStatus: 'none_known',
      probableDiagnoses: ['Demo: routine check-up'],
      finalDiagnoses: ['Demo: routine check-up, no concerns'],
      plan: { advice: 'Demo consultation: keep recording blood pressure in IsanoMed and bring questions to the next visit.' },
    });
    await signConsultation(doctorActor, started.consultationId, { password: DEMO_PASSWORD });

    await db.insert(invoices).values({
      consultationId: started.consultationId,
      patientId: patientUserId,
      doctorId,
      invoiceNumber: `DEMO-${Date.now().toString().slice(-8)}`,
      totalAmount: '5000.00',
      invoiceStatus: 'pending',
    });

    const [plan] = await db
      .insert(carePlans)
      .values({ patientUserId, doctorId, title: 'Demo: blood pressure follow-up', currentVersion: 1 })
      .returning();
    await db.insert(carePlanVersions).values({
      planId: plan.planId,
      version: 1,
      goals: ['Check blood pressure twice a week', 'Walk 30 minutes on most days'],
      instructions: 'Demo care plan. Record your blood pressure in IsanoMed and bring questions to your next appointment.',
      reviewDate: kigaliDate(30),
      approvedBy: doctorUserId,
    });
    await db.insert(patientMeasurements).values([
      { patientUserId, type: 'blood_pressure', value: '128', value2: '82', unit: 'mmHg', flag: 'normal', measuredAt: new Date(Date.now() - 2 * 86_400_000), source: 'patient', recordedBy: patientUserId },
      { patientUserId, type: 'blood_pressure', value: '142', value2: '91', unit: 'mmHg', flag: 'high', measuredAt: new Date(Date.now() - 86_400_000), source: 'patient', recordedBy: patientUserId },
    ]);

    await db.insert(appointments).values({
      patientId: patientUserId,
      doctorId,
      facilityId,
      appointmentType: 'telemedicine',
      appointmentStatus: 'confirmed',
      scheduledDate: kigaliDate(1),
      scheduledTime: '10:00:00',
      consultationFee: '5000.00',
    });
  }

  // LAB03: one demo lab order from doctor@demo to the demo laboratory, so the lab screens have something to show.
  const [labOrder] = await db
    .select({ id: labOrders.orderId })
    .from(labOrders)
    .where(and(eq(labOrders.patientUserId, patientUserId), eq(labOrders.facilityId, laboratoryId), eq(labOrders.orderedBy, doctorUserId)))
    .limit(1);
  if (!labOrder) {
    const [test] = await db.select().from(labTests).where(and(eq(labTests.facilityId, laboratoryId), eq(labTests.code, 'FBC'))).limit(1);
    if (test) {
      const [order] = await db
        .insert(labOrders)
        .values({ facilityId: laboratoryId, patientUserId, orderedBy: doctorUserId, priority: 'routine', clinicalNote: 'Demo order (made-up): routine check.' })
        .returning({ id: labOrders.orderId });
      await db.insert(labOrderItems).values({ orderId: order.id, testId: test.testId, testCode: test.code, testName: test.name, specimenType: test.specimenType });
    }
  }

  console.log('Demo accounts ready (password for all: see DEMO_PASSWORD in src/db/demo-accounts.ts):');
  for (const [role, account] of Object.entries(DEMO_ACCOUNTS)) console.log(`  ${role.padEnd(14)} ${account.email}`);
};

const disable = async (): Promise<void> => {
  const emails = Object.values(DEMO_ACCOUNTS).map((account) => account.email);
  const updated = await db
    .update(users)
    .set({ accountStatus: 'suspended', updatedAt: new Date() })
    .where(inArray(users.email, emails))
    .returning({ email: users.email });
  console.log(`Suspended ${updated.length} demo account(s). Run without --disable to re-activate them.`);
};

const disabling = process.argv.includes('--disable');

// SEED_DEMO_ACCOUNTS=true is the deploy-time switch (docker-compose runs this script after migrating).
const allowed = process.env['ALLOW_DEMO_SEED'] === 'true' || process.env['SEED_DEMO_ACCOUNTS'] === 'true';

if (!disabling && config.env === 'production' && !allowed) {
  console.error('Refusing to create demo accounts: NODE_ENV is production. Set ALLOW_DEMO_SEED=true for this command if you want them.');
  process.exit(1);
}

(disabling ? disable() : create())
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('Demo seed failed:', error);
    process.exit(1);
  });
