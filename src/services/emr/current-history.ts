import { eq, inArray } from 'drizzle-orm';
import { db } from '../../config/database';
import {
  consultations,
  historyItems,
  patientAllergies,
  patientMedicalHistory,
  patientMedications,
  patients,
  type HistoryItem,
  type HistoryType,
} from '../../db/schemas';

// ONE source of truth for a patient's CURRENT allergies, medicines and conditions (P0 fix, 29 Dec 2026).
//
// Since the physician-demo change (ACC-6), doctors record history in the consultation (history_items,
// EMR step 4) and patients can no longer write to the old tables. Every module that needs "what is this
// patient allergic to / taking / living with" (medication safety at prescribing and dispensing, the
// protocol engine, the emergency case and the patient's emergency card, Isano and screening summaries,
// FHIR export, the old record endpoints) reads it from here, never from the tables directly.
//
// THE RULE
//  1. Doctor-recorded items (history_items) count while their status is 'active'.
//     - 'resolved' (the doctor says it no longer applies) and 'entered_in_error' never count.
//     - An item counts from the moment the doctor records it, even while the consultation it was recorded
//       in is still a draft or awaiting results: an allergy must protect the patient before the note is
//       signed. Such items are marked pendingSignature = true (shown as "not yet confirmed by a signed
//       consultation"; mapped to verificationStatus 'unverified' in the old shapes).
//     - Items have no foreign key to the consultation, so deleting a draft does not silently remove an
//       allergy; the doctor marks it 'entered_in_error' instead (that is logged in history_item_events).
//     - Sexual history (type 'sexual') is never returned here: it is private and not needed for safety.
//  2. Earlier records in the old tables (patient_allergies, patient_medical_history, patient_medications:
//     clinician-recorded, imported, accepted from a document, or medicines the patient tracks doses for)
//     count UNLESS a doctor brought them into the consultation history ("Bring in earlier records",
//     history_items.imported_from = '<table>:<id>'). Once brought in, the doctor's item is the record:
//     if it is active it counts (once, as the doctor's item); if resolved or entered in error, the old row
//     is superseded and does not count either.
//     - Old medicines count only while is_active and not past their end date; old conditions only while
//       resolved_date is empty; 'family_history' rows are not the patient's own conditions.
//     - patient_medical_history rows of type 'allergy' / 'medication' count as allergies / medicines.
//  3. legacy_patient_entered_history (what patients typed in the old registration form, archived by
//     migration 0034, REG-2) NEVER counts: it is not read here at all.

export type CurrentKind = 'allergy' | 'medication' | 'medical' | 'surgical' | 'other';
export type LegacySource = 'patient_allergies' | 'patient_medical_history' | 'patient_medications';
type Severity = 'mild' | 'moderate' | 'severe' | 'critical';

export interface CurrentEntry {
  /** 'history_item:<id>' or '<legacy table>:<id>'. */
  key: string;
  kind: CurrentKind;
  /** What the doctor wrote, or the old row's name (allergen, medicine, condition). */
  text: string;
  /** Old rows only (the consultation form records severity inside the text). */
  severity: Severity | null;
  origin: 'consultation' | 'earlier_record';
  /** Doctor items: recorded or confirmed in a signed consultation. Old rows: verified by a clinician. */
  verified: boolean;
  /** Doctor items recorded in a consultation that is not signed yet (they still count). */
  pendingSignature: boolean;
  recordedAt: Date | null;
  updatedAt: Date | null;
  itemId: string | null;
  legacy: { source: LegacySource; recordId: string } | null;
  /** Old rows: the medicine's generic name, dose and frequency (medication only). */
  generic?: string | null;
  dosage?: string | null;
  frequency?: string | null;
  /** Old patient_medical_history type, when the entry came from there. */
  legacyConditionType?: string | null;
}

export interface CurrentHistory {
  /** patients.patient_id (the id the old shapes use), null when the user has no patient row. */
  patientId: string | null;
  allergies: CurrentEntry[];
  medications: CurrentEntry[];
  /** Medical conditions, surgeries and other history (never sexual history). */
  conditions: CurrentEntry[];
  /** Old rows superseded by a doctor's item ('<table>:<id>'): hide them wherever old rows are listed. */
  superseded: Set<string>;
  /** The doctor's items of every status (for exports that show resolved ones too). Sexual history excluded. */
  doctorItems: HistoryItem[];
  /** Doctor items with a signed consultation behind them. */
  signedItemIds: Set<string>;
}

const KIGALI_MS = 2 * 3_600_000;
const kigaliDay = (d: Date) => new Date(d.getTime() + KIGALI_MS).toISOString().slice(0, 10);

const LEGACY_HISTORY_KIND: Record<string, CurrentKind | null> = {
  allergy: 'allergy',
  medication: 'medication',
  chronic_condition: 'medical',
  past_surgery: 'surgical',
  family_history: null,
};

