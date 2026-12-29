import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../config/database';
import {
  consultations,
  doctors,
  historyItemEvents,
  historyItems,
  patientAllergies,
  patientMeasurements,
  patientMedicalHistory,
  patientMedications,
  patients,
  recordAnnotations,
  recordCorrectionRequests,
  userProfiles,
  type CorrectionKind,
  type RecordCorrectionRequest,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { canReadMedicalRecord, canWriteMedicalRecord, type AccessRequester } from './access.service';
import { notify } from './notify.service';

// PA10: correction requests and annotations. "Verified clinical records are not silently overwritten."
//
// - The patient asks for a change to an entry in their record and says why.
// - A clinician who may read the record (care team, canReadMedicalRecord) accepts or declines it,
//   always with a note. Accepting writes an annotation (who, when, why); for allergies, medicines
//   and health history the clinician may also change listed fields, and the annotation keeps the old
//   and new values. Measurements and consultation notes are never changed, only annotated.
// - Annotations cannot be changed or deleted (database trigger, migration 0027).
// - The patient is told the outcome.

export const AMENDABLE_FIELDS: Partial<Record<CorrectionKind, readonly string[]>> = {
  allergy: ['allergenName', 'reactionSeverity', 'symptoms'],
  medication: ['medicationName', 'dosage', 'frequency', 'isActive'],
  history: ['conditionName', 'severity', 'notes'],
};
const SEVERITIES = ['mild', 'moderate', 'severe', 'critical'];

const KIND_LABEL: Record<CorrectionKind, string> = {
  allergy: 'Allergy',
  medication: 'Medicine',
  history: 'Health history entry',
  measurement: 'Measurement',
  consultation: 'Consultation note',
};

const patientIdOf = async (patientUserId: string) => {
  const [row] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  return row?.patientId ?? null;
};

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

// Since the physician-demo change the doctor records allergies, medicines and history in the consultation
// (history_items). The patient's lists show those items under the same kinds, so a correction request can
// name one: it is read here, and an accepted amendment changes its text with a history event (never
// silently) and needs a doctor who may write the file. Sexual history and entries in error are not offered.
const DOCTOR_TYPES: Partial<Record<CorrectionKind, readonly string[]>> = { allergy: ['allergy'], medication: ['medication'], history: ['medical', 'surgical', 'other'] };
const doctorItem = async (kind: CorrectionKind, patientUserId: string, recordId: string) => {
  const types = DOCTOR_TYPES[kind];
  if (!types || !/^[0-9a-f-]{36}$/i.test(recordId)) return null;
  const [i] = await db.select().from(historyItems).where(and(eq(historyItems.itemId, recordId), eq(historyItems.patientUserId, patientUserId))).limit(1);
  return i && types.includes(i.type) && i.status !== 'entered_in_error' ? i : null;
};
const DOCTOR_AMENDABLE = ['detail'] as const;

/** What the entry says now, as label + fields. Null when it is not this patient's. */
export const readEntry = async (
  kind: CorrectionKind,
  patientUserId: string,
  recordId: string,
): Promise<{ label: string; fields: Record<string, unknown> } | null> => {
  switch (kind) {
    case 'allergy': {
      const pid = await patientIdOf(patientUserId);
      const [r] = pid ? await db.select().from(patientAllergies).where(and(eq(patientAllergies.allergyId, recordId), eq(patientAllergies.patientId, pid))).limit(1) : [];
      if (r) return { label: r.allergenName, fields: { allergenName: r.allergenName, reactionSeverity: r.reactionSeverity, symptoms: r.symptoms, verificationStatus: r.verificationStatus } };
      break;
    }
    case 'medication': {
      const pid = await patientIdOf(patientUserId);
      const [r] = pid ? await db.select().from(patientMedications).where(and(eq(patientMedications.medicationId, recordId), eq(patientMedications.patientId, pid))).limit(1) : [];
      if (r) return { label: r.medicationName, fields: { medicationName: r.medicationName, dosage: r.dosage, frequency: r.frequency, isActive: r.isActive, verificationStatus: r.verificationStatus } };
      break;
    }
    case 'history': {
      const pid = await patientIdOf(patientUserId);
      const [r] = pid ? await db.select().from(patientMedicalHistory).where(and(eq(patientMedicalHistory.historyId, recordId), eq(patientMedicalHistory.patientId, pid))).limit(1) : [];
      if (r) return { label: r.conditionName, fields: { conditionName: r.conditionName, severity: r.severity, notes: r.notes, verificationStatus: r.verificationStatus } };
      break;
    }
    case 'measurement': {
      const [r] = await db.select().from(patientMeasurements).where(and(eq(patientMeasurements.measurementId, recordId), eq(patientMeasurements.patientUserId, patientUserId))).limit(1);
      return r
        ? {
            label: `${r.type.replace(/_/g, ' ')} ${Number(r.value)}${r.value2 !== null ? `/${Number(r.value2)}` : ''} ${r.unit}`,
            fields: { type: r.type, value: Number(r.value), value2: r.value2 === null ? null : Number(r.value2), unit: r.unit, measuredAt: iso(r.measuredAt), source: r.source },
          }
        : null;
    }
    case 'consultation': {
      const [r] = await db
        .select({ id: consultations.consultationId, at: consultations.createdAt, first: userProfiles.firstName, last: userProfiles.lastName })
        .from(consultations)
        .innerJoin(doctors, eq(doctors.doctorId, consultations.doctorId))
        .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId))
        .where(and(eq(consultations.consultationId, recordId), eq(consultations.patientId, patientUserId)))
        .limit(1);
      return r ? { label: `Consultation on ${iso(r.at)?.slice(0, 10)}`, fields: { consultationId: r.id, date: iso(r.at), doctor: [r.first, r.last].filter(Boolean).join(' ') || null } } : null;
    }
  }
  const item = await doctorItem(kind, patientUserId, recordId);
  return item ? { label: item.detail.slice(0, 200), fields: { detail: item.detail, status: item.status, recordedIn: 'consultation' } } : null;
};

