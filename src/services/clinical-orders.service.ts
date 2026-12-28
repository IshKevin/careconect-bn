import { publishEvent } from './events.service';
import fs from 'fs';
import path from 'path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import * as bcrypt from 'bcrypt';
import { and, asc, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import {
  clinicalAssessments,
  clinicalCases,
  clinicalTasks,
  doctors,
  facilities,
  prescriptions,
  referrals,
  users,
  type ClinicalTask,
  type Diagnosis,
  type Prescription,
  type PrescriptionItem,
  type Referral,
  type TaskKind,
  type Urgency,
} from '../db/schemas';
import { AuthenticationError, AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { can, clinicianFacility, recordInScope, recordsInScope } from './permission.service';
import { openCaseForReferral, syncAwaitingInfo, type Actor } from './clinical-case.service';
import { addToCareTeam, assertVerified, nameOf, professionalStatus } from './professional.service';
import { releaseCheck } from './clinical-release.service';
import { checkForPatient, recordCheck, requireOverrideIfSerious } from './medication-safety.service';
import { afterRefillApproved, approveRefillForSignedDraft } from './medicines.service';
import { afterRequestPrescribed, markPrescribedForSignedDraft } from './treatment-request.service';
import type { TreatmentRequestRow } from '../db/schemas';
import type { RefillRequest } from '../db/schemas';

// CL10-CL15: assessments, prescriptions, referrals and follow-up tasks.

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';

const requireAccess = async (actor: Actor, patientUserId: string) => {
  const decision = await can(actor, 'clinical.view', patientUserId);
  if (!decision.allowed) throw new AuthorizationError('You do not care for this patient');
  return decision;
};

/** PF13: where a new record is written: the case's facility, else the given one, else the writer's doctor facility. */
const facilityFor = async (writerUserId: string, caseRow: { facilityId: string | null } | null, given?: string | null) =>
  caseRow?.facilityId ?? given ?? (await clinicianFacility(writerUserId));

const caseFor = async (caseId: string | undefined, patientUserId: string) => {
  if (!caseId) return null;
  const [c] = await db.select().from(clinicalCases).where(eq(clinicalCases.caseId, caseId)).limit(1);
  if (!c || c.patientUserId !== patientUserId) throw new ValidationError('That case is not about this patient');
  if (c.status === 'closed') throw new ConflictError('That case is closed');
  return c;
};

// ---------------------------------------------------------------------------
// CL10: assessments and diagnoses
// ---------------------------------------------------------------------------

export interface AssessmentInput {
  patientUserId: string;
  caseId?: string;
  findings: string;
  diagnoses: Diagnosis[];
  plan?: string;
}

/** Only verified doctors record clinical decisions. Records are never changed afterwards. */
export const createAssessment = async (actor: Actor, input: AssessmentInput) => {
  await assertVerified(actor, ['doctor']);
  await requireAccess(actor, input.patientUserId);
  const caseRow = await caseFor(input.caseId, input.patientUserId);
  const facilityId = await facilityFor(actor.userId, caseRow);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(clinicalAssessments)
      .values({
        patientUserId: input.patientUserId,
        caseId: input.caseId ?? null,
        facilityId,
        authorUserId: actor.userId,
        findings: input.findings,
        diagnoses: input.diagnoses,
        plan: input.plan ?? null,
      })
      .returning();
    await caseReviewed(tx, row, false);
    return row;
  });
};

/** Section 16.2: an assessment on a case is the case being reviewed. Findings are not in the event. */
const caseReviewed = async (tx: Pick<typeof db, 'execute'>, a: { assessmentId: string; caseId: string | null; patientUserId: string; authorUserId: string }, amended: boolean) => {
  if (!a.caseId) return;
  await publishEvent(
    {
      type: 'case.reviewed',
      subjectId: a.caseId,
      dedupeKey: `case.reviewed:${a.assessmentId}`,
      data: { patientId: a.patientUserId, reviewerUserId: a.authorUserId, assessmentId: a.assessmentId, amended },
    },
    tx,
  );
};

/** An amendment is a new record that replaces the latest one and says why. */
export const amendAssessment = async (actor: Actor, assessmentId: string, input: Omit<AssessmentInput, 'patientUserId' | 'caseId'> & { reason: string }) => {
  await assertVerified(actor, ['doctor']);
  const [prev] = await db.select().from(clinicalAssessments).where(eq(clinicalAssessments.assessmentId, assessmentId)).limit(1);
  if (!prev) throw new NotFoundError('Assessment');
  await requireAccess(actor, prev.patientUserId);
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(clinicalAssessments)
        .values({
          patientUserId: prev.patientUserId,
          caseId: prev.caseId,
          facilityId: prev.facilityId,
          authorUserId: actor.userId,
          findings: input.findings,
          diagnoses: input.diagnoses,
          plan: input.plan ?? null,
          supersedes: prev.assessmentId,
          amendmentReason: input.reason,
        })
        .returning();
      await caseReviewed(tx, row, true);
      return row;
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('This assessment has already been amended. Amend the latest version');
    throw error;
  }
};

