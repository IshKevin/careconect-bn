import { createHash, randomUUID } from 'crypto';
import type {
  Appointment,
  Diagnosis,
  LabOrder,
  LabResult,
  PatientMeasurement,
  Prescription,
} from '../db/schemas';
import type { patientAllergies, patientMedicalHistory, patientMedications } from '../db/schemas';

// CC11 / PA09: pure mapping from IsanoMed rows to FHIR R4 resources. No database access here, so
// the mapping can be unit-tested with fixture rows (src/tests/fhir-export.test.ts).
//
// Coding rules:
//  - LOINC only for the vital-sign codes below, and only when the stored unit is the one the code
//    means. Anything else keeps IsanoMed's own code under https://isanomed.org/fhir/CodeSystem/<name>.
//  - No mapping to SNOMED CT, RxNorm or ICD is made. Codes stored without a known system (a
//    diagnosis code, the patient's own condition code) are not exported as codings.
//  - Units of vital signs are UCUM.
//  - Resource ids are the UUIDs of our rows. Where one row gives several resources (prescription
//    items, assessment diagnoses) the id is a name-based UUID (v5) of the row id and the index, so
//    it is the same in every export.

export const ISANOMED_CODE_SYSTEM = 'https://isanomed.org/fhir/CodeSystem';
export const EXPORT_IDENTIFIER_SYSTEM = 'https://isanomed.org/fhir/export';
export const MRN_SYSTEM = 'https://isanomed.org/fhir/sid/medical-record-number';
const LOINC = 'http://loinc.org';
const UCUM = 'http://unitsofmeasure.org';
const OBS_CATEGORY = 'http://terminology.hl7.org/CodeSystem/observation-category';
const OBS_INTERPRETATION = 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation';
const CONDITION_CLINICAL = 'http://terminology.hl7.org/CodeSystem/condition-clinical';
const CONDITION_VERIFICATION = 'http://terminology.hl7.org/CodeSystem/condition-ver-status';
const CONDITION_CATEGORY = 'http://terminology.hl7.org/CodeSystem/condition-category';
const ALLERGY_CLINICAL = 'http://terminology.hl7.org/CodeSystem/allergyintolerance-clinical';
const ALLERGY_VERIFICATION = 'http://terminology.hl7.org/CodeSystem/allergyintolerance-verification';
const ACT_CODE = 'http://terminology.hl7.org/CodeSystem/v3-ActCode';
const V2_0074 = 'http://terminology.hl7.org/CodeSystem/v2-0074';

export const isanoSystem = (name: string) => `${ISANOMED_CODE_SYSTEM}/${name}`;

// ------------------------------------------------------------------ types (the subset we emit)

export interface Coding { system: string; code: string; display?: string }
export interface CodeableConcept { coding?: Coding[]; text?: string }
export interface Reference { reference?: string; display?: string }
export interface Quantity { value: number; unit?: string; system?: string; code?: string }
export interface FhirResource {
  resourceType: string;
  id: string;
  meta?: { lastUpdated?: string };
  [key: string]: unknown;
}
export interface BundleEntry { fullUrl: string; resource: FhirResource }
export interface Bundle {
  resourceType: 'Bundle';
  id: string;
  meta: { lastUpdated: string };
  identifier: { system: string; value: string };
  type: 'collection';
  timestamp: string;
  entry: BundleEntry[];
}

// ------------------------------------------------------------------ helpers

export const fullUrl = (id: string) => `urn:uuid:${id}`;
export const ref = (id: string, display?: string): Reference => (display ? { reference: fullUrl(id), display } : { reference: fullUrl(id) });

const iso = (value: Date | string | null | undefined): string | undefined => {
  if (value === null || value === undefined) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};
const dateOnly = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return undefined;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return iso(value)?.slice(0, 10);
};
const meta = (updated: Date | string | null | undefined) => ({ lastUpdated: iso(updated) ?? new Date().toISOString() });

/** Drops keys whose value is undefined, null, an empty string or an empty array. */
const clean = <T extends Record<string, unknown>>(obj: T): T => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out as T;
};

