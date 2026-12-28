// Physician demo REG-1..3 and DOC-4: registration takes identification only; licences end on 30 June.

jest.mock('../config/database', () => ({ db: { select: jest.fn(), execute: jest.fn(), insert: jest.fn() } }));

import { db } from '../config/database';
import { userRegistrationSchema } from '../db/schemas/users';
import { CONSENT_PURPOSES } from '../services/consent.service';
import {
  REMOVED_REGISTRATION_FIELDS,
  ageOn,
  assertIdentityDocumentFree,
  checkIdNumber,
  idDigest,
  refuseRemovedFields,
  validateIdentity,
} from '../services/patient-identity.service';
import { licenceYearEnd } from '../services/professional.service';

const consent = { accepted: true as const, version: CONSENT_PURPOSES.privacy_notice.version };
const adult = { dateOfBirth: '1990-01-15', sex: 'female' as const, idType: 'national_id' as const, idNumber: '1199080012345678', dataUseConsent: consent };

describe('REG-1: identification only', () => {
  it('accepts a complete adult identification', () => {
    expect(() => validateIdentity(adult)).not.toThrow();
  });

  it('accepts a passport for a foreigner', () => {
    expect(() => validateIdentity({ ...adult, idType: 'passport', idNumber: 'PA1234567' })).not.toThrow();
  });

  it('refuses a malformed national ID number', () => {
    expect(() => validateIdentity({ ...adult, idNumber: '12345' })).toThrow(/identification/);
    expect(checkIdNumber('national_id', '1199 0800 1234 5678')).toBeNull();
  });

  it('refuses under-16 self-registration: a guardian registers the child', () => {
    const tenYearsAgo = `${new Date().getUTCFullYear() - 10}-06-01`;
    try {
      validateIdentity({ ...adult, dateOfBirth: tenYearsAgo });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as { details: { field: string; message: string }[] }).details[0].message).toMatch(/parent or guardian/);
    }
    expect(() => validateIdentity({ ...adult, dateOfBirth: tenYearsAgo, idType: 'birth_certificate', idNumber: 'BC-12345' }, { forDependent: true })).not.toThrow();
  });

  it('refuses an old consent version (date and version are stored)', () => {
    expect(() => validateIdentity({ ...adult, dataUseConsent: { accepted: true, version: '2020-01' } })).toThrow();
  });

  it('refuses the four removed fields by name, at the API', () => {
    for (const field of ['medicalHistory', 'allergies', 'medications', 'sponsor']) {
      expect(REMOVED_REGISTRATION_FIELDS).toContain(field as never);
      expect(() => refuseRemovedFields({ ...adult, [field]: 'x' })).toThrow(/identification only/);
    }
    expect(() => refuseRemovedFields(adult)).not.toThrow();
  });

  it('the registration schema rejects sponsor sign-up and unknown fields, and requires identification for patients', () => {
    const base = { email: 'a@example.org', phoneNumber: '+250788123456', password: 'Long-enough-1', firstName: 'A', lastName: 'B' };
    expect(userRegistrationSchema.safeParse({ ...base, userType: 'sponsor' }).success).toBe(false);
    expect(userRegistrationSchema.safeParse({ ...base, userType: 'patient' }).success).toBe(false);
    expect(userRegistrationSchema.safeParse({ ...base, userType: 'patient', ...adult }).success).toBe(true);
    expect(userRegistrationSchema.safeParse({ ...base, userType: 'patient', ...adult, allergies: [] }).success).toBe(false);
    expect(userRegistrationSchema.safeParse({ ...base, userType: 'doctor' }).success).toBe(true);
  });

  it('keys identity documents by a digest that ignores spaces and case, and refuses a second account', async () => {
    expect(idDigest('passport', 'pa 123-4567')).toBe(idDigest('passport', 'PA1234567'));
    expect(idDigest('passport', 'PA1234567')).not.toBe(idDigest('national_id', 'PA1234567'));
    const limit = jest.fn().mockResolvedValue([{ userId: 'someone-else' }]);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: () => ({ limit }) }) });
    await expect(assertIdentityDocumentFree('national_id', adult.idNumber)).rejects.toMatchObject({ statusCode: 409 });
    limit.mockResolvedValue([]);
    await expect(assertIdentityDocumentFree('national_id', adult.idNumber)).resolves.toBeUndefined();
  });

  it('computes age on a date', () => {
    expect(ageOn('2010-12-29', '2026-12-28')).toBe(15);
    expect(ageOn('2010-12-28', '2026-12-28')).toBe(16);
  });
});

describe('DOC-4: 1 July cut-off', () => {
  it('ends a licence year on the next 30 June', () => {
    expect(licenceYearEnd('2026-12-28')).toBe('2027-06-30');
    expect(licenceYearEnd('2026-07-01')).toBe('2027-06-30');
    expect(licenceYearEnd('2026-06-30')).toBe('2026-06-30');
    expect(licenceYearEnd('2027-01-05')).toBe('2027-06-30');
  });
});
