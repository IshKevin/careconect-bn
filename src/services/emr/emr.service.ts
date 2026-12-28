import * as bcrypt from 'bcrypt';
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import {
  appointments,
  consultationAdditions,
  consultationDiagnoses,
  consultationInvestigations,
  consultationLinks,
  consultations,
  consultationVitalSigns,
  doctors,
  historyItemEvents,
  historyItems,
  labOrderItems,
  labOrders,
  labResults,
  patientAllergies,
  patientMedicalHistory,
  patientMedications,
  patients,
  prescriptions,
  referrals,
  userProfiles,
  users,
  type ConsultationLinkKind,
  type HistoryAction,
  type HistoryItem,
  type HistoryStatus,
  type HistoryType,
  type InvestigationType,
} from '../../db/schemas';
import type { Consultation } from '../../db/schemas/consultations';
import { AuthenticationError, AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { assertRecordInScope, can, clinicianFacility, filterIdentity, recordInScope, type Decision } from '../permission.service';
import { createPrescription, createReferral, type PrescriptionItemInput, type ReferralInput } from '../clinical-orders.service';
import { presentFile, readFile, removeFile, storeFile, type UploadedFile } from '../file.service';
import {
  assertConsultationAuthor,
  assertFileView,
  assertFileWrite,
  assertVitalsWrite,
  isPatientSide,
  mayWriteFile,
  mayWriteVitals,
  signerLicence,
  type Actor,
} from './emr-access';
import {
  pendingInvestigations,
  sealSnapshot,
  signingProblems,
  snapshotIntegrity,
  stepProgress,
  withoutSexualHistory,
  type ConsultationForm,
  type FormHistoryItem,
  type FormVitals,
  type SignedSnapshot,
} from './emr-form';

// EMR-2..7: the consultation record. Routes: src/routes/emr.router.ts. Access: emr-access.ts.

const OPENABLE_APPOINTMENT_STATUSES = ['scheduled', 'confirmed', 'in_progress', 'completed'] as const;
const LOCKED_MESSAGE = 'This consultation is signed and cannot be changed. Add a dated addition instead';

const num = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
const fullName = (first?: string | null, last?: string | null) => [first, last].filter(Boolean).join(' ').trim() || null;

/** The database refuses changes to a signed record (triggers in migration 0035); show it as a conflict. */
const lockedToConflict = (error: unknown): never => {
  const e = error as { code?: string; message?: string } | null;
  if (e?.code === '23514' && /signed|cannot be (changed|removed)/.test(e.message ?? '')) throw new ConflictError(LOCKED_MESSAGE);
  throw error;
};

// ------------------------------------------------------------------------------------- loading

const consultationRow = async (consultationId: string): Promise<Consultation> => {
  const [row] = await db.select().from(consultations).where(eq(consultations.consultationId, consultationId)).limit(1);
  if (!row) throw new NotFoundError('Consultation');
  return row;
};

export const consultationPatient = async (consultationId: string): Promise<string | null> => {
  const [row] = await db.select({ p: consultations.patientId }).from(consultations).where(eq(consultations.consultationId, consultationId)).limit(1);
  return row?.p ?? null;
};

const presentHistoryItem = (i: HistoryItem, consultationId?: string): FormHistoryItem & Record<string, unknown> => ({
  itemId: i.itemId,
  type: i.type,
  detail: i.detail,
  status: i.status,
  lastConfirmedAt: iso(i.lastConfirmedAt),
  confirmedInThisConsultation: consultationId ? i.lastConfirmedConsultationId === consultationId : undefined,
  sourceConsultationId: i.sourceConsultationId,
  createdAt: iso(i.createdAt),
});

const patientHistory = async (patientUserId: string) =>
  db
    .select()
    .from(historyItems)
    .where(and(eq(historyItems.patientUserId, patientUserId), ne(historyItems.status, 'entered_in_error')))
    .orderBy(asc(historyItems.type), desc(historyItems.lastConfirmedAt));

/** The form as it is now, from the tables. */
const liveForm = async (c: Consultation): Promise<ConsultationForm> => {
  const [vitalsRows, diagnoses, investigations, links, history] = await Promise.all([
    db.select().from(consultationVitalSigns).where(eq(consultationVitalSigns.consultationId, c.consultationId)).limit(1),
    db.select().from(consultationDiagnoses).where(eq(consultationDiagnoses.consultationId, c.consultationId)).orderBy(asc(consultationDiagnoses.position)),
    db.select().from(consultationInvestigations).where(eq(consultationInvestigations.consultationId, c.consultationId)).orderBy(asc(consultationInvestigations.createdAt)),
    db.select().from(consultationLinks).where(eq(consultationLinks.consultationId, c.consultationId)).orderBy(asc(consultationLinks.createdAt)),
    patientHistory(c.patientId),
  ]);
  const v = vitalsRows[0];
  const vitals: FormVitals | null = v
    ? {
        temperatureC: num(v.temperatureC),
        systolicMmhg: v.systolicMmhg,
        diastolicMmhg: v.diastolicMmhg,
        pulsePerMin: v.pulsePerMin,
        respiratoryRatePerMin: v.respiratoryRatePerMin,
        oxygenSaturationPct: v.oxygenSaturationPct,
        weightKg: num(v.weightKg),
        heightCm: num(v.heightCm),
        notTakenReason: v.notTakenReason,
        measuredAt: iso(v.measuredAt),
      }
    : null;
  return {
    consultationId: c.consultationId,
    appointmentId: c.appointmentId,
    patientUserId: c.patientId,
    doctorId: c.doctorId,
    chiefComplaints: c.chiefComplaints ?? [],
    vitals,
    examFindings: c.examFindings ?? [],
    examNotDoneReason: c.examNotDoneReason,
    history: {
      allergyStatus: c.allergyStatus ?? null,
      items: history.map((h) => presentHistoryItem(h, c.consultationId)),
    },
    probableDiagnoses: diagnoses.filter((d) => d.stage === 'probable').map((d) => d.text),
    investigations: investigations.map((i) => ({
      investigationId: i.investigationId,
      type: i.type,
      name: i.name,
      requestedOn: i.requestedOn,
      result: i.result,
      resultOn: i.resultOn,
      fileId: i.fileId,
      labOrderId: i.labOrderId,
    })),
    finalDiagnoses: diagnoses.filter((d) => d.stage === 'final').map((d) => d.text),
    plan: {
      treatment: c.planTreatment,
      advice: c.planAdvice,
      followUpDate: c.followUpDate,
      links: links.map((l) => ({ kind: l.kind, refId: l.refId })),
    },
  };
};

/** Signed consultations are shown from the signed snapshot, so the original stays exactly visible. */
const formOf = async (c: Consultation): Promise<ConsultationForm> => {
  const snap = c.signedSnapshot as unknown as SignedSnapshot | { legacyNotes: true } | null;
  if (c.status === 'signed' && snap && 'form' in snap) return snap.form;
  return liveForm(c);
};

const header = async (c: Consultation) => {
  const [row] = await db
    .select({
      scheduledDate: appointments.scheduledDate,
      scheduledTime: appointments.scheduledTime,
      appointmentType: appointments.appointmentType,
      appointmentStatus: appointments.appointmentStatus,
      doctorUserId: doctors.userId,
      specialty: doctors.specialty,
      first: userProfiles.firstName,
      last: userProfiles.lastName,
    })
    .from(appointments)
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
    .where(eq(appointments.appointmentId, c.appointmentId))
    .limit(1);
  return {
    appointment: row
      ? { appointmentId: c.appointmentId, date: row.scheduledDate, time: row.scheduledTime, type: row.appointmentType, status: row.appointmentStatus }
      : null,
    doctor: { doctorId: c.doctorId, userId: row?.doctorUserId ?? null, name: fullName(row?.first, row?.last), specialty: row?.specialty ?? null },
  };
};

/** Live details of prescriptions, referrals and lab orders linked from the plan or investigations. */
const linkedOrders = async (form: ConsultationForm) => {
  const ids = (kind: ConsultationLinkKind) => form.plan.links.filter((l) => l.kind === kind).map((l) => l.refId);
  const labOrderIds = [...new Set([...ids('lab_order'), ...form.investigations.map((i) => i.labOrderId).filter((x): x is string => Boolean(x))])];
  const [rx, refs, orders, results] = await Promise.all([
    ids('prescription').length
      ? db.select().from(prescriptions).where(inArray(prescriptions.prescriptionId, ids('prescription')))
      : Promise.resolve([]),
    ids('referral').length ? db.select().from(referrals).where(inArray(referrals.referralId, ids('referral'))) : Promise.resolve([]),
    labOrderIds.length ? db.select().from(labOrders).where(inArray(labOrders.orderId, labOrderIds)) : Promise.resolve([]),
    labOrderIds.length
      ? db
          .select({
            orderId: labOrderItems.orderId,
            testName: labOrderItems.testName,
            value: labResults.value,
            unit: labResults.unit,
            referenceRange: labResults.referenceRange,
            flag: labResults.flag,
            releasedAt: labResults.releasedAt,
            attachmentFileId: labResults.attachmentFileId,
          })
          .from(labOrderItems)
          .innerJoin(labResults, eq(labResults.itemId, labOrderItems.itemId))
          .where(and(inArray(labOrderItems.orderId, labOrderIds), eq(labResults.status, 'released')))
      : Promise.resolve([]),
  ]);
  return {
    prescriptions: rx.map((p) => ({
      prescriptionId: p.prescriptionId,
      status: p.status,
      items: p.items.map((i) => ({ name: i.name, strength: i.strength, form: i.form, dose: i.dose, frequency: i.frequency, durationDays: i.durationDays })),
      signedAt: iso(p.signedAt),
    })),
    referrals: refs.map((r) => ({ referralId: r.referralId, status: r.status, toSpecialty: r.toSpecialty, toFacilityId: r.toFacilityId, toUserId: r.toUserId, urgency: r.urgency })),
    labOrders: orders.map((o) => ({
      orderId: o.orderId,
      status: o.status,
      facilityId: o.facilityId,
      createdAt: iso(o.createdAt),
      releasedResults: results
        .filter((r) => r.orderId === o.orderId)
        .map((r) => ({ testName: r.testName, value: r.value, unit: r.unit, referenceRange: r.referenceRange, flag: r.flag, releasedAt: iso(r.releasedAt), fileId: r.attachmentFileId })),
    })),
  };
};

const additionsOf = async (consultationId: string) => {
  const rows = await db
    .select()
    .from(consultationAdditions)
    .where(eq(consultationAdditions.consultationId, consultationId))
    .orderBy(asc(consultationAdditions.createdAt));
  return rows.map((a) => ({
    additionId: a.additionId,
    text: a.text,
    fileId: a.fileId,
    authorUserId: a.authorUserId,
    authorName: a.authorName,
    authorLicenceNumber: a.authorLicenceNumber,
    addedAt: iso(a.createdAt),
  }));
};

/** Earlier records in the patient tables not yet brought into the doctor's history (EMR-5). */
const earlierRecords = async (patientUserId: string) => {
  const [p] = await db.select({ id: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  if (!p) return [];
  const imported = new Set(
    (
      await db
        .select({ f: historyItems.importedFrom })
        .from(historyItems)
        .where(and(eq(historyItems.patientUserId, patientUserId), sql`${historyItems.importedFrom} IS NOT NULL`))
    ).map((r) => r.f),
  );
  const [allergies, history, medications] = await Promise.all([
    db.select().from(patientAllergies).where(eq(patientAllergies.patientId, p.id)),
    db.select().from(patientMedicalHistory).where(eq(patientMedicalHistory.patientId, p.id)),
    db.select().from(patientMedications).where(eq(patientMedications.patientId, p.id)),
  ]);
  const out: { source: string; recordId: string; type: HistoryType; detail: string; recordedBy: string; verified: boolean; recordedAt: string | null }[] = [];
  for (const a of allergies) {
    out.push({
      source: 'patient_allergies',
      recordId: a.allergyId,
      type: 'allergy',
      detail: [a.allergenName, a.reactionSeverity ? `(${a.reactionSeverity})` : null, a.symptoms ? `- ${a.symptoms}` : null].filter(Boolean).join(' '),
      recordedBy: a.source,
      verified: a.verificationStatus === 'verified',
      recordedAt: iso(a.createdAt),
    });
  }
  for (const h of history) {
    const type: HistoryType =
      h.conditionType === 'allergy' ? 'allergy' : h.conditionType === 'past_surgery' ? 'surgical' : h.conditionType === 'medication' ? 'medication' : h.conditionType === 'family_history' ? 'other' : 'medical';
    out.push({
      source: 'patient_medical_history',
      recordId: h.historyId,
      type,
      detail: [h.conditionType === 'family_history' ? 'Family history:' : null, h.conditionName, h.notes ? `- ${h.notes}` : null].filter(Boolean).join(' '),
      recordedBy: h.source,
      verified: h.verificationStatus === 'verified',
      recordedAt: iso(h.createdAt),
    });
  }
  for (const m of medications) {
    if (!m.isActive) continue;
    out.push({
      source: 'patient_medications',
      recordId: m.medicationId,
      type: 'medication',
      detail: [m.medicationName, m.dosage, m.frequency].filter(Boolean).join(' '),
      recordedBy: m.source,
      verified: m.verificationStatus === 'verified',
      recordedAt: iso(m.createdAt),
    });
  }
  return out.filter((r) => !imported.has(`${r.source}:${r.recordId}`)).map((r) => ({ ...r, detail: r.detail.slice(0, 1000) }));
};

/** The allergy answer from the last signed consultation, offered to confirm (EMR-5). */
const previousAllergyStatus = async (patientUserId: string, exceptConsultationId: string) => {
  const [row] = await db
    .select({ status: consultations.allergyStatus, signedAt: consultations.signedAt, consultationId: consultations.consultationId })
    .from(consultations)
    .where(and(eq(consultations.patientId, patientUserId), eq(consultations.status, 'signed'), ne(consultations.consultationId, exceptConsultationId), sql`${consultations.allergyStatus} IS NOT NULL`))
    .orderBy(desc(consultations.signedAt))
    .limit(1);
  return row ? { allergyStatus: row.status, recordedAt: iso(row.signedAt), consultationId: row.consultationId } : null;
};

const previousConsultations = async (patientUserId: string, exceptConsultationId: string, decision: Decision) => {
  const all = await db
    .select({ c: consultations, date: appointments.scheduledDate, first: userProfiles.firstName, last: userProfiles.lastName })
    .from(consultations)
    .leftJoin(appointments, eq(appointments.appointmentId, consultations.appointmentId))
    .leftJoin(doctors, eq(doctors.doctorId, consultations.doctorId))
    .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
    .where(and(eq(consultations.patientId, patientUserId), ne(consultations.consultationId, exceptConsultationId), eq(consultations.status, 'signed')))
    .orderBy(desc(consultations.signedAt))
    .limit(20);
  // PF13: facility-only staff see the consultations of their facilities only.
  const rows = all.filter((r) => recordInScope(decision, r.c.facilityId));
  return Promise.all(
    rows.map(async (r) => {
      const form = await formOf(r.c);
      return {
        consultationId: r.c.consultationId,
        date: r.date,
        doctorName: fullName(r.first, r.last),
        signedAt: iso(r.c.signedAt),
        chiefComplaints: form.chiefComplaints.map((x) => x.complaint),
        finalDiagnoses: form.finalDiagnoses,
        plan: { treatment: form.plan.treatment, advice: form.plan.advice, followUpDate: form.plan.followUpDate },
        legacyNotes: r.c.signedSnapshot && (r.c.signedSnapshot as { legacyNotes?: boolean }).legacyNotes ? r.c.finalNotes : null,
      };
    }),
  );
};

// ------------------------------------------------------------------------------------- reading

export interface ViewOptions {
  includeSexualHistory?: boolean;
}

/** Full consultation for the form or the patient file. Drafts are shown to their author only. */
export const getConsultation = async (actor: Actor, consultationId: string, options: ViewOptions = {}) => {
  const c = await consultationRow(consultationId);
  const decision = await assertFileView(actor, c.patientId);
  await assertRecordInScope(actor, decision, c.facilityId, { consultationId });
  const patientSide = isPatientSide(decision);
  const ownDoctorId = actor.userType === 'doctor' ? (await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1))[0]?.id ?? null : null;
  const isAuthor = ownDoctorId !== null && ownDoctorId === c.doctorId;
  if (c.status !== 'signed' && !isAuthor) {
    if (patientSide) throw new AuthorizationError('This consultation is not finished yet. You can read it once your doctor signs it');
    if (actor.userType === 'doctor') throw new AuthorizationError('This consultation is a draft of another doctor');
  }
  const canWrite = isAuthor && c.status !== 'signed' && (await mayWriteFile(actor, c.patientId));
  const form = await formOf(c);
  const shown = withoutSexualHistory(form, Boolean(options.includeSexualHistory));
  const [head, orders, additions, previous, earlier, prevAllergy] = await Promise.all([
    header(c),
    linkedOrders(form).then((o) => (patientSide ? { ...o, prescriptions: o.prescriptions.filter((p) => p.status !== 'draft') } : o)),
    additionsOf(c.consultationId),
    previousConsultations(c.patientId, c.consultationId, decision),
    canWrite ? earlierRecords(c.patientId) : Promise.resolve([]),
    canWrite ? previousAllergyStatus(c.patientId, c.consultationId) : Promise.resolve(null),
  ]);
  const licence = c.status === 'signed' ? c.signedLicenceNumber : isAuthor ? await signerLicence(actor) : null;
  const legacy = Boolean(c.signedSnapshot && (c.signedSnapshot as { legacyNotes?: boolean }).legacyNotes);
  return {
    consultationId: c.consultationId,
    patientUserId: c.patientId,
    appointment: head.appointment,
    doctor: head.doctor,
    status: c.status,
    currentStep: c.currentStep,
    version: c.draftVersion,
    draftSavedAt: iso(c.draftSavedAt),
    awaitingResultsSince: iso(c.awaitingResultsSince),
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    steps: stepProgress(form, c.status === 'signed'),
    signingProblems: c.status === 'signed' ? [] : signingProblems(form, { licenceNumber: licence }),
    pendingInvestigations: pendingInvestigations(form),
    form: shown,
    orders,
    signature:
      c.status === 'signed'
        ? {
            signedAt: iso(c.signedAt),
            signedBy: c.signedBy,
            name: c.signedName,
            licenceNumber: c.signedLicenceNumber,
            contentHash: c.contentHash,
            integrity: snapshotIntegrity(c.signedSnapshot, c.contentHash, c.signature),
          }
        : null,
    additions,
    // Notes written with the earlier notes-only screen (before the consultation form).
    legacyNotes: legacy || c.finalNotes || c.interimNotes ? { finalNotes: c.finalNotes || null, interimNotes: patientSide ? null : c.interimNotes } : null,
    previousConsultations: previous,
    carriedForward: canWrite ? { previousAllergyStatus: prevAllergy, earlierRecords: earlier } : null,
    access: { canWrite, canAddAddition: c.status === 'signed' && !patientSide && actor.userType === 'doctor' && (await mayWriteFile(actor, c.patientId)) },
  };
};

// ------------------------------------------------------------------------------------- starting

/** EMR-3: start the consultation of a visit (or open the one already started). */
export const startConsultation = async (actor: Actor, appointmentId: string) => {
  if (actor.userType !== 'doctor') throw new AuthorizationError('Only the treating doctor can start a consultation');
  const [appt] = await db.select().from(appointments).where(eq(appointments.appointmentId, appointmentId)).limit(1);
  if (!appt) throw new NotFoundError('Appointment');
  await assertFileWrite(actor, appt.patientId);
  const [own] = await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1);
  if (!own || own.id !== appt.doctorId) throw new AuthorizationError('You can only start consultations for your own appointments');
  const [existing] = await db.select({ id: consultations.consultationId }).from(consultations).where(eq(consultations.appointmentId, appointmentId)).limit(1);
  if (existing) return { created: false, consultationId: existing.id };
  if (!(OPENABLE_APPOINTMENT_STATUSES as readonly string[]).includes(appt.appointmentStatus)) {
    throw new ValidationError(`A consultation cannot be started for a ${appt.appointmentStatus.replace('_', ' ')} appointment`);
  }
  const inserted = await db
    .insert(consultations)
    // PF13: the consultation belongs to the visit's clinic (the booking's facility, else the doctor's).
    .values({ appointmentId, patientId: appt.patientId, doctorId: appt.doctorId, facilityId: appt.facilityId ?? (await clinicianFacility(actor.userId)), finalNotes: '', status: 'draft', startedBy: actor.userId, draftSavedAt: new Date() })
    .onConflictDoNothing({ target: consultations.appointmentId })
    .returning({ id: consultations.consultationId });
  if (inserted[0]) return { created: true, consultationId: inserted[0].id };
  const [again] = await db.select({ id: consultations.consultationId }).from(consultations).where(eq(consultations.appointmentId, appointmentId)).limit(1);
  return { created: false, consultationId: again.id };
};

// ------------------------------------------------------------------------------------- draft

export interface DraftPatch {
  version?: number;
  currentStep?: number;
  chiefComplaints?: { complaint: string; duration?: string | null }[];
  vitals?: Partial<Omit<FormVitals, 'measuredAt'>> | null;
  examFindings?: { system: string; finding: string }[];
  examNotDoneReason?: string | null;
  allergyStatus?: 'none_known' | 'recorded' | null;
  probableDiagnoses?: string[];
  finalDiagnoses?: string[];
  plan?: { treatment?: string | null; advice?: string | null; followUpDate?: string | null };
}

const openForWriting = async (actor: Actor, consultationId: string) => {
  const c = await consultationRow(consultationId);
  await assertConsultationAuthor(actor, { doctorId: c.doctorId, patientId: c.patientId });
  if (c.status === 'signed') throw new ConflictError(LOCKED_MESSAGE);
  return c;
};

const vitalsValues = (v: Partial<Omit<FormVitals, 'measuredAt'>>) => ({
  temperatureC: v.temperatureC === undefined ? undefined : v.temperatureC === null ? null : String(v.temperatureC),
  systolicMmhg: v.systolicMmhg,
  diastolicMmhg: v.diastolicMmhg,
  pulsePerMin: v.pulsePerMin,
  respiratoryRatePerMin: v.respiratoryRatePerMin,
  oxygenSaturationPct: v.oxygenSaturationPct,
  weightKg: v.weightKg === undefined ? undefined : v.weightKg === null ? null : String(v.weightKg),
  heightCm: v.heightCm === undefined ? undefined : v.heightCm === null ? null : String(v.heightCm),
  notTakenReason: v.notTakenReason,
});

const upsertVitals = async (tx: Pick<typeof db, 'insert'>, c: Consultation, vitals: Partial<Omit<FormVitals, 'measuredAt'>>, actorUserId: string) => {
  const values = Object.fromEntries(Object.entries(vitalsValues(vitals)).filter(([, v]) => v !== undefined));
  await tx
    .insert(consultationVitalSigns)
    .values({ consultationId: c.consultationId, patientUserId: c.patientId, recordedBy: actorUserId, ...values })
    .onConflictDoUpdate({ target: consultationVitalSigns.consultationId, set: { ...values, recordedBy: actorUserId, measuredAt: new Date(), updatedAt: new Date() } });
};

/** EMR-6: autosave. Each call saves the sections it carries; `version` guards against two tabs. */
export const saveDraft = async (actor: Actor, consultationId: string, patch: DraftPatch) => {
  const c = await openForWriting(actor, consultationId);
  if (patch.version !== undefined && patch.version !== c.draftVersion) {
    throw new ConflictError(`This consultation was saved elsewhere (version ${c.draftVersion}). Reload it to continue`);
  }
  const now = new Date();
  try {
    const saved = await db.transaction(async (tx) => {
      const set: Partial<typeof consultations.$inferInsert> = { draftSavedAt: now, updatedAt: now };
      if (patch.currentStep !== undefined) set.currentStep = patch.currentStep;
      if (patch.chiefComplaints !== undefined) set.chiefComplaints = patch.chiefComplaints.map((x) => ({ complaint: x.complaint.trim(), duration: x.duration?.trim() || null }));
      if (patch.examFindings !== undefined) set.examFindings = patch.examFindings.map((x) => ({ system: x.system, finding: x.finding.trim() }));
      if (patch.examNotDoneReason !== undefined) set.examNotDoneReason = patch.examNotDoneReason?.trim() || null;
      if (patch.allergyStatus !== undefined) set.allergyStatus = patch.allergyStatus;
      if (patch.plan?.treatment !== undefined) set.planTreatment = patch.plan.treatment?.trim() || null;
      if (patch.plan?.advice !== undefined) set.planAdvice = patch.plan.advice?.trim() || null;
      if (patch.plan?.followUpDate !== undefined) set.followUpDate = patch.plan.followUpDate;
      const [row] = await tx
        .update(consultations)
        .set({ ...set, draftVersion: sql`${consultations.draftVersion} + 1` })
        .where(and(eq(consultations.consultationId, consultationId), ne(consultations.status, 'signed'), eq(consultations.draftVersion, c.draftVersion)))
        .returning({ version: consultations.draftVersion, status: consultations.status, savedAt: consultations.draftSavedAt });
      if (!row) throw new ConflictError('This consultation was saved or signed elsewhere. Reload it to continue');
      if (patch.vitals) await upsertVitals(tx, c, patch.vitals, actor.userId);
      for (const [stage, list] of [['probable', patch.probableDiagnoses], ['final', patch.finalDiagnoses]] as const) {
        if (list === undefined) continue;
        await tx.delete(consultationDiagnoses).where(and(eq(consultationDiagnoses.consultationId, consultationId), eq(consultationDiagnoses.stage, stage)));
        const texts = list.map((t) => t.trim()).filter(Boolean);
        if (texts.length) await tx.insert(consultationDiagnoses).values(texts.map((text, position) => ({ consultationId, stage, text, position })));
      }
      return row;
    });
    return { consultationId, version: saved.version, status: saved.status, savedAt: iso(saved.savedAt) };
  } catch (error) {
    return lockedToConflict(error);
  }
};

/** Step 2 by a nurse (or the doctor) without the rest of the form. */
export const saveVitals = async (actor: Actor, consultationId: string, vitals: Partial<Omit<FormVitals, 'measuredAt'>>) => {
  const c = await consultationRow(consultationId);
  await assertVitalsWrite(actor, c.patientId);
  if (c.status === 'signed') throw new ConflictError(LOCKED_MESSAGE);
  try {
    await upsertVitals(db, c, vitals, actor.userId);
  } catch (error) {
    lockedToConflict(error);
  }
  const form = await liveForm(c);
  return { consultationId, vitals: form.vitals };
};

/** EMR-6: waiting for results keeps the consultation open; it is shown as "awaiting results". */
export const setAwaitingResults = async (actor: Actor, consultationId: string, awaiting: boolean) => {
  const c = await openForWriting(actor, consultationId);
  const [row] = await db
    .update(consultations)
    .set({ status: awaiting ? 'awaiting_results' : 'draft', awaitingResultsSince: awaiting ? (c.awaitingResultsSince ?? new Date()) : null, updatedAt: new Date() })
    .where(and(eq(consultations.consultationId, consultationId), ne(consultations.status, 'signed')))
    .returning({ status: consultations.status, since: consultations.awaitingResultsSince });
  if (!row) throw new ConflictError(LOCKED_MESSAGE);
  return { consultationId, status: row.status, awaitingResultsSince: iso(row.since) };
};

// ------------------------------------------------------------------------------------- history (step 4)

const historyEvent = (
  tx: Pick<typeof db, 'insert'>,
  item: { itemId: string; detail: string; status: HistoryStatus },
  action: HistoryAction,
  consultationId: string,
  actorUserId: string,
  before: string | null,
) => tx.insert(historyItemEvents).values({ itemId: item.itemId, consultationId, action, detailBefore: before, detailAfter: item.detail, statusAfter: item.status, actorUserId });

const markAllergiesRecorded = (tx: Pick<typeof db, 'update'>, c: Consultation) =>
  tx.update(consultations).set({ allergyStatus: 'recorded', updatedAt: new Date() }).where(and(eq(consultations.consultationId, c.consultationId), ne(consultations.status, 'signed')));

export const addHistoryItem = async (actor: Actor, consultationId: string, input: { type: HistoryType; detail: string }) => {
  const c = await openForWriting(actor, consultationId);
  const now = new Date();
  return db.transaction(async (tx) => {
    const [item] = await tx
      .insert(historyItems)
      .values({
        patientUserId: c.patientId,
        type: input.type,
        detail: input.detail.trim(),
        sourceConsultationId: consultationId,
        recordedBy: actor.userId,
        lastConfirmedAt: now,
        lastConfirmedBy: actor.userId,
        lastConfirmedConsultationId: consultationId,
      })
      .returning();
    await historyEvent(tx, item, 'added', consultationId, actor.userId, null);
    if (input.type === 'allergy') await markAllergiesRecorded(tx, c);
    return presentHistoryItem(item, consultationId);
  });
};

/** Confirm, update, resolve or correct an item carried from earlier visits (EMR-5). */
export const changeHistoryItem = async (
  actor: Actor,
  consultationId: string,
  itemId: string,
  input: { action: 'confirm' | 'update' | 'resolve' | 'entered_in_error' | 'reactivate'; detail?: string },
) => {
  const c = await openForWriting(actor, consultationId);
  const [item] = await db.select().from(historyItems).where(and(eq(historyItems.itemId, itemId), eq(historyItems.patientUserId, c.patientId))).limit(1);
  if (!item) throw new NotFoundError('History item');
  if (input.action === 'update' && !input.detail?.trim()) throw new ValidationError('Write the updated detail');
  const now = new Date();
  const status: HistoryStatus =
    input.action === 'resolve' ? 'resolved' : input.action === 'entered_in_error' ? 'entered_in_error' : input.action === 'reactivate' ? 'active' : item.status;
  const detail = input.action === 'update' ? input.detail!.trim() : item.detail;
  const action: HistoryAction =
    input.action === 'confirm' ? 'confirmed' : input.action === 'update' ? 'updated' : input.action === 'resolve' ? 'resolved' : input.action === 'reactivate' ? 'reactivated' : 'entered_in_error';
  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(historyItems)
      .set({ detail, status, lastConfirmedAt: now, lastConfirmedBy: actor.userId, lastConfirmedConsultationId: consultationId, updatedAt: now })
      .where(eq(historyItems.itemId, itemId))
      .returning();
    await historyEvent(tx, updated, action, consultationId, actor.userId, item.detail);
    if (updated.type === 'allergy' && updated.status === 'active') await markAllergiesRecorded(tx, c);
    return presentHistoryItem(updated, consultationId);
  });
};