const nameOf = async (userId: string | null) => {
  if (!userId) return null;
  const [p] = await db.select({ f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1);
  return p ? [p.f, p.l].filter(Boolean).join(' ') || null : null;
};

const requestView = async (r: RecordCorrectionRequest) => ({
  requestId: r.requestId,
  patientUserId: r.patientUserId,
  recordKind: r.recordKind,
  recordId: r.recordId,
  recordLabel: typeof r.recordSnapshot?.label === 'string' ? (r.recordSnapshot.label as string) : KIND_LABEL[r.recordKind],
  recordSnapshot: (r.recordSnapshot?.fields as Record<string, unknown>) ?? {},
  requestedChange: r.requestedChange,
  reason: r.reason,
  status: r.status,
  reviewerName: await nameOf(r.reviewerUserId),
  reviewedAt: iso(r.reviewedAt),
  decisionNote: r.decisionNote,
  createdAt: iso(r.createdAt)!,
});

// ------------------------------------------------------------------ patient side

export interface CorrectionInput {
  recordKind: CorrectionKind;
  recordId: string;
  requestedChange: string;
  reason: string;
  clientRecordId?: string;
}

export const requestCorrection = async (patientUserId: string, input: CorrectionInput) => {
  if (input.clientRecordId) {
    const [again] = await db
      .select()
      .from(recordCorrectionRequests)
      .where(and(eq(recordCorrectionRequests.patientUserId, patientUserId), eq(recordCorrectionRequests.clientRecordId, input.clientRecordId)))
      .limit(1);
    if (again) return requestView(again);
  }
  const entry = await readEntry(input.recordKind, patientUserId, input.recordId);
  if (!entry) throw new NotFoundError(KIND_LABEL[input.recordKind]);
  try {
    const [row] = await db
      .insert(recordCorrectionRequests)
      .values({
        patientUserId,
        recordKind: input.recordKind,
        recordId: input.recordId,
        recordSnapshot: { label: entry.label, fields: entry.fields },
        requestedChange: input.requestedChange,
        reason: input.reason,
        clientRecordId: input.clientRecordId ?? null,
      })
      .returning();
    return requestView(row);
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('You already asked for a correction to this entry. You will be told when a clinician has looked at it.');
    throw error;
  }
};

export const listOwnCorrections = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(recordCorrectionRequests)
    .where(eq(recordCorrectionRequests.patientUserId, patientUserId))
    .orderBy(desc(recordCorrectionRequests.createdAt))
    .limit(100);
  return Promise.all(rows.map(requestView));
};

export const withdrawCorrection = async (patientUserId: string, requestId: string) => {
  const [row] = await db
    .update(recordCorrectionRequests)
    .set({ status: 'withdrawn', updatedAt: new Date() })
    .where(and(eq(recordCorrectionRequests.requestId, requestId), eq(recordCorrectionRequests.patientUserId, patientUserId), eq(recordCorrectionRequests.status, 'pending')))
    .returning();
  if (row) return requestView(row);
  const [exists] = await db
    .select({ status: recordCorrectionRequests.status })
    .from(recordCorrectionRequests)
    .where(and(eq(recordCorrectionRequests.requestId, requestId), eq(recordCorrectionRequests.patientUserId, patientUserId)))
    .limit(1);
  if (!exists) throw new NotFoundError('Correction request');
  throw new ConflictError('A clinician has already answered this request.');
};