/** RFC 4122 name-based UUID (version 5, SHA-1). Stable ids for resources derived from one row. */
const NAMESPACE = '6f1c2b2e-8e0c-4a7e-9a52-4b0f0c8f6a11';
export const uuidV5 = (name: string, namespace = NAMESPACE): string => {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(Buffer.concat([ns, Buffer.from(name, 'utf8')])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

const parseJsonList = (value: string | null | undefined): string[] => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter((s) => s.trim()) : [String(parsed)];
  } catch {
    return value.split(',').map((s) => s.trim()).filter(Boolean);
  }
};

// ------------------------------------------------------------------ Patient

export interface PatientInput {
  userId: string;
  email?: string | null;
  phoneNumber?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  dateOfBirth?: string | null;
  gender?: string | null;
  address?: string | null;
  medicalRecordNumber?: string | null;
  updatedAt?: Date | string | null;
}

const FHIR_GENDER: Record<string, string> = { male: 'male', female: 'female', other: 'other' };

/** Patient.id is the patient's user id: every patient-owned table is keyed by it. */
export const toFhirPatient = (p: PatientInput): FhirResource =>
  clean({
    resourceType: 'Patient',
    id: p.userId,
    meta: meta(p.updatedAt),
    identifier: p.medicalRecordNumber ? [{ system: MRN_SYSTEM, value: p.medicalRecordNumber }] : undefined,
    active: true,
    name: p.firstName || p.lastName ? [clean({ use: 'official', family: p.lastName ?? undefined, given: p.firstName ? [p.firstName] : undefined })] : undefined,
    telecom: [
      ...(p.phoneNumber ? [{ system: 'phone', value: p.phoneNumber }] : []),
      ...(p.email ? [{ system: 'email', value: p.email }] : []),
    ],
    gender: p.gender ? FHIR_GENDER[p.gender.toLowerCase()] ?? 'unknown' : undefined,
    birthDate: dateOnly(p.dateOfBirth),
    // Stored as one free-text field; not split into lines, city or country.
    address: p.address ? [{ text: p.address }] : undefined,
  });

// ------------------------------------------------------------------ AllergyIntolerance

export type AllergyRow = typeof patientAllergies.$inferSelect;

const ALLERGY_CATEGORY: Record<string, string> = { drug: 'medication', food: 'food', environmental: 'environment' };
// 'critical' has no FHIR reaction severity; it is left out rather than guessed.
const REACTION_SEVERITY: Record<string, string> = { mild: 'mild', moderate: 'moderate', severe: 'severe' };

export const toFhirAllergy = (a: AllergyRow, patientId: string): FhirResource => {
  const manifestations = parseJsonList(a.symptoms);
  const verified = a.verificationStatus === 'verified';
  return clean({
    resourceType: 'AllergyIntolerance',
    id: a.allergyId,
    meta: meta(a.updatedAt),
    // No "resolved" field is stored; every allergy on the record is treated as current.
    clinicalStatus: { coding: [{ system: ALLERGY_CLINICAL, code: 'active' }] },
    verificationStatus: { coding: [{ system: ALLERGY_VERIFICATION, code: verified ? 'confirmed' : 'unconfirmed' }] },
    category: ALLERGY_CATEGORY[a.allergenType] ? [ALLERGY_CATEGORY[a.allergenType]] : undefined,
    code: { text: a.allergenName },
    patient: ref(patientId),
    onsetDateTime: iso(a.firstOccurrence),
    lastOccurrence: iso(a.lastOccurrence),
    recordedDate: iso(a.createdAt),
    asserter: a.source === 'patient' ? ref(patientId) : undefined,
    reaction: manifestations.length
      ? [clean({ manifestation: manifestations.map((m) => ({ text: m })), severity: a.reactionSeverity ? REACTION_SEVERITY[a.reactionSeverity] : undefined })]
      : undefined,
    note: a.treatmentNotes ? [{ text: a.treatmentNotes }] : undefined,
  });
};

// ------------------------------------------------------------------ Condition

export type HistoryRow = typeof patientMedicalHistory.$inferSelect;

/**
 * Only 'chronic_condition' rows are conditions. Past surgeries (Procedure), family history
 * (FamilyMemberHistory) and the 'allergy'/'medication' history types are not exported as Condition.
 */