/** "Nothing has changed": confirm every active item at once (sexual history only when asked). */
export const confirmAllHistory = async (actor: Actor, consultationId: string, input: { includeSexualHistory?: boolean }) => {
  const c = await openForWriting(actor, consultationId);
  const items = (await patientHistory(c.patientId)).filter((i) => i.status === 'active' && (input.includeSexualHistory || i.type !== 'sexual'));
  const now = new Date();
  await db.transaction(async (tx) => {
    for (const item of items) {
      const [u] = await tx
        .update(historyItems)
        .set({ lastConfirmedAt: now, lastConfirmedBy: actor.userId, lastConfirmedConsultationId: consultationId, updatedAt: now })
        .where(eq(historyItems.itemId, item.itemId))
        .returning();
      await historyEvent(tx, u, 'confirmed', consultationId, actor.userId, item.detail);
    }
    if (items.some((i) => i.type === 'allergy')) await markAllergiesRecorded(tx, c);
  });
  return { consultationId, confirmed: items.length };
};

/** Bring an earlier record (patient tables) into the doctor's history, optionally reworded. */
export const importEarlierRecord = async (
  actor: Actor,
  consultationId: string,
  input: { source: 'patient_allergies' | 'patient_medical_history' | 'patient_medications'; recordId: string; detail?: string },
) => {
  const c = await openForWriting(actor, consultationId);
  const record = (await earlierRecords(c.patientId)).find((r) => r.source === input.source && r.recordId === input.recordId);
  if (!record) throw new NotFoundError('Earlier record (or it was already brought in)');
  const now = new Date();
  return db.transaction(async (tx) => {
    const [item] = await tx
      .insert(historyItems)
      .values({
        patientUserId: c.patientId,
        type: record.type,
        detail: (input.detail?.trim() || record.detail).slice(0, 1000),
        sourceConsultationId: consultationId,
        recordedBy: actor.userId,
        lastConfirmedAt: now,
        lastConfirmedBy: actor.userId,
        lastConfirmedConsultationId: consultationId,
        importedFrom: `${record.source}:${record.recordId}`,
      })
      .returning();
    await historyEvent(tx, item, 'added', consultationId, actor.userId, null);
    if (item.type === 'allergy') await markAllergiesRecorded(tx, c);
    return presentHistoryItem(item, consultationId);
  });
};

