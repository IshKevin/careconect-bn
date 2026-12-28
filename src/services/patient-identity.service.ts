import { createHmac, randomBytes, randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { ID_TYPES, type IdType } from '../db/schemas/patients';
import {
  GUARDIAN_RELATIONSHIPS,
  patientConsents,
  patientGuardians,
  patientPreferences,
  patients,
  userProfiles,
  users,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { CONSENT_PURPOSES } from './consent.service';
import { publishEvent } from './events.service';
import { assertCan, filterIdentity, type PermissionActor } from './permission.service';

// Physician demo REG-1..3 and PD10.
//
// Registration identifies the patient and asks nothing about their health: full name, date of birth,
// sex, an identity document (unique; a passport for foreigners), a telephone confirmed by a code and
// consent to data use (date and version kept in patient_consents, purpose privacy_notice). Medical
// history, allergies, medicines and sponsors are recorded by the doctor during a consultation; the API
// refuses them at registration.
//
// Under 16 a parent or guardian registers the child from their own account (a "dependent": the child's
// account has no sign-in of its own) and gives consent for them. Adults may name a caregiver who can act
// for them. Both replace sponsor medical access; ending one withdraws the access at once.

export const ADULT_AGE = 16;
/** Wording version for guardian and caregiver consent. DRAFT wording, to be reviewed with the data protection officer. */
export const GUARDIAN_CONSENT_VERSION = '2026-12';

/** Fields the old registration form collected and the API now refuses (REG-1). */
export const REMOVED_REGISTRATION_FIELDS = [
  'medicalHistory',
  'pastMedicalHistory',
  'allergies',
  'medications',
  'currentMedications',
  'sponsor',
  'sponsors',
  'sponsorEmail',
  'sponsorPhone',
] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

export const ageOn = (dateOfBirth: string, today = kigaliToday()): number => {
  const [y, m, d] = dateOfBirth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
};

const normaliseIdNumber = (n: string) => n.replace(/[\s-]/g, '').toUpperCase();
export const idDigest = (type: IdType, number: string) =>
  createHmac('sha256', `patient-id-document:${config.encryption.key}`).update(`${type}:${normaliseIdNumber(number)}`).digest('hex');

/** Shape checks per document type. DRAFT formats: confirm with NIDA and the immigration service. */
export const checkIdNumber = (type: IdType, number: string): string | null => {
  const n = normaliseIdNumber(number);
  if (type === 'national_id') return /^\d{16}$/.test(n) ? null : 'A Rwandan national ID number has 16 digits';
  if (type === 'passport') return /^[A-Z0-9]{6,20}$/.test(n) ? null : 'Enter the passport number as printed (6 to 20 letters and digits)';
  if (type === 'refugee_id') return /^[A-Z0-9]{6,20}$/.test(n) ? null : 'Enter the refugee ID number as printed';
  return /^[A-Z0-9/]{4,30}$/.test(n) ? null : 'Enter the birth certificate number as printed';
};

const dataUseConsentSchema = z
  .object({ accepted: z.literal(true, { errorMap: () => ({ message: 'You must agree to how your data is used' }) }), version: z.string().trim().min(1).max(20) })
  .strict();

/** REG-1: identification a patient gives at registration. */
export const patientIdentitySchema = z.object({
  dateOfBirth: isoDate,
  sex: z.enum(['male', 'female', 'other']),
  idType: z.enum(ID_TYPES),
  idNumber: z.string().trim().min(4).max(40),
  dataUseConsent: dataUseConsentSchema,
});
export type PatientIdentityInput = z.infer<typeof patientIdentitySchema>;

/** Refuses the removed fields by name, so an old client gets a clear answer instead of silent loss. */
export const refuseRemovedFields = (body: unknown) => {
  if (!body || typeof body !== 'object') return;
  const present = REMOVED_REGISTRATION_FIELDS.filter((f) => f in (body as Record<string, unknown>));
  if (present.length) {
    throw new ValidationError(
      'Registration collects identification only. Medical history, allergies and medicines are recorded by your doctor during a consultation; a sponsor can be named as payer during a visit.',
      present.map((field) => ({ field, message: 'Not accepted at registration' })),
    );
  }
};

/** Validates identification for an adult self-registration. Throws ValidationError with field errors. */
export const validateIdentity = (input: PatientIdentityInput, options: { forDependent?: boolean } = {}) => {
  const today = kigaliToday();
  const errors: Array<{ field: string; message: string }> = [];
  if (input.dateOfBirth > today) errors.push({ field: 'dateOfBirth', message: 'The date of birth cannot be in the future' });
  if (ageOn(input.dateOfBirth, today) > 130) errors.push({ field: 'dateOfBirth', message: 'Check the date of birth' });
  const age = ageOn(input.dateOfBirth, today);
  if (!options.forDependent && age < ADULT_AGE) {
    errors.push({
      field: 'dateOfBirth',
      message: `Under ${ADULT_AGE}, a parent or guardian registers you from their own IsanoMed account and agrees for you.`,
    });
  }
  if (options.forDependent && age >= ADULT_AGE) {
    errors.push({ field: 'dateOfBirth', message: `From ${ADULT_AGE} a person registers themselves; you can then be named as their caregiver.` });
  }
  if (input.idType === 'birth_certificate' && !options.forDependent) {
    errors.push({ field: 'idType', message: 'Use a national ID, passport or refugee ID' });
  }
  const idProblem = checkIdNumber(input.idType, input.idNumber);
  if (idProblem) errors.push({ field: 'idNumber', message: idProblem });
  if (input.dataUseConsent.version !== CONSENT_PURPOSES.privacy_notice.version) {
    errors.push({ field: 'dataUseConsent.version', message: `Read and accept the current version (${CONSENT_PURPOSES.privacy_notice.version})` });
  }
  if (errors.length) throw new ValidationError('Check the identification details', errors);
};

/** REG-1: a second account with the same identity document is refused. */
export const assertIdentityDocumentFree = async (idType: IdType, idNumber: string, exceptUserId?: string) => {
  const [row] = await db
    .select({ userId: patients.userId })
    .from(patients)
    .where(eq(patients.idNumberDigest, idDigest(idType, idNumber)))
    .limit(1);
  if (row && row.userId !== exceptUserId) {
    throw new ConflictError('An account with this identity document already exists. Sign in to it, or ask support for help.');
  }
};

const mrn = () => `MRN${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Writes the identification part of a new patient inside the caller's transaction: the patient row
 * (identity document as digest + last four), date of birth and sex on the profile, and the data-use
 * consent with its version and date. `consentBy` is the person who agreed (the patient, or the guardian).
 */
export const writePatientIdentity = async (
  tx: Tx,
  userId: string,
  input: PatientIdentityInput,
  consentBy: string,
  context: { ipAddress?: string } = {},
) => {
  const number = normaliseIdNumber(input.idNumber);
  await tx
    .insert(patients)
    .values({
      userId,
      medicalRecordNumber: mrn(),
      idType: input.idType,
      idNumberDigest: idDigest(input.idType, input.idNumber),
      idNumberLast4: number.slice(-4),
    })
    .onConflictDoUpdate({
      target: patients.userId,
      set: { idType: input.idType, idNumberDigest: idDigest(input.idType, input.idNumber), idNumberLast4: number.slice(-4), updatedAt: new Date() },
    });
  await tx.update(userProfiles).set({ dateOfBirth: input.dateOfBirth, gender: input.sex, updatedAt: new Date() }).where(eq(userProfiles.userId, userId));
  await tx.insert(patientConsents).values({
    patientUserId: userId,
    purpose: 'privacy_notice',
    status: 'granted',
    policyVersion: input.dataUseConsent.version,
    recordedBy: consentBy,
    ipAddress: context.ipAddress,
  });
};

/** The patient's identification, narrowed to the fields the viewer may see (permission engine). */
export const getPatientIdentity = async (actor: PermissionActor, patientUserId: string) => {
  const decision = await assertCan(actor, 'identity.view', patientUserId, { log: actor.userId !== patientUserId });
  const [row] = await db
    .select({
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      dateOfBirth: userProfiles.dateOfBirth,
      gender: userProfiles.gender,
      address: userProfiles.address,
      email: users.email,
      phone: users.phoneNumber,
      phoneVerified: users.phoneVerified,
      idType: patients.idType,
      idLast4: patients.idNumberLast4,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .leftJoin(patients, eq(patients.userId, users.userId))
    .where(and(eq(users.userId, patientUserId), eq(users.userType, 'patient')))
    .limit(1);
  if (!row) throw new NotFoundError('Patient');
  const guardians = await listGuardiansOf(patientUserId);
  const consent = await db
    .select({ version: patientConsents.policyVersion, recordedAt: patientConsents.recordedAt, status: patientConsents.status })
    .from(patientConsents)
    .where(and(eq(patientConsents.patientUserId, patientUserId), eq(patientConsents.purpose, 'privacy_notice')))
    .orderBy(desc(patientConsents.recordedAt))
    .limit(1);
  const full = {
    name: [row.firstName, row.lastName].filter(Boolean).join(' '),
    dateOfBirth: row.dateOfBirth ?? null,
    age: row.dateOfBirth ? ageOn(row.dateOfBirth) : null,
    sex: row.gender ?? null,
    idDocument: row.idType ? { type: row.idType, last4: row.idLast4 } : null,
    phone: row.phone ? { number: row.phone, verified: Boolean(row.phoneVerified) } : null,
    email: row.email ?? null,
    address: row.address ?? null,
    guardian: guardians.filter((g) => g.kind === 'guardian').map((g) => ({ name: g.name, phone: g.phone, relationship: g.relationship })),
  };
  return {
    patientUserId,
    ...filterIdentity(full, decision.relations),
    dataUseConsent: actor.userId === patientUserId || decision.relations.includes('guardian') ? consent[0] ?? null : undefined,
    visibleFields: Object.keys(filterIdentity(full, decision.relations)),
  };
};

/** REG-1 for existing accounts: the patient (or guardian) records or changes the identity document. */
export const setIdentityDocument = async (actor: PermissionActor, patientUserId: string, input: { idType: IdType; idNumber: string }) => {
  await assertCan(actor, 'identity.edit', patientUserId, { log: true });
  const problem = checkIdNumber(input.idType, input.idNumber);
  if (problem) throw new ValidationError('Check the identity document', [{ field: 'idNumber', message: problem }]);
  await assertIdentityDocumentFree(input.idType, input.idNumber, patientUserId);
  const number = normaliseIdNumber(input.idNumber);
  try {
    await db
      .insert(patients)
      .values({ userId: patientUserId, medicalRecordNumber: mrn(), idType: input.idType, idNumberDigest: idDigest(input.idType, number), idNumberLast4: number.slice(-4) })
      .onConflictDoUpdate({
        target: patients.userId,
        set: { idType: input.idType, idNumberDigest: idDigest(input.idType, number), idNumberLast4: number.slice(-4), updatedAt: new Date() },
      });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('An account with this identity document already exists.');
    throw error;
  }
  return { idDocument: { type: input.idType, last4: number.slice(-4) } };
};

// ---------------------------------------------------------------------------------------------------
// PD10: dependents (children under 16) and caregivers
// ---------------------------------------------------------------------------------------------------

const presentGuardianship = (g: typeof patientGuardians.$inferSelect, people: Map<string, { name: string; phone: string | null }>) => ({
  guardianshipId: g.guardianshipId,
  patientUserId: g.patientUserId,
  patientName: people.get(g.patientUserId)?.name ?? null,
  guardianUserId: g.guardianUserId,
  name: people.get(g.guardianUserId)?.name ?? null,
  phone: people.get(g.guardianUserId)?.phone ?? null,
  kind: g.kind,
  relationship: g.relationship,
  scope: g.scope,
  status: g.status,
  consentVersion: g.consentVersion,
  consentGivenAt: g.consentGivenAt,
  endedAt: g.endedAt,
  endReason: g.endReason,
});

const peopleById = async (ids: string[]) => {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map<string, { name: string; phone: string | null }>();
  const rows = await db
    .select({ userId: users.userId, phone: users.phoneNumber, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(inArray(users.userId, unique));
  return new Map(rows.map((r) => [r.userId, { name: [r.firstName, r.lastName].filter(Boolean).join(' '), phone: r.phone }]));
};

/** Active guardians and caregivers of a patient. */
export const listGuardiansOf = async (patientUserId: string, includeEnded = false) => {
  const rows = await db
    .select()
    .from(patientGuardians)
    .where(and(eq(patientGuardians.patientUserId, patientUserId), includeEnded ? undefined : eq(patientGuardians.status, 'active')))
    .orderBy(desc(patientGuardians.createdAt));
  const people = await peopleById(rows.flatMap((r) => [r.patientUserId, r.guardianUserId]));
  return rows.map((r) => presentGuardianship(r, people));
};

/** The people this user acts for (children and adults who named them). */
export const listPeopleICareFor = async (guardianUserId: string) => {
  const rows = await db
    .select()
    .from(patientGuardians)
    .where(and(eq(patientGuardians.guardianUserId, guardianUserId), eq(patientGuardians.status, 'active')))
    .orderBy(desc(patientGuardians.createdAt));
  const people = await peopleById(rows.flatMap((r) => [r.patientUserId, r.guardianUserId]));
  return rows.map((r) => presentGuardianship(r, people));
};

/** Patient user ids this user may act for (used to filter lists). */
export const guardedPatientIds = async (guardianUserId: string): Promise<string[]> =>
  (await db
    .select({ id: patientGuardians.patientUserId })
    .from(patientGuardians)
    .where(and(eq(patientGuardians.guardianUserId, guardianUserId), eq(patientGuardians.status, 'active')))).map((r) => r.id);

export const dependentSchema = z
  .object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    dateOfBirth: isoDate,
    sex: z.enum(['male', 'female', 'other']),
    idType: z.enum(ID_TYPES),
    idNumber: z.string().trim().min(4).max(40),
    relationship: z.enum(['parent', 'guardian']),
    /** The guardian agrees to data use for the child, and confirms they are the parent or legal guardian. */
    guardianConsent: z.object({ accepted: z.literal(true), version: z.string().trim().min(1).max(20) }).strict(),
    dataUseConsent: dataUseConsentSchema,
  })
  .strict();
export type DependentInput = z.infer<typeof dependentSchema>;

const assertAdultPatient = async (userId: string) => {
  const [row] = await db
    .select({ userType: users.userType, status: users.accountStatus, dob: userProfiles.dateOfBirth, phoneVerified: users.phoneVerified })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(eq(users.userId, userId))
    .limit(1);
  if (!row || row.userType !== 'patient' || row.status !== 'active') throw new AuthorizationError('Only an active patient account can do this');
  if (row.dob && ageOn(row.dob) < ADULT_AGE) throw new AuthorizationError(`Only a person aged ${ADULT_AGE} or over can do this`);
  if (!row.phoneVerified) throw new AuthorizationError('Confirm your phone number first: messages about the person you care for go to it');
};

/** A parent or guardian registers a child under 16. The child's account has no sign-in of its own. */
export const registerDependent = async (actor: PermissionActor, input: DependentInput, context: { ipAddress?: string } = {}) => {
  if (actor.userType !== 'patient') throw new AuthorizationError('A parent or guardian registers a child from their patient account');
  await assertAdultPatient(actor.userId);
  if (input.guardianConsent.version !== GUARDIAN_CONSENT_VERSION) {
    throw new ValidationError('Read and accept the current guardian consent', [{ field: 'guardianConsent.version', message: `Current version: ${GUARDIAN_CONSENT_VERSION}` }]);
  }
  validateIdentity({ ...input }, { forDependent: true });
  await assertIdentityDocumentFree(input.idType, input.idNumber);
  const userId = randomUUID();
  const passwordHash = await bcrypt.hash(randomBytes(32).toString('base64url'), config.encryption.saltRounds);
  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values({ userId, email: null, phoneNumber: null, passwordHash, userType: 'patient', accountStatus: 'active' });
      await tx.insert(userProfiles).values({ userId, firstName: input.firstName, lastName: input.lastName });
      await writePatientIdentity(tx, userId, input, actor.userId, context);
      const [p] = await tx.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, userId)).limit(1);
      if (p) await tx.insert(patientPreferences).values({ patientId: p.patientId }).onConflictDoNothing();
      await tx.insert(patientGuardians).values({
        patientUserId: userId,
        guardianUserId: actor.userId,
        kind: 'guardian',
        relationship: input.relationship,
        scope: 'full',
        consentVersion: input.guardianConsent.version,
        grantedBy: actor.userId,
      });
      await publishEvent(
        {
          type: 'patient.registered',
          subjectId: userId,
          actor: { kind: 'user', userId: actor.userId, role: 'patient' },
          data: { patientId: userId, emailProvided: false, phoneProvided: false },
        },
        tx,
      );
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('An account with this identity document already exists.');
    throw error;
  }
  return { patientUserId: userId, guardians: await listGuardiansOf(userId) };
};

export const caregiverSchema = z
  .object({
    phoneNumber: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX'),
    relationship: z.enum(GUARDIAN_RELATIONSHIPS),
    scope: z.enum(['full', 'booking']).default('booking'),
    consent: z.object({ accepted: z.literal(true), version: z.string().trim().min(1).max(20) }).strict(),
  })
  .strict();
export type CaregiverInput = z.infer<typeof caregiverSchema>;

/**
 * An adult patient names a caregiver (another patient account, found by its confirmed phone number).
 * 'booking': books and pays only. 'full': also sees the file (view only). The patient can end it any time.
 */
export const addCaregiver = async (actor: PermissionActor, input: CaregiverInput) => {
  if (actor.userType !== 'patient') throw new AuthorizationError('Only patients name caregivers');
  await assertAdultPatient(actor.userId);
  if (input.consent.version !== GUARDIAN_CONSENT_VERSION) {
    throw new ValidationError('Read and accept the current caregiver consent', [{ field: 'consent.version', message: `Current version: ${GUARDIAN_CONSENT_VERSION}` }]);
  }
  const [carer] = await db
    .select({ userId: users.userId, userType: users.userType, status: users.accountStatus, phoneVerified: users.phoneVerified })
    .from(users)
    .where(eq(users.phoneNumber, input.phoneNumber))
    .limit(1);
  if (!carer || carer.userType !== 'patient' || carer.status !== 'active' || !carer.phoneVerified) {
    throw new NotFoundError('An IsanoMed account with this confirmed phone number');
  }
  if (carer.userId === actor.userId) throw new ValidationError('You cannot name yourself');
  try {
    await db.insert(patientGuardians).values({
      patientUserId: actor.userId,
      guardianUserId: carer.userId,
      kind: 'caregiver',
      relationship: input.relationship,
      scope: input.scope,
      consentVersion: input.consent.version,
      grantedBy: actor.userId,
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This person is already your caregiver. End it first to change what they can do.');
    throw error;
  }
  return listGuardiansOf(actor.userId);
};

/**
 * PF16-style withdrawal: the patient ends a caregiver, or a guardian/caregiver steps down. A guardian of
 * a child cannot be removed by the child's account (it has no sign-in); support handles disputes.
 */
export const endGuardianship = async (actor: PermissionActor, guardianshipId: string, reason?: string) => {
  const [g] = await db.select().from(patientGuardians).where(eq(patientGuardians.guardianshipId, guardianshipId)).limit(1);
  if (!g || g.status !== 'active') throw new NotFoundError('Active guardian or caregiver');
  const isPatient = actor.userId === g.patientUserId;
  const isHolder = actor.userId === g.guardianUserId;
  if (!isPatient && !isHolder) throw new AuthorizationError('Only the patient or the guardian themselves can end this');
  if (isHolder && g.kind === 'guardian') {
    const others = (await listGuardiansOf(g.patientUserId)).filter((x) => x.kind === 'guardian' && x.guardianshipId !== guardianshipId);
    if (!others.length) throw new ConflictError('A child needs at least one guardian. Ask support to transfer guardianship first.');
  }
  await db
    .update(patientGuardians)
    .set({ status: 'ended', endedAt: new Date(), endedBy: actor.userId, endReason: reason ?? null })
    .where(and(eq(patientGuardians.guardianshipId, guardianshipId), eq(patientGuardians.status, 'active')));
  return { guardianshipId, status: 'ended' as const };
};