export const isExportableCondition = (h: HistoryRow) => h.conditionType === 'chronic_condition';

export const toFhirHistoryCondition = (h: HistoryRow, patientId: string): FhirResource =>
  clean({
    resourceType: 'Condition',
    id: h.historyId,
    meta: meta(h.updatedAt),
    clinicalStatus: { coding: [{ system: CONDITION_CLINICAL, code: h.resolvedDate ? 'resolved' : 'active' }] },
    verificationStatus: { coding: [{ system: CONDITION_VERIFICATION, code: h.verificationStatus === 'verified' ? 'confirmed' : 'unconfirmed' }] },
    category: [{ coding: [{ system: CONDITION_CATEGORY, code: 'problem-list-item', display: 'Problem List Item' }] }],
    // conditionCode is free text entered with the item, with no checked code system: not exported as a coding.
    code: { text: h.conditionName },
    subject: ref(patientId),
    onsetDateTime: iso(h.onsetDate),
    abatementDateTime: iso(h.resolvedDate),
    recordedDate: iso(h.createdAt),
    asserter: h.source === 'patient' ? ref(patientId) : undefined,
    note: h.notes ? [{ text: h.notes }] : undefined,
  });

export interface AssessmentInput {
  assessmentId: string;
  createdAt: Date | string;
  diagnoses: Diagnosis[];
  authorName?: string | null;
  encounterId?: string | null;
}

/** One Condition per diagnosis in the current (not superseded) version of an assessment. */
export const toFhirDiagnosisConditions = (a: AssessmentInput, patientId: string): FhirResource[] =>
  (a.diagnoses ?? []).map((d, index) =>
    clean({
      resourceType: 'Condition',
      id: uuidV5(`assessment:${a.assessmentId}:diagnosis:${index}`),
      meta: meta(a.createdAt),
      clinicalStatus: { coding: [{ system: CONDITION_CLINICAL, code: 'active' }] },
      verificationStatus: { coding: [{ system: CONDITION_VERIFICATION, code: d.certainty === 'confirmed' ? 'confirmed' : 'provisional' }] },
      category: [{ coding: [{ system: CONDITION_CATEGORY, code: 'encounter-diagnosis', display: 'Encounter Diagnosis' }] }],
      // Diagnosis.code has no recorded code system, so only the clinician's label is exported.
      code: { text: d.label },
      subject: ref(patientId),
      recordedDate: iso(a.createdAt),
      recorder: a.authorName ? { display: a.authorName } : undefined,
    }),
  );

// ------------------------------------------------------------------ MedicationStatement / MedicationRequest

export type MedicationRow = typeof patientMedications.$inferSelect;

export const toFhirMedicationStatement = (m: MedicationRow, patientId: string, now = new Date()): FhirResource => {
  const ended = m.endDate && new Date(m.endDate) <= now;
  const status = m.isActive ? 'active' : ended ? 'completed' : 'stopped';
  const dosageText = [m.dosage, m.frequency].filter(Boolean).join(', ');
  return clean({
    resourceType: 'MedicationStatement',
    id: m.medicationId,
    meta: meta(m.updatedAt),
    status,
    medicationCodeableConcept: { text: m.genericName && m.genericName !== m.medicationName ? `${m.medicationName} (${m.genericName})` : m.medicationName },
    subject: ref(patientId),
    effectivePeriod: m.startDate || m.endDate ? clean({ start: iso(m.startDate), end: iso(m.endDate) }) : undefined,
    dateAsserted: iso(m.createdAt),
    informationSource: m.source === 'patient' ? ref(patientId) : undefined,
    dosage: dosageText || m.route ? [clean({ text: dosageText || undefined, route: m.route ? { text: m.route } : undefined })] : undefined,
  });
};

export type PrescriptionInput = Pick<
  Prescription,
  'prescriptionId' | 'status' | 'items' | 'notes' | 'signedAt' | 'createdAt' | 'updatedAt' | 'dispensedAt' | 'validUntil' | 'catalogVersion'
> & { prescriberName?: string | null };