// ------------------------------------------------------------------------------------- investigations (steps 6, 7)

const assertOwnLabOrder = async (actor: Actor, patientUserId: string, orderId: string) => {
  const [o] = await db.select().from(labOrders).where(eq(labOrders.orderId, orderId)).limit(1);
  if (!o || o.patientUserId !== patientUserId) throw new ValidationError('That lab order is not for this patient');
  if (o.orderedBy !== actor.userId) throw new ValidationError('You can only link lab orders you wrote');
};

export const addInvestigation = async (
  actor: Actor,
  consultationId: string,
  input: { type: InvestigationType; name: string; requestedOn?: string; result?: string | null; resultOn?: string | null; labOrderId?: string },
) => {
  const c = await openForWriting(actor, consultationId);
  if (input.labOrderId) await assertOwnLabOrder(actor, c.patientId, input.labOrderId);
  try {
    const [row] = await db
      .insert(consultationInvestigations)
      .values({
        consultationId,
        patientUserId: c.patientId,
        type: input.type,
        name: input.name.trim(),
        requestedOn: input.requestedOn ?? new Date().toISOString().slice(0, 10),
        result: input.result?.trim() || null,
        resultOn: input.resultOn ?? null,
        labOrderId: input.labOrderId ?? null,
        createdBy: actor.userId,
        resultRecordedBy: input.result?.trim() ? actor.userId : null,
      })
      .returning();
    return row;
  } catch (error) {
    return lockedToConflict(error);
  }
};

