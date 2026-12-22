import {
  buildBundle,
  isanoSystem,
  toFhirLabObservation,
  toFhirMedicationRequests,
  toFhirVitalObservation,
  type Bundle,
  type FhirResource,
  type RecordInput,
} from '../services/fhir-mapping';
import { assertCanExportRecord, currentAssessments } from '../services/fhir.service';
import { AuthorizationError } from '../utils/errors';
import type { LabOrder, LabResult, PatientMeasurement, Prescription } from '../db/schemas';

// CC11 / PA09: FHIR R4 export mapping and authorization tests. No database.

const PATIENT = '11111111-1111-4111-8111-111111111111';
const PATIENT_ROW = '22222222-2222-4222-8222-222222222222';
const DOCTOR = '33333333-3333-4333-8333-333333333333';
const T = new Date('2026-06-01T08:00:00Z');
const NOW = new Date('2026-12-22T10:00:00Z');

// ------------------------------------------------------------------ structural validator

const LOINC = 'http://loinc.org';

/** Every { reference: string } anywhere inside a value. */
const collectReferences = (value: unknown, out: string[] = []): string[] => {
  if (Array.isArray(value)) value.forEach((v) => collectReferences(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'reference' && typeof v === 'string') out.push(v);
      else collectReferences(v, out);
    }
  }
  return out;
};

/** Every object inside a "coding" array. */
const collectCodings = (value: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] => {
  if (Array.isArray(value)) value.forEach((v) => collectCodings(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'coding' && Array.isArray(v)) out.push(...(v as Record<string, unknown>[]));
      collectCodings(v, out);
    }
  }
  return out;
};

const REQUIRED: Record<string, string[]> = {
  Patient: [],
  Observation: ['status', 'code', 'subject'],
  AllergyIntolerance: ['patient'],
  Condition: ['subject'],
  MedicationRequest: ['status', 'intent', 'subject', 'medicationCodeableConcept'],
  MedicationStatement: ['status', 'subject', 'medicationCodeableConcept'],
  Encounter: ['status', 'class'],
  DiagnosticReport: ['status', 'code'],
};

/** Returns a list of problems; empty means the bundle passed. */
export const validateBundle = (bundle: Bundle): string[] => {
  const problems: string[] = [];
  if (bundle.resourceType !== 'Bundle') problems.push('not a Bundle');
  if (bundle.type !== 'collection') problems.push('Bundle.type must be collection');
  if (!bundle.timestamp) problems.push('Bundle.timestamp missing');
  if (bundle.identifier?.system !== 'https://isanomed.org/fhir/export' || !bundle.identifier?.value) problems.push('Bundle.identifier missing');
  const urls = new Set<string>();
  for (const entry of bundle.entry) {
    const r = entry.resource;
    if (!r.resourceType) problems.push(`${entry.fullUrl}: no resourceType`);
    if (!r.id) problems.push(`${entry.fullUrl}: no id`);
    if (!/^[0-9a-f-]{36}$/.test(r.id)) problems.push(`${r.resourceType}/${r.id}: id is not a UUID`);
    if (entry.fullUrl !== `urn:uuid:${r.id}`) problems.push(`${r.resourceType}/${r.id}: fullUrl does not match id`);
    if (urls.has(entry.fullUrl)) problems.push(`duplicate fullUrl ${entry.fullUrl}`);
    urls.add(entry.fullUrl);
    if (!r.meta?.lastUpdated) problems.push(`${r.resourceType}/${r.id}: meta.lastUpdated missing`);
    const required = REQUIRED[r.resourceType];
    if (!required) problems.push(`unexpected resourceType ${r.resourceType}`);
    for (const field of required ?? []) if (r[field] === undefined) problems.push(`${r.resourceType}/${r.id}: ${field} missing`);
    if (r.resourceType === 'Encounter' && !(r.class as Record<string, unknown>)?.code) problems.push(`Encounter/${r.id}: class has no code`);
    if (r.resourceType === 'Condition' && !r.clinicalStatus) problems.push(`Condition/${r.id}: clinicalStatus missing`);
    for (const c of collectCodings(r)) if (!c.system || !c.code) problems.push(`${r.resourceType}/${r.id}: coding without system or code`);
  }
  for (const entry of bundle.entry) {
    for (const reference of collectReferences(entry.resource)) {
      if (!urls.has(reference)) problems.push(`${entry.resource.resourceType}/${entry.resource.id}: unresolved reference ${reference}`);
    }
  }
  return problems;
};

const byType = (bundle: Bundle, type: string) => bundle.entry.map((e) => e.resource).filter((r) => r.resourceType === type);

