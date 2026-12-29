// P0 (29 Dec 2026): allergies, medicines and conditions a doctor records in the consultation (history_items)
// must protect the patient everywhere. One source of truth: src/services/emr/current-history.ts. These tests
// run the real consumers on a fake database (rows per table; WHERE clauses are not evaluated, so every row
// belongs to the one test patient).

import fs from 'fs';
import os from 'os';
import path from 'path';

const tableRows = new Map<unknown, unknown[]>();

jest.mock('../config/database', () => {
  const chain = (rowsFor: () => unknown[]) => {
    const self: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy', 'groupBy']) self[m] = () => self;
    self.limit = async () => rowsFor();
    self.then = (resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rowsFor()).then(resolve, reject);
    return self;
  };
  return { db: { select: () => ({ from: (table: unknown) => chain(() => tableRows.get(table) ?? []) }) } };
});
jest.mock('../services/dispatch.service', () => ({ assertDispatchConfirmed: jest.fn(), caseDispatches: async () => [], patientDispatchView: jest.fn() }));
jest.mock('../services/notify.service', () => ({ notify: jest.fn(async () => ({ notificationId: null, deliveries: [] })), notifyAddress: jest.fn() }));

import { config } from '../config/env';
import {
  consultations,
  emergencyCases,
  historyItems,
  patientAllergies,
  patientMedicalHistory,
  patientMedications,
  patients,
  prescriptions,
  userProfiles,
  users,
} from '../db/schemas';
import { allergyLabel, currentAllergies, currentConditions, currentHistory, currentMedications } from '../services/emr/current-history';
import { checkForPatient, clearMedicationRuleCache, patientMedicationFacts, requireOverrideIfSerious } from '../services/medication-safety.service';
import { clearEngineContentCache, proposeTreatment } from '../services/engine.service';
import { getCase } from '../services/emergency.service';
import { composeCard } from '../services/patient-wellbeing.service';
import { activeMedicines, allergiesOf } from '../services/isano.service';
import { buildBundle } from '../services/fhir-mapping';
import { loadRecord } from '../services/fhir.service';
import { PatientService } from '../services/patient.service';
import { getTimeline } from '../services/patient-record.service';
import { historyKey, logDose, medicineSchedule, parseMedicineKey, resolveMedicine } from '../services/medicines.service';

const P = '11111111-1111-4111-8111-111111111111';
const PID = '22222222-2222-4222-8222-222222222222';
const DRAFT = '33333333-3333-4333-8333-333333333333';
const SIGNED = '44444444-4444-4444-8444-444444444444';
const IBU = 'ibuprofen-400mg-tab';
const t0 = new Date('2026-12-01T08:00:00Z');