export const updateInvestigation = async (
  actor: Actor,
  consultationId: string,
  investigationId: string,
  input: { name?: string; requestedOn?: string; result?: string | null; resultOn?: string | null },
) => {
  await openForWriting(actor, consultationId);
  const set: Partial<typeof consultationInvestigations.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = input.name.trim();
  if (input.requestedOn !== undefined) set.requestedOn = input.requestedOn;
  if (input.result !== undefined) {
    set.result = input.result?.trim() || null;
    set.resultRecordedBy = actor.userId;
  }
  if (input.resultOn !== undefined) set.resultOn = input.resultOn;
  try {
    const [row] = await db
      .update(consultationInvestigations)
      .set(set)
      .where(and(eq(consultationInvestigations.investigationId, investigationId), eq(consultationInvestigations.consultationId, consultationId)))
      .returning();
    if (!row) throw new NotFoundError('Investigation');
    return row;
  } catch (error) {
    return lockedToConflict(error);
  }
};

export const removeInvestigation = async (actor: Actor, consultationId: string, investigationId: string) => {
  await openForWriting(actor, consultationId);
  try {
    const [row] = await db
      .delete(consultationInvestigations)
      .where(and(eq(consultationInvestigations.investigationId, investigationId), eq(consultationInvestigations.consultationId, consultationId)))
      .returning();
    if (!row) throw new NotFoundError('Investigation');
    if (row.fileId) await removeFile(row.fileId, actor.userId);
    return { investigationId, removed: true };
  } catch (error) {
    return lockedToConflict(error);
  }
};

