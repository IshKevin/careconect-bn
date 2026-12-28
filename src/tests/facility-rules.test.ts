// PC03 per-facility change rules: a facility's own cut-off for patients moving or cancelling appointments,
// falling back to the platform default. The database and access checks are mocked.

const state: { rows: { facilityId: string; patientChangeCutoffHours: number; updatedAt: Date }[]; deleted: string[]; upserts: unknown[] } = {
  rows: [],
  deleted: [],
  upserts: [],
};

jest.mock('../config/database', () => {
  const select = () => ({
    from: () => ({
      where: () => {
        const result = Promise.resolve(state.rows);
        return Object.assign(result, { limit: async () => state.rows.slice(0, 1) });
      },
    }),
  });
  return {
    db: {
      select,
      delete: () => ({ where: async () => { state.deleted.push('x'); state.rows = []; } }),
      insert: () => ({
        values: (v: { facilityId: string; patientChangeCutoffHours: number; updatedAt: Date }) => ({
          onConflictDoUpdate: async () => {
            state.upserts.push(v);
            state.rows = [{ facilityId: v.facilityId, patientChangeCutoffHours: v.patientChangeCutoffHours, updatedAt: v.updatedAt }];
          },
        }),
      }),
    },
  };
});
// Plain functions, not jest.fn: the jest config resets mock implementations before each test.
jest.mock('../services/settings.service', () => ({ getSettings: async () => ({ patientChangeCutoffHours: 2 }) }));
jest.mock('../services/facility-access.service', () => ({
  assertCanManageFacility: async (actor: { userType: string }) => {
    if (actor.userType !== 'facility_admin_user') throw Object.assign(new Error('Only this facility’s administrators can manage it'), { statusCode: 403 });
    return {};
  },
  assertCanViewFacility: async () => ({}),
}));

import { getAppointmentRules, patientChangeCutoffFor, patientChangeCutoffs, setAppointmentRules } from '../services/facility-rules.service';

const F = '00000000-0000-4000-8000-0000000000f1';
const admin = { userId: '00000000-0000-4000-8000-0000000000a1', userType: 'facility_admin_user' };
const nurse = { userId: '00000000-0000-4000-8000-0000000000a2', userType: 'nurse' };

beforeEach(() => {
  state.rows = [];
  state.deleted = [];
  state.upserts = [];
});

describe('per-facility appointment change rules (PC03)', () => {
  it('without a facility rule the platform default applies', async () => {
    expect(await patientChangeCutoffFor(F)).toEqual({ hours: 2, source: 'platform' });
    expect(await patientChangeCutoffFor(null)).toEqual({ hours: 2, source: 'platform' });
    expect(await getAppointmentRules(admin, F)).toMatchObject({ patientChangeCutoffHours: null, platformDefaultHours: 2, effectiveHours: 2 });
  });

  it('a facility admin sets the facility’s own cut-off, which then applies', async () => {
    const result = await setAppointmentRules(admin, F, { patientChangeCutoffHours: 24 });
    expect(result.rules).toMatchObject({ facilityId: F, patientChangeCutoffHours: 24, effectiveHours: 24, platformDefaultHours: 2 });
    expect(result.changes).toEqual({ patientChangeCutoffHours: { from: null, to: 24 } });
    expect(await patientChangeCutoffFor(F)).toEqual({ hours: 24, source: 'facility' });
    const cutoffOf = await patientChangeCutoffs([F, null]);
    expect(cutoffOf(F)).toBe(24);
    expect(cutoffOf(null)).toBe(2);
  });

  it('clearing the rule returns the facility to the platform default', async () => {
    state.rows = [{ facilityId: F, patientChangeCutoffHours: 0, updatedAt: new Date() }];
    const result = await setAppointmentRules(admin, F, { patientChangeCutoffHours: null });
    expect(state.deleted).toHaveLength(1);
    expect(result.rules.effectiveHours).toBe(2);
    expect(result.changes).toEqual({ patientChangeCutoffHours: { from: 0, to: null } });
  });

  it('refuses values outside 0-72 whole hours', async () => {
    await expect(setAppointmentRules(admin, F, { patientChangeCutoffHours: 96 })).rejects.toThrow(/0 to 72/);
    await expect(setAppointmentRules(admin, F, { patientChangeCutoffHours: -1 })).rejects.toThrow(/0 to 72/);
    await expect(setAppointmentRules(admin, F, { patientChangeCutoffHours: 1.5 })).rejects.toThrow(/0 to 72/);
    expect(state.upserts).toHaveLength(0);
  });

  it('only the facility’s administrators can change it', async () => {
    await expect(setAppointmentRules(nurse, F, { patientChangeCutoffHours: 4 })).rejects.toMatchObject({ statusCode: 403 });
    expect(state.upserts).toHaveLength(0);
  });
});
