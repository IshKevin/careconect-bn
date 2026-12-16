import { generateInvoiceSchema } from '../db/schemas/invoices';

describe('invoice generation schema', () => {
  const patientId = 'c3f6b49b-1a44-48a5-bfeb-ffab39ab3569';
  const consultationId = '3bdf16a8-808b-4814-bdcc-86c1258c11a1';

  test('accepts a standalone invoice for a patient with a description', () => {
    expect(generateInvoiceSchema.safeParse({
      patientId,
      customAmount: 25000,
      notes: 'Consultation fee',
    }).success).toBe(true);
  });

  test('continues to accept invoices for completed consultations', () => {
    expect(generateInvoiceSchema.safeParse({ consultationId }).success).toBe(true);
  });

  test('rejects missing or conflicting invoice targets and undescribed standalone invoices', () => {
    expect(generateInvoiceSchema.safeParse({ customAmount: 25000 }).success).toBe(false);
    expect(generateInvoiceSchema.safeParse({ patientId, consultationId, notes: 'Visit' }).success).toBe(false);
    expect(generateInvoiceSchema.safeParse({ patientId, customAmount: 25000 }).success).toBe(false);
  });

  test('rejects zero, negative, and over-precision totals', () => {
    for (const customAmount of [0, -1, 100_000_000]) {
      expect(generateInvoiceSchema.safeParse({
        patientId,
        customAmount,
        notes: 'Consultation fee',
      }).success).toBe(false);
    }
  });
});