export const attachInvestigationFile = async (actor: Actor, consultationId: string, investigationId: string, file: UploadedFile | undefined) => {
  const c = await openForWriting(actor, consultationId);
  const [inv] = await db
    .select()
    .from(consultationInvestigations)
    .where(and(eq(consultationInvestigations.investigationId, investigationId), eq(consultationInvestigations.consultationId, consultationId)))
    .limit(1);
  if (!inv) throw new NotFoundError('Investigation');
  const stored = await storeFile({ purpose: 'consultation_attachment', ownerUserId: actor.userId, subjectUserId: c.patientId, file });
  try {
    await db
      .update(consultationInvestigations)
      .set({ fileId: stored.fileId, updatedAt: new Date() })
      .where(eq(consultationInvestigations.investigationId, investigationId));
  } catch (error) {
    await removeFile(stored.fileId, actor.userId);
    return lockedToConflict(error);
  }
  if (inv.fileId) await removeFile(inv.fileId, actor.userId);
  return { investigationId, file: presentFile(stored) };
};

// ------------------------------------------------------------------------------------- plan orders (step 9)

const link = async (actor: Actor, consultationId: string, kind: ConsultationLinkKind, refId: string) => {
  try {
    await db.insert(consultationLinks).values({ consultationId, kind, refId, createdBy: actor.userId }).onConflictDoNothing();
  } catch (error) {
    lockedToConflict(error);
  }
};

export const addPrescription = async (actor: Actor, consultationId: string, input: { items: PrescriptionItemInput[]; notes?: string }) => {
  const c = await openForWriting(actor, consultationId);
  const created = await createPrescription(actor, { patientUserId: c.patientId, items: input.items, notes: input.notes, facilityId: c.facilityId });
  await link(actor, consultationId, 'prescription', created.prescriptionId);
  return created;
};

export const addReferral = async (actor: Actor, consultationId: string, input: Omit<ReferralInput, 'patientUserId' | 'caseId'>) => {
  const c = await openForWriting(actor, consultationId);
  const created = await createReferral(actor, { ...input, patientUserId: c.patientId });
  await link(actor, consultationId, 'referral', (created as { referralId: string }).referralId);
  return created;
};

/** Link a prescription, referral or lab order the doctor already wrote for this patient. */
export const linkOrder = async (actor: Actor, consultationId: string, input: { kind: ConsultationLinkKind; refId: string }) => {
  const c = await openForWriting(actor, consultationId);
  if (input.kind === 'prescription') {
    const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, input.refId)).limit(1);
    if (!p || p.patientUserId !== c.patientId || p.prescriberUserId !== actor.userId) throw new ValidationError('That prescription is not yours for this patient');
  } else if (input.kind === 'referral') {
    const [r] = await db.select().from(referrals).where(eq(referrals.referralId, input.refId)).limit(1);
    if (!r || r.patientUserId !== c.patientId || r.fromUserId !== actor.userId) throw new ValidationError('That referral is not yours for this patient');
  } else {
    await assertOwnLabOrder(actor, c.patientId, input.refId);
  }
  const [taken] = await db
    .select({ id: consultationLinks.consultationId })
    .from(consultationLinks)
    .where(and(eq(consultationLinks.kind, input.kind), eq(consultationLinks.refId, input.refId)))
    .limit(1);
  if (taken && taken.id !== consultationId) throw new ConflictError('That order already belongs to another consultation');
  await link(actor, consultationId, input.kind, input.refId);
  return { consultationId, ...input };
};

export const unlinkOrder = async (actor: Actor, consultationId: string, input: { kind: ConsultationLinkKind; refId: string }) => {
  await openForWriting(actor, consultationId);
  try {
    const rows = await db
      .delete(consultationLinks)
      .where(and(eq(consultationLinks.consultationId, consultationId), eq(consultationLinks.kind, input.kind), eq(consultationLinks.refId, input.refId)))
      .returning();
    if (!rows.length) throw new NotFoundError('Link');
  } catch (error) {
    lockedToConflict(error);
  }
  return { consultationId, ...input, removed: true };
};

// ------------------------------------------------------------------------------------- signing (step 10)

const signerName = async (userId: string) => {
  const [p] = await db.select({ first: userProfiles.firstName, last: userProfiles.lastName }).from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1);
  return fullName(p?.first, p?.last) ?? 'Doctor';
};