/** Annotations on the patient's record, oldest first (the order they were written). */
export const listAnnotations = async (patientUserId: string, filter: { recordKind?: CorrectionKind; recordId?: string } = {}) => {
  const rows = await db
    .select()
    .from(recordAnnotations)
    .where(
      and(
        eq(recordAnnotations.patientUserId, patientUserId),
        filter.recordKind ? eq(recordAnnotations.recordKind, filter.recordKind) : undefined,
        filter.recordId ? eq(recordAnnotations.recordId, filter.recordId) : undefined,
      ),
    )
    .orderBy(asc(recordAnnotations.createdAt))
    .limit(500);
  return Promise.all(
    rows.map(async (a) => ({
      annotationId: a.annotationId,
      recordKind: a.recordKind,
      recordId: a.recordId,
      requestId: a.requestId,
      authorName: await nameOf(a.authorUserId),
      text: a.text,
      previousValue: a.previousValue ?? null,
      newValue: a.newValue ?? null,
      createdAt: iso(a.createdAt)!,
    })),
  );
};

// ------------------------------------------------------------------ clinician side

const isClinician = (user: AccessRequester) => user.userType === 'doctor' || user.userType === 'nurse';

/** Pending (or recent) requests from patients this clinician may read. */
export const reviewQueue = async (user: AccessRequester, scope: 'pending' | 'decided' = 'pending') => {
  if (!isClinician(user)) throw new AuthorizationError('Only clinicians review correction requests');
  const rows = await db
    .select({ r: recordCorrectionRequests, first: userProfiles.firstName, last: userProfiles.lastName })
    .from(recordCorrectionRequests)
    .leftJoin(userProfiles, eq(userProfiles.userId, recordCorrectionRequests.patientUserId))
    .where(scope === 'pending' ? eq(recordCorrectionRequests.status, 'pending') : inArray(recordCorrectionRequests.status, ['accepted', 'declined']))
    .orderBy(scope === 'pending' ? asc(recordCorrectionRequests.createdAt) : desc(recordCorrectionRequests.reviewedAt))
    .limit(300);
  const allowed = new Map<string, boolean>();
  const out = [];
  for (const { r, first, last } of rows) {
    if (!allowed.has(r.patientUserId)) allowed.set(r.patientUserId, await canReadMedicalRecord(user, r.patientUserId));
    if (!allowed.get(r.patientUserId)) continue;
    out.push({ ...(await requestView(r)), patientName: [first, last].filter(Boolean).join(' ') || 'Patient' });
    if (out.length >= 100) break;
  }
  return out;
};

const loadForClinician = async (user: AccessRequester, requestId: string) => {
  if (!isClinician(user)) throw new AuthorizationError('Only clinicians review correction requests');
  const [r] = await db.select().from(recordCorrectionRequests).where(eq(recordCorrectionRequests.requestId, requestId)).limit(1);
  // Someone who may not read the record is told nothing about it.
  if (!r || !(await canReadMedicalRecord(user, r.patientUserId))) throw new NotFoundError('Correction request');
  return r;
};

export const getForClinician = async (user: AccessRequester, requestId: string) => {
  const r = await loadForClinician(user, requestId);
  const current = await readEntry(r.recordKind, r.patientUserId, r.recordId);
  return {
    ...(await requestView(r)),
    current: current?.fields ?? null,
    amendableFields: current?.fields.recordedIn === 'consultation' ? (await canWriteMedicalRecord(user, r.patientUserId) ? [...DOCTOR_AMENDABLE] : []) : AMENDABLE_FIELDS[r.recordKind] ?? [],
    annotations: await listAnnotations(r.patientUserId, { recordKind: r.recordKind, recordId: r.recordId }),
  };
};

export interface DecisionInput {
  decision: 'accept' | 'decline';
  note: string;
  /** Accept only: new values for listed fields of an allergy, medicine or history entry. */
  amend?: Record<string, unknown>;
}

/** Checks an amendment against the fields that may change. Returns only real changes. */
export const checkAmendment = (kind: CorrectionKind, amend: Record<string, unknown> | undefined, current: Record<string, unknown>) => {
  if (!amend || !Object.keys(amend).length) return {};
  const allowed = current.recordedIn === 'consultation' ? DOCTOR_AMENDABLE : AMENDABLE_FIELDS[kind];
  if (!allowed) throw new ValidationError(`${KIND_LABEL[kind]}s are not changed; add a note instead.`);
  const changes: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(amend)) {
    if (!allowed.includes(field)) throw new ValidationError(`${field} cannot be changed here`);
    if (field === 'isActive') {
      if (typeof value !== 'boolean') throw new ValidationError('isActive must be true or false');
    } else if (field === 'severity' || field === 'reactionSeverity') {
      if (value !== null && !SEVERITIES.includes(String(value))) throw new ValidationError(`${field} must be one of ${SEVERITIES.join(', ')}`);
    } else if (value !== null && (typeof value !== 'string' || value.trim().length > 1000)) {
      throw new ValidationError(`${field} must be text under 1000 characters`);
    } else if ((field === 'allergenName' || field === 'medicationName' || field === 'conditionName' || field === 'detail') && !String(value ?? '').trim()) {
      throw new ValidationError(`${field} cannot be empty`);
    }
    const next = typeof value === 'string' ? value.trim() : value;
    if (current[field] !== next) changes[field] = next;
  }
  return changes;
};

