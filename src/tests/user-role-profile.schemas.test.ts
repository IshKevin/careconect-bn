import { updateUserProfileSchema, updateUserRoleSchema } from '../db/schemas/users';

describe('user profile and role schemas', () => {
  test('accepts and clears optional demographic profile fields', () => {
    expect(updateUserProfileSchema.safeParse({
      dateOfBirth: '1990-04-15',
      gender: 'female',
      address: 'Kigali',
    }).success).toBe(true);

    expect(updateUserProfileSchema.safeParse({
      dateOfBirth: null,
      gender: null,
      address: null,
    }).success).toBe(true);
  });

  test('rejects invalid demographic profile values', () => {
    expect(updateUserProfileSchema.safeParse({ dateOfBirth: '15/04/1990' }).success).toBe(false);
    expect(updateUserProfileSchema.safeParse({ gender: 'unknown' }).success).toBe(false);
    expect(updateUserProfileSchema.safeParse({ address: 'a'.repeat(1001) }).success).toBe(false);
  });

  test('requires doctor credentials together and only for doctor roles', () => {
    expect(updateUserRoleSchema.safeParse({ userType: 'doctor' }).success).toBe(true);
    expect(updateUserRoleSchema.safeParse({
      userType: 'doctor',
      medicalLicenseNumber: 'LIC-123',
    }).success).toBe(false);
    expect(updateUserRoleSchema.safeParse({
      userType: 'patient',
      medicalLicenseNumber: 'LIC-123',
      specialty: 'cardiology',
    }).success).toBe(false);
    expect(updateUserRoleSchema.safeParse({
      userType: 'doctor',
      medicalLicenseNumber: 'LIC-123',
      specialty: 'cardiology',
    }).success).toBe(true);
  });
});