const bucket = (out: CurrentHistory, e: CurrentEntry) => {
  if (e.kind === 'allergy') out.allergies.push(e);
  else if (e.kind === 'medication') out.medications.push(e);
  else out.conditions.push(e);
};

/** Everything that currently counts for one patient, by the rule above. */
export const currentHistory = async (patientUserId: string, now: Date = new Date()): Promise<CurrentHistory> => {
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  const pid = patient?.patientId ?? null;
  const [items, allergies, history, medications] = await Promise.all([
    db.select().from(historyItems).where(eq(historyItems.patientUserId, patientUserId)),
    pid ? db.select().from(patientAllergies).where(eq(patientAllergies.patientId, pid)) : Promise.resolve([]),
    pid ? db.select().from(patientMedicalHistory).where(eq(patientMedicalHistory.patientId, pid)) : Promise.resolve([]),
    pid ? db.select().from(patientMedications).where(eq(patientMedications.patientId, pid)) : Promise.resolve([]),
  ]);
  const doctorItems = (items as HistoryItem[]).filter((i) => i.patientUserId === patientUserId && i.type !== 'sexual');

  // Which consultations behind the items are signed.
  const consultationIds = [...new Set(doctorItems.flatMap((i) => [i.sourceConsultationId, i.lastConfirmedConsultationId]).filter((x): x is string => Boolean(x)))];
  const signed = new Set(
    consultationIds.length
      ? (
          await db
            .select({ id: consultations.consultationId, status: consultations.status })
            .from(consultations)
            .where(inArray(consultations.consultationId, consultationIds))
        )
          .filter((c) => c.status === 'signed')
          .map((c) => c.id)
      : [],
  );
  const signedItemIds = new Set(
    doctorItems.filter((i) => (i.sourceConsultationId && signed.has(i.sourceConsultationId)) || (i.lastConfirmedConsultationId && signed.has(i.lastConfirmedConsultationId))).map((i) => i.itemId),
  );

  const out: CurrentHistory = { patientId: pid, allergies: [], medications: [], conditions: [], superseded: new Set(), doctorItems, signedItemIds };
  for (const i of doctorItems) if (i.importedFrom) out.superseded.add(i.importedFrom);

  for (const i of doctorItems) {
    if (i.status !== 'active') continue;
    bucket(out, {
      key: `history_item:${i.itemId}`,
      kind: i.type as Exclude<HistoryType, 'sexual'>,
      text: i.detail,
      severity: null,
      origin: 'consultation',
      verified: signedItemIds.has(i.itemId),
      pendingSignature: !signedItemIds.has(i.itemId),
      recordedAt: i.createdAt,
      updatedAt: i.updatedAt,
      itemId: i.itemId,
      legacy: null,
    });
  }

  const legacyEntry = (source: LegacySource, recordId: string, rest: Omit<CurrentEntry, 'key' | 'origin' | 'pendingSignature' | 'itemId' | 'legacy'>): CurrentEntry | null =>
    out.superseded.has(`${source}:${recordId}`)
      ? null
      : { key: `${source}:${recordId}`, origin: 'earlier_record', pendingSignature: false, itemId: null, legacy: { source, recordId }, ...rest };

  for (const a of allergies) {
    const e = legacyEntry('patient_allergies', a.allergyId, {
      kind: 'allergy',
      text: a.allergenName,
      severity: (a.reactionSeverity as Severity | null) ?? null,
      verified: a.verificationStatus === 'verified',
      recordedAt: a.createdAt,
      updatedAt: a.updatedAt,
    });
    if (e) bucket(out, e);
  }
  for (const h of history) {
    const kind = LEGACY_HISTORY_KIND[h.conditionType] ?? null;
    if (!kind || h.resolvedDate) continue;
    const e = legacyEntry('patient_medical_history', h.historyId, {
      kind,
      text: h.conditionName,
      severity: (h.severity as Severity | null) ?? null,
      verified: h.verificationStatus === 'verified',
      recordedAt: h.createdAt,
      updatedAt: h.updatedAt,
      legacyConditionType: h.conditionType,
    });
    if (e) bucket(out, e);
  }
  const today = kigaliDay(now);
  for (const m of medications) {
    if (!m.isActive || (m.endDate && kigaliDay(new Date(m.endDate)) < today)) continue;
    const e = legacyEntry('patient_medications', m.medicationId, {
      kind: 'medication',
      text: m.medicationName,
      severity: null,
      verified: m.verificationStatus === 'verified',
      recordedAt: m.createdAt,
      updatedAt: m.updatedAt,
      generic: m.genericName ?? null,
      dosage: m.dosage ?? null,
      frequency: m.frequency ?? null,
    });
    if (e) bucket(out, e);
  }
  return out;
};