/** Drafts are never exported. A signed or cancelled prescription gives one MedicationRequest per item. */
export const toFhirMedicationRequests = (p: PrescriptionInput, patientId: string): FhirResource[] => {
  if (p.status === 'draft') return [];
  const status = p.status === 'cancelled' ? 'cancelled' : p.dispensedAt ? 'completed' : 'active';
  return (p.items ?? []).map((item, index) => {
    const display = [item.name, item.strength, item.form].filter(Boolean).join(' ');
    const timing = [item.dose, item.frequency, item.durationDays ? `for ${item.durationDays} days` : null].filter(Boolean).join(', ');
    return clean({
      resourceType: 'MedicationRequest',
      id: uuidV5(`prescription:${p.prescriptionId}:item:${index}`),
      meta: meta(p.updatedAt),
      identifier: [{ system: isanoSystem('prescription'), value: `${p.prescriptionId}/${index}` }],
      status,
      intent: 'order',
      medicationCodeableConcept: {
        coding: item.medicineCode ? [{ system: isanoSystem('medicines'), code: item.medicineCode, display }] : undefined,
        text: display || item.name,
      },
      subject: ref(patientId),
      authoredOn: iso(p.signedAt ?? p.createdAt),
      requester: p.prescriberName ? { display: p.prescriberName } : undefined,
      dosageInstruction: [
        clean({
          text: [timing, item.instructions].filter(Boolean).join('. ') || undefined,
          route: item.route ? { text: item.route } : undefined,
        }),
      ],
      dispenseRequest: clean({
        validityPeriod: p.validUntil ? clean({ start: iso(p.signedAt), end: iso(p.validUntil) }) : undefined,
        expectedSupplyDuration: item.durationDays ? { value: item.durationDays, unit: 'days', system: UCUM, code: 'd' } : undefined,
      }),
      note: [item.quantity ? { text: `Quantity: ${item.quantity}` } : null, p.notes ? { text: p.notes } : null].filter(Boolean),
    });
  });
};

// ------------------------------------------------------------------ vital-sign Observation

interface VitalCode { loinc: string; display: string; ucum: string; unitDisplay: string }

/** measurement type -> stored unit -> LOINC code. A type/unit pair not listed here is not given a LOINC code. */
export const VITAL_LOINC: Record<string, Record<string, VitalCode>> = {
  heart_rate: { bpm: { loinc: '8867-4', display: 'Heart rate', ucum: '/min', unitDisplay: 'beats/minute' } },
  temperature: { '°C': { loinc: '8310-5', display: 'Body temperature', ucum: 'Cel', unitDisplay: '°C' } },
  oxygen_saturation: { '%': { loinc: '59408-5', display: 'Oxygen saturation in Arterial blood by Pulse oximetry', ucum: '%', unitDisplay: '%' } },
  respiratory_rate: { 'breaths/min': { loinc: '9279-1', display: 'Respiratory rate', ucum: '/min', unitDisplay: 'breaths/minute' } },
  weight: { kg: { loinc: '29463-7', display: 'Body weight', ucum: 'kg', unitDisplay: 'kg' } },
  height: { cm: { loinc: '8302-2', display: 'Body height', ucum: 'cm', unitDisplay: 'cm' } },
  blood_glucose: {
    'mmol/L': { loinc: '15074-8', display: 'Glucose [Moles/volume] in Blood', ucum: 'mmol/L', unitDisplay: 'mmol/L' },
    'mg/dL': { loinc: '2339-0', display: 'Glucose [Mass/volume] in Blood', ucum: 'mg/dL', unitDisplay: 'mg/dL' },
  },
};
export const BP_PANEL = { loinc: '85354-9', display: 'Blood pressure panel with all children optional' };
export const BP_SYSTOLIC = { loinc: '8480-6', display: 'Systolic blood pressure' };
export const BP_DIASTOLIC = { loinc: '8462-4', display: 'Diastolic blood pressure' };
const MMHG = { unit: 'mmHg', system: UCUM, code: 'mm[Hg]' };

// The rules engine's 'urgent' and the child 'unassessed' flags have no exact interpretation code; left out.
const MEASUREMENT_INTERPRETATION: Record<string, { code: string; display: string }> = {
  normal: { code: 'N', display: 'Normal' },
  low: { code: 'L', display: 'Low' },
  high: { code: 'H', display: 'High' },
};

