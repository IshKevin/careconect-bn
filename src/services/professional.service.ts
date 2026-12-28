import { and, asc, desc, eq, gte, isNull, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  careTeam,
  doctors,
  facilities,
  professionalCredentials,
  profileChangeRequests,
  userProfiles,
  users,
  type CredentialKind,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { filesById } from './file.service';

// Section 8.1: who is a verified professional, and who is on a patient's care team.
//
// A professional is verified when they hold a verified licence for their profession that has not
// expired (CL02). Restricted clinical actions check this on every request, so revoking or expiring
// a licence takes effect at once.

export type Profession = 'doctor' | 'nurse';
const LICENCE_FOR: Record<Profession, CredentialKind> = { doctor: 'medical_licence', nurse: 'nursing_licence' };

export const professionOf = (userType: string): Profession | null =>
  userType === 'doctor' || userType === 'nurse' ? userType : null;

const today = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10); // Kigali date

export interface ProfessionalStatus {
  profession: Profession | null;
  verified: boolean;
  /** Why not verified, in words a clinician can act on. */
  reason: string | null;
  licence: { number: string; issuer: string; expiresOn: string | null; status: string } | null;
}

export const professionalStatus = async (user: { userId: string; userType: string }): Promise<ProfessionalStatus> => {
  const profession = professionOf(user.userType);
  if (!profession) return { profession: null, verified: false, reason: 'Not a clinical account', licence: null };

  const [account] = await db.select({ status: users.accountStatus }).from(users).where(eq(users.userId, user.userId)).limit(1);
  const rows = await db
    .select()
    .from(professionalCredentials)
    .where(and(eq(professionalCredentials.userId, user.userId), eq(professionalCredentials.kind, LICENCE_FOR[profession])))
    .orderBy(desc(professionalCredentials.submittedAt));
  const valid = rows.find((r) => r.status === 'verified' && (!r.expiresOn || r.expiresOn >= today()));
  const shown = valid ?? rows[0] ?? null;
  const licence = shown ? { number: shown.number, issuer: shown.issuer, expiresOn: shown.expiresOn, status: shown.status } : null;

  if (account?.status !== 'active') return { profession, verified: false, reason: 'The account is not active', licence };
  if (profession === 'doctor') {
    const [doctor] = await db.select({ isActive: doctors.isActive }).from(doctors).where(eq(doctors.userId, user.userId)).limit(1);
    if (!doctor) return { profession, verified: false, reason: 'Submit your registration details', licence };
    if (!doctor.isActive) return { profession, verified: false, reason: 'Your doctor profile is switched off', licence };
  }
  if (valid) return { profession, verified: true, reason: null, licence };
  if (!rows.length) return { profession, verified: false, reason: 'Submit your licence for review', licence };
  const expired = rows.find((r) => r.status === 'verified');
  if (expired) return { profession, verified: false, reason: `Your licence expired on ${expired.expiresOn}. Submit the renewed licence`, licence };
  if (rows.some((r) => r.status === 'pending')) return { profession, verified: false, reason: 'Your licence is waiting for review', licence };
  return { profession, verified: false, reason: 'Your licence was not accepted. Submit it again', licence };
};

/** CL01/CL02: throws unless the user is a verified professional of one of the given professions. */
export const assertVerified = async (user: { userId: string; userType: string }, professions: Profession[] = ['doctor']) => {
  const status = await professionalStatus(user);
  if (!status.profession || !professions.includes(status.profession)) {
    throw new AuthorizationError(professions.length === 1 && professions[0] === 'doctor' ? 'Only doctors can do this' : 'Only clinicians can do this');
  }
  if (!status.verified) throw new AuthorizationError(`Your professional registration is not verified: ${status.reason}`);
  return status;
};

// ---------------------------------------------------------------------------
// Registration and credentials (CL01, CL02)
// ---------------------------------------------------------------------------

export interface CredentialInput {
  kind: CredentialKind;
  issuer: string;
  number: string;
  issuedOn?: string;
  /** DOC-4: first day of the licence year this licence covers. */
  validFrom?: string;
  expiresOn?: string;
  details?: string;
}

