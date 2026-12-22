import { checkIntegrity, medicineCatalog, sealPrescription } from '../services/clinical-orders.service';
import type { Prescription } from '../db/schemas';

// CL13: signed prescriptions cannot be changed without detection.

const base = (): Prescription => ({
  prescriptionId: '11111111-1111-4111-8111-111111111111',
  patientUserId: '22222222-2222-4222-8222-222222222222',
  prescriberUserId: '33333333-3333-4333-8333-333333333333',
  caseId: null,
  status: 'signed',
  items: [
    {
      medicineCode: 'amoxicillin-500mg-cap',
      name: 'Amoxicillin',
      form: 'capsule',
      strength: '500 mg',
      route: 'oral',
      dose: '1 capsule',
      frequency: 'three times a day',
      durationDays: 5,
      quantity: '15 capsules',
      instructions: null,
    },
  ],
  notes: null,
  catalogVersion: 'medicines@0.1.0',
  signedAt: null,
  validUntil: null,
  contentHash: null,
  signature: null,
  verificationCode: 'ABCDEFGH23',
  cancelledAt: null,
  cancelledBy: null,
  cancelReason: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const sealed = () => {
  const p = base();
  const signedAt = new Date('2026-12-22T10:00:00Z');
  const validUntil = new Date('2027-01-21T10:00:00Z');
  return { ...p, signedAt, validUntil, ...sealPrescription(p, signedAt, validUntil) };
};

describe('prescription seal (CL13)', () => {
  it('an untouched prescription is intact', () => {
    expect(checkIntegrity(sealed())).toBe('intact');
  });

  it('a changed dose, medicine, patient or validity is detected', () => {
    const p = sealed();
    expect(checkIntegrity({ ...p, items: [{ ...p.items[0], dose: '2 capsules' }] })).toBe('tampered');
    expect(checkIntegrity({ ...p, items: [{ ...p.items[0], medicineCode: 'paracetamol-500mg-tab' }] })).toBe('tampered');
    expect(checkIntegrity({ ...p, patientUserId: '44444444-4444-4444-8444-444444444444' })).toBe('tampered');
    expect(checkIntegrity({ ...p, validUntil: new Date('2027-06-01T10:00:00Z') })).toBe('tampered');
  });

  it('a recomputed hash without the server key is detected', () => {
    const p = sealed();
    expect(checkIntegrity({ ...p, signature: '0'.repeat(64) })).toBe('tampered');
  });

  it('a draft is unsigned', () => {
    expect(checkIntegrity(base())).toBe('unsigned');
  });
});

describe('medicines list (CL12)', () => {
  it('loads the configured list with unique codes and no doses', () => {
    const catalog = medicineCatalog();
    const codes = catalog.medicines.map((m) => m.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(catalog.medicines.every((m) => !('dose' in m))).toBe(true);
  });
});