/** EMR-7: the doctor signs with their password; the record is sealed and locked. */
export const signConsultation = async (actor: Actor, consultationId: string, input: { password: string; version?: number }) => {
  const c = await openForWriting(actor, consultationId);
  if (input.version !== undefined && input.version !== c.draftVersion) {
    throw new ConflictError(`This consultation was saved elsewhere (version ${c.draftVersion}). Review it again before signing`);
  }
  const [u] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.userId, actor.userId)).limit(1);
  if (!u || !(await bcrypt.compare(input.password, u.hash))) throw new AuthenticationError('Password is not correct');
  const form = await liveForm(c);
  const licenceNumber = await signerLicence(actor);
  const problems = signingProblems(form, { licenceNumber });
  if (problems.length) {
    throw new ValidationError(
      'The consultation is not ready to sign',
      problems.map((p) => ({ field: p.field, message: `Step ${p.step}: ${p.message}` })),
    );
  }
  const signedAt = new Date();
  const name = await signerName(actor.userId);
  const snapshot: SignedSnapshot = { form, signedAt: signedAt.toISOString(), signedBy: actor.userId, signedName: name, signedLicenceNumber: licenceNumber! };
  const seal = sealSnapshot(snapshot);
  try {
    const [row] = await db
      .update(consultations)
      .set({
        status: 'signed',
        currentStep: 10,
        signedAt,
        signedBy: actor.userId,
        signedName: name,
        signedLicenceNumber: licenceNumber,
        signedSnapshot: snapshot as unknown as Record<string, unknown>,
        contentHash: seal.contentHash,
        signature: seal.signature,
        awaitingResultsSince: null,
        updatedAt: signedAt,
      })
      .where(and(eq(consultations.consultationId, consultationId), ne(consultations.status, 'signed'), eq(consultations.draftVersion, c.draftVersion)))
      .returning({ id: consultations.consultationId });
    if (!row) throw new ConflictError('This consultation changed while you were signing. Review it again');
  } catch (error) {
    lockedToConflict(error);
  }
  return getConsultation(actor, consultationId);
};

// ------------------------------------------------------------------------------------- additions (EMR-7)

export const addAddition = async (actor: Actor, consultationId: string, input: { text: string }, file?: UploadedFile) => {
  const c = await consultationRow(consultationId);
  if (actor.userType !== 'doctor') throw new AuthorizationError('Only a treating doctor can add to a consultation');
  await assertFileWrite(actor, c.patientId);
  if (c.status !== 'signed') throw new ConflictError('This consultation is not signed yet: change the draft itself');
  const stored = file ? await storeFile({ purpose: 'consultation_attachment', ownerUserId: actor.userId, subjectUserId: c.patientId, file }) : null;
  const [row] = await db
    .insert(consultationAdditions)
    .values({
      consultationId,
      text: input.text.trim(),
      fileId: stored?.fileId ?? null,
      authorUserId: actor.userId,
      authorName: await signerName(actor.userId),
      authorLicenceNumber: await signerLicence(actor),
    })
    .returning();
  return {
    additionId: row.additionId,
    text: row.text,
    fileId: row.fileId,
    file: presentFile(stored),
    authorName: row.authorName,
    authorLicenceNumber: row.authorLicenceNumber,
    addedAt: iso(row.createdAt),
  };
};

// ------------------------------------------------------------------------------------- files

/** A file of an investigation or addition of this consultation, for someone who may read it. */
export const openConsultationFile = async (actor: Actor, consultationId: string, fileId: string) => {
  const c = await consultationRow(consultationId);
  const decision = await assertFileView(actor, c.patientId);
  await assertRecordInScope(actor, decision, c.facilityId, { consultationId, fileId });
  const [own] = actor.userType === 'doctor' ? await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1) : [];
  if (c.status !== 'signed' && own?.id !== c.doctorId) {
    throw new AuthorizationError(isPatientSide(decision) ? 'This consultation is not finished yet' : 'This consultation is a draft of another doctor');
  }
  const form = await formOf(c);
  const inForm = form.investigations.some((i) => i.fileId === fileId);
  const [inAdditions] = await db
    .select({ id: consultationAdditions.additionId })
    .from(consultationAdditions)
    .where(and(eq(consultationAdditions.consultationId, consultationId), eq(consultationAdditions.fileId, fileId)))
    .limit(1);
  if (!inForm && !inAdditions) throw new NotFoundError('File');
  const { file, data } = await readFile(fileId);
  return { file, data, subject: c.patientId };
};

// ------------------------------------------------------------------------------------- patient file (EMR-2)

const ageFrom = (dob: string | null) => {
  if (!dob) return null;
  const d = new Date(dob);
  const now = new Date();
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  if (now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate())) age -= 1;
  return age;
};