const vitalCategory = [{ coding: [{ system: OBS_CATEGORY, code: 'vital-signs', display: 'Vital Signs' }] }];

export const toFhirVitalObservation = (m: PatientMeasurement, patientId: string, label?: string): FhirResource => {
  const value = Number(m.value);
  const base = {
    resourceType: 'Observation',
    id: m.measurementId,
    meta: meta(m.createdAt),
    status: 'final',
    category: vitalCategory,
    subject: ref(patientId),
    effectiveDateTime: iso(m.measuredAt),
    issued: iso(m.createdAt),
    performer: m.source === 'patient' ? [ref(patientId)] : undefined,
    interpretation: MEASUREMENT_INTERPRETATION[m.flag]
      ? [{ coding: [{ system: OBS_INTERPRETATION, ...MEASUREMENT_INTERPRETATION[m.flag] }] }]
      : undefined,
    note: m.notes ? [{ text: m.notes }] : undefined,
  };

  if (m.type === 'blood_pressure' && m.unit === 'mmHg') {
    const components = [{ code: { coding: [{ system: LOINC, code: BP_SYSTOLIC.loinc, display: BP_SYSTOLIC.display }] }, valueQuantity: { value, ...MMHG } }];
    if (m.value2 !== null && m.value2 !== undefined) {
      components.push({ code: { coding: [{ system: LOINC, code: BP_DIASTOLIC.loinc, display: BP_DIASTOLIC.display }] }, valueQuantity: { value: Number(m.value2), ...MMHG } });
    }
    return clean({ ...base, code: { coding: [{ system: LOINC, code: BP_PANEL.loinc, display: BP_PANEL.display }], text: 'Blood pressure' }, component: components });
  }

  const loinc = VITAL_LOINC[m.type]?.[m.unit];
  if (loinc) {
    return clean({
      ...base,
      code: { coding: [{ system: LOINC, code: loinc.loinc, display: loinc.display }], text: label ?? loinc.display },
      valueQuantity: { value, unit: loinc.unitDisplay, system: UCUM, code: loinc.ucum },
    });
  }

  // Unknown type or a unit the LOINC code does not mean: IsanoMed's own code, unit as text only.
  return clean({
    ...base,
    code: { coding: [{ system: isanoSystem('measurement-types'), code: m.type, display: label ?? m.type }], text: label ?? m.type },
    valueQuantity: { value, unit: m.unit },
    component:
      m.value2 !== null && m.value2 !== undefined
        ? [{ code: { coding: [{ system: isanoSystem('measurement-types'), code: `${m.type}:value2` }] }, valueQuantity: { value: Number(m.value2), unit: m.unit } }]
        : undefined,
  });
};

// ------------------------------------------------------------------ laboratory Observation / DiagnosticReport

export interface LabResultInput {
  result: LabResult;
  testCode: string;
  testName: string;
  specimenType?: string | null;
}

const LAB_INTERPRETATION: Record<string, { code: string; display: string }> = {
  normal: { code: 'N', display: 'Normal' },
  low: { code: 'L', display: 'Low' },
  high: { code: 'H', display: 'High' },
  abnormal: { code: 'A', display: 'Abnormal' },
  critical: { code: 'AA', display: 'Critical abnormal' },
};

/** Only released results are exported; anything else (preliminary, superseded, discarded) returns null. */
export const toFhirLabObservation = (input: LabResultInput, patientId: string): FhirResource | null => {
  const r = input.result;
  if (r.status !== 'released') return null;
  const trimmed = r.value.trim();
  const numeric = /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : null;
  return clean({
    resourceType: 'Observation',
    id: r.resultId,
    meta: meta(r.releasedAt ?? r.enteredAt),
    status: r.version > 1 && r.correctionReason ? 'corrected' : 'final',
    category: [{ coding: [{ system: OBS_CATEGORY, code: 'laboratory', display: 'Laboratory' }] }],
    code: { coding: [{ system: isanoSystem('lab-tests'), code: input.testCode, display: input.testName }], text: input.testName },
    subject: ref(patientId),
    effectiveDateTime: iso(r.enteredAt),
    issued: iso(r.releasedAt),
    // Lab units are free text, not checked against UCUM, so no system/code is claimed.
    valueQuantity: numeric !== null ? clean({ value: numeric, unit: r.unit ?? undefined }) : undefined,
    valueString: numeric === null ? r.value : undefined,
    interpretation: r.flag && LAB_INTERPRETATION[r.flag] ? [{ coding: [{ system: OBS_INTERPRETATION, ...LAB_INTERPRETATION[r.flag] }] }] : undefined,
    referenceRange: r.referenceRange ? [{ text: r.referenceRange }] : undefined,
    method: r.method ? { text: r.method } : undefined,
    note: [r.comment ? { text: r.comment } : null, r.correctionReason ? { text: `Correction: ${r.correctionReason}` } : null].filter(Boolean),
  });
};