// ------------------------------------------------------------------ fixtures

const measurement = (over: Partial<PatientMeasurement>): PatientMeasurement => ({
  measurementId: '44444444-4444-4444-8444-000000000001',
  patientUserId: PATIENT,
  type: 'heart_rate',
  value: '72.00',
  value2: null,
  unit: 'bpm',
  flag: 'normal',
  measuredAt: T,
  source: 'patient',
  recordedBy: PATIENT,
  notes: null,
  createdAt: T,
  ...over,
});

const prescription = (over: Partial<Prescription>): Prescription => ({
  prescriptionId: '55555555-5555-4555-8555-000000000001',
  patientUserId: PATIENT,
  prescriberUserId: DOCTOR,
  caseId: null,
  status: 'signed',
  items: [
    { medicineCode: 'amoxicillin-500mg-cap', name: 'Amoxicillin', form: 'capsule', strength: '500 mg', route: 'oral', dose: '1 capsule', frequency: 'three times a day', durationDays: 5, quantity: '15 capsules', instructions: null },
    { medicineCode: 'paracetamol-500mg-tab', name: 'Paracetamol', form: 'tablet', strength: '500 mg', route: 'oral', dose: '2 tablets', frequency: 'as needed', durationDays: 3, quantity: '12 tablets', instructions: 'Max 8 tablets a day' },
  ],
  notes: null,
  catalogVersion: 'medicines@0.1.0',
  signedAt: T,
  validUntil: null,
  contentHash: null,
  signature: null,
  verificationCode: null,
  cancelledAt: null,
  cancelledBy: null,
  cancelReason: null,
  dispensedOrderId: null,
  dispensedAt: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});

const labOrder = (over: Partial<LabOrder> = {}): LabOrder => ({
  orderId: '66666666-6666-4666-8666-000000000001',
  facilityId: '77777777-7777-4777-8777-000000000001',
  patientUserId: PATIENT,
  orderedBy: DOCTOR,
  caseId: null,
  priority: 'routine',
  clinicalNote: null,
  status: 'completed',
  decisionReason: null,
  decidedBy: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});

const labResult = (over: Partial<LabResult>): LabResult => ({
  resultId: '88888888-8888-4888-8888-000000000001',
  itemId: '99999999-9999-4999-8999-000000000001',
  version: 1,
  value: '13.5',
  unit: 'g/dL',
  referenceRange: '12-16',
  flag: 'normal',
  method: 'Analyser',
  comment: null,
  correctionReason: null,
  status: 'released',
  enteredBy: DOCTOR,
  enteredAt: T,
  releasedBy: DOCTOR,
  releasedAt: T,
  ...over,
});