const identification = async (patientUserId: string, relations: string[]) => {
  const [row] = await db
    .select({
      userId: users.userId,
      email: users.email,
      phone: users.phoneNumber,
      first: userProfiles.firstName,
      last: userProfiles.lastName,
      dob: userProfiles.dateOfBirth,
      sex: userProfiles.gender,
      address: userProfiles.address,
      district: userProfiles.district,
      mrn: patients.medicalRecordNumber,
      extra: sql<Record<string, unknown> | null>`to_jsonb(${patients})`,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .leftJoin(patients, eq(patients.userId, users.userId))
    .where(and(eq(users.userId, patientUserId), eq(users.userType, 'patient')))
    .limit(1);
  if (!row) throw new NotFoundError('Patient');
  const extra = row.extra ?? {};
  const record = {
    name: fullName(row.first, row.last),
    dateOfBirth: row.dob,
    age: ageFrom(row.dob),
    sex: row.sex,
    // Migration 0034 keeps only the ID type and the last four characters of the number (ACC-4).
    idDocument: extra['id_type'] || extra['id_number_last4'] ? { type: extra['id_type'] ?? null, last4: extra['id_number_last4'] ?? null } : null,
    phone: row.phone,
    email: row.email,
    address: [row.address, row.district].filter(Boolean).join(', ') || null,
  };
  // The engine's field list for the reader's relations (permission.service identityFieldsFor).
  return { patientUserId, medicalRecordNumber: row.mrn, ...filterIdentity(record, relations as never) };
};

export interface FileOptions extends ViewOptions {
  limit?: number;
}

const consultationSummaries = async (patientUserId: string, viewer: { patientSide: boolean; ownDoctorId: string | null; decision: Decision }) => {
  const all = await db
    .select({ c: consultations, date: appointments.scheduledDate, time: appointments.scheduledTime, type: appointments.appointmentType, first: userProfiles.firstName, last: userProfiles.lastName, specialty: doctors.specialty })
    .from(consultations)
    .leftJoin(appointments, eq(appointments.appointmentId, consultations.appointmentId))
    .leftJoin(doctors, eq(doctors.doctorId, consultations.doctorId))
    .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
    .where(eq(consultations.patientId, patientUserId))
    .orderBy(desc(sql`coalesce(${consultations.signedAt}, ${consultations.createdAt})`));
  // PF13: facility-only staff see the consultations of their facilities only.
  const rows = all.filter((r) => recordInScope(viewer.decision, r.c.facilityId));
  const additionCounts = rows.length
    ? await db
        .select({ id: consultationAdditions.consultationId, n: sql<number>`count(*)::int` })
        .from(consultationAdditions)
        .where(inArray(consultationAdditions.consultationId, rows.map((r) => r.c.consultationId)))
        .groupBy(consultationAdditions.consultationId)
    : [];
  return Promise.all(
    rows.map(async (r) => {
      const readable = r.c.status === 'signed' || (viewer.ownDoctorId !== null && viewer.ownDoctorId === r.c.doctorId);
      const form = readable ? await formOf(r.c) : null;
      return {
        consultationId: r.c.consultationId,
        appointmentId: r.c.appointmentId,
        date: r.date,
        time: r.time,
        visitType: r.type,
        doctorName: fullName(r.first, r.last),
        specialty: r.specialty,
        status: r.c.status,
        isMine: viewer.ownDoctorId !== null && viewer.ownDoctorId === r.c.doctorId,
        readable,
        chiefComplaints: form ? form.chiefComplaints.map((x) => x.complaint) : null,
        finalDiagnoses: form ? form.finalDiagnoses : null,
        signedAt: iso(r.c.signedAt),
        additions: additionCounts.find((a) => a.id === r.c.consultationId)?.n ?? 0,
        createdAt: iso(r.c.createdAt),
      };
    }),
  ).then((list) => (viewer.patientSide ? list.map((x) => (x.readable ? x : { ...x, chiefComplaints: null, finalDiagnoses: null })) : list));
};

type TimelineEntry = { kind: string; id: string; at: string | null; title: string; status: string | null; consultationId: string | null };

/** EMR-2: every consultation, care and treatment, newest first. */
const careTimeline = async (patientUserId: string, viewer: { patientSide: boolean; actorUserId: string; decision: Decision }, limit: number): Promise<TimelineEntry[]> => {
  const links = await db
    .select({ kind: consultationLinks.kind, refId: consultationLinks.refId, consultationId: consultationLinks.consultationId, facilityId: consultations.facilityId })
    .from(consultationLinks)
    .innerJoin(consultations, eq(consultations.consultationId, consultationLinks.consultationId))
    .where(eq(consultations.patientId, patientUserId));
  const consultationOf = (kind: string, id: string) => links.find((l) => l.kind === kind && l.refId === id)?.consultationId ?? null;
  const [rxAll, refsAll, ordersAll, plans, additionsAll] = await Promise.all([
    db
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.patientUserId, patientUserId), or(ne(prescriptions.status, 'draft'), eq(prescriptions.prescriberUserId, viewer.patientSide ? '00000000-0000-0000-0000-000000000000' : viewer.actorUserId))))
      .orderBy(desc(prescriptions.createdAt))
      .limit(limit),
    db.select().from(referrals).where(eq(referrals.patientUserId, patientUserId)).orderBy(desc(referrals.createdAt)).limit(limit),
    db.select().from(labOrders).where(eq(labOrders.patientUserId, patientUserId)).orderBy(desc(labOrders.createdAt)).limit(limit),
    db.execute(sql`SELECT plan_id, title, status, updated_at FROM care_plans WHERE patient_user_id = ${patientUserId} ORDER BY updated_at DESC LIMIT ${limit}`),
    db
      .select({ id: consultationAdditions.additionId, consultationId: consultationAdditions.consultationId, at: consultationAdditions.createdAt, author: consultationAdditions.authorName, facilityId: consultations.facilityId })
      .from(consultationAdditions)
      .innerJoin(consultations, eq(consultations.consultationId, consultationAdditions.consultationId))
      .where(eq(consultations.patientId, patientUserId))
      .orderBy(desc(consultationAdditions.createdAt))
      .limit(limit),
  ]);
  // PF13: facility-only staff see what was written at their facilities: prescriptions by their facility, referrals
  // sent from or to it, lab orders sent to it or linked to one of its consultations, additions to its consultations.
  // Care plans are the patient's ongoing plan and stay visible to every clinical reader.
  const inScope = (facilityId: string | null | undefined) => recordInScope(viewer.decision, facilityId);
  const linkedInScope = (kind: string, id: string) => links.some((l) => l.kind === kind && l.refId === id && inScope(l.facilityId));
  const rx = rxAll.filter((p) => inScope(p.facilityId) || linkedInScope('prescription', p.prescriptionId));
  const refs = refsAll.filter((r) => inScope(r.fromFacilityId) || inScope(r.toFacilityId) || linkedInScope('referral', r.referralId));
  const orders = ordersAll.filter((o) => inScope(o.facilityId) || linkedInScope('lab_order', o.orderId));
  const additions = additionsAll.filter((a) => inScope(a.facilityId));
  const planRows = ((plans as unknown as { rows?: unknown[] }).rows ?? (plans as unknown as unknown[])) as { plan_id: string; title: string; status: string; updated_at: string }[];
  const entries: TimelineEntry[] = [
    ...rx.map((p) => ({
      kind: 'prescription',
      id: p.prescriptionId,
      at: iso(p.signedAt ?? p.createdAt),
      title: p.items.map((i) => `${i.name} ${i.strength}`).join(', ') || 'Prescription',
      status: p.status,
      consultationId: consultationOf('prescription', p.prescriptionId),
    })),
    ...refs.map((r) => ({ kind: 'referral', id: r.referralId, at: iso(r.createdAt), title: r.toSpecialty ? `Referral to ${r.toSpecialty}` : 'Referral', status: r.status, consultationId: consultationOf('referral', r.referralId) })),
    ...orders.map((o) => ({ kind: 'lab_order', id: o.orderId, at: iso(o.createdAt), title: 'Laboratory order', status: o.status, consultationId: consultationOf('lab_order', o.orderId) })),
    ...planRows.map((p) => ({ kind: 'care_plan', id: p.plan_id, at: iso(p.updated_at), title: p.title, status: p.status, consultationId: null })),
    ...additions.map((a) => ({ kind: 'consultation_addition', id: a.id, at: iso(a.at), title: `Addition by ${a.author}`, status: null, consultationId: a.consultationId })),
  ];
  return entries.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')).slice(0, limit);
};

/** Readings, Isano sessions, screening answers and check-ins, labelled "reported by the patient". */
const patientReported = async (patientUserId: string) => {
  const q = async (query: ReturnType<typeof sql>) => {
    const r = await db.execute(query);
    return ((r as unknown as { rows?: unknown[] }).rows ?? (r as unknown as unknown[])) as Record<string, unknown>[];
  };
  const [measurements, symptoms, isano, screening, wellbeing] = await Promise.all([
    q(sql`SELECT measurement_id, type, value, value2, unit, flag, source, measured_at FROM patient_measurements WHERE patient_user_id = ${patientUserId} ORDER BY measured_at DESC LIMIT 20`),
    q(sql`SELECT checkin_id, symptoms, severity, trend, created_at FROM patient_symptom_checkins WHERE patient_user_id = ${patientUserId} ORDER BY created_at DESC LIMIT 10`),
    q(sql`SELECT session_id, status, red_flag, started_at, ended_at FROM isano_sessions WHERE patient_user_id = ${patientUserId} ORDER BY started_at DESC LIMIT 10`),
    q(sql`SELECT visit_id, status, outcome, created_at FROM screening_visits WHERE patient_user_id = ${patientUserId} ORDER BY created_at DESC LIMIT 10`),
    q(sql`SELECT checkin_id, content_ref, wants_contact, cardinality(crisis_flags) AS crisis_flags, created_at FROM wellbeing_checkins WHERE patient_user_id = ${patientUserId} ORDER BY created_at DESC LIMIT 10`),
  ]);
  // The contract's camelCase shape (PatientReported): never raw database rows.
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const numOrNull = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
  const at = (v: unknown) => {
    if (v === null || v === undefined) return null;
    // Raw SQL can return Postgres text ("2026-12-28 10:00:00+00"); make it ISO 8601 first.
    const text = typeof v === 'string' ? v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00') : (v as Date);
    const d = new Date(text);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  return {
    label: 'Reported by the patient',
    measurements: measurements.map((r) => ({
      measurementId: String(r.measurement_id), type: String(r.type), value: numOrNull(r.value), value2: numOrNull(r.value2),
      unit: str(r.unit), flag: str(r.flag), source: str(r.source), measuredAt: at(r.measured_at),
    })),
    symptomCheckins: symptoms.map((r) => ({
      checkinId: String(r.checkin_id), symptoms: Array.isArray(r.symptoms) ? (r.symptoms as unknown[]).map(String) : [],
      severity: numOrNull(r.severity), trend: str(r.trend), createdAt: at(r.created_at),
    })),
    isanoSessions: isano.map((r) => ({
      sessionId: String(r.session_id), status: str(r.status), redFlag: r.red_flag === null || r.red_flag === undefined ? null : Boolean(r.red_flag),
      startedAt: at(r.started_at), endedAt: at(r.ended_at),
    })),
    screeningVisits: screening.map((r) => ({ visitId: String(r.visit_id), status: str(r.status), outcome: str(r.outcome), createdAt: at(r.created_at) })),
    wellbeingCheckins: wellbeing.map((r) => ({
      checkinId: String(r.checkin_id), contentRef: str(r.content_ref),
      wantsContact: r.wants_contact === null || r.wants_contact === undefined ? null : Boolean(r.wants_contact),
      crisisFlags: Number(r.crisis_flags ?? 0), createdAt: at(r.created_at),
    })),
  };
};

export const getPatientFile = async (actor: Actor, patientUserId: string, options: FileOptions = {}) => {
  const decision = await assertFileView(actor, patientUserId);
  const patientSide = isPatientSide(decision);
  const [own] = actor.userType === 'doctor' ? await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1) : [];
  const ownDoctorId = own?.id ?? null;
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const [ident, consultationList, timeline, history, reported, canWrite, canWriteVitals, lastAllergy] = await Promise.all([
    identification(patientUserId, decision.relations),
    consultationSummaries(patientUserId, { patientSide, ownDoctorId, decision }),
    careTimeline(patientUserId, { patientSide, actorUserId: actor.userId, decision }, limit),
    patientHistory(patientUserId),
    can(actor, 'patient_reported.view', patientUserId).then((d) => (d.allowed ? patientReported(patientUserId) : null)),
    mayWriteFile(actor, patientUserId),
    mayWriteVitals(actor, patientUserId),
    previousAllergyStatus(patientUserId, '00000000-0000-0000-0000-000000000000'),
  ]);
  const shownHistory = withoutSexualHistory({ history: { allergyStatus: lastAllergy?.allergyStatus ?? null, items: history.map((h) => presentHistoryItem(h)) } }, Boolean(options.includeSexualHistory));
  const consultationEntries: TimelineEntry[] = consultationList.map((c) => ({
    kind: 'consultation',
    id: c.consultationId,
    at: c.signedAt ?? c.createdAt,
    title: c.finalDiagnoses?.length ? c.finalDiagnoses.join(', ') : c.status === 'signed' ? 'Consultation' : 'Consultation in progress',
    status: c.status,
    consultationId: c.consultationId,
  }));
  return {
    identification: ident,
    access: { relations: decision.relations, canWrite: canWrite && actor.userType === 'doctor', canWriteVitals, patientView: patientSide },
    consultations: consultationList,
    timeline: [...consultationEntries, ...timeline].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')).slice(0, limit),
    history: { ...shownHistory.history, allergyStatusRecordedAt: lastAllergy?.recordedAt ?? null },
    patientReported: reported,
  };
};