export const toFhirDiagnosticReport = (order: LabOrder, patientId: string, observations: FhirResource[]): FhirResource | null => {
  if (!observations.length) return null;
  const issued = observations.map((o) => o.issued as string | undefined).filter(Boolean).sort().pop();
  return clean({
    resourceType: 'DiagnosticReport',
    id: order.orderId,
    meta: meta(order.updatedAt),
    status: order.status === 'completed' ? 'final' : 'partial',
    category: [{ coding: [{ system: V2_0074, code: 'LAB', display: 'Laboratory' }] }],
    code: { text: 'Laboratory tests' },
    subject: ref(patientId),
    effectiveDateTime: iso(order.createdAt),
    issued,
    result: observations.map((o) => ref(o.id)),
  });
};

// ------------------------------------------------------------------ Encounter

export type AppointmentInput = Pick<Appointment, 'appointmentId' | 'appointmentType' | 'appointmentStatus' | 'scheduledDate' | 'scheduledTime' | 'updatedAt'> & {
  doctorName?: string | null;
};

const ENCOUNTER_STATUS: Record<string, string> = {
  scheduled: 'planned',
  confirmed: 'planned',
  rescheduled: 'planned',
  in_progress: 'in-progress',
  completed: 'finished',
  cancelled: 'cancelled',
  // R4 Encounter has no "no-show" status.
  no_show: 'cancelled',
};
const ENCOUNTER_CLASS: Record<string, Coding> = {
  telemedicine: { system: ACT_CODE, code: 'VR', display: 'virtual' },
  emergency: { system: ACT_CODE, code: 'EMER', display: 'emergency' },
};
const AMBULATORY: Coding = { system: ACT_CODE, code: 'AMB', display: 'ambulatory' };

/** Appointment times are local Kigali time (UTC+2), as in the health timeline. */
const appointmentStart = (date: string, time: string) => iso(`${date}T${time.length === 5 ? `${time}:00` : time}+02:00`);

export const toFhirEncounter = (a: AppointmentInput, patientId: string): FhirResource =>
  clean({
    resourceType: 'Encounter',
    id: a.appointmentId,
    meta: meta(a.updatedAt),
    status: ENCOUNTER_STATUS[a.appointmentStatus] ?? 'unknown',
    class: ENCOUNTER_CLASS[a.appointmentType] ?? AMBULATORY,
    type: [{ coding: [{ system: isanoSystem('appointment-types'), code: a.appointmentType, display: a.appointmentType.replace(/_/g, ' ') }] }],
    subject: ref(patientId),
    participant: a.doctorName ? [{ individual: { display: a.doctorName } }] : undefined,
    period: { start: appointmentStart(String(a.scheduledDate), String(a.scheduledTime)) },
  });

// ------------------------------------------------------------------ The doctor's consultation history (EMR step 4)

/** A history item recorded by a doctor in a consultation (history_items), entered-in-error ones left out. */
export interface DoctorHistoryInput {
  itemId: string;
  type: 'allergy' | 'medical' | 'surgical' | 'medication' | 'other';
  detail: string;
  status: 'active' | 'resolved';
  /** Recorded or confirmed in a signed consultation. */
  signed: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
}

/**
 * Allergies -> AllergyIntolerance, medical -> Condition (problem list), medicines -> MedicationStatement.
 * Surgical and other history are not exported (like past surgeries in the old table). Items not yet in a
 * signed consultation are 'unconfirmed'.
 */