const record = (): RecordInput => ({
  patient: {
    userId: PATIENT,
    email: 'patient@example.org',
    phoneNumber: '+250788000000',
    firstName: 'Aline',
    lastName: 'Uwase',
    dateOfBirth: '1990-04-02',
    gender: 'female',
    address: 'Kigali',
    medicalRecordNumber: 'MRN-0001',
    updatedAt: T,
  },
  allergies: [
    {
      allergyId: 'a0000000-0000-4000-8000-000000000001',
      patientId: PATIENT_ROW,
      allergenType: 'drug',
      allergenName: 'Penicillin',
      reactionSeverity: 'severe',
      symptoms: '["rash","swelling"]',
      firstOccurrence: null,
      lastOccurrence: null,
      treatmentNotes: null,
      verifiedByDoctor: true,
      source: 'patient',
      verificationStatus: 'verified',
      verifiedBy: DOCTOR,
      verifiedAt: T,
      createdAt: T,
      updatedAt: T,
    },
  ],
  history: [
    {
      historyId: 'b0000000-0000-4000-8000-000000000001',
      patientId: PATIENT_ROW,
      conditionType: 'chronic_condition',
      conditionName: 'Asthma',
      conditionCode: 'CA23',
      severity: 'moderate',
      onsetDate: new Date('2010-01-01'),
      resolvedDate: null,
      notes: null,
      documentedBy: PATIENT,
      source: 'patient',
      verificationStatus: 'unverified',
      verifiedBy: null,
      verifiedAt: null,
      createdAt: T,
      updatedAt: T,
    },
    {
      historyId: 'b0000000-0000-4000-8000-000000000002',
      patientId: PATIENT_ROW,
      conditionType: 'family_history',
      conditionName: 'Diabetes (mother)',
      conditionCode: null,
      severity: null,
      onsetDate: null,
      resolvedDate: null,
      notes: null,
      documentedBy: PATIENT,
      source: 'patient',
      verificationStatus: 'unverified',
      verifiedBy: null,
      verifiedAt: null,
      createdAt: T,
      updatedAt: T,
    },
  ],
  assessments: [
    { assessmentId: 'c0000000-0000-4000-8000-000000000001', createdAt: T, authorName: 'Jean Doe', diagnoses: [{ label: 'Acute sinusitis', code: 'X1', certainty: 'provisional' }] },
  ],
  medications: [
    {
      medicationId: 'd0000000-0000-4000-8000-000000000001',
      patientId: PATIENT_ROW,
      medicationName: 'Salbutamol inhaler',
      genericName: 'Salbutamol',
      dosage: '100 mcg',
      frequency: 'as needed',
      route: 'inhalation',
      startDate: new Date('2020-01-01'),
      endDate: null,
      prescribedBy: null,
      pharmacyFilled: null,
      adherenceScore: null,
      sideEffects: null,
      isActive: true,
      source: 'patient',
      verificationStatus: 'unverified',
      verifiedBy: null,
      verifiedAt: null,
      createdAt: T,
      updatedAt: T,
    },
  ],
  prescriptions: [
    { ...prescription({}), prescriberName: 'Jean Doe' },
    { ...prescription({ prescriptionId: '55555555-5555-4555-8555-000000000002', status: 'draft' }), prescriberName: 'Jean Doe' },
  ],
  measurements: [
    measurement({}),
    measurement({ measurementId: '44444444-4444-4444-8444-000000000002', type: 'blood_pressure', value: '128.00', value2: '84.00', unit: 'mmHg' }),
    measurement({ measurementId: '44444444-4444-4444-8444-000000000003', type: 'blood_glucose', value: '5.40', unit: 'mmol/L' }),
  ],
  labOrders: [
    {
      order: labOrder(),
      results: [
        { result: labResult({}), testCode: 'HB', testName: 'Haemoglobin' },
        { result: labResult({ resultId: '88888888-8888-4888-8888-000000000002', status: 'preliminary', releasedAt: null, releasedBy: null }), testCode: 'WBC', testName: 'White cell count' },
      ],
    },
    // An order with nothing released gives no DiagnosticReport.
    { order: labOrder({ orderId: '66666666-6666-4666-8666-000000000002', status: 'in_progress' }), results: [{ result: labResult({ resultId: '88888888-8888-4888-8888-000000000003', status: 'preliminary', releasedAt: null }), testCode: 'CRP', testName: 'C-reactive protein' }] },
  ],
  appointments: [
    { appointmentId: 'e0000000-0000-4000-8000-000000000001', appointmentType: 'telemedicine', appointmentStatus: 'completed', scheduledDate: '2026-05-20', scheduledTime: '09:30:00', updatedAt: T, doctorName: 'Dr. Jean Doe' },
    { appointmentId: 'e0000000-0000-4000-8000-000000000002', appointmentType: 'consultation', appointmentStatus: 'no_show', scheduledDate: '2026-04-01', scheduledTime: '14:00:00', updatedAt: T },
  ],
});

// ------------------------------------------------------------------ mapping tests