let seq = 0;
const item = (over: Record<string, unknown>) => ({
  itemId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(++seq).padStart(12, '0')}`,
  patientUserId: P,
  type: 'allergy',
  detail: 'Ibuprofen - rash',
  status: 'active',
  sourceConsultationId: DRAFT,
  recordedBy: 'doc',
  lastConfirmedAt: t0,
  lastConfirmedBy: 'doc',
  lastConfirmedConsultationId: DRAFT,
  importedFrom: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});
const legacyAllergy = (over: Record<string, unknown> = {}) => ({
  allergyId: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001',
  patientId: PID,
  allergenType: 'drug',
  allergenName: 'Penicillin',
  reactionSeverity: 'severe',
  symptoms: null,
  firstOccurrence: null,
  lastOccurrence: null,
  treatmentNotes: null,
  verifiedByDoctor: true,
  source: 'clinician',
  verificationStatus: 'verified',
  verifiedBy: null,
  verifiedAt: null,
  sourceDocumentId: null,
  createdAt: t0,
  updatedAt: t0,
  ...over,
});

const reset = (rows: { items?: unknown[]; allergies?: unknown[]; history?: unknown[]; medications?: unknown[] } = {}) => {
  tableRows.clear();
  tableRows.set(patients, [{ patientId: PID, userId: P, bloodType: 'O+', medicalRecordNumber: 'MRN-T' }]);
  // The fake ignores projections, so consultation rows carry the projected names.
  tableRows.set(consultations, [
    { id: DRAFT, status: 'draft' },
    { id: SIGNED, status: 'signed' },
  ]);
  tableRows.set(historyItems, rows.items ?? []);
  tableRows.set(patientAllergies, rows.allergies ?? []);
  tableRows.set(patientMedicalHistory, rows.history ?? []);
  tableRows.set(patientMedications, rows.medications ?? []);
  tableRows.set(users, [{ userId: P, userType: 'patient', email: 'p@test', phoneNumber: null, firstName: 'Test', lastName: 'Patient', dateOfBirth: '1990-05-05', gender: 'male', address: null, profileUpdatedAt: t0, userUpdatedAt: t0, phone: null }]);
  tableRows.set(userProfiles, [{ dob: '1990-05-05', gender: 'male', f: 'Test', l: 'Patient', firstName: 'Test', lastName: 'Patient' }]);
};

describe('one source of truth for current allergies, medicines and conditions', () => {
  beforeEach(() => reset());

  it('counts an active doctor item recorded in a DRAFT consultation, marked pending signature', async () => {
    reset({ items: [item({})] });
    const a = await currentAllergies(P);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ text: 'Ibuprofen - rash', origin: 'consultation', pendingSignature: true, verified: false });
  });

  it('a signed consultation (recording or confirming) makes the item verified', async () => {
    reset({ items: [item({ lastConfirmedConsultationId: SIGNED })] });
    expect((await currentAllergies(P))[0]).toMatchObject({ pendingSignature: false, verified: true });
  });

  it('resolved and entered-in-error items never count; sexual history is never returned', async () => {
    reset({
      items: [
        item({ status: 'resolved' }),
        item({ status: 'entered_in_error', detail: 'Aspirin' }),
        item({ type: 'sexual', detail: 'private' }),
        item({ type: 'medical', detail: 'Hypertension' }),
      ],
    });
    const h = await currentHistory(P);
    expect(h.allergies).toEqual([]);
    expect(h.conditions.map((c) => c.text)).toEqual(['Hypertension']);
    expect(h.doctorItems.some((i) => i.type === 'sexual')).toBe(false);
  });

  it('earlier records count until a doctor brings them in; then the doctor item replaces them (once)', async () => {
    const old = legacyAllergy();
    reset({ allergies: [old] });
    expect((await currentAllergies(P)).map(allergyLabel)).toEqual(['Penicillin (severe)']);

    reset({ allergies: [old], items: [item({ detail: 'Penicillin - anaphylaxis', importedFrom: `patient_allergies:${old.allergyId}` })] });
    expect((await currentAllergies(P)).map((a) => a.text)).toEqual(['Penicillin - anaphylaxis']);

    // Brought in, then resolved by the doctor: the old row is superseded and does not come back.
    reset({ allergies: [old], items: [item({ status: 'resolved', importedFrom: `patient_allergies:${old.allergyId}` })] });
    expect(await currentAllergies(P)).toEqual([]);
  });

  it('old medicines count only while active and not ended; old history maps by type; family history is not the patient', async () => {
    reset({
      medications: [
        { medicationId: 'm1', patientId: PID, medicationName: 'Metformin', genericName: null, dosage: '500 mg', frequency: 'twice daily', isActive: true, endDate: null, verificationStatus: 'verified', createdAt: t0, updatedAt: t0 },
        { medicationId: 'm2', patientId: PID, medicationName: 'Stopped', isActive: false, endDate: null, createdAt: t0, updatedAt: t0 },
        { medicationId: 'm3', patientId: PID, medicationName: 'Ended', isActive: true, endDate: new Date('2020-01-01'), createdAt: t0, updatedAt: t0 },
      ],
      history: [
        { historyId: 'h1', conditionType: 'allergy', conditionName: 'Sulfa', resolvedDate: null, createdAt: t0, updatedAt: t0 },
        { historyId: 'h2', conditionType: 'chronic_condition', conditionName: 'Asthma', resolvedDate: null, createdAt: t0, updatedAt: t0 },
        { historyId: 'h3', conditionType: 'chronic_condition', conditionName: 'Old', resolvedDate: t0, createdAt: t0, updatedAt: t0 },
        { historyId: 'h4', conditionType: 'family_history', conditionName: 'Diabetes (mother)', resolvedDate: null, createdAt: t0, updatedAt: t0 },
      ],
      items: [item({ type: 'medication', detail: 'Amlodipine 5 mg daily' })],
    });
    expect((await currentMedications(P)).map((m) => m.text).sort()).toEqual(['Amlodipine 5 mg daily', 'Metformin']);
    expect((await currentAllergies(P)).map((a) => a.text)).toEqual(['Sulfa']);
    expect((await currentConditions(P)).map((c) => c.text)).toEqual(['Asthma']);
  });
});

describe('consumers read the doctor-recorded history', () => {
  beforeEach(() => {
    reset({ items: [item({})] });
    tableRows.set(prescriptions, []);
  });

  it('medication safety (prescribe and dispense): ibuprofen gives the serious allergy conflict, needing a reason', async () => {
    const facts = await patientMedicationFacts(P);
    expect(facts.allergies).toEqual(['Ibuprofen - rash']);
    const check = await checkForPatient(P, [IBU]);
    expect(check.status).toBe('checked');
    expect(check.highestSeverity).toBe('serious');
    expect(check.findings.some((f) => f.medicineCode === IBU && f.check.startsWith('allergy'))).toBe(true);
    expect(() => requireOverrideIfSerious(check, '')).toThrow(expect.objectContaining({ code: 'MEDICATION_SAFETY_OVERRIDE_REQUIRED' }));
    expect(() => requireOverrideIfSerious(check, 'Tolerated before; patient agrees')).not.toThrow();
  });

  it('medication safety: an allergy entered in error no longer blocks', async () => {
    reset({ items: [item({ status: 'entered_in_error' })] });
    tableRows.set(prescriptions, []);
    expect((await checkForPatient(P, [IBU])).findings).toEqual([]);
  });

  it('medication safety: doctor-recorded current medicines are checked for duplicates', async () => {
    reset({ items: [item({ type: 'medication', detail: 'Ibuprofen 400 mg when needed' })] });
    tableRows.set(prescriptions, []);
    const check = await checkForPatient(P, [IBU]);
    expect(check.findings.some((f) => f.check.startsWith('duplicate'))).toBe(true);
  });

  it('emergency case (responder view) shows the allergy and conditions', async () => {
    tableRows.set(emergencyCases, [{ caseId: 'c1', patientUserId: P, level: 'red', status: 'open', ownerUserId: null }]);
    reset({ items: [item({}), item({ type: 'medical', detail: 'Epilepsy' })] });
    tableRows.set(emergencyCases, [{ caseId: 'c1', patientUserId: P, level: 'red', status: 'open', ownerUserId: null }]);
    const c = await getCase('c1');
    expect(c.patient.allergies).toEqual([{ name: 'Ibuprofen - rash', severity: null, verification: 'unverified' }]);
    expect(c.patient.conditions).toEqual([{ name: 'Epilepsy', verification: 'unverified' }]);
  });

  it("the patient's emergency card shows doctor-recorded allergies, conditions and medicines", async () => {
    reset({ items: [item({ lastConfirmedConsultationId: SIGNED }), item({ type: 'medical', detail: 'Asthma' }), item({ type: 'medication', detail: 'Salbutamol inhaler' })] });
    const card = await composeCard(P, { items: ['allergies', 'conditions', 'medicines'], contactIds: [] });
    expect(card.card.allergies).toEqual([{ name: 'Ibuprofen - rash', severity: null, verified: true }]);
    expect(card.card.conditions).toEqual([{ name: 'Asthma', verified: false }]);
    expect(card.card.medicines).toEqual([{ name: 'Salbutamol inhaler', dosage: null, frequency: null, verified: false }]);
  });

  it('Isano, screening review/visit and treatment requests (allergiesOf / activeMedicines) see them', async () => {
    reset({ items: [item({}), item({ type: 'medication', detail: 'Amlodipine 5 mg' })] });
    tableRows.set(prescriptions, []);
    expect(await allergiesOf(P)).toEqual(['Ibuprofen - rash']);
    expect(await activeMedicines(P)).toEqual(['Amlodipine 5 mg']);
  });

  it('FHIR export includes the doctor items and leaves out old rows they replaced', async () => {
    const old = legacyAllergy();
    reset({ allergies: [old], items: [item({}), item({ detail: 'Penicillin - hives', importedFrom: `patient_allergies:${old.allergyId}`, lastConfirmedConsultationId: SIGNED }), item({ status: 'entered_in_error', detail: 'Wrong' })] });
    const input = await loadRecord(P);
    expect(input.allergies).toEqual([]);
    const bundle = buildBundle(input);
    const allergies = bundle.entry.map((e) => e.resource).filter((r) => r.resourceType === 'AllergyIntolerance') as Array<Record<string, any>>;
    expect(allergies.map((a) => a.code.text).sort()).toEqual(['Ibuprofen - rash', 'Penicillin - hives']);
    expect(allergies.find((a) => a.code.text === 'Ibuprofen - rash')!.verificationStatus.coding[0].code).toBe('unconfirmed');
    expect(allergies.find((a) => a.code.text === 'Penicillin - hives')!.verificationStatus.coding[0].code).toBe('confirmed');
  });

  it('the old record endpoints (patient view-only pages, doctor views, medical summary) list them', async () => {
    const old = legacyAllergy();
    reset({ allergies: [old, legacyAllergy({ allergyId: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000002', allergenName: 'Latex' })], items: [item({ importedFrom: `patient_allergies:${old.allergyId}` })] });
    const list = (await new PatientService().getAllergies(P)) as Array<{ allergenName: string; source: string; verificationStatus: string }>;
    expect(list.map((a) => a.allergenName).sort()).toEqual(['Ibuprofen - rash', 'Latex']);
    expect(list.find((a) => a.allergenName === 'Ibuprofen - rash')).toMatchObject({ source: 'clinician', verificationStatus: 'unverified' });
  });

  it('the health timeline shows what the doctor recorded, never entered-in-error items', async () => {
    reset({ items: [item({}), item({ status: 'entered_in_error', detail: 'Wrong' })] });
    const t = await getTimeline(P, { audience: 'patient' });
    const mine = t.events.filter((e) => e.id.startsWith('history_item:'));
    expect(mine.map((e) => e.detail)).toEqual(['Ibuprofen - rash']);
    expect(mine[0].title).toBe('Allergy recorded by your doctor');
  });

  describe('protocol engine', () => {
    const realDir = config.clinicalContent.dir;
    let tmp = '';
    beforeAll(() => {
      // A copy of the clinical content with one TEST-ONLY protocol that proposes ibuprofen (no real
      // protocol does): the engine must exclude it when the doctor recorded an ibuprofen allergy.
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-content-'));
      const src = path.resolve(process.cwd(), realDir);
      for (const d of ['clinical-content', 'rules']) fs.cpSync(path.join(src, d), path.join(tmp, d), { recursive: true });
      const [, id, version] = /^([a-z0-9-]+)@(.+)$/.exec(config.clinicalContent.treatmentProtocols)!;
      const file = path.join(tmp, 'clinical-content', id, `${version}.json`);
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      const base = doc.protocols.find((p: { id: string }) => p.id === 'mild-pain-adult');
      doc.protocols.unshift({ ...base, id: 'test-ibuprofen-pain', items: [{ ...base.items[0], medicineCode: IBU }] });
      fs.writeFileSync(file, JSON.stringify(doc));
      (config.clinicalContent as { dir: string }).dir = tmp;
      clearEngineContentCache();
      clearMedicationRuleCache();
    });
    afterAll(() => {
      (config.clinicalContent as { dir: string }).dir = realDir;
      clearEngineContentCache();
      clearMedicationRuleCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const words = { texts: ['I have a headache'], answers: {}, redFlag: false };
    const considered = (p: { considered: Array<{ id: string; excludedBy: string[] }> }) => p.considered.find((c) => c.id === 'test-ibuprofen-pain');

    it('excludes ibuprofen-based protocols when the doctor recorded an ibuprofen allergy (draft consultation)', async () => {
      reset({ items: [item({})] });
      tableRows.set(prescriptions, []);
      const proposal = await proposeTreatment(P, words);
      expect(proposal).not.toBeNull();
      expect(considered(proposal!)?.excludedBy).toContain(`medicine-safety:${IBU}`);
      expect(proposal!.items.some((i) => i.medicineCode === IBU)).toBe(false);
      expect(proposal!.exclusionsChecked.some((c) => c.id === `medicine-safety:${IBU}` && c.hit)).toBe(true);
    });

    it('does not exclude it without the allergy (or when it was entered in error)', async () => {
      reset({ items: [item({ status: 'entered_in_error' })] });
      tableRows.set(prescriptions, []);
      const proposal = await proposeTreatment(P, words);
      expect(considered(proposal!)?.excludedBy ?? []).not.toContain(`medicine-safety:${IBU}`);
    });
  });
});

describe('medicine schedule (PD02-PD04) uses the doctor-recorded medicines', () => {
  const legacyMed = (over: Record<string, unknown> = {}) => ({
    medicationId: 'cccccccc-cccc-4ccc-8ccc-000000000001',
    patientId: PID,
    medicationName: 'Amlodipine',
    genericName: null,
    dosage: '5 mg',
    frequency: 'once daily',
    startDate: null,
    endDate: null,
    isActive: true,
    prescribedBy: null,
    verificationStatus: 'verified',
    createdAt: t0,
    updatedAt: t0,
    ...over,
  });
  const setup = (rows: Parameters<typeof reset>[0]) => {
    reset(rows);
    tableRows.set(prescriptions, []);
    tableRows.set(userProfiles, [{ f: 'Dr', l: 'Mukamana' }]);
  };

  it('lists an active doctor-recorded medicine with a history key, the doctor as recorder and no invented dose or time', async () => {
    const med = item({ type: 'medication', detail: 'Metformin 500 mg twice daily' });
    setup({ items: [med] });
    const s = await medicineSchedule(P);
    expect(s).toEqual([
      expect.objectContaining({
        key: `history:${med.itemId}`,
        source: 'history',
        name: 'Metformin 500 mg twice daily',
        prescriberName: 'Dr Mukamana',
        dose: null,
        frequency: null,
        durationDays: null,
        instructions: null,
        startsOn: '2026-12-01',
        endsOn: null,
        active: true,
        endedReason: null,
      }),
    ]);
    expect(parseMedicineKey(historyKey(med.itemId))).toEqual({ source: 'history', itemId: med.itemId });
  });

  it('resolved and entered-in-error medicines drop out; allergies and other history are not medicines', async () => {
    setup({ items: [item({ type: 'medication', status: 'resolved' }), item({ type: 'medication', status: 'entered_in_error' }), item({})] });
    expect(await medicineSchedule(P)).toEqual([]);
  });

  it('an old own-list row the doctor brought in is listed once (as the doctor item); a replaced-then-resolved one not at all', async () => {
    const kept = legacyMed();
    const other = legacyMed({ medicationId: 'cccccccc-cccc-4ccc-8ccc-000000000002', medicationName: 'Paracetamol' });
    const gone = legacyMed({ medicationId: 'cccccccc-cccc-4ccc-8ccc-000000000003', medicationName: 'Old medicine' });
    const doc = item({ type: 'medication', detail: 'Amlodipine 5 mg once daily', importedFrom: `patient_medications:${kept.medicationId}` });
    setup({
      medications: [kept, other, gone],
      items: [doc, item({ type: 'medication', detail: 'Old medicine', status: 'resolved', importedFrom: `patient_medications:${gone.medicationId}` })],
    });
    const s = await medicineSchedule(P);
    expect(s.map((x) => x.key)).toEqual([`history:${doc.itemId}`, `own:${other.medicationId}`]);
  });

  it('looks up a history key of this patient for dose logs and side-effect routing (the recording doctor reviews)', async () => {
    const med = item({ type: 'medication', detail: 'Metformin 500 mg', recordedBy: '55555555-5555-4555-8555-555555555555' });
    setup({ items: [med] });
    await expect(resolveMedicine(P, historyKey(med.itemId))).resolves.toMatchObject({
      source: 'history',
      name: 'Metformin 500 mg',
      prescriptionId: null,
      medicationId: null,
      recordedBy: '55555555-5555-4555-8555-555555555555',
      active: true,
    });
  });

  it("refuses another patient's item, a non-medicine item and an item entered in error", async () => {
    for (const bad of [item({ type: 'medication', patientUserId: '99999999-9999-4999-8999-999999999999' }), item({ type: 'allergy' }), item({ type: 'medication', status: 'entered_in_error' })]) {
      setup({ items: [bad] });
      await expect(resolveMedicine(P, historyKey(bad.itemId as string))).rejects.toThrow('Unknown medicine');
    }
  });

  it('no new dose is logged against a medicine the doctor marked resolved', async () => {
    const med = item({ type: 'medication', status: 'resolved' });
    setup({ items: [med] });
    await expect(
      logDose(P, { clientRecordId: '66666666-6666-4666-8666-666666666666', medicineKey: historyKey(med.itemId), status: 'taken' }),
    ).rejects.toThrow('no longer take');
  });

  it('Isano still lists each medicine once (prescriptions from the schedule, the rest from current-history)', async () => {
    setup({ items: [item({ type: 'medication', detail: 'Metformin 500 mg' })] });
    expect(await activeMedicines(P)).toEqual(['Metformin 500 mg']);
  });
});