// ------------------------------------------------------------------------------------- patients list (EMR-1)

/** The doctor's (or nurse's) patients: bookings, past consultations and care-team places. */
export const listMyPatients = async (actor: Actor, options: { q?: string } = {}) => {
  if (!['doctor', 'nurse'].includes(actor.userType)) throw new AuthorizationError('Only doctors and nurses have a patient list');
  const search = options.q?.trim() ? `%${options.q.trim().toLowerCase()}%` : null;
  let result: unknown;
  if (actor.userType === 'doctor') {
    const [own] = await db.select({ id: doctors.doctorId }).from(doctors).where(eq(doctors.userId, actor.userId)).limit(1);
    const doctorId = own?.id ?? '00000000-0000-0000-0000-000000000000';
    result = await db.execute(sql`
      WITH mine AS (
        SELECT patient_id AS uid FROM appointments WHERE doctor_id = ${doctorId}
        UNION SELECT patient_id FROM consultations WHERE doctor_id = ${doctorId}
        UNION SELECT patient_user_id FROM care_team WHERE clinician_user_id = ${actor.userId} AND ended_at IS NULL
      )
      SELECT u.user_id, p.first_name, p.last_name, p.date_of_birth, p.gender,
        (SELECT max(a.scheduled_date) FROM appointments a WHERE a.patient_id = u.user_id AND a.doctor_id = ${doctorId} AND a.scheduled_date <= CURRENT_DATE AND a.appointment_status NOT IN ('cancelled', 'rescheduled')) AS last_visit,
        (SELECT row_to_json(n) FROM (SELECT a.appointment_id, a.scheduled_date, a.scheduled_time, a.appointment_status
            FROM appointments a WHERE a.patient_id = u.user_id AND a.doctor_id = ${doctorId} AND a.scheduled_date >= CURRENT_DATE
              AND a.appointment_status IN ('scheduled', 'confirmed', 'in_progress')
            ORDER BY a.scheduled_date, a.scheduled_time LIMIT 1) n) AS next_appointment,
        (SELECT count(*)::int FROM consultations c WHERE c.patient_id = u.user_id AND c.doctor_id = ${doctorId} AND c.status <> 'signed') AS open_consultations
      FROM mine JOIN users u ON u.user_id = mine.uid AND u.user_type = 'patient'
      LEFT JOIN user_profiles p ON p.user_id = u.user_id
      WHERE ${search}::text IS NULL OR lower(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) LIKE ${search}
      ORDER BY last_visit DESC NULLS LAST, p.last_name
      LIMIT 500`);
  } else {
    // A nurse: the same relations the permission engine grants (care_team_nurse, facility_nurse): patients on
    // their care team, and patients booked or seen at a facility where they are an active nurse. Visits and
    // open consultations are counted at those facilities only.
    result = await db.execute(sql`
      WITH my_facilities AS (
        SELECT m.facility_id FROM facility_memberships m
        JOIN facilities f ON f.facility_id = m.facility_id
        JOIN organizations o ON o.organization_id = f.organization_id
        WHERE m.user_id = ${actor.userId} AND m.status = 'active' AND m.role::text = 'nurse'
          AND f.verification_status = 'verified' AND o.status = 'active'
      ),
      visits AS (
        SELECT a.* FROM appointments a JOIN doctors d ON d.doctor_id = a.doctor_id
        WHERE a.appointment_status <> 'cancelled' AND COALESCE(a.facility_id, d.facility_id) IN (SELECT facility_id FROM my_facilities)
      ),
      mine AS (
        SELECT patient_id AS uid FROM visits
        UNION SELECT patient_user_id FROM care_team WHERE clinician_user_id = ${actor.userId} AND ended_at IS NULL
      )
      SELECT u.user_id, p.first_name, p.last_name, p.date_of_birth, p.gender,
        (SELECT max(v.scheduled_date) FROM visits v WHERE v.patient_id = u.user_id AND v.scheduled_date <= CURRENT_DATE AND v.appointment_status NOT IN ('cancelled', 'rescheduled')) AS last_visit,
        (SELECT row_to_json(n) FROM (SELECT v.appointment_id, v.scheduled_date, v.scheduled_time, v.appointment_status
            FROM visits v WHERE v.patient_id = u.user_id AND v.scheduled_date >= CURRENT_DATE
              AND v.appointment_status IN ('scheduled', 'confirmed', 'in_progress')
            ORDER BY v.scheduled_date, v.scheduled_time LIMIT 1) n) AS next_appointment,
        (SELECT count(*)::int FROM consultations c JOIN visits v ON v.appointment_id = c.appointment_id
            WHERE c.patient_id = u.user_id AND c.status <> 'signed') AS open_consultations
      FROM mine JOIN users u ON u.user_id = mine.uid AND u.user_type = 'patient'
      LEFT JOIN user_profiles p ON p.user_id = u.user_id
      WHERE ${search}::text IS NULL OR lower(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) LIKE ${search}
      ORDER BY last_visit DESC NULLS LAST, p.last_name
      LIMIT 500`);
  }
  const rows = ((result as { rows?: unknown[] }).rows ?? (result as unknown[])) as Record<string, unknown>[];
  // The engine has the last word (an expired licence or ended care-team place removes access at once).
  const allowed = await Promise.all(rows.map((r) => can(actor, 'clinical.view', String(r.user_id)).then((d) => d.allowed)));
  return rows
    .filter((_, i) => allowed[i])
    .map((r) => ({
      patientUserId: r.user_id as string,
      name: fullName(r.first_name as string | null, r.last_name as string | null),
      dateOfBirth: (r.date_of_birth as string | null) ?? null,
      age: ageFrom((r.date_of_birth as string | null) ?? null),
      sex: (r.gender as string | null) ?? null,
      lastVisit: (r.last_visit as string | null) ?? null,
      nextAppointment: (r.next_appointment as Record<string, unknown> | null) ?? null,
      openConsultations: Number(r.open_consultations ?? 0),
    }));
};

/** Consultations of one appointment's patient that the doctor can open from the schedule. */
export const consultationForAppointment = async (actor: Actor, appointmentId: string) => {
  const [row] = await db.select().from(consultations).where(eq(consultations.appointmentId, appointmentId)).limit(1);
  if (!row) return null;
  await assertFileView(actor, row.patientId);
  return { consultationId: row.consultationId, status: row.status };
};