/**
 * DOC-4 (RMDC): medical licences are renewed every year with 1 July as the cut-off, so a licence is
 * valid until 30 June at the latest: the 30 June after the licence year starts.
 */
export const licenceYearEnd = (start: string): string => {
  const [y, m] = start.split('-').map(Number);
  return `${m >= 7 ? y + 1 : y}-06-30`;
};

const checkDates = (c: CredentialInput) => {
  if (c.issuedOn && c.issuedOn > today()) throw new ValidationError('The issue date cannot be in the future');
  if (c.kind === 'medical_licence' && c.expiresOn) {
    const end = licenceYearEnd(c.validFrom ?? today());
    if (c.expiresOn > end) {
      throw new ValidationError(`A medical licence is renewed every year with 1 July as the cut-off: it is valid until ${end} at the latest`, [
        { field: 'expiresOn', message: `On or before ${end}` },
      ]);
    }
  }
  if (c.expiresOn && c.issuedOn && c.expiresOn <= c.issuedOn) throw new ValidationError('The expiry date must be after the issue date');
  if (c.expiresOn && c.expiresOn < today()) throw new ValidationError('This credential has already expired');
  if (c.kind.endsWith('_licence') && !c.expiresOn) {
    throw new ValidationError('Enter the licence expiry date');
  }
};

/** Section 10: pharmacists and laboratory staff hold staff accounts and their own licences. */
const STAFF_LICENCES: CredentialKind[] = ['pharmacy_licence', 'laboratory_licence'];

export const submitCredential = async (user: { userId: string; userType: string }, input: CredentialInput) => {
  if (STAFF_LICENCES.includes(input.kind) || user.userType === 'staff') {
    if (user.userType !== 'staff') throw new ValidationError('Pharmacy and laboratory licences are submitted from a staff account');
    if (!STAFF_LICENCES.includes(input.kind)) throw new ValidationError('Staff accounts submit a pharmacy or laboratory licence');
    checkDates(input);
    const [row] = await db
      .insert(professionalCredentials)
      .values({
        userId: user.userId,
        kind: input.kind,
        issuer: input.issuer,
        number: input.number,
        issuedOn: input.issuedOn ?? null,
        validFrom: input.validFrom ?? null,
        expiresOn: input.expiresOn ?? null,
        details: input.details ?? null,
      })
      .returning();
    return row;
  }
  const profession = professionOf(user.userType);
  if (!profession) throw new AuthorizationError('Only clinicians submit professional credentials');
  if (input.kind === 'medical_licence' && profession !== 'doctor') throw new ValidationError('Nurses submit a nursing licence');
  if (input.kind === 'nursing_licence' && profession !== 'nurse') throw new ValidationError('Doctors submit a medical licence');
  checkDates(input);
  const [row] = await db
    .insert(professionalCredentials)
    .values({
      userId: user.userId,
      kind: input.kind,
      issuer: input.issuer,
      number: input.number,
      issuedOn: input.issuedOn ?? null,
      expiresOn: input.expiresOn ?? null,
      details: input.details ?? null,
    })
    .returning();
  return row;
};

/**
 * CL01: a doctor account that signed up itself has no doctor profile yet. Registration creates it
 * switched off, with the licence pending; an admin's approval of the licence switches it on.
 */
