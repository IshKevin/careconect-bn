// Access rules for PA10 corrections and PB06/PD09 sharing, with the database and the care-team
// check replaced by stand-ins. Each db.select(...) chain resolves to the next queued result.
const mockResults: unknown[][] = [];
const mockCalls: string[] = [];
const mockChain = (): unknown => {
  const target = function () {};
  const proxy: unknown = new Proxy(target, {
    get(_t, prop) {
      if (prop === 'then') {
        const rows = mockResults.shift() ?? [];
        return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
      }
      return () => proxy;
    },
    apply: () => proxy,
  });
  return proxy;
};
jest.mock('../config/database', () => ({
  db: {
    select: () => {
      mockCalls.push('select');
      return mockChain();
    },
    update: () => {
      mockCalls.push('update');
      return mockChain();
    },
    insert: () => {
      mockCalls.push('insert');
      return mockChain();
    },
    delete: () => {
      mockCalls.push('delete');
      return mockChain();
    },
    transaction: () => {
      mockCalls.push('transaction');
      return Promise.resolve();
    },
  },
}));
jest.mock('../services/access.service', () => ({ canReadMedicalRecord: jest.fn() }));
jest.mock('../services/notify.service', () => ({ notify: jest.fn() }));

import { canReadMedicalRecord } from '../services/access.service';
import { decideCorrection, getForClinician, reviewQueue } from '../services/record-correction.service';
import { sharedWellbeing } from '../services/patient-wellbeing.service';

const canRead = canReadMedicalRecord as jest.MockedFunction<typeof canReadMedicalRecord>;
const PATIENT = '22222222-2222-4222-8222-222222222222';
const request = {
  requestId: '11111111-1111-4111-8111-111111111111',
  patientUserId: PATIENT,
  recordKind: 'allergy',
  recordId: '33333333-3333-4333-8333-333333333333',
  recordSnapshot: { label: 'Penicilin', fields: {} },
  requestedChange: 'Spelling',
  reason: 'Typo',
  status: 'pending',
  reviewerUserId: null,
  reviewedAt: null,
  decisionNote: null,
  clientRecordId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

beforeEach(() => {
  mockResults.length = 0;
  mockCalls.length = 0;
});

describe('correction review access (PA10)', () => {
  it('only doctors and nurses review requests', async () => {
    await expect(reviewQueue({ userId: 'a', userType: 'patient' })).rejects.toThrow(/Only clinicians/);
    await expect(reviewQueue({ userId: 'a', userType: 'admin' })).rejects.toThrow(/Only clinicians/);
    await expect(decideCorrection({ userId: 'a', userType: 'sponsor' }, request.requestId, { decision: 'accept', note: 'ok then' })).rejects.toThrow(/Only clinicians/);
    expect(mockCalls).toEqual([]);
  });

  it('a clinician outside the care team gets 404 and nothing changes', async () => {
    canRead.mockResolvedValue(false);
    mockResults.push([request]);
    await expect(getForClinician({ userId: 'd', userType: 'doctor' }, request.requestId)).rejects.toThrow(/not found/);
    mockResults.push([request]);
    await expect(decideCorrection({ userId: 'd', userType: 'doctor' }, request.requestId, { decision: 'decline', note: 'Not mine' })).rejects.toThrow(/not found/);
    expect(mockCalls.filter((c) => c !== 'select')).toEqual([]);
  });

  it('the queue lists only patients the clinician may read', async () => {
    canRead.mockImplementation(async (_u, patientUserId) => patientUserId === PATIENT);
    mockResults.push([
      { r: request, first: 'Ann', last: 'B' },
      { r: { ...request, requestId: '44444444-4444-4444-8444-444444444444', patientUserId: '55555555-5555-4555-8555-555555555555' }, first: 'Other', last: 'C' },
    ]);
    const queue = await reviewQueue({ userId: 'n', userType: 'nurse' });
    expect(queue.map((q) => q.patientName)).toEqual(['Ann B']);
  });

  it('an answered request cannot be answered again', async () => {
    canRead.mockResolvedValue(true);
    mockResults.push([{ ...request, status: 'accepted' }]);
    await expect(decideCorrection({ userId: 'd', userType: 'doctor' }, request.requestId, { decision: 'accept', note: 'Fixed spelling' })).rejects.toThrow(/already been answered/);
  });

  it('declining needs a reason', async () => {
    canRead.mockResolvedValue(true);
    mockResults.push([request]);
    await expect(decideCorrection({ userId: 'd', userType: 'doctor' }, request.requestId, { decision: 'decline', note: ' ' })).rejects.toThrow(/Say why/);
  });
});

describe('shared wellbeing (PB06, PD09)', () => {
  it('clinicians see nothing the patient has not shared', async () => {
    mockResults.push([{ patientUserId: PATIENT, lifestyleKinds: ['sleep'], shareLifestyle: false, shareCheckins: false, updatedAt: new Date() }]);
    const view = await sharedWellbeing(PATIENT);
    expect(view).toEqual({ lifestyleShared: false, checkinsShared: false, lifestyleKinds: [], lifestyle: null, checkins: null });
    expect(mockCalls).toEqual(['select']);
  });

  it('nothing is shared by default', async () => {
    mockResults.push([]);
    const view = await sharedWellbeing(PATIENT);
    expect(view.lifestyle).toBeNull();
    expect(view.checkins).toBeNull();
  });
});
