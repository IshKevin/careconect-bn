// Physician demo changes (ACC-1..6, PF12, PF13): the permission engine. The pure matrix is checked
// row by row, then the relation resolution against a fake database that answers each probe by its SQL.

jest.mock('../config/database', () => ({ db: { execute: jest.fn(), insert: jest.fn() } }));
jest.mock('../services/professional.service', () => ({ professionalStatus: jest.fn(), hasVerifiedLicence: jest.fn() }));

import { db } from '../config/database';
import { hasVerifiedLicence, professionalStatus } from '../services/professional.service';
import {
  ACTIONS,
  MATRIX,
  RELATIONS,
  assertCan,
  assertRecordInScope,
  can,
  decide,
  recordInScope,
  recordsInScope,
  scopeFacilities,
  filterIdentity,
  identityFieldsFor,
  type Action,
  type Relation,
} from '../services/permission.service';

const execute = db.execute as jest.Mock;
const insert = db.insert as jest.Mock;
const status = professionalStatus as jest.Mock;
const licence = hasVerifiedLicence as jest.Mock;

/** Flattens a drizzle sql`` object into its text, with parameters as $. */
const textOf = (q: unknown): string => {
  const walk = (c: unknown): string => {
    if (c && typeof c === 'object') {
      const o = c as { queryChunks?: unknown[]; value?: unknown };
      if (Array.isArray(o.queryChunks)) return o.queryChunks.map(walk).join('');
      if (Array.isArray(o.value)) return (o.value as unknown[]).join('');
    }
    return '$';
  };
  return walk(q).replace(/\s+/g, ' ');
};

interface World {
  treating?: boolean;
  careTeam?: boolean;
  guardian?: 'full' | 'booking' | null;
  memberships?: Record<string, string[]>; // role -> facility ids
  patientFacilities?: string[];
  ordersAt?: Record<'pharmacy_orders' | 'lab_orders', string[]>;
}

const useWorld = (w: World) => {
  execute.mockImplementation(async (q: unknown) => {
    const t = textOf(q);
    if (t.includes('AS ok') && t.includes('treatment_requests')) return [{ ok: Boolean(w.treating) }];
    if (t.includes('AS ok') && t.includes('care_team')) return [{ ok: Boolean(w.careTeam) }];
    if (t.includes('FROM patient_guardians')) return w.guardian ? [{ scope: w.guardian }] : [];
    if (t.includes('FROM facility_memberships')) {
      // The role list is passed as parameters; the probe is the same for every role, so answer by call.
      const roles = Object.keys(w.memberships ?? {});
      const out: { facility_id: string }[] = [];
      for (const r of roles) for (const f of w.memberships![r]) out.push({ facility_id: `${r}:${f}` });
      return out;
    }
    if (t.includes('COALESCE(a.facility_id, d.facility_id)')) return (w.patientFacilities ?? []).map((f) => ({ facility_id: f }));
    if (t.includes('pharmacy_orders')) return (w.ordersAt?.pharmacy_orders ?? []).map((f) => ({ facility_id: f }));
    if (t.includes('lab_orders')) return (w.ordersAt?.lab_orders ?? []).map((f) => ({ facility_id: f }));
    throw new Error(`Unexpected query: ${t}`);
  });
};

const PATIENT = '00000000-0000-4000-8000-000000000001';
const actor = (userType: string, userId = '00000000-0000-4000-8000-0000000000aa') => ({ userId, userType });

beforeEach(() => {
  execute.mockReset();
  insert.mockReset();
  insert.mockReturnValue({ values: jest.fn().mockResolvedValue(undefined) });
  status.mockReset();
  licence.mockReset();
});