export const currentAllergies = async (patientUserId: string) => (await currentHistory(patientUserId)).allergies;
export const currentMedications = async (patientUserId: string) => (await currentHistory(patientUserId)).medications;
/** Medical conditions (and surgeries / other history with `all`), never sexual history. */
export const currentConditions = async (patientUserId: string, opts: { all?: boolean } = {}) =>
  (await currentHistory(patientUserId)).conditions.filter((c) => opts.all || c.kind === 'medical');

/** "Ibuprofen (severe)" style text, for summaries and the AI context. */
export const allergyLabel = (e: CurrentEntry) => (e.severity ? `${e.text} (${e.severity})` : e.text);
/** "Metformin / metformin hydrochloride 500 mg twice daily" style text. */
export const medicationLabel = (e: CurrentEntry) => [[e.text, e.generic && e.generic !== e.text ? e.generic : null].filter(Boolean).join(' / '), e.dosage, e.frequency].filter(Boolean).join(' ');

// ------------------------------------------------------------------ the old record shapes
// The old endpoints (/patient/allergies, /patient/medications, /patient/medical-history and the doctor
// variants, the medical summary) keep their contract shapes (isanomed-contracts patient-records): the
// doctor's items are listed in them as clinician records, and old rows a doctor brought in are hidden
// (the doctor's item replaces them). Entered-in-error items never appear.

const signedOrPending = (h: CurrentHistory, i: HistoryItem) => (h.signedItemIds.has(i.itemId) ? 'verified' : 'unverified') as 'verified' | 'unverified';

/** Doctor's allergies (active only: the old allergy shape has no "resolved") as old Allergy rows. */
export const doctorAllergyRows = (h: CurrentHistory) =>
  h.doctorItems
    .filter((i) => i.type === 'allergy' && i.status === 'active')
    .map((i) => ({
      allergyId: i.itemId,
      patientId: h.patientId ?? i.patientUserId,
      allergenType: 'other' as const,
      allergenName: i.detail.slice(0, 255),
      reactionSeverity: null,
      symptoms: null,
      firstOccurrence: null,
      lastOccurrence: null,
      treatmentNotes: null,
      verifiedByDoctor: signedOrPending(h, i) === 'verified',
      source: 'clinician' as const,
      verificationStatus: signedOrPending(h, i),
      verifiedBy: signedOrPending(h, i) === 'verified' ? i.lastConfirmedBy ?? i.recordedBy : null,
      verifiedAt: signedOrPending(h, i) === 'verified' ? i.lastConfirmedAt : null,
      sourceDocumentId: null,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    }));

/** Doctor's medicines (active, and resolved = stopped) as old Medication rows. */
export const doctorMedicationRows = (h: CurrentHistory, activeOnly = false) =>
  h.doctorItems
    .filter((i) => i.type === 'medication' && (i.status === 'active' || (!activeOnly && i.status === 'resolved')))
    .map((i) => ({
      medicationId: i.itemId,
      patientId: h.patientId ?? i.patientUserId,
      medicationName: i.detail.slice(0, 255),
      genericName: null,
      dosage: null,
      frequency: null,
      route: null,
      startDate: null,
      endDate: i.status === 'resolved' ? i.updatedAt : null,
      prescribedBy: null,
      pharmacyFilled: null,
      adherenceScore: null,
      sideEffects: null,
      isActive: i.status === 'active',
      source: 'clinician' as const,
      verificationStatus: signedOrPending(h, i),
      verifiedBy: signedOrPending(h, i) === 'verified' ? i.lastConfirmedBy ?? i.recordedBy : null,
      verifiedAt: signedOrPending(h, i) === 'verified' ? i.lastConfirmedAt : null,
      sourceDocumentId: null,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    }));

/** Doctor's medical conditions and surgeries (active and resolved) as old MedicalHistoryEntry rows. */
export const doctorConditionRows = (h: CurrentHistory) =>
  h.doctorItems
    .filter((i) => (i.type === 'medical' || i.type === 'surgical') && i.status !== 'entered_in_error')
    .map((i) => ({
      historyId: i.itemId,
      conditionType: (i.type === 'surgical' ? 'past_surgery' : 'chronic_condition') as 'past_surgery' | 'chronic_condition',
      conditionName: i.detail.slice(0, 255),
      conditionCode: null,
      severity: null,
      onsetDate: null,
      resolvedDate: i.status === 'resolved' ? i.updatedAt : null,
      notes: null,
      source: 'clinician' as const,
      verificationStatus: signedOrPending(h, i),
      verifiedAt: signedOrPending(h, i) === 'verified' ? i.lastConfirmedAt : null,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    }));

/** True when an old row was brought into the doctor's history (the doctor's item replaces it). */
export const isSuperseded = (h: CurrentHistory, source: LegacySource, recordId: string) => h.superseded.has(`${source}:${recordId}`);
