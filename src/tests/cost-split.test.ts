// Mutuelle de Santé and other insurers: splitting a bill between insurer and patient. The database
// (raw SQL through partner-client rows) and the coverage lookup are faked.

const mockRows: unknown[][] = [];
const mockSql: string[] = [];

jest.mock('../services/partner-client.service', () => ({
  rows: async (query: unknown) => {
    type Chunk = { value?: string[]; queryChunks?: Chunk[] };
    const text = (q: Chunk): string => (q.queryChunks ?? []).map((c) => (c && Array.isArray(c.value) ? c.value.join('') : c && c.queryChunks ? text(c) : '?')).join('');
    mockSql.push(text(query as Chunk));
    return mockRows.shift() ?? [];
  },
}));
jest.mock('../services/insurance.service', () => ({ coverageForClaim: jest.fn() }));

import { coverageForClaim } from '../services/insurance.service';
import { getCostSplit, setCostSplit, suggestShares } from '../services/cost-split.service';

const PATIENT = 'c3f6b49b-1a44-48a5-bfeb-ffab39ab3569';
const STAFF = { userId: '5d1c8f0e-0f0e-4e4e-8a8a-1b1b1b1b1b1b', userType: 'staff' };
const INVOICE = '4a0cbfd1-9c44-4e26-a09e-5ce2a890c39a';
const COVERAGE = '7e0e0e0e-1111-4222-8333-944444444444';
const invoiceRow = {
  invoice_id: INVOICE, invoice_number: 'INV-000123', patient_id: PATIENT, total_amount: '20000.00', invoice_status: 'pending',
  insurer_share: null, patient_share: null, cost_split_coverage_id: null, cost_split_at: null, facility_id: 'f-1', has_payment: false,
};
const mutuelle = { coverageId: COVERAGE, patientUserId: PATIENT, insurerId: 'ins-1', insurerName: 'Mutuelle de Santé (CBHI)', scheme: 'cbhi', memberNumber: '1234', status: 'verified' };

beforeEach(() => {
  mockRows.length = 0;
  mockSql.length = 0;
  (coverageForClaim as jest.Mock).mockResolvedValue(mutuelle);
});

describe('co-payment suggestions (DRAFT rules only)', () => {
  it('works out whole-franc shares from a percentage or a fixed amount', () => {
    expect(suggestShares(2_000_000, { kind: 'patient_percent', value: 10, status: 'draft' })).toEqual({ insurerShare: '18000.00', patientShare: '2000.00' });
    expect(suggestShares(1_005_000, { kind: 'patient_percent', value: 10, status: 'draft' })).toEqual({ insurerShare: '9045.00', patientShare: '1005.00' });
    expect(suggestShares(2_000_000, { kind: 'patient_fixed', value: 200, status: 'draft' })).toEqual({ insurerShare: '19800.00', patientShare: '200.00' });
    expect(suggestShares(10_000, { kind: 'patient_fixed', value: 500, status: 'draft' })).toEqual({ insurerShare: '0.00', patientShare: '100.00' });
  });

  it('suggests nothing when no rule is configured: staff enter the amounts', async () => {
    mockRows.push([invoiceRow], [{ 1: 1 }], [{ copay_rule: null }]);
    const split = await getCostSplit(STAFF, INVOICE, COVERAGE);
    expect(split).toMatchObject({ total: '20000.00', amountDue: '20000.00', suggestion: null, editable: true, coverage: { scheme: 'cbhi' } });
  });
});

describe('who may see and set a split', () => {
  it('lets the patient see their own bill but not change it', async () => {
    mockRows.push([{ ...invoiceRow, insurer_share: '18000.00', patient_share: '2000.00', cost_split_coverage_id: COVERAGE }], [{ copay_rule: null }]);
    const split = await getCostSplit({ userId: PATIENT, userType: 'patient' }, INVOICE);
    expect(split).toMatchObject({ amountDue: '2000.00', insurerShare: '18000.00', editable: false });
  });

  it('hides another patient’s bill', async () => {
    mockRows.push([invoiceRow]);
    await expect(getCostSplit({ userId: 'someone-else', userType: 'patient' }, INVOICE)).rejects.toThrow('Invoice');
  });

  it('refuses staff who are not admin or reception at the invoice’s facility', async () => {
    mockRows.push([invoiceRow], []);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 })).rejects.toThrow(/admin or reception/);
    expect(mockSql.some((s) => s.startsWith('UPDATE invoices'))).toBe(false);
  });
});

describe('recording a split', () => {
  it('needs a verified coverage of this patient', async () => {
    (coverageForClaim as jest.Mock).mockResolvedValue({ ...mutuelle, status: 'unverified' });
    mockRows.push([invoiceRow], [{ 1: 1 }]);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 })).rejects.toThrow(/Confirm the coverage first/);

    (coverageForClaim as jest.Mock).mockResolvedValue({ ...mutuelle, patientUserId: 'other' });
    mockRows.push([invoiceRow], [{ 1: 1 }]);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 })).rejects.toThrow(/someone else/);
  });

  it('needs the shares to add up to the bill total', async () => {
    mockRows.push([invoiceRow], [{ 1: 1 }]);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 1000 })).rejects.toThrow(/add up to the bill total of 20000.00 RWF/);
  });

  it('cannot change once a payment was started', async () => {
    mockRows.push([{ ...invoiceRow, has_payment: true }], [{ 1: 1 }]);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 })).rejects.toThrow(/can no longer be split/);
  });

  it('saves the split, guarded against a payment started at the same moment', async () => {
    mockRows.push(
      [invoiceRow],
      [{ 1: 1 }],
      [{ invoice_id: INVOICE }],
      [{ ...invoiceRow, insurer_share: '18000.00', patient_share: '2000.00', cost_split_coverage_id: COVERAGE, cost_split_at: new Date().toISOString() }],
      [{ copay_rule: { kind: 'patient_percent', value: 10, status: 'draft' } }],
    );
    const split = await setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 });
    expect(split).toMatchObject({ insurerShare: '18000.00', patientShare: '2000.00', amountDue: '2000.00', suggestion: { rule: { status: 'draft' } } });
    const update = mockSql.find((s) => s.startsWith('UPDATE invoices'))!;
    expect(update).toContain("invoice_status = 'pending' AND NOT EXISTS");

    // The guard found a payment: nothing saved.
    mockRows.push([invoiceRow], [{ 1: 1 }], []);
    await expect(setCostSplit(STAFF, INVOICE, { coverageId: COVERAGE, insurerShare: 18000, patientShare: 2000 })).rejects.toThrow(/can no longer be split/);
  });
});