describe('the matrix (pure)', () => {
  it('covers every action and relation', () => {
    expect(Object.keys(MATRIX).sort()).toEqual([...ACTIONS].sort());
    for (const rels of Object.values(MATRIX)) for (const r of rels) expect(RELATIONS).toContain(r);
  });

  it('never lets a platform administrator into the clinical file (ACC-1)', () => {
    for (const a of ['clinical.view', 'clinical.write', 'clinical.vitals.write', 'clinical.nursing.write', 'patient_reported.view', 'dispensing.view', 'lab_order.view'] as Action[]) {
      expect(decide(a, ['platform_admin'])).toBe(false);
    }
    expect(decide('identity.view', ['platform_admin'])).toBe(true);
    expect(decide('booking.view', ['platform_admin'])).toBe(true);
    expect(decide('billing.view', ['platform_admin'])).toBe(true);
  });

  it('lets the patient view but never change their clinical file (ACC-6)', () => {
    expect(decide('clinical.view', ['self'])).toBe(true);
    expect(decide('clinical.write', ['self'])).toBe(false);
    expect(decide('clinical.vitals.write', ['self'])).toBe(false);
    expect(decide('identity.edit', ['self'])).toBe(true);
    expect(decide('patient_reported.write', ['self'])).toBe(true);
  });

  it('gives the treating doctor the file and the payment way, nothing to unrelated roles', () => {
    expect(decide('clinical.write', ['treating_doctor'])).toBe(true);
    expect(decide('billing.record_payer', ['treating_doctor'])).toBe(true);
    expect(decide('clinical.view', [])).toBe(false);
  });

  it('keeps pharmacy, lab, reception and facility admins out of the clinical file', () => {
    for (const r of ['pharmacist', 'lab', 'reception', 'facility_admin'] as Relation[]) {
      expect(decide('clinical.view', [r])).toBe(false);
      expect(decide('clinical.write', [r])).toBe(false);
    }
    expect(decide('dispensing.view', ['pharmacist'])).toBe(true);
    expect(decide('lab_result.write', ['lab'])).toBe(true);
    expect(decide('billing.view', ['reception'])).toBe(true);
    expect(decide('booking.act', ['reception'])).toBe(false);
  });

  it('lets nurses record vital signs and nursing notes but not the doctor’s record', () => {
    expect(decide('clinical.vitals.write', ['facility_nurse'])).toBe(true);
    expect(decide('clinical.nursing.write', ['care_team_nurse'])).toBe(true);
    expect(decide('clinical.write', ['facility_nurse'])).toBe(false);
  });

  it('separates a full guardian from a caregiver who only books and pays (PD10)', () => {
    expect(decide('clinical.view', ['guardian'])).toBe(true);
    expect(decide('clinical.view', ['guardian_booking'])).toBe(false);
    expect(decide('booking.act', ['guardian_booking'])).toBe(true);
    expect(decide('billing.pay', ['guardian_booking'])).toBe(true);
  });

  it('narrows identification per relation', () => {
    expect(identityFieldsFor(['pharmacist'])).toEqual(['name', 'age', 'sex']);
    expect(identityFieldsFor(['reception'])).toEqual(['name', 'phone']);
    expect(identityFieldsFor(['facility_admin'])).toEqual(['name']);
    expect(identityFieldsFor([])).toEqual([]);
    const shown = filterIdentity({ name: 'A', age: 30, sex: 'female', phone: '+250', idDocument: { type: 'passport' } }, ['lab']);
    expect(shown).toEqual({ name: 'A', age: 30, sex: 'female' });
  });
});

describe('resolution against the database', () => {
  it('patient: own file yes, someone else’s no', async () => {
    useWorld({});
    expect((await can(actor('patient', PATIENT), 'clinical.view', PATIENT)).allowed).toBe(true);
    const other = await can(actor('patient'), 'clinical.view', PATIENT);
    expect(other.allowed).toBe(false);
  });

  it('guardian of a child sees the file; ended guardianship sees nothing', async () => {
    useWorld({ guardian: 'full' });
    expect((await can(actor('patient'), 'clinical.view', PATIENT)).relations).toEqual(['guardian']);
    useWorld({ guardian: null });
    expect((await can(actor('patient'), 'booking.act', PATIENT)).allowed).toBe(false);
  });

  it('licensed doctor with a booking or consultation: view and write (ACC-2)', async () => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ treating: true });
    const d = await can(actor('doctor'), 'clinical.write', PATIENT);
    expect(d.allowed).toBe(true);
    expect(d.relations).toEqual(['treating_doctor']);
  });

  it('unrelated doctor: refused (ACC-2)', async () => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ treating: false });
    const d = await can(actor('doctor'), 'clinical.view', PATIENT);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/no booking, consultation or request/);
  });

  it('unapproved or expired doctor: refused even with a booking (DOC-3, DOC-4)', async () => {
    status.mockResolvedValue({ verified: false, reason: 'Your licence expired on 2026-06-30. Submit the renewed licence' });
    useWorld({ treating: true });
    const d = await can(actor('doctor'), 'clinical.view', PATIENT);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/expired/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('platform admin: identification and bookings, no clinical file, no database probe', async () => {
    useWorld({});
    expect((await can(actor('admin'), 'clinical.view', PATIENT)).allowed).toBe(false);
    expect((await can(actor('super_admin'), 'identity.view', PATIENT)).allowed).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it('nurse at a facility where the patient is booked: view and vitals (PF13)', async () => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ careTeam: false, memberships: { nurse: ['F1'] }, patientFacilities: ['nurse:F1'] });
    const d = await can(actor('nurse'), 'clinical.vitals.write', PATIENT);
    expect(d.allowed).toBe(true);
    expect(d.relations).toEqual(['facility_nurse']);
    expect(d.facilityIds).toEqual(['nurse:F1']);
  });

  it('nurse at another facility: refused (PF13)', async () => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ careTeam: false, memberships: { nurse: ['F2'] }, patientFacilities: ['F1'] });
    expect((await can(actor('nurse'), 'clinical.view', PATIENT)).allowed).toBe(false);
  });

  it('pharmacist: dispensing view only where their pharmacy holds an order', async () => {
    licence.mockResolvedValue(true);
    useWorld({ memberships: { pharmacist: ['P1'] }, ordersAt: { pharmacy_orders: ['pharmacist:P1'], lab_orders: [] } });
    expect((await can(actor('staff'), 'dispensing.view', PATIENT)).allowed).toBe(true);
    expect((await can(actor('staff'), 'clinical.view', PATIENT)).allowed).toBe(false);
    useWorld({ memberships: { pharmacist: ['P1'] }, ordersAt: { pharmacy_orders: [], lab_orders: [] } });
    expect((await can(actor('staff'), 'dispensing.view', PATIENT)).allowed).toBe(false);
  });

  it('assertCan throws 403 and writes the refusal to the access log (ACC-3)', async () => {
    useWorld({});
    await expect(assertCan(actor('admin'), 'clinical.view', PATIENT)).rejects.toMatchObject({ statusCode: 403 });
    expect(insert).toHaveBeenCalledTimes(1);
    const values = insert.mock.results[0].value.values as jest.Mock;
    expect(values.mock.calls[0][0]).toMatchObject({ action: 'access.denied', details: { subjectUserId: PATIENT, permission: 'clinical.view', outcome: 'denied' } });
  });

  it('assertCan logs a successful access when asked', async () => {
    useWorld({});
    await assertCan(actor('patient', PATIENT), 'clinical.view', PATIENT, { log: true });
    const values = insert.mock.results[0].value.values as jest.Mock;
    expect(values.mock.calls[0][0]).toMatchObject({ action: 'access.clinical.view', details: { outcome: 'success', relations: ['self'] } });
  });
});