export const toFhirDoctorHistory = (h: DoctorHistoryInput, patientId: string): FhirResource | null => {
  if (h.type === 'allergy')
    return clean({
      resourceType: 'AllergyIntolerance',
      id: h.itemId,
      meta: meta(h.updatedAt),
      clinicalStatus: { coding: [{ system: ALLERGY_CLINICAL, code: h.status === 'resolved' ? 'resolved' : 'active' }] },
      verificationStatus: { coding: [{ system: ALLERGY_VERIFICATION, code: h.signed ? 'confirmed' : 'unconfirmed' }] },
      code: { text: h.detail },
      patient: ref(patientId),
      recordedDate: iso(h.createdAt),
    });
  if (h.type === 'medical')
    return clean({
      resourceType: 'Condition',
      id: h.itemId,
      meta: meta(h.updatedAt),
      clinicalStatus: { coding: [{ system: CONDITION_CLINICAL, code: h.status === 'resolved' ? 'resolved' : 'active' }] },
      verificationStatus: { coding: [{ system: CONDITION_VERIFICATION, code: h.signed ? 'confirmed' : 'unconfirmed' }] },
      category: [{ coding: [{ system: CONDITION_CATEGORY, code: 'problem-list-item', display: 'Problem List Item' }] }],
      code: { text: h.detail },
      subject: ref(patientId),
      recordedDate: iso(h.createdAt),
    });
  if (h.type === 'medication')
    return clean({
      resourceType: 'MedicationStatement',
      id: h.itemId,
      meta: meta(h.updatedAt),
      status: h.status === 'resolved' ? 'stopped' : 'active',
      medicationCodeableConcept: { text: h.detail },
      subject: ref(patientId),
      dateAsserted: iso(h.createdAt),
    });
  return null;
};

// ------------------------------------------------------------------ Bundle

export interface RecordInput {
  patient: PatientInput;
  allergies: AllergyRow[];
  history: HistoryRow[];
  assessments: AssessmentInput[];
  medications: MedicationRow[];
  prescriptions: PrescriptionInput[];
  measurements: PatientMeasurement[];
  measurementLabels?: Record<string, string>;
  labOrders: { order: LabOrder; results: LabResultInput[] }[];
  appointments: AppointmentInput[];
  /** The doctor's consultation history; old rows it replaced must already be left out of the lists above. */
  doctorHistory?: DoctorHistoryInput[];
}

export const buildBundle = (input: RecordInput, now = new Date()): Bundle => {
  const pid = input.patient.userId;
  const resources: FhirResource[] = [toFhirPatient(input.patient)];

  resources.push(...input.allergies.map((a) => toFhirAllergy(a, pid)));
  resources.push(...input.history.filter(isExportableCondition).map((h) => toFhirHistoryCondition(h, pid)));
  resources.push(...input.assessments.flatMap((a) => toFhirDiagnosisConditions(a, pid)));
  resources.push(...input.medications.map((m) => toFhirMedicationStatement(m, pid, now)));
  resources.push(...(input.doctorHistory ?? []).map((h) => toFhirDoctorHistory(h, pid)).filter((r): r is FhirResource => r !== null));
  resources.push(...input.prescriptions.flatMap((p) => toFhirMedicationRequests(p, pid)));
  resources.push(...input.measurements.map((m) => toFhirVitalObservation(m, pid, input.measurementLabels?.[m.type])));
  for (const { order, results } of input.labOrders) {
    const observations = results.map((r) => toFhirLabObservation(r, pid)).filter((o): o is FhirResource => o !== null);
    const report = toFhirDiagnosticReport(order, pid, observations);
    if (report) resources.push(report, ...observations);
  }
  resources.push(...input.appointments.map((a) => toFhirEncounter(a, pid)));

  const stamp = now.toISOString();
  return {
    resourceType: 'Bundle',
    id: randomUUID(),
    meta: { lastUpdated: stamp },
    identifier: { system: EXPORT_IDENTIFIER_SYSTEM, value: randomUUID() },
    type: 'collection',
    timestamp: stamp,
    entry: resources.map((resource) => ({ fullUrl: fullUrl(resource.id), resource })),
  };
};
