jest.mock('../config/database', () => ({ db: {} }));
jest.mock('../services/access.service', () => ({ canReadMedicalRecord: jest.fn() }));
jest.mock('../services/professional.service', () => ({
  assertVerified: jest.fn(),
  addToCareTeam: jest.fn(),
  nameOf: jest.fn(async () => 'Someone'),
  professionalStatus: jest.fn(async () => ({ verified: true })),
}));

import { canReadMedicalRecord } from '../services/access.service';
import { db } from '../config/database';
import {
  adherenceCounts,
  adherenceSummary,
  parseMedicineKey,
  patientRefills,
  patientSideEffectReports,
  prescriptionSafetyCheck,
  prescriptionSources,
  sameDose,
  logDose,
} from '../services/medicines.service';
import type { Prescription } from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';

const mockAccess = canReadMedicalRecord as jest.Mock;
const RX = '5a0f3c1e-2b4d-4c6e-8f10-1a2b3c4d5e6f';
const PATIENT = '22222222-2222-4222-8222-222222222222';
const DOCTOR = { userId: '33333333-3333-4333-8333-333333333333', userType: 'doctor' };

// A chainable stand-in for drizzle: every query resolves to the next queued result.
const results: unknown[][] = [];
const chain = (): unknown => {
  const next = () => Promise.resolve(results.shift() ?? []);
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'limit', 'orderBy', 'values', 'onConflictDoNothing', 'returning', 'set', 'innerJoin', 'leftJoin']) c[m] = () => c;
  c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => next().then(resolve, reject);
  return c;
};
Object.assign(db, { select: chain, insert: chain, update: chain, selectDistinct: chain });

const rx = (over: Partial<Prescription> = {}): Prescription =>
  ({
    prescriptionId: RX,
    patientUserId: PATIENT,
    prescriberUserId: DOCTOR.userId,
    status: 'signed',
    signedAt: new Date('2026-12-20T08:00:00Z'),
    items: [
      { medicineCode: 'amoxicillin-500mg-cap', name: 'Amoxicillin', form: 'capsule', strength: '500 mg', route: 'oral', dose: '1 capsule', frequency: 'three times a day', durationDays: 5, quantity: '15', instructions: null },
    ],
    ...over,
  }) as Prescription;

beforeEach(() => {
  results.length = 0;
  mockAccess.mockReset();
});

describe('medicine schedule (PD02)', () => {
  it('runs from the signing day for the prescribed number of days, in the prescriber’s words', () => {
    const [s] = prescriptionSources(rx(), 'Dr A', new Date('2026-12-22T10:00:00Z'));
    expect(s).toMatchObject({ key: `rx:${RX}:0`, startsOn: '2026-12-20', endsOn: '2026-12-24', active: true, dose: '1 capsule', frequency: 'three times a day' });
  });

  it('turns off when the duration has passed or the prescription is cancelled', () => {
    expect(prescriptionSources(rx(), null, new Date('2026-12-25T10:00:00Z'))[0]).toMatchObject({ active: false, endedReason: 'finished' });
    expect(prescriptionSources(rx({ status: 'cancelled' }), null, new Date('2026-12-21T10:00:00Z'))[0]).toMatchObject({ active: false, endedReason: 'cancelled' });
  });

  it('never lists drafts', () => {
    expect(prescriptionSources(rx({ status: 'draft', signedAt: null }), null)).toEqual([]);
  });

  it('reads medicine keys strictly', () => {
    expect(parseMedicineKey(`rx:${RX}:0`)).toEqual({ source: 'prescription', prescriptionId: RX, itemIndex: 0 });
    expect(parseMedicineKey(`own:${RX}`)).toEqual({ source: 'own', medicationId: RX });
    expect(parseMedicineKey('rx:../../etc:0')).toBeNull();
  });
});