export const registerDoctor = async (
  user: { userId: string; userType: string },
  input: { specialty: string; licence: Omit<CredentialInput, 'kind'>; facilityId?: string },
) => {
  if (user.userType !== 'doctor') throw new AuthorizationError('Only doctor accounts register as doctors');
  const [existing] = await db.select({ doctorId: doctors.doctorId }).from(doctors).where(eq(doctors.userId, user.userId)).limit(1);
  if (existing) throw new ConflictError('You are already registered. Change your details from your profile');
  const licence = { ...input.licence, kind: 'medical_licence' as const };
  checkDates(licence);
  if (input.facilityId) {
    const [f] = await db.select({ id: facilities.facilityId }).from(facilities).where(eq(facilities.facilityId, input.facilityId)).limit(1);
    if (!f) throw new ValidationError('Unknown facility');
  }
  try {
    await db.transaction(async (tx) => {
      await tx.insert(doctors).values({
        userId: user.userId,
        medicalLicenseNumber: licence.number,
        specialty: input.specialty,
        facilityId: input.facilityId ?? null,
        isActive: false,
      });
      await tx.insert(professionalCredentials).values({
        userId: user.userId,
        kind: 'medical_licence',
        issuer: licence.issuer,
        number: licence.number,
        issuedOn: licence.issuedOn ?? null,
        validFrom: licence.validFrom ?? null,
        expiresOn: licence.expiresOn ?? null,
        details: licence.details ?? null,
      });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('That licence number is already registered');
    throw error;
  }
  return myProfessionalProfile(user);
};

export const myProfessionalProfile = async (user: { userId: string; userType: string }) => {
  const status = await professionalStatus(user);
  const credentials = await db
    .select()
    .from(professionalCredentials)
    .where(eq(professionalCredentials.userId, user.userId))
    .orderBy(desc(professionalCredentials.submittedAt));
  const [doctor] = await db
    .select({ doctorId: doctors.doctorId, specialty: doctors.specialty, licenceNumber: doctors.medicalLicenseNumber, facilityId: doctors.facilityId, isActive: doctors.isActive })
    .from(doctors)
    .where(eq(doctors.userId, user.userId))
    .limit(1);
  const [pending] = await db
    .select()
    .from(profileChangeRequests)
    .where(and(eq(profileChangeRequests.userId, user.userId), eq(profileChangeRequests.status, 'pending')))
    .limit(1);
  const docs = await filesById(credentials.map((c) => c.documentFileId));
  return {
    ...status,
    doctor: doctor ?? null,
    credentials: credentials.map((c) => ({ ...c, document: c.documentFileId ? docs.get(c.documentFileId) ?? null : null })),
    pendingChange: pending ?? null,
  };
};

export const listCredentialsForReview = async (filter: { status?: 'pending' | 'all' }) => {
  const rows = await db
    .select({
      c: professionalCredentials,
      email: users.email,
      userType: users.userType,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(professionalCredentials)
    .innerJoin(users, eq(users.userId, professionalCredentials.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(filter.status === 'all' ? undefined : eq(professionalCredentials.status, 'pending'))
    .orderBy(asc(professionalCredentials.submittedAt))
    .limit(200);
  const docs = await filesById(rows.map(({ c }) => c.documentFileId));
  return rows.map(({ c, ...who }) => ({
    ...c,
    name: [who.firstName, who.lastName].filter(Boolean).join(' '),
    email: who.email,
    userType: who.userType,
    // PF18: a copy of the licence the holder attached, for the reviewer to open.
    document: c.documentFileId ? docs.get(c.documentFileId) ?? null : null,
  }));
};

/**
 * CL02: an admin checks a credential with the issuing council and records the result. Verifying a
 * doctor's licence also switches the doctor profile on; revoking it removes verification at once.
 */
export const reviewCredential = async (
  reviewerUserId: string,
  credentialId: string,
  input: { decision: 'verified' | 'rejected' | 'revoked'; notes?: string; expiresOn?: string; rmdcChecked?: boolean; rmdcReference?: string },
) => {
  const [c] = await db.select().from(professionalCredentials).where(eq(professionalCredentials.credentialId, credentialId)).limit(1);
  if (!c) throw new NotFoundError('Credential');
  if (c.userId === reviewerUserId) throw new AuthorizationError('You cannot review your own credentials');
  if (input.decision === 'revoked' ? c.status !== 'verified' : c.status !== 'pending') {
    throw new ConflictError(input.decision === 'revoked' ? 'Only verified credentials can be revoked' : 'This credential has already been reviewed');
  }
  if (input.decision !== 'verified' && !input.notes) throw new ValidationError('Say why');
  const expiresOn = input.expiresOn ?? c.expiresOn;
  if (input.decision === 'verified' && c.kind.endsWith('_licence')) {
    if (!expiresOn) throw new ValidationError('Record the licence expiry date before verifying it');
    if (expiresOn < today()) throw new ValidationError('This licence has expired');
  }
  // DOC-2/DOC-3: a doctor's licence is approved only with its copy attached and after an RMDC check.
  const rmdc = input.decision === 'verified' && c.kind === 'medical_licence';
  if (rmdc) {
    if (!c.documentFileId) throw new ValidationError('The doctor has not attached a copy of the licence yet');
    if (!input.rmdcChecked || !input.rmdcReference?.trim()) {
      throw new ValidationError('Check the licence with RMDC first (for example the online registry) and record where you checked it', [
        { field: 'rmdcReference', message: 'Required to approve a medical licence' },
      ]);
    }
    const end = licenceYearEnd(c.validFrom ?? today());
    if (expiresOn! > end) throw new ValidationError(`A medical licence is valid until ${end} at the latest (1 July cut-off)`, [{ field: 'expiresOn', message: `On or before ${end}` }]);
  }
  const [updated] = await db
    .update(professionalCredentials)
    .set({
      status: input.decision,
      reviewedBy: reviewerUserId,
      reviewedAt: new Date(),
      reviewNotes: input.notes ?? null,
      expiresOn: expiresOn ?? null,
      ...(rmdc ? { rmdcCheckedAt: new Date(), rmdcCheckedBy: reviewerUserId, rmdcReference: input.rmdcReference!.trim() } : {}),
    })
    .where(and(eq(professionalCredentials.credentialId, credentialId), eq(professionalCredentials.status, c.status)))
    .returning();
  if (!updated) throw new ConflictError('Someone else reviewed this credential. Refresh and try again');
  if (input.decision === 'verified' && c.kind === 'medical_licence') {
    await db.update(doctors).set({ isActive: true, medicalLicenseNumber: c.number, updatedAt: new Date() }).where(eq(doctors.userId, c.userId));
  }
  return updated;
};

// ---------------------------------------------------------------------------
// Profile changes (CL03)
// ---------------------------------------------------------------------------

const REVIEWED_FIELDS = ['specialty', 'facilityId'] as const;

/**
 * Phone number changes apply at once (the request is audited). Specialty and facility changes wait
 * for an admin, because patients and colleagues rely on them.
 */
export const updateMyProfile = async (
  user: { userId: string; userType: string },
  input: { phoneNumber?: string; specialty?: string; facilityId?: string | null },
) => {
  if (!professionOf(user.userType)) throw new AuthorizationError('Only clinicians have a professional profile');
  if (input.phoneNumber) {
    try {
      await db.update(users).set({ phoneNumber: input.phoneNumber, updatedAt: new Date() }).where(eq(users.userId, user.userId));
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('That phone number is used by another account');
      throw error;
    }
  }
  const changes: Record<string, string | null> = {};
  for (const field of REVIEWED_FIELDS) if (input[field] !== undefined) changes[field] = input[field] ?? null;
  if (Object.keys(changes).length) {
    if (user.userType !== 'doctor') throw new ValidationError('Only doctors have a specialty and facility here');
    if (changes.facilityId) {
      const [f] = await db.select({ id: facilities.facilityId }).from(facilities).where(eq(facilities.facilityId, changes.facilityId)).limit(1);
      if (!f) throw new ValidationError('Unknown facility');
    }
    try {
      await db.insert(profileChangeRequests).values({ userId: user.userId, changes });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError('You already have a change waiting for review. Withdraw it first');
      throw error;
    }
  }
  return myProfessionalProfile(user);
};

export const withdrawProfileChange = async (userId: string) => {
  const rows = await db
    .update(profileChangeRequests)
    .set({ status: 'withdrawn' })
    .where(and(eq(profileChangeRequests.userId, userId), eq(profileChangeRequests.status, 'pending')))
    .returning({ id: profileChangeRequests.requestId });
  if (!rows.length) throw new NotFoundError('Pending change');
  return { withdrawn: true };
};

export const listProfileChanges = async () =>
  db
    .select({
      r: profileChangeRequests,
      email: users.email,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      currentSpecialty: doctors.specialty,
      currentFacilityId: doctors.facilityId,
    })
    .from(profileChangeRequests)
    .innerJoin(users, eq(users.userId, profileChangeRequests.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .leftJoin(doctors, eq(doctors.userId, users.userId))
    .where(eq(profileChangeRequests.status, 'pending'))
    .orderBy(asc(profileChangeRequests.createdAt))
    .then((rows) =>
      rows.map(({ r, ...rest }) => ({
        ...r,
        name: [rest.firstName, rest.lastName].filter(Boolean).join(' '),
        email: rest.email,
        current: { specialty: rest.currentSpecialty, facilityId: rest.currentFacilityId },
      })),
    );

export const reviewProfileChange = async (reviewerUserId: string, requestId: string, input: { decision: 'approved' | 'rejected'; notes?: string }) => {
  const [r] = await db.select().from(profileChangeRequests).where(eq(profileChangeRequests.requestId, requestId)).limit(1);
  if (!r) throw new NotFoundError('Change request');
  if (r.userId === reviewerUserId) throw new AuthorizationError('You cannot review your own profile change');
  if (input.decision === 'rejected' && !input.notes) throw new ValidationError('Say why');
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(profileChangeRequests)
      .set({ status: input.decision, reviewedBy: reviewerUserId, reviewedAt: new Date(), reviewNotes: input.notes ?? null })
      .where(and(eq(profileChangeRequests.requestId, requestId), eq(profileChangeRequests.status, 'pending')))
      .returning();
    if (!updated) throw new ConflictError('This change has already been reviewed');
    if (input.decision === 'approved') {
      const set: Partial<typeof doctors.$inferInsert> = { updatedAt: new Date() };
      if ('specialty' in r.changes && r.changes.specialty) set.specialty = r.changes.specialty;
      if ('facilityId' in r.changes) set.facilityId = r.changes.facilityId;
      await tx.update(doctors).set(set).where(eq(doctors.userId, r.userId));
    }
    return updated;
  });
};

// ---------------------------------------------------------------------------
// Care team
// ---------------------------------------------------------------------------

export const addToCareTeam = (
  tx: Pick<typeof db, 'insert'>,
  patientUserId: string,
  clinicianUserId: string,
  source: 'case' | 'referral' | 'task',
  sourceRef: string,
) => tx.insert(careTeam).values({ patientUserId, clinicianUserId, source, sourceRef }).onConflictDoNothing();

export const isOnCareTeam = async (clinicianUserId: string, patientUserId: string) => {
  const [row] = await db
    .select({ ref: careTeam.sourceRef })
    .from(careTeam)
    .where(and(eq(careTeam.clinicianUserId, clinicianUserId), eq(careTeam.patientUserId, patientUserId), isNull(careTeam.endedAt)))
    .limit(1);
  return Boolean(row);
};

/** Verified doctors (and nurses) a case or task can be given to. */
export const listClinicians = async (profession?: Profession) => {
  const rows = await db
    .select({
      userId: users.userId,
      userType: users.userType,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      specialty: doctors.specialty,
    })
    .from(users)
    .innerJoin(professionalCredentials, eq(professionalCredentials.userId, users.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .leftJoin(doctors, eq(doctors.userId, users.userId))
    .where(
      and(
        eq(users.accountStatus, 'active'),
        eq(professionalCredentials.status, 'verified'),
        or(isNull(professionalCredentials.expiresOn), gte(professionalCredentials.expiresOn, today())),
        profession === 'nurse'
          ? and(eq(users.userType, 'nurse'), eq(professionalCredentials.kind, 'nursing_licence'))
          : profession === 'doctor'
            ? and(eq(users.userType, 'doctor'), eq(professionalCredentials.kind, 'medical_licence'), eq(doctors.isActive, true))
            : or(
                and(eq(users.userType, 'nurse'), eq(professionalCredentials.kind, 'nursing_licence')),
                and(eq(users.userType, 'doctor'), eq(professionalCredentials.kind, 'medical_licence'), eq(doctors.isActive, true)),
              ),
      ),
    )
    .orderBy(asc(userProfiles.lastName));
  const seen = new Set<string>();
  return rows
    .filter((r) => !seen.has(r.userId) && seen.add(r.userId))
    .map((r) => ({ userId: r.userId, profession: r.userType as Profession, name: [r.firstName, r.lastName].filter(Boolean).join(' '), specialty: r.specialty ?? null }));
};

/** PH04/LAB06: does this user hold a verified, unexpired licence of this kind right now? */
export const hasVerifiedLicence = async (userId: string, kind: CredentialKind) => {
  const [row] = await db
    .select({ id: professionalCredentials.credentialId })
    .from(professionalCredentials)
    .innerJoin(users, eq(users.userId, professionalCredentials.userId))
    .where(and(
      eq(professionalCredentials.userId, userId),
      eq(professionalCredentials.kind, kind),
      eq(professionalCredentials.status, 'verified'),
      eq(users.accountStatus, 'active'),
      or(isNull(professionalCredentials.expiresOn), gte(professionalCredentials.expiresOn, today())),
    ))
    .limit(1);
  return Boolean(row);
};

export const nameOf = async (userId: string | null | undefined) => {
  if (!userId) return null;
  const [p] = await db.select({ f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1);
  return p ? `${p.f} ${p.l}`.trim() : null;
};


// ---------------------------------------------------------------------------
// DOC-1 / DOC-4: who is listed and bookable
// ---------------------------------------------------------------------------

/**
 * SQL condition: the doctor account (a users.user_id column) holds a verified medical licence that has
 * not expired (Kigali date). Unapproved (DOC-3) and expired (DOC-4) doctors are not listed or bookable.
 */
export const licensedDoctorSql = (userIdColumn: unknown) => sql`EXISTS (
  SELECT 1 FROM professional_credentials pc
  WHERE pc.user_id = ${userIdColumn} AND pc.kind = 'medical_licence' AND pc.status = 'verified'
    AND (pc.expires_on IS NULL OR pc.expires_on >= (now() AT TIME ZONE 'Africa/Kigali')::date))`;

export interface LicenceBadge {
  status: 'licensed';
  number: string;
  issuer: string;
  validTo: string | null;
  checkedWithRmdcOn: string | null;
}

/** DOC-1: the public "licensed" badge for each listed doctor (by doctor user id). */
export const licenceBadges = async (userIds: string[]): Promise<Map<string, LicenceBadge>> => {
  const unique = [...new Set(userIds)];
  const out = new Map<string, LicenceBadge>();
  if (!unique.length) return out;
  const rows = await db
    .select()
    .from(professionalCredentials)
    .where(
      and(
        sql`${professionalCredentials.userId} IN (${sql.join(unique.map((id) => sql`${id}`), sql`, `)})`,
        eq(professionalCredentials.kind, 'medical_licence'),
        eq(professionalCredentials.status, 'verified'),
        or(isNull(professionalCredentials.expiresOn), gte(professionalCredentials.expiresOn, today())),
      ),
    )
    .orderBy(desc(professionalCredentials.expiresOn));
  for (const r of rows) {
    if (out.has(r.userId)) continue;
    out.set(r.userId, {
      status: 'licensed',
      number: r.number,
      issuer: r.issuer,
      validTo: r.expiresOn,
      checkedWithRmdcOn: r.rmdcCheckedAt ? r.rmdcCheckedAt.toISOString().slice(0, 10) : null,
    });
  }
  return out;
};

/** DOC-3/DOC-4: throws unless the doctor can be booked right now. */
export const assertBookableDoctor = async (doctorUserId: string) => {
  const badge = (await licenceBadges([doctorUserId])).get(doctorUserId);
  if (!badge) throw new ValidationError('This doctor cannot be booked: their practising licence is not approved or has expired');
};