const withAuthors = async <T extends { authorUserId: string }>(rows: T[]) => {
  const names = new Map<string, string | null>();
  for (const id of new Set(rows.map((r) => r.authorUserId))) names.set(id, await nameOf(id));
  return rows.map((r) => ({ ...r, authorName: names.get(r.authorUserId) ?? null }));
};

export const listAssessments = async (actor: Actor, patientUserId: string) => {
  const decision = await requireAccess(actor, patientUserId);
  const all = await db.select().from(clinicalAssessments).where(eq(clinicalAssessments.patientUserId, patientUserId)).orderBy(desc(clinicalAssessments.createdAt));
  const superseded = new Set(all.map((r) => r.supersedes).filter(Boolean));
  const rows = recordsInScope(decision, all, (r) => r.facilityId);
  return (await withAuthors(rows)).map((r) => ({ ...r, current: !superseded.has(r.assessmentId) }));
};

/** What the patient sees: the current version of each assessment, diagnoses marked provisional or confirmed. */
export const patientAssessments = async (patientUserId: string) => {
  const rows = await db.select().from(clinicalAssessments).where(eq(clinicalAssessments.patientUserId, patientUserId)).orderBy(desc(clinicalAssessments.createdAt));
  const superseded = new Set(rows.map((r) => r.supersedes).filter(Boolean));
  return (await withAuthors(rows.filter((r) => !superseded.has(r.assessmentId)))).map((r) => ({
    assessmentId: r.assessmentId,
    doctor: r.authorName,
    diagnoses: r.diagnoses,
    plan: r.plan,
    amended: r.supersedes !== null,
    createdAt: r.createdAt,
  }));
};

// ---------------------------------------------------------------------------
// CL12/CL13: prescriptions
// ---------------------------------------------------------------------------

const catalogSchema = z.object({
  id: z.literal('medicines'),
  version: z.string(),
  status: z.enum(['draft', 'approved', 'retired']),
  medicines: z.array(z.object({ code: z.string(), name: z.string(), form: z.string(), strength: z.string(), route: z.string() })),
});
type Catalog = z.infer<typeof catalogSchema>;
let catalogCache: Catalog | null = null;

export class PrescribingUnavailableError extends ValidationError {}