describe('dose logging (PD03): no duplicates', () => {
  const body = { clientRecordId: '9b2e8c1a-1f3d-4e5a-9b7c-0d1e2f3a4b5c', medicineKey: `rx:${RX}:0`, status: 'taken' as const, scheduledFor: '2026-12-21T06:00:00Z', takenAt: '2026-12-21T06:10:00Z' };
  const saved = { doseId: 'd1', clientRecordId: body.clientRecordId, medicineKey: body.medicineKey, source: 'prescription', status: 'taken', scheduledFor: new Date(body.scheduledFor), takenAt: new Date(body.takenAt), recordedAt: new Date() };

  it('a resent entry returns the one already saved', async () => {
    results.push([rx()], [], [saved]); // prescription lookup, insert (conflict: nothing), earlier row
    const out = await logDose(PATIENT, body);
    expect(out.created).toBe(false);
    expect(out.dose.doseId).toBe('d1');
  });

  it('a different entry under the same id is refused', async () => {
    results.push([rx()], [], [{ ...saved, status: 'missed', takenAt: null }]);
    await expect(logDose(PATIENT, body)).rejects.toBeInstanceOf(ConflictError);
  });

  it('cannot log against another patient’s prescription', async () => {
    results.push([rx({ patientUserId: '44444444-4444-4444-8444-444444444444' })]);
    await expect(logDose(PATIENT, body)).rejects.toThrow('Unknown medicine');
  });

  it('compares entries exactly', () => {
    expect(sameDose(saved as never, { medicineKey: body.medicineKey, status: 'taken', scheduledFor: new Date(body.scheduledFor), takenAt: new Date(body.takenAt) })).toBe(true);
    expect(sameDose(saved as never, { medicineKey: body.medicineKey, status: 'delayed', scheduledFor: new Date(body.scheduledFor), takenAt: new Date(body.takenAt) })).toBe(false);
  });

  it('counts per medicine without inventing missed days', () => {
    const at = new Date('2026-12-21T06:00:00Z');
    const counts = adherenceCounts([
      { medicineKey: 'a', medicineName: 'A', status: 'taken', recordedAt: at },
      { medicineKey: 'a', medicineName: 'A', status: 'missed', recordedAt: at },
      { medicineKey: 'a', medicineName: 'A', status: 'delayed', recordedAt: at },
      { medicineKey: 'b', medicineName: 'B', status: 'taken', recordedAt: at },
    ]);
    expect(counts).toEqual([
      { medicineKey: 'a', medicineName: 'A', taken: 1, missed: 1, delayed: 1, lastLoggedAt: at },
      { medicineKey: 'b', medicineName: 'B', taken: 1, missed: 0, delayed: 0, lastLoggedAt: at },
    ]);
  });
});

describe('access rules (PD03-PD05, EM16)', () => {
  it('clinicians without access to the record cannot read adherence, side effects or refills', async () => {
    mockAccess.mockResolvedValue(false);
    await expect(adherenceSummary(DOCTOR, PATIENT)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(patientSideEffectReports(DOCTOR, PATIENT)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(patientRefills(DOCTOR, PATIENT)).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('clinicians with access can read adherence', async () => {
    mockAccess.mockResolvedValue(true);
    results.push([]);
    await expect(adherenceSummary(DOCTOR, PATIENT, 7)).resolves.toMatchObject({ patientUserId: PATIENT, days: 7, medicines: [] });
  });

  it('another doctor’s draft is not visible to the safety check', async () => {
    mockAccess.mockResolvedValue(true);
    results.push([rx({ status: 'draft', prescriberUserId: '55555555-5555-4555-8555-555555555555' })]);
    await expect(prescriptionSafetyCheck(DOCTOR, RX)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('a prescription of a patient the doctor does not care for is refused', async () => {
    mockAccess.mockResolvedValue(false);
    results.push([rx()]);
    await expect(prescriptionSafetyCheck(DOCTOR, RX)).rejects.toBeInstanceOf(AuthorizationError);
  });
});