export const decideCorrection = async (user: AccessRequester, requestId: string, input: DecisionInput) => {
  const r = await loadForClinician(user, requestId);
  if (r.status !== 'pending') throw new ConflictError('This request has already been answered.');
  const note = input.note.trim();
  if (note.length < 3) throw new ValidationError(input.decision === 'decline' ? 'Say why the request is declined' : 'Write the note that goes on the record');
  if (input.decision === 'decline' && input.amend && Object.keys(input.amend).length) throw new ValidationError('A declined request changes nothing');

  const current = (await readEntry(r.recordKind, r.patientUserId, r.recordId))?.fields;
  if (!current && input.decision === 'accept') throw new ConflictError('The entry no longer exists. Decline the request with a note.');
  const changes = input.decision === 'accept' ? checkAmendment(r.recordKind, input.amend, current ?? {}) : {};
  const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, current?.[k] ?? null]));
  const onDoctorItem = current?.recordedIn === 'consultation';
  if (onDoctorItem && Object.keys(changes).length && !(await canWriteMedicalRecord(user, r.patientUserId))) {
    throw new AuthorizationError("Only the patient's treating doctor can change what a doctor recorded. Accept with a note, or ask the doctor.");
  }
  const now = new Date();

  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ status: recordCorrectionRequests.status })
      .from(recordCorrectionRequests)
      .where(eq(recordCorrectionRequests.requestId, requestId))
      .for('update')
      .limit(1);
    if (locked?.status !== 'pending') throw new ConflictError('This request has already been answered.');

    if (Object.keys(changes).length && onDoctorItem) {
      const [before] = await tx.select().from(historyItems).where(and(eq(historyItems.itemId, r.recordId), eq(historyItems.patientUserId, r.patientUserId))).limit(1);
      const detail = String(changes.detail).slice(0, 1000);
      await tx.update(historyItems).set({ detail, updatedAt: now }).where(eq(historyItems.itemId, r.recordId));
      await tx.insert(historyItemEvents).values({ itemId: r.recordId, consultationId: null, action: 'updated', detailBefore: before?.detail ?? null, detailAfter: detail, statusAfter: before?.status ?? 'active', actorUserId: user.userId });
    } else if (Object.keys(changes).length) {
      const pid = await patientIdOf(r.patientUserId);
      // The new value is written together with the annotation that keeps the old one (never silently).
      if (r.recordKind === 'allergy') {
        await tx.update(patientAllergies).set({ ...(changes as object), updatedAt: now }).where(and(eq(patientAllergies.allergyId, r.recordId), eq(patientAllergies.patientId, pid!)));
      } else if (r.recordKind === 'medication') {
        await tx.update(patientMedications).set({ ...(changes as object), updatedAt: now }).where(and(eq(patientMedications.medicationId, r.recordId), eq(patientMedications.patientId, pid!)));
      } else if (r.recordKind === 'history') {
        await tx.update(patientMedicalHistory).set({ ...(changes as object), updatedAt: now }).where(and(eq(patientMedicalHistory.historyId, r.recordId), eq(patientMedicalHistory.patientId, pid!)));
      }
    }
    if (input.decision === 'accept') {
      await tx.insert(recordAnnotations).values({
        patientUserId: r.patientUserId,
        recordKind: r.recordKind,
        recordId: r.recordId,
        requestId: r.requestId,
        authorUserId: user.userId,
        text: note,
        previousValue: Object.keys(changes).length ? previous : null,
        newValue: Object.keys(changes).length ? changes : null,
      });
    }
    await tx
      .update(recordCorrectionRequests)
      .set({ status: input.decision === 'accept' ? 'accepted' : 'declined', reviewerUserId: user.userId, reviewedAt: now, decisionNote: note, updatedAt: now })
      .where(eq(recordCorrectionRequests.requestId, requestId));
  });

  await notify({
    userId: r.patientUserId,
    template: 'record-correction-decided',
    data: { outcome: input.decision === 'accept' ? 'accepted' : 'declined' },
    link: '/patient/record-corrections',
    dedupeKey: `record-correction:${requestId}`,
  });
  return { ...(await getForClinician(user, requestId)), changes: Object.keys(changes).length ? { from: previous, to: changes } : null };
};