/** The approved medicines list (draft allowed only where drafts are allowed). */
export const medicineCatalog = (): Catalog => {
  if (!catalogCache) {
    const [id, version] = config.clinicalContent.medicineCatalog.split('@');
    const file = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'clinical-content', id, `${version}.json`);
    try {
      catalogCache = catalogSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) as Catalog;
    } catch (error) {
      logger.error(`Medicine list ${config.clinicalContent.medicineCatalog} could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
      throw new PrescribingUnavailableError('Prescribing is not available: the medicines list is not configured');
    }
  }
  if (!releaseCheck(catalogCache).usable) {
    throw new PrescribingUnavailableError('Prescribing is not available until a pharmacist approves the medicines list');
  }
  return catalogCache;
};

export interface PrescriptionItemInput {
  medicineCode: string;
  dose: string;
  frequency: string;
  durationDays: number;
  quantity: string;
  instructions?: string;
}

/** A stored item as the prescriber's input again (PD05: a refill draft starts from the original). */
export const itemsAsInput = (items: PrescriptionItem[]): PrescriptionItemInput[] =>
  items.map((i) => ({ medicineCode: i.medicineCode, dose: i.dose, frequency: i.frequency, durationDays: i.durationDays, quantity: i.quantity, ...(i.instructions ? { instructions: i.instructions } : {}) }));

const buildItems = (input: PrescriptionItemInput[]): { items: PrescriptionItem[]; catalogVersion: string } => {
  const catalog = medicineCatalog();
  if (!input.length) throw new ValidationError('Add at least one medicine');
  const codes = input.map((i) => i.medicineCode);
  if (new Set(codes).size !== codes.length) throw new ValidationError('Each medicine can appear once');
  const items = input.map((i) => {
    const m = catalog.medicines.find((x) => x.code === i.medicineCode);
    if (!m) throw new ValidationError(`${i.medicineCode} is not on the approved medicines list`);
    return { ...m, medicineCode: m.code, dose: i.dose, frequency: i.frequency, durationDays: i.durationDays, quantity: i.quantity, instructions: i.instructions ?? null };
  }).map(({ code: _code, ...rest }) => rest as PrescriptionItem);
  return { items, catalogVersion: `${catalog.id}@${catalog.version}` };
};

export const createPrescription = async (
  actor: Actor,
  input: { patientUserId: string; caseId?: string; items: PrescriptionItemInput[]; notes?: string; facilityId?: string | null },
) => {
  await assertVerified(actor, ['doctor']);
  await requireAccess(actor, input.patientUserId);
  const caseRow = await caseFor(input.caseId, input.patientUserId);
  const facilityId = await facilityFor(actor.userId, caseRow, input.facilityId);
  const { items, catalogVersion } = buildItems(input.items);
  const [row] = await db
    .insert(prescriptions)
    .values({ patientUserId: input.patientUserId, prescriberUserId: actor.userId, caseId: input.caseId ?? null, facilityId, items, notes: input.notes ?? null, catalogVersion })
    .returning();
  return presentPrescription(row);
};

const ownDraft = async (actor: Actor, prescriptionId: string) => {
  const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, prescriptionId)).limit(1);
  if (!p) throw new NotFoundError('Prescription');
  if (p.prescriberUserId !== actor.userId) throw new AuthorizationError('Only the prescriber can change this prescription');
  if (p.status !== 'draft') throw new ConflictError('A signed or cancelled prescription cannot be changed. Cancel it and write a new one');
  return p;
};

export const updatePrescription = async (actor: Actor, prescriptionId: string, input: { items: PrescriptionItemInput[]; notes?: string }) => {
  await assertVerified(actor, ['doctor']);
  await ownDraft(actor, prescriptionId);
  const { items, catalogVersion } = buildItems(input.items);
  const [row] = await db
    .update(prescriptions)
    .set({ items, notes: input.notes ?? null, catalogVersion, updatedAt: new Date() })
    .where(and(eq(prescriptions.prescriptionId, prescriptionId), eq(prescriptions.status, 'draft')))
    .returning();
  if (!row) throw new ConflictError('This prescription was signed or cancelled meanwhile');
  return presentPrescription(row);
};

const signingKey = () => createHash('sha256').update(`isanomed-prescription-signing:${config.encryption.key}`).digest();

/** The exact content that is hashed and signed. Key order is fixed so the hash is stable. */
const signedContent = (p: Pick<Prescription, 'prescriptionId' | 'patientUserId' | 'prescriberUserId' | 'items' | 'notes' | 'catalogVersion'> & { signedAt: Date; validUntil: Date }) =>
  JSON.stringify({
    prescriptionId: p.prescriptionId,
    patientUserId: p.patientUserId,
    prescriberUserId: p.prescriberUserId,
    catalogVersion: p.catalogVersion,
    items: p.items.map((i) => ({
      medicineCode: i.medicineCode,
      name: i.name,
      form: i.form,
      strength: i.strength,
      route: i.route,
      dose: i.dose,
      frequency: i.frequency,
      durationDays: i.durationDays,
      quantity: i.quantity,
      instructions: i.instructions,
    })),
    notes: p.notes,
    signedAt: p.signedAt.toISOString(),
    validUntil: p.validUntil.toISOString(),
  });

const sign = (hash: string) => createHmac('sha256', signingKey()).update(hash).digest('hex');
/** Hash and signature over the signed content. Exported for tests. */
export const sealPrescription = (p: Parameters<typeof signedContent>[0] extends infer T ? Omit<T, 'signedAt' | 'validUntil'> : never, signedAt: Date, validUntil: Date) => {
  const contentHash = createHash('sha256').update(signedContent({ ...p, signedAt, validUntil })).digest('hex');
  return { contentHash, signature: sign(contentHash) };
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const verificationCode = () => Array.from(randomBytes(10), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

/**
 * CL13: the prescriber signs with their password. The signed content gets a hash, a server
 * signature and a one-off verification code; afterwards nothing in it can change.
 */
export const signPrescription = async (actor: Actor, prescriptionId: string, input: { password: string; safetyOverrideReason?: string }) => {
  await assertVerified(actor, ['doctor']);
  const p = await ownDraft(actor, prescriptionId);
  // A draft started from an Isano treatment request has no medicines until the doctor adds them.
  if (!p.items.length) throw new ValidationError('Add at least one medicine before signing');
  const [u] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.userId, actor.userId)).limit(1);
  if (!u || !(await bcrypt.compare(input.password, u.hash))) throw new AuthenticationError('Password is not correct');
  medicineCatalog(); // the list must still be usable at signing time
  // EM16: allergy and interaction checks. A serious finding needs the prescriber's reason.
  const safety = await checkForPatient(p.patientUserId, p.items.map((i) => i.medicineCode), { excludePrescriptionId: p.prescriptionId });
  requireOverrideIfSerious(safety, input.safetyOverrideReason);
  const signedAt = new Date();
  const validUntil = new Date(signedAt.getTime() + config.clinicalContent.prescriptionValidDays * 86_400_000);
  const { contentHash, signature } = sealPrescription(p, signedAt, validUntil);
  let refill: RefillRequest | null = null;
  let treatment: TreatmentRequestRow | null = null;
  const row = await db.transaction(async (tx) => {
    const [signed] = await tx
      .update(prescriptions)
      .set({ status: 'signed', signedAt, validUntil, contentHash, signature, verificationCode: verificationCode(), updatedAt: signedAt })
      .where(and(eq(prescriptions.prescriptionId, prescriptionId), eq(prescriptions.status, 'draft')))
      .returning();
    if (signed) {
      await publishEvent(
        { type: 'prescription.signed', subjectId: signed.prescriptionId, data: { patientId: signed.patientUserId, prescriberUserId: actor.userId, itemCount: signed.items.length } },
        tx,
      );
      await recordCheck(tx, { patientUserId: signed.patientUserId, context: 'prescribe', prescriptionId: signed.prescriptionId, actorUserId: actor.userId, check: safety, overrideReason: input.safetyOverrideReason });
      // PD05: signing a prescription started from a refill request is what approves the refill.
      refill = await approveRefillForSignedDraft(tx, signed.prescriptionId, actor.userId);
      // Isano: signing a prescription started from a treatment request is what marks it prescribed.
      treatment = await markPrescribedForSignedDraft(tx, signed.prescriptionId, actor.userId);
    }
    return signed;
  });
  if (!row) throw new ConflictError('This prescription was signed or cancelled meanwhile');
  if (refill) void afterRefillApproved(refill);
  if (treatment) void afterRequestPrescribed(treatment);
  return presentPrescription(row);
};

export const cancelPrescription = async (actor: Actor, prescriptionId: string, input: { reason: string }) => {
  const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, prescriptionId)).limit(1);
  if (!p) throw new NotFoundError('Prescription');
  if (p.prescriberUserId !== actor.userId) throw new AuthorizationError('Only the prescriber can cancel a prescription');
  if (p.dispensedOrderId) throw new ConflictError('This prescription has already been dispensed and can no longer be cancelled');
  const [row] = await db
    .update(prescriptions)
    .set({ status: 'cancelled', cancelledAt: new Date(), cancelledBy: actor.userId, cancelReason: input.reason, updatedAt: new Date() })
    .where(and(eq(prescriptions.prescriptionId, prescriptionId), ne(prescriptions.status, 'cancelled'), isNull(prescriptions.dispensedOrderId)))
    .returning();
  if (!row) throw new ConflictError('This prescription is already cancelled');
  return presentPrescription(row);
};

/** Recomputes the hash and signature. Any change to signed content shows as tampered. */
export const checkIntegrity = (p: Prescription): 'intact' | 'tampered' | 'unsigned' => {
  if (!p.signedAt || !p.validUntil || !p.contentHash || !p.signature) return 'unsigned';
  const hash = createHash('sha256').update(signedContent({ ...p, signedAt: p.signedAt, validUntil: p.validUntil })).digest('hex');
  const expected = Buffer.from(sign(hash), 'hex');
  const given = Buffer.from(p.signature, 'hex');
  return hash === p.contentHash && given.length === expected.length && timingSafeEqual(given, expected) ? 'intact' : 'tampered';
};

/**
 * For clinicians and (later) pharmacies: is the prescription with this code genuine and usable?
 * Dispensing (PH) will mark it used, so a code cannot be reused.
 */
export const verifyPrescription = async (code: string) => {
  const [p] = await db.select().from(prescriptions).where(eq(prescriptions.verificationCode, code.toUpperCase())).limit(1);
  if (!p) throw new NotFoundError('Prescription');
  const integrity = checkIntegrity(p);
  const prescriber = await professionalStatus({ userId: p.prescriberUserId, userType: 'doctor' });
  const verdict =
    integrity === 'tampered'
      ? 'tampered'
      : p.status === 'cancelled'
        ? 'cancelled'
        : p.dispensedOrderId
          ? 'already_dispensed'
          : p.validUntil && p.validUntil < new Date()
          ? 'expired'
          : 'valid';
  if (verdict === 'tampered') logger.error(`Prescription ${p.prescriptionId} failed its integrity check`);
  return {
    verdict,
    prescriptionId: p.prescriptionId,
    signedAt: p.signedAt,
    validUntil: p.validUntil,
    prescriber: { name: await nameOf(p.prescriberUserId), licence: prescriber.licence?.number ?? null, verifiedNow: prescriber.verified },
    items: verdict === 'tampered' ? [] : p.items,
  };
};

const presentPrescription = async (p: Prescription) => ({
  prescriptionId: p.prescriptionId,
  patientUserId: p.patientUserId,
  prescriber: { userId: p.prescriberUserId, name: await nameOf(p.prescriberUserId) },
  caseId: p.caseId,
  status: p.status,
  items: p.items,
  notes: p.notes,
  catalogVersion: p.catalogVersion,
  signedAt: p.signedAt,
  validUntil: p.validUntil,
  verificationCode: p.verificationCode,
  integrity: checkIntegrity(p),
  cancelledAt: p.cancelledAt,
  cancelReason: p.cancelReason,
  createdAt: p.createdAt,
});

export const listPrescriptions = async (actor: Actor, patientUserId: string) => {
  const decision = await requireAccess(actor, patientUserId);
  const rows = recordsInScope(
    decision,
    await db.select().from(prescriptions).where(eq(prescriptions.patientUserId, patientUserId)).orderBy(desc(prescriptions.createdAt)),
    (p) => p.facilityId,
  );
  // Drafts are only visible to their author.
  return Promise.all(rows.filter((p) => p.status !== 'draft' || p.prescriberUserId === actor.userId).map(presentPrescription));
};

/** CL11/"the patient receives approved information": only signed (and cancelled) prescriptions. */
export const patientPrescriptions = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(prescriptions)
    .where(and(eq(prescriptions.patientUserId, patientUserId), ne(prescriptions.status, 'draft')))
    .orderBy(desc(prescriptions.signedAt));
  return Promise.all(rows.map(presentPrescription));
};

// ---------------------------------------------------------------------------
// CL14: referrals
// ---------------------------------------------------------------------------

export interface ReferralInput {
  patientUserId: string;
  caseId?: string;
  toUserId?: string;
  toFacilityId?: string;
  toSpecialty?: string;
  reason: string;
  urgency?: Urgency;
}

export const createReferral = async (actor: Actor, input: ReferralInput) => {
  await assertVerified(actor, ['doctor']);
  await requireAccess(actor, input.patientUserId);
  await caseFor(input.caseId, input.patientUserId);
  if (!input.toUserId && !input.toFacilityId && !input.toSpecialty) throw new ValidationError('Choose a doctor, a facility or a specialty');
  if (input.toUserId) {
    if (input.toUserId === actor.userId) throw new ValidationError('You cannot refer a patient to yourself');
    const target = await professionalStatus({ userId: input.toUserId, userType: 'doctor' });
    const [d] = await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, input.toUserId)).limit(1);
    if (!d || !target.verified) throw new ValidationError('Referrals can only go to verified doctors');
  }
  if (input.toFacilityId) {
    const [f] = await db.select({ id: facilities.facilityId }).from(facilities).where(eq(facilities.facilityId, input.toFacilityId)).limit(1);
    if (!f) throw new ValidationError('Unknown facility');
  }
  const [from] = await db.select({ facilityId: doctors.facilityId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1);
  const row = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(referrals)
      .values({
        patientUserId: input.patientUserId,
        fromUserId: actor.userId,
        fromFacilityId: from?.facilityId ?? null,
        toUserId: input.toUserId ?? null,
        toFacilityId: input.toFacilityId ?? null,
        toSpecialty: input.toSpecialty ?? null,
        caseId: input.caseId ?? null,
        reason: input.reason,
        urgency: input.urgency ?? 'routine',
      })
      .returning();
    // Section 16.2: the reason is not in the event.
    await publishEvent(
      {
        type: 'referral.created',
        subjectId: created.referralId,
        data: {
          patientId: created.patientUserId,
          fromUserId: actor.userId,
          toKind: created.toUserId ? 'clinician' : created.toFacilityId ? 'facility' : 'specialty',
          toId: created.toUserId ?? created.toFacilityId ?? null,
          toSpecialty: created.toSpecialty ?? null,
          urgency: created.urgency,
        },
      },
      tx,
    );
    return created;
  });
  return presentReferral(row);
};

const presentReferral = async (r: Referral) => {
  const [toFacility] = r.toFacilityId
    ? await db.select({ name: facilities.name }).from(facilities).where(eq(facilities.facilityId, r.toFacilityId)).limit(1)
    : [];
  const [fromFacility] = r.fromFacilityId
    ? await db.select({ name: facilities.name }).from(facilities).where(eq(facilities.facilityId, r.fromFacilityId)).limit(1)
    : [];
  return {
    referralId: r.referralId,
    patientUserId: r.patientUserId,
    patientName: await nameOf(r.patientUserId),
    from: { userId: r.fromUserId, name: await nameOf(r.fromUserId), facility: fromFacility?.name ?? null },
    to: { userId: r.toUserId, name: await nameOf(r.toUserId), facilityId: r.toFacilityId, facility: toFacility?.name ?? null, specialty: r.toSpecialty },
    caseId: r.caseId,
    reason: r.reason,
    urgency: r.urgency,
    status: r.status,
    responseNote: r.responseNote,
    respondedBy: r.respondedBy ? { userId: r.respondedBy, name: await nameOf(r.respondedBy) } : null,
    respondedAt: r.respondedAt,
    createdAt: r.createdAt,
  };
};

/**
 * Referrals waiting for this doctor: sent to them by name, to their facility, or to their
 * specialty. Only the reason and urgency are shown until someone accepts.
 */
export const incomingReferrals = async (actor: Actor) => {
  await assertVerified(actor, ['doctor']);
  const [me] = await db.select({ specialty: doctors.specialty, facilityId: doctors.facilityId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1);
  const forMe = [eq(referrals.toUserId, actor.userId)];
  if (me?.facilityId) {
    forMe.push(and(isNull(referrals.toUserId), eq(referrals.toFacilityId, me.facilityId), or(isNull(referrals.toSpecialty), eq(referrals.toSpecialty, me.specialty)))!);
  }
  if (me?.specialty) forMe.push(and(isNull(referrals.toUserId), isNull(referrals.toFacilityId), eq(referrals.toSpecialty, me.specialty))!);
  const rows = await db
    .select()
    .from(referrals)
    .where(and(eq(referrals.status, 'sent'), ne(referrals.fromUserId, actor.userId), or(...forMe)))
    .orderBy(asc(referrals.createdAt));
  // Not yet accepted: the patient stays hidden from the doctors it was offered to.
  return Promise.all(rows.map(async (r) => ({ ...(await presentReferral(r)), patientUserId: null as string | null, patientName: null as string | null })));
};

export const outgoingReferrals = async (actor: Actor) => {
  const rows = await db.select().from(referrals).where(eq(referrals.fromUserId, actor.userId)).orderBy(desc(referrals.createdAt)).limit(200);
  return Promise.all(rows.map(presentReferral));
};

const referralOr404 = async (referralId: string) => {
  const [r] = await db.select().from(referrals).where(eq(referrals.referralId, referralId)).limit(1);
  if (!r) throw new NotFoundError('Referral');
  return r;
};

/** Accepting puts the doctor on the patient's care team and opens a case for them. */
export const respondToReferral = async (actor: Actor, referralId: string, input: { decision: 'accepted' | 'declined'; note?: string }) => {
  await assertVerified(actor, ['doctor']);
  await referralOr404(referralId);
  const visible = (await incomingReferrals(actor)).some((x) => x.referralId === referralId);
  if (!visible) {
    // Read again: someone may have answered it since this request started.
    const now = await referralOr404(referralId);
    throw now.status === 'sent' ? new AuthorizationError('This referral is not for you') : new ConflictError(`This referral is already ${now.status}`);
  }
  if (input.decision === 'declined' && !input.note) throw new ValidationError('Say why you are declining');
  const result = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(referrals)
      .set({ status: input.decision, responseNote: input.note ?? null, respondedBy: actor.userId, respondedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(referrals.referralId, referralId), eq(referrals.status, 'sent')))
      .returning();
    if (!row) return null;
    if (input.decision === 'accepted') {
      await addToCareTeam(tx, row.patientUserId, actor.userId, 'referral', referralId);
      await openCaseForReferral(tx, { patientUserId: row.patientUserId, referralId, doctorUserId: actor.userId, urgency: row.urgency, toFacilityId: row.toFacilityId });
    }
    return row;
  });
  if (!result) throw new ConflictError('Someone else answered this referral first');
  return presentReferral(result);
};

export const finishReferral = async (actor: Actor, referralId: string, input: { outcome: 'completed' | 'cancelled'; note?: string }) => {
  const r = await referralOr404(referralId);
  if (input.outcome === 'completed' && r.respondedBy !== actor.userId) throw new AuthorizationError('Only the doctor who accepted the referral completes it');
  if (input.outcome === 'cancelled' && r.fromUserId !== actor.userId) throw new AuthorizationError('Only the referring doctor cancels a referral');
  const from = input.outcome === 'completed' ? ['accepted'] : ['sent', 'accepted'];
  const [row] = await db
    .update(referrals)
    .set({ status: input.outcome, responseNote: input.note ?? r.responseNote, updatedAt: new Date() })
    .where(and(eq(referrals.referralId, referralId), inArray(referrals.status, from as Referral['status'][])))
    .returning();
  if (!row) throw new ConflictError(`This referral is ${r.status}`);
  return presentReferral(row);
};

export const listReferralsForPatient = async (actor: Actor, patientUserId: string) => {
  const decision = await requireAccess(actor, patientUserId);
  const rows = (await db.select().from(referrals).where(eq(referrals.patientUserId, patientUserId)).orderBy(desc(referrals.createdAt))).filter(
    (r) => recordInScope(decision, r.fromFacilityId) || recordInScope(decision, r.toFacilityId),
  );
  return Promise.all(rows.map(presentReferral));
};

export const patientReferrals = async (patientUserId: string) =>
  (await Promise.all((await db.select().from(referrals).where(eq(referrals.patientUserId, patientUserId)).orderBy(desc(referrals.createdAt))).map(presentReferral))).map(
    ({ patientUserId: _p, patientName: _n, ...rest }) => rest,
  );

// ---------------------------------------------------------------------------
// CL15: follow-up tasks (and CL18: nurses work from them)
// ---------------------------------------------------------------------------

export interface TaskInput {
  patientUserId?: string;
  caseId?: string;
  kind: TaskKind;
  title: string;
  details?: string;
  ownerUserId?: string;
  dueAt: string;
  patientQuestion?: string;
}

const presentTask = async (t: ClinicalTask) => ({
  ...t,
  ownerName: await nameOf(t.ownerUserId),
  patientName: t.patientUserId ? await nameOf(t.patientUserId) : null,
  overdue: t.status === 'open' && t.dueAt < new Date(),
});

export const createTask = async (actor: Actor, input: TaskInput) => {
  await assertVerified(actor, ['doctor', 'nurse']);
  const due = new Date(input.dueAt);
  if (Number.isNaN(due.getTime())) throw new ValidationError('Enter a due date');
  if (due.getTime() < Date.now() - 60_000) throw new ValidationError('The due date cannot be in the past');
  const c = input.caseId ? await db.select().from(clinicalCases).where(eq(clinicalCases.caseId, input.caseId)).limit(1).then((r) => r[0]) : null;
  if (input.caseId && !c) throw new ValidationError('Unknown case');
  const patientUserId = input.patientUserId ?? c?.patientUserId;
  if (c && patientUserId !== c.patientUserId) throw new ValidationError('That case is not about this patient');
  if (c?.status === 'closed') throw new ConflictError('That case is closed');
  if (patientUserId) await requireAccess(actor, patientUserId);
  if (input.kind === 'request_info') {
    if (!patientUserId || !input.patientQuestion) throw new ValidationError('Write the question for the patient');
    if (actor.userType !== 'doctor') throw new AuthorizationError('Only doctors ask patients for information');
  }
  const ownerUserId = input.ownerUserId ?? actor.userId;
  if (ownerUserId !== actor.userId) {
    const [owner] = await db.select({ userType: users.userType }).from(users).where(eq(users.userId, ownerUserId)).limit(1);
    const status = owner ? await professionalStatus({ userId: ownerUserId, userType: owner.userType }) : null;
    if (!status?.verified) throw new ValidationError('Tasks can only be given to verified clinicians');
  }
  const facilityId = c ? c.facilityId : await clinicianFacility(actor.userId);
  const row = await db.transaction(async (tx) => {
    const [t] = await tx
      .insert(clinicalTasks)
      .values({
        patientUserId: patientUserId ?? null,
        caseId: input.caseId ?? null,
        facilityId,
        kind: input.kind,
        title: input.title,
        details: input.details ?? null,
        ownerUserId,
        dueAt: due,
        patientQuestion: input.kind === 'request_info' ? input.patientQuestion! : null,
        createdBy: actor.userId,
      })
      .returning();
    // The owner needs the record to do the task.
    if (patientUserId) await addToCareTeam(tx, patientUserId, ownerUserId, 'task', t.taskId);
    return t;
  });
  if (row.kind === 'request_info') await syncAwaitingInfo(row.caseId);
  return presentTask(row);
};

export const listMyTasks = async (actor: Actor, filter: { status?: 'open' | 'all' }) => {
  const rows = await db
    .select()
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.ownerUserId, actor.userId), filter.status === 'all' ? undefined : eq(clinicalTasks.status, 'open')))
    .orderBy(asc(clinicalTasks.dueAt))
    .limit(300);
  return Promise.all(rows.map(presentTask));
};

const taskOr404 = async (taskId: string) => {
  const [t] = await db.select().from(clinicalTasks).where(eq(clinicalTasks.taskId, taskId)).limit(1);
  if (!t) throw new NotFoundError('Task');
  return t;
};

export const finishTask = async (actor: Actor, taskId: string, input: { outcome: 'done' | 'cancelled'; note?: string }) => {
  const t = await taskOr404(taskId);
  if (t.ownerUserId !== actor.userId && t.createdBy !== actor.userId && !isAdmin(actor)) throw new AuthorizationError('Only the task owner or its creator can close it');
  if (input.outcome === 'cancelled' && !input.note) throw new ValidationError('Say why the task is cancelled');
  const [row] = await db
    .update(clinicalTasks)
    .set({
      status: input.outcome,
      completedBy: actor.userId,
      completedAt: new Date(),
      details: input.note ? [t.details, `${input.outcome === 'done' ? 'Done' : 'Cancelled'}: ${input.note}`].filter(Boolean).join('\n') : t.details,
      updatedAt: new Date(),
    })
    .where(and(eq(clinicalTasks.taskId, taskId), eq(clinicalTasks.status, 'open')))
    .returning();
  if (!row) throw new ConflictError('This task is already closed');
  if (row.kind === 'request_info') await syncAwaitingInfo(row.caseId);
  return presentTask(row);
};

export const reassignTask = async (actor: Actor, taskId: string, input: { ownerUserId: string }) => {
  const t = await taskOr404(taskId);
  if (t.ownerUserId !== actor.userId && t.createdBy !== actor.userId && !isAdmin(actor)) throw new AuthorizationError('Only the task owner or its creator can hand it over');
  const [owner] = await db.select({ userType: users.userType }).from(users).where(eq(users.userId, input.ownerUserId)).limit(1);
  const status = owner ? await professionalStatus({ userId: input.ownerUserId, userType: owner.userType }) : null;
  if (!status?.verified) throw new ValidationError('Tasks can only be given to verified clinicians');
  const row = await db.transaction(async (tx) => {
    const [r] = await tx
      .update(clinicalTasks)
      .set({ ownerUserId: input.ownerUserId, updatedAt: new Date() })
      .where(and(eq(clinicalTasks.taskId, taskId), eq(clinicalTasks.status, 'open'), eq(clinicalTasks.ownerUserId, t.ownerUserId)))
      .returning();
    if (r?.patientUserId) await addToCareTeam(tx, r.patientUserId, input.ownerUserId, 'task', taskId);
    return r;
  });
  if (!row) throw new ConflictError('This task changed meanwhile. Refresh and try again');
  return presentTask(row);
};

/** Questions doctors asked the patient (request_info tasks). */
export const patientInfoRequests = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(clinicalTasks)
    .where(and(eq(clinicalTasks.patientUserId, patientUserId), eq(clinicalTasks.kind, 'request_info'), ne(clinicalTasks.status, 'cancelled')))
    .orderBy(desc(clinicalTasks.createdAt));
  return Promise.all(
    rows.map(async (t) => ({
      requestId: t.taskId,
      question: t.patientQuestion,
      askedBy: await nameOf(t.createdBy),
      askedAt: t.createdAt,
      answer: t.patientResponse,
      answeredAt: t.respondedAt,
      open: t.status === 'open' && !t.respondedAt,
    })),
  );
};

export const answerInfoRequest = async (patientUserId: string, requestId: string, input: { answer: string }) => {
  const [row] = await db
    .update(clinicalTasks)
    .set({ patientResponse: input.answer, respondedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(clinicalTasks.taskId, requestId),
        eq(clinicalTasks.patientUserId, patientUserId),
        eq(clinicalTasks.kind, 'request_info'),
        eq(clinicalTasks.status, 'open'),
        isNull(clinicalTasks.respondedAt),
      ),
    )
    .returning();
  if (!row) throw new NotFoundError('Open question');
  await syncAwaitingInfo(row.caseId);
  return (await patientInfoRequests(patientUserId)).find((r) => r.requestId === requestId);
};

export const doctorSpecialties = async () =>
  (await db.selectDistinct({ specialty: doctors.specialty }).from(doctors).where(eq(doctors.isActive, true)).orderBy(asc(doctors.specialty))).map((r) => r.specialty);