describe('FHIR export bundle (CC11 / PA09)', () => {
  const bundle = buildBundle(record(), NOW);

  it('passes the structural validator', () => {
    expect(validateBundle(bundle)).toEqual([]);
  });

  it('is a collection bundle with an export identifier and the current timestamp', () => {
    expect(bundle.type).toBe('collection');
    expect(bundle.timestamp).toBe(NOW.toISOString());
    expect(bundle.identifier.system).toBe('https://isanomed.org/fhir/export');
    expect(buildBundle(record(), NOW).identifier.value).not.toBe(bundle.identifier.value);
  });

  it('maps patient demographics', () => {
    const [patient] = byType(bundle, 'Patient');
    expect(patient.id).toBe(PATIENT);
    expect(patient).toMatchObject({ gender: 'female', birthDate: '1990-04-02', name: [{ family: 'Uwase', given: ['Aline'] }] });
    expect(patient.identifier).toEqual([{ system: 'https://isanomed.org/fhir/sid/medical-record-number', value: 'MRN-0001' }]);
  });

  it('maps allergies with patient reference and verification', () => {
    const [allergy] = byType(bundle, 'AllergyIntolerance');
    expect(allergy.patient).toEqual({ reference: `urn:uuid:${PATIENT}` });
    expect(allergy.category).toEqual(['medication']);
    expect((allergy.verificationStatus as any).coding[0].code).toBe('confirmed');
    expect((allergy.reaction as any)[0].manifestation).toEqual([{ text: 'rash' }, { text: 'swelling' }]);
  });

  it('exports chronic conditions and diagnoses as Condition, without inventing codings', () => {
    const conditions = byType(bundle, 'Condition');
    expect(conditions.map((c) => (c.code as any).text).sort()).toEqual(['Acute sinusitis', 'Asthma']);
    for (const c of conditions) expect((c.code as any).coding).toBeUndefined();
    const diagnosis = conditions.find((c) => (c.code as any).text === 'Acute sinusitis');
    expect((diagnosis.verificationStatus as any).coding[0].code).toBe('provisional');
  });

  it('gives stable ids for derived resources', () => {
    const again = buildBundle(record(), NOW);
    const ids = (b: Bundle) => b.entry.map((e) => e.resource.id).sort();
    expect(ids(again)).toEqual(ids(bundle));
  });

  it('maps medications and signed prescriptions; drafts are excluded', () => {
    expect(byType(bundle, 'MedicationStatement')).toHaveLength(1);
    const requests = byType(bundle, 'MedicationRequest');
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.status === 'active' && r.intent === 'order')).toBe(true);
    expect((requests[0].medicationCodeableConcept as any).coding[0]).toMatchObject({ system: isanoSystem('medicines'), code: 'amoxicillin-500mg-cap' });
    expect(toFhirMedicationRequests({ ...prescription({ status: 'draft' }) }, PATIENT)).toEqual([]);
    expect(toFhirMedicationRequests({ ...prescription({ status: 'cancelled' }) }, PATIENT)[0].status).toBe('cancelled');
  });

  it('maps the blood pressure panel with systolic and diastolic components in mm[Hg]', () => {
    const bp = byType(bundle, 'Observation').find((o) => (o.code as any).coding[0].code === '85354-9');
    expect(bp).toBeDefined();
    expect((bp.category as any)[0].coding[0].code).toBe('vital-signs');
    expect(bp.valueQuantity).toBeUndefined();
    const components = bp.component as any[];
    expect(components).toHaveLength(2);
    expect(components[0].code.coding[0]).toMatchObject({ system: LOINC, code: '8480-6' });
    expect(components[1].code.coding[0]).toMatchObject({ system: LOINC, code: '8462-4' });
    for (const c of components) expect(c.valueQuantity).toMatchObject({ system: 'http://unitsofmeasure.org', code: 'mm[Hg]', unit: 'mmHg' });
    expect(components.map((c) => c.valueQuantity.value)).toEqual([128, 84]);
  });

  it.each([
    ['heart_rate', 'bpm', '8867-4', '/min'],
    ['temperature', '°C', '8310-5', 'Cel'],
    ['weight', 'kg', '29463-7', 'kg'],
    ['height', 'cm', '8302-2', 'cm'],
    ['oxygen_saturation', '%', '59408-5', '%'],
    ['respiratory_rate', 'breaths/min', '9279-1', '/min'],
    ['blood_glucose', 'mmol/L', '15074-8', 'mmol/L'],
    ['blood_glucose', 'mg/dL', '2339-0', 'mg/dL'],
  ])('maps %s in %s to LOINC %s with UCUM %s', (type, unit, loinc, ucum) => {
    const obs = toFhirVitalObservation(measurement({ type, unit, value: '50.00' }), PATIENT);
    expect((obs.code as any).coding[0]).toMatchObject({ system: LOINC, code: loinc });
    expect(obs.valueQuantity).toMatchObject({ value: 50, system: 'http://unitsofmeasure.org', code: ucum });
  });

  it('does not give a LOINC code when the stored unit does not match', () => {
    const obs = toFhirVitalObservation(measurement({ type: 'weight', unit: 'lb' }), PATIENT);
    expect((obs.code as any).coding[0].system).toBe(isanoSystem('measurement-types'));
    expect((obs.valueQuantity as any).system).toBeUndefined();
  });

  it('exports released lab results only, with a DiagnosticReport per order that has any', () => {
    const labs = byType(bundle, 'Observation').filter((o) => (o.category as any)[0].coding[0].code === 'laboratory');
    expect(labs.map((o) => o.id)).toEqual(['88888888-8888-4888-8888-000000000001']);
    expect(labs[0]).toMatchObject({ status: 'final', valueQuantity: { value: 13.5, unit: 'g/dL' } });
    expect((labs[0].code as any).coding[0]).toMatchObject({ system: isanoSystem('lab-tests'), code: 'HB', display: 'Haemoglobin' });
    const reports = byType(bundle, 'DiagnosticReport');
    expect(reports).toHaveLength(1);
    expect(reports[0].result).toEqual([{ reference: 'urn:uuid:88888888-8888-4888-8888-000000000001' }]);
    for (const status of ['preliminary', 'superseded', 'discarded'] as const) {
      expect(toFhirLabObservation({ result: labResult({ status }), testCode: 'HB', testName: 'Haemoglobin' }, PATIENT)).toBeNull();
    }
  });

  it('marks a released correction as corrected and keeps text values as strings', () => {
    const obs = toFhirLabObservation({ result: labResult({ version: 2, correctionReason: 'Transcription error', value: 'Positive', unit: null }), testCode: 'MAL', testName: 'Malaria RDT' }, PATIENT);
    expect(obs).toMatchObject({ status: 'corrected', valueString: 'Positive' });
    expect(obs.valueQuantity).toBeUndefined();
  });

  it('maps appointments to Encounters with status and class', () => {
    const encounters = byType(bundle, 'Encounter');
    const tele = encounters.find((e) => e.id === 'e0000000-0000-4000-8000-000000000001');
    expect(tele).toMatchObject({ status: 'finished', class: { code: 'VR' }, period: { start: '2026-05-20T07:30:00.000Z' } });
    const missed = encounters.find((e) => e.id === 'e0000000-0000-4000-8000-000000000002');
    expect(missed).toMatchObject({ status: 'cancelled', class: { code: 'AMB' } });
  });

  it('never includes draft or unreleased content', () => {
    const json = JSON.stringify(bundle);
    expect(json).not.toContain('55555555-5555-4555-8555-000000000002');
    expect(json).not.toContain('88888888-8888-4888-8888-000000000002');
    expect(json).not.toContain('88888888-8888-4888-8888-000000000003');
    expect(json).not.toContain('66666666-6666-4666-8666-000000000002');
    expect(json).not.toContain('White cell count');
    expect(json).not.toContain('C-reactive protein');
  });

  it('the validator catches broken bundles', () => {
    const broken: Bundle = JSON.parse(JSON.stringify(bundle));
    const obs = broken.entry.find((e) => e.resource.resourceType === 'Observation').resource as FhirResource;
    obs.subject = { reference: 'urn:uuid:00000000-0000-4000-8000-000000000000' };
    delete obs.status;
    const enc = broken.entry.find((e) => e.resource.resourceType === 'Encounter').resource as FhirResource;
    delete enc.class;
    const problems = validateBundle(broken);
    expect(problems.some((p) => p.includes('unresolved reference'))).toBe(true);
    expect(problems.some((p) => p.includes('status missing'))).toBe(true);
    expect(problems.some((p) => p.includes('class missing'))).toBe(true);
  });
});