describe('facility isolation of clinical records (PF13)', () => {
  const nurseAt = async (facilities: string[], patientAt: string[], careTeam = false) => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ careTeam, memberships: { nurse: facilities }, patientFacilities: patientAt.map((f) => `nurse:${f}`) });
    return can(actor('nurse'), 'clinical.view', PATIENT);
  };

  it('a facility nurse reaches only the records written at their own facility', async () => {
    const d = await nurseAt(['A'], ['A', 'B']);
    expect(d.allowed).toBe(true);
    expect(recordInScope(d, 'nurse:A')).toBe(true);
    expect(recordInScope(d, 'nurse:B')).toBe(false); // the patient's consultation at another facility
    expect(recordInScope(d, null)).toBe(false); // an independent doctor's record
    expect(scopeFacilities(d)).toEqual(['nurse:A']);
    const records = [{ id: 1, f: 'nurse:A' }, { id: 2, f: 'nurse:B' }, { id: 3, f: null }];
    expect(recordsInScope(d, records, (r) => r.f).map((r) => r.id)).toEqual([1]);
  });

  it('a nurse at facility B only cannot open facility A’s record, and the refusal is logged', async () => {
    const d = await nurseAt(['B'], ['A', 'B']);
    expect(d.allowed).toBe(true);
    await expect(assertRecordInScope(actor('nurse'), d, 'nurse:A', { consultationId: 'c-1' })).rejects.toMatchObject({ statusCode: 403 });
    const values = insert.mock.results[0].value.values as jest.Mock;
    expect(values.mock.calls[0][0]).toMatchObject({
      action: 'access.denied',
      details: { subjectUserId: PATIENT, outcome: 'denied', reason: 'record of another facility', recordFacilityId: 'nurse:A', consultationId: 'c-1' },
    });
    await expect(assertRecordInScope(actor('nurse'), d, 'nurse:B')).resolves.toBeUndefined();
  });

  it('a nurse on the patient’s care team follows the patient across facilities', async () => {
    const d = await nurseAt(['A'], ['A'], true);
    expect(d.relations).toContain('care_team_nurse');
    expect(recordInScope(d, 'nurse:B')).toBe(true);
    expect(recordInScope(d, null)).toBe(true);
    expect(scopeFacilities(d)).toBeNull();
  });

  it('the treating doctor and the patient see records of every facility', async () => {
    status.mockResolvedValue({ verified: true, reason: null });
    useWorld({ treating: true });
    const doctor = await can(actor('doctor'), 'clinical.view', PATIENT);
    expect(recordInScope(doctor, 'any-facility')).toBe(true);
    expect(recordInScope(doctor, null)).toBe(true);
    const self = await can(actor('patient', PATIENT), 'clinical.view', PATIENT);
    expect(recordInScope(self, 'any-facility')).toBe(true);
  });

  it('a refused decision reaches no record, whatever the facility', async () => {
    const d = await nurseAt(['B'], ['A']);
    expect(d.allowed).toBe(false);
    expect(recordInScope(d, 'nurse:B')).toBe(false);
    expect(recordInScope(d, 'nurse:A')).toBe(false);
  });
});