describe('currentAssessments', () => {
  it('drops assessments replaced by an amendment', () => {
    const rows = [
      { assessmentId: 'a1', supersedes: null },
      { assessmentId: 'a2', supersedes: 'a1' },
      { assessmentId: 'b1', supersedes: null },
    ];
    expect(currentAssessments(rows).map((r) => r.assessmentId)).toEqual(['a2', 'b1']);
  });
});

// ------------------------------------------------------------------ authorization

describe('assertCanExportRecord', () => {
  const allow = jest.fn(async () => undefined);
  const deny = jest.fn(async () => {
    throw new AuthorizationError('no');
  });

  beforeEach(() => {
    allow.mockImplementation(async () => undefined);
    deny.mockImplementation(async () => {
      throw new AuthorizationError('no');
    });
  });

  it('lets a patient export their own record without a care check', async () => {
    await expect(assertCanExportRecord({ userId: PATIENT, userType: 'patient' }, PATIENT, deny)).resolves.toBeUndefined();
    expect(deny).not.toHaveBeenCalled();
  });

  it("refuses a patient another patient's record (even as a sponsor)", async () => {
    await expect(assertCanExportRecord({ userId: PATIENT, userType: 'patient' }, DOCTOR, allow)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it.each(['doctor', 'nurse'])('lets a %s export when medical-record access allows it', async (userType) => {
    await expect(assertCanExportRecord({ userId: DOCTOR, userType }, PATIENT, allow)).resolves.toBeUndefined();
    expect(allow).toHaveBeenCalledWith({ userId: DOCTOR, userType }, PATIENT);
  });

  it.each(['doctor', 'nurse'])('refuses a %s without medical-record access', async (userType) => {
    await expect(assertCanExportRecord({ userId: DOCTOR, userType }, PATIENT, deny)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it.each(['admin', 'super_admin', 'sponsor', 'staff'])('refuses %s even when record access would allow it', async (userType) => {
    await expect(assertCanExportRecord({ userId: DOCTOR, userType }, PATIENT, allow)).rejects.toBeInstanceOf(AuthorizationError);
    expect(allow).not.toHaveBeenCalled();
  });
});
