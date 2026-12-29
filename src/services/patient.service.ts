import { publishEventSafely } from './events.service';
import { eq, and, desc, asc, like, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { users } from '../db/schemas/users';
import { userProfiles } from '../db/schemas/user-profiles';
import {
  patients,
  patientMedicalHistory,
  patientAllergies,
  patientMedications,
  patientPreferences,
  patientFamilyLinks,
} from '../db/schemas/patients';
import { currentHistory, doctorAllergyRows, doctorConditionRows, doctorMedicationRows, isSuperseded } from './emr/current-history';
import { NotFoundError, ConflictError, ValidationError, AuthorizationError } from '../utils/errors';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

const newestFirst = (a: { createdAt: Date }, b: { createdAt: Date }) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

// Validation schemas
const createPatientProfileSchema = z.object({
  emergencyContactName: z.string().min(1, 'Emergency contact name is required').max(255).optional(),
  emergencyContactPhone: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  emergencyContactRelationship: z.string().max(100).optional(),
  bloodType: z.enum(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']).optional(),
  height: z.number().min(50).max(300).optional(), // cm
  weight: z.number().min(1).max(500).optional(), // kg
  insuranceProvider: z.string().max(255).optional(),
  insurancePolicyNumber: z.string().max(100).optional(),
  insuranceGroupNumber: z.string().max(100).optional(),
  preferredPharmacy: z.string().max(255).optional(),
});

const addMedicalHistorySchema = z.object({
  conditionType: z.enum(['allergy', 'chronic_condition', 'past_surgery', 'family_history', 'medication']),
  conditionName: z.string().min(1, 'Condition name is required').max(255),
  conditionCode: z.string().max(50).optional(),
  severity: z.enum(['mild', 'moderate', 'severe', 'critical']).optional(),
  onsetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  resolvedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  notes: z.string().optional(),
});

const addAllergySchema = z.object({
  allergenType: z.enum(['drug', 'food', 'environmental', 'other']),
  allergenName: z.string().min(1, 'Allergen name is required').max(255),
  reactionSeverity: z.enum(['mild', 'moderate', 'severe', 'critical']).optional(),
  symptoms: z.string().optional(), // Will be stored as JSON
  firstOccurrence: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  lastOccurrence: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  treatmentNotes: z.string().optional(),
});

const addMedicationSchema = z.object({
  medicationName: z.string().min(1, 'Medication name is required').max(255),
  genericName: z.string().max(255).optional(),
  dosage: z.string().max(100).optional(),
  frequency: z.string().max(100).optional(),
  route: z.enum(['oral', 'injection', 'topical', 'inhalation', 'other']).optional(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format').optional(),
  pharmacyFilled: z.string().max(255).optional(),
  sideEffects: z.string().optional(), // Will be stored as JSON
  isActive: z.boolean().default(true),
});

// Edits send only the fields that change. An empty string clears an optional text or date field.
const dateOrEmpty = z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format'), z.literal('')]).optional();
const updateAllergySchema = addAllergySchema.extend({ firstOccurrence: dateOrEmpty, lastOccurrence: dateOrEmpty }).partial();
const updateMedicationSchema = addMedicationSchema.extend({ startDate: dateOrEmpty, endDate: dateOrEmpty, isActive: z.boolean().optional() }).partial();

const toDateOrNull = (value: string | undefined) => (value === undefined ? undefined : value === '' ? null : new Date(value));

// PB09. Consent choices (research, marketing, data sharing) moved to consent records (consent.service.ts);
// fields not listed here are ignored.
const updatePreferencesSchema = z.object({
  preferredCommunicationMethod: z.enum(['email', 'sms', 'phone', 'app_notification']).optional(),
  appointmentReminderTiming: z.number().int().min(1).max(168).optional(), // hours before, 1 hour to 1 week
  appointmentReminders: z.boolean().optional(),
  // Kinyarwanda, French or English (PA11). Messages and screens use it; untranslated text falls back to English.
  language: z.enum(['en', 'rw', 'fr']).optional(),
  textSize: z.enum(['normal', 'large', 'larger']).optional(),
  notifyContactsInEmergency: z.boolean().optional(),
});

const addFamilyMemberSchema = z.object({
  familyMemberName: z.string().min(1, 'Family member name is required').max(255),
  familyMemberPhone: z.string().regex(/^\+250\d{9}$/, 'Phone number must be in format +250XXXXXXXXX').optional(),
  familyMemberRelationship: z.string().max(100).optional(),
});



export class PatientService {
  // Check if user is a patient
  private async validatePatientUser(userId: string): Promise<void> {
    const user = await db
      .select({ userType: users.userType })
      .from(users)
      .where(eq(users.userId, userId))
      .limit(1);

    if (!user[0]) {
      throw new NotFoundError('User');
    }

    if (user[0].userType !== 'patient') {
      throw new AuthorizationError('Only patients can access this resource');
    }
  }

  // Generate unique medical record number
  private async generateMedicalRecordNumber(): Promise<string> {
    const prefix = 'MRN';
    const timestamp = Date.now().toString().slice(-8);
    const random = Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    return `${prefix}${timestamp}${random}`;
  }

  // Create or update patient profile
  async createOrUpdatePatientProfile(userId: string, data: z.infer<typeof createPatientProfileSchema>) {
    await this.validatePatientUser(userId);

    // ACC-6: blood type, height and weight belong to the clinical file (the doctor records them as vital
    // signs or history). The patient's own profile keeps contact, insurance and pharmacy details only.
    const clinicalKeys = ['bloodType', 'height', 'weight'].filter((k) => data && (data as Record<string, unknown>)[k] !== undefined);
    if (clinicalKeys.length) {
      throw new AuthorizationError(`These are recorded by your doctor and cannot be changed here: ${clinicalKeys.join(', ')}`);
    }
    const validatedData = createPatientProfileSchema.parse(data);
    const normalizedData: any = {
      ...validatedData,
    };
    if (validatedData.height !== undefined) {
      normalizedData.height = validatedData.height.toString();
    }
    if (validatedData.weight !== undefined) {
      normalizedData.weight = validatedData.weight.toString();
    }

    // Check if patient profile exists
    const existingPatient = await db
      .select()
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (existingPatient[0]) {
      // Update existing profile
      await db
        .update(patients)
        .set({
          ...normalizedData,
          updatedAt: new Date(),
        })
        .where(eq(patients.userId, userId));

      const changedFields = Object.keys(validatedData).filter((k) => (validatedData as Record<string, unknown>)[k] !== undefined);
      if (changedFields.length) {
        await publishEventSafely({ type: 'patient.profile.updated', subjectId: userId, dedupeKey: `patient.profile.updated:${uuidv4()}`, data: { patientId: userId, changedFields } });
      }
      return this.getPatientProfile(userId);
    } else {
      // Create new patient profile
      const medicalRecordNumber = await this.generateMedicalRecordNumber();

      const patientId = uuidv4();
      await db.insert(patients).values({
        patientId,
        userId,
        medicalRecordNumber,
        ...normalizedData,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Create default preferences
      await db.insert(patientPreferences).values({
        preferenceId: uuidv4(),
        patientId,
        preferredCommunicationMethod: 'email',
        appointmentReminderTiming: '24',
        marketingConsent: false,
        researchParticipationConsent: false,
        updatedAt: new Date(),
      });

      return this.getPatientProfile(userId);
    }
  }

  // Get patient profile with all related data
  async getPatientProfile(userId: string) {
    await this.validatePatientUser(userId);

    const patientData = await db
      .select({
        // Patient info
        patientId: patients.patientId,
        medicalRecordNumber: patients.medicalRecordNumber,
        emergencyContactName: patients.emergencyContactName,
        emergencyContactPhone: patients.emergencyContactPhone,
        emergencyContactRelationship: patients.emergencyContactRelationship,
        bloodType: patients.bloodType,
        height: patients.height,
        weight: patients.weight,
        insuranceProvider: patients.insuranceProvider,
        insurancePolicyNumber: patients.insurancePolicyNumber,
        insuranceGroupNumber: patients.insuranceGroupNumber,
        preferredPharmacy: patients.preferredPharmacy,
        createdAt: patients.createdAt,
        updatedAt: patients.updatedAt,
        // User info
        email: users.email,
        phoneNumber: users.phoneNumber,
        userType: users.userType,
        accountStatus: users.accountStatus,
        // Profile info
        firstName: userProfiles.firstName,
        lastName: userProfiles.lastName,
      })
      .from(patients)
      .innerJoin(users, eq(patients.userId, users.userId))
      .leftJoin(userProfiles, eq(users.userId, userProfiles.userId))
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patientData[0]) {
      throw new NotFoundError('Patient profile');
    }

    return patientData[0];
  }

  // Add medical history entry
  async addMedicalHistory(userId: string, data: z.infer<typeof addMedicalHistorySchema>) {
    await this.validatePatientUser(userId);

    const validatedData = addMedicalHistorySchema.parse(data);

    // Get patient ID
    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await db.insert(patientMedicalHistory).values({
      historyId: uuidv4(),
      patientId: patient[0].patientId,
      conditionType: validatedData.conditionType,
      conditionName: validatedData.conditionName,
      conditionCode: validatedData.conditionCode,
      severity: validatedData.severity,
      onsetDate: validatedData.onsetDate ? new Date(validatedData.onsetDate) : undefined,
      resolvedDate: validatedData.resolvedDate ? new Date(validatedData.resolvedDate) : undefined,
      notes: validatedData.notes,
      documentedBy: userId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    return { success: true, message: 'Medical history added successfully' };
  }

  // Get medical history
  async getMedicalHistory(userId: string) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      return [];
    }

    const rows = await db
      .select({
        historyId: patientMedicalHistory.historyId,
        conditionType: patientMedicalHistory.conditionType,
        conditionName: patientMedicalHistory.conditionName,
        conditionCode: patientMedicalHistory.conditionCode,
        severity: patientMedicalHistory.severity,
        onsetDate: patientMedicalHistory.onsetDate,
        resolvedDate: patientMedicalHistory.resolvedDate,
        notes: patientMedicalHistory.notes,
        source: patientMedicalHistory.source,
        verificationStatus: patientMedicalHistory.verificationStatus,
        verifiedAt: patientMedicalHistory.verifiedAt,
        createdAt: patientMedicalHistory.createdAt,
        updatedAt: patientMedicalHistory.updatedAt,
      })
      .from(patientMedicalHistory)
      .where(eq(patientMedicalHistory.patientId, patient[0].patientId))
      .orderBy(desc(patientMedicalHistory.createdAt));
    // One source of truth (emr/current-history.ts): the doctor's recorded conditions, and old rows not brought in.
    const current = await currentHistory(userId);
    return [...doctorConditionRows(current), ...rows.filter((r) => !isSuperseded(current, 'patient_medical_history', r.historyId))].sort(newestFirst);
  }

  // Add allergy
  async addAllergy(userId: string, data: z.infer<typeof addAllergySchema>) {
    await this.validatePatientUser(userId);

    const validatedData = addAllergySchema.parse(data);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await db.insert(patientAllergies).values({
      allergyId: uuidv4(),
      patientId: patient[0].patientId,
      allergenType: validatedData.allergenType,
      allergenName: validatedData.allergenName,
      reactionSeverity: validatedData.reactionSeverity,
      symptoms: validatedData.symptoms,
      firstOccurrence: validatedData.firstOccurrence ? new Date(validatedData.firstOccurrence) : undefined,
      lastOccurrence: validatedData.lastOccurrence ? new Date(validatedData.lastOccurrence) : undefined,
      treatmentNotes: validatedData.treatmentNotes,
      verifiedByDoctor: false,
      createdAt: new Date(),
    });

    return { success: true, message: 'Allergy added successfully' };
  }

  // Get allergies
  async getAllergies(userId: string) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      return [];
    }

    const rows = await db
      .select()
      .from(patientAllergies)
      .where(eq(patientAllergies.patientId, patient[0].patientId))
      .orderBy(desc(patientAllergies.createdAt));
    // One source of truth (emr/current-history.ts): the doctor's recorded allergies, and old rows not brought in.
    const current = await currentHistory(userId);
    return [...doctorAllergyRows(current), ...rows.filter((r) => !isSuperseded(current, 'patient_allergies', r.allergyId))].sort(newestFirst);
  }

  // Add medication
  async addMedication(userId: string, data: z.infer<typeof addMedicationSchema>) {
    await this.validatePatientUser(userId);

    const validatedData = addMedicationSchema.parse(data);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await db.insert(patientMedications).values({
      medicationId: uuidv4(),
      patientId: patient[0].patientId,
      medicationName: validatedData.medicationName,
      genericName: validatedData.genericName,
      dosage: validatedData.dosage,
      frequency: validatedData.frequency,
      route: validatedData.route,
      startDate: validatedData.startDate ? new Date(validatedData.startDate) : undefined,
      endDate: validatedData.endDate ? new Date(validatedData.endDate) : undefined,
      pharmacyFilled: validatedData.pharmacyFilled,
      sideEffects: validatedData.sideEffects,
      isActive: validatedData.isActive,
      createdAt: new Date(),
    });

    return { success: true, message: 'Medication added successfully' };
  }

  // Get medications
  async getMedications(userId: string, activeOnly: boolean = false) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      return [];
    }

    const conditions = [eq(patientMedications.patientId, patient[0].patientId)];
    if (activeOnly) {
      conditions.push(eq(patientMedications.isActive, true));
    }

    const rows = await db
      .select()
      .from(patientMedications)
      .where(and(...conditions))
      .orderBy(desc(patientMedications.createdAt));
    // One source of truth (emr/current-history.ts): the doctor's recorded medicines, and old rows not brought in.
    const current = await currentHistory(userId);
    return [...doctorMedicationRows(current, activeOnly), ...rows.filter((r) => !isSuperseded(current, 'patient_medications', r.medicationId))].sort(newestFirst);
  }

  // Update medication status (active/inactive)
  async updateMedicationStatus(userId: string, medicationId: string, isActive: boolean) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    // Verify the medication belongs to this patient
    const medication = await db
      .select()
      .from(patientMedications)
      .where(and(
        eq(patientMedications.medicationId, medicationId),
        eq(patientMedications.patientId, patient[0].patientId)
      ))
      .limit(1);

    if (!medication[0]) {
      throw new NotFoundError('Medication not found');
    }

    await db
      .update(patientMedications)
      // PA04: stopping a medicine keeps it in the history; an end date is set when there was none.
      .set({
        isActive,
        endDate: isActive ? null : medication[0].endDate ?? new Date(),
        verificationStatus: 'unverified',
        verifiedBy: null,
        verifiedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(patientMedications.medicationId, medicationId));

    return { success: true, message: `Medication ${isActive ? 'activated' : 'deactivated'} successfully` };
  }

  // Update patient preferences (creates them, and the patient record, when missing)
  async updatePreferences(userId: string, data: z.infer<typeof updatePreferencesSchema>) {
    await this.validatePatientUser(userId);
    const v = updatePreferencesSchema.parse(data);
    const patientId = await this.ensurePatientId(userId);

    const values = {
      preferredCommunicationMethod: v.preferredCommunicationMethod,
      appointmentReminderTiming: v.appointmentReminderTiming === undefined ? undefined : String(v.appointmentReminderTiming),
      appointmentReminders: v.appointmentReminders,
      language: v.language,
      textSize: v.textSize,
      notifyContactsInEmergency: v.notifyContactsInEmergency,
      updatedAt: new Date(),
    };
    await db
      .insert(patientPreferences)
      .values({ patientId, ...values })
      .onConflictDoUpdate({ target: patientPreferences.patientId, set: values });

    return this.getPreferences(userId);
  }

  // Get patient preferences (defaults when none were saved yet)
  async getPreferences(userId: string) {
    await this.validatePatientUser(userId);
    const [row] = await db
      .select({
        preferredCommunicationMethod: patientPreferences.preferredCommunicationMethod,
        appointmentReminderTiming: patientPreferences.appointmentReminderTiming,
        appointmentReminders: patientPreferences.appointmentReminders,
        language: patientPreferences.language,
        textSize: patientPreferences.textSize,
        notifyContactsInEmergency: patientPreferences.notifyContactsInEmergency,
        updatedAt: patientPreferences.updatedAt,
      })
      .from(patientPreferences)
      .innerJoin(patients, eq(patients.patientId, patientPreferences.patientId))
      .where(eq(patients.userId, userId))
      .limit(1);

    return {
      preferredCommunicationMethod: row?.preferredCommunicationMethod ?? 'email',
      appointmentReminderTiming: Number(row?.appointmentReminderTiming ?? 24),
      appointmentReminders: row?.appointmentReminders ?? true,
      language: row?.language ?? 'en',
      textSize: row?.textSize ?? 'normal',
      notifyContactsInEmergency: row?.notifyContactsInEmergency ?? false,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  // The patient record (and its default preferences), created on first use.
  async ensurePatientId(userId: string): Promise<string> {
    const [existing] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, userId)).limit(1);
    if (existing) return existing.patientId;
    const created = await this.createOrUpdatePatientProfile(userId, {});
    return created.patientId;
  }

  // Get complete patient medical summary
  async getMedicalSummary(userId: string) {
    await this.validatePatientUser(userId);

    const [profile, medicalHistory, allergies, medications, preferences] = await Promise.all([
      this.getPatientProfile(userId).catch(() => null),
      this.getMedicalHistory(userId),
      this.getAllergies(userId),
      this.getMedications(userId, true), // Only active medications
      this.getPreferences(userId),
    ]);

    return {
      profile,
      medicalHistory,
      allergies,
      activeMedications: medications,
      preferences,
      summary: {
        hasProfile: !!profile,
        medicalHistoryCount: medicalHistory.length,
        allergiesCount: allergies.length,
        activeMedicationsCount: medications.length,
        lastUpdated: profile?.updatedAt || null,
      },
    };
  }

  // Delete medical history entry
  async deleteMedicalHistory(userId: string, historyId: string) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await this.deleteUnverified(patientMedicalHistory, patientMedicalHistory.historyId, patientMedicalHistory.patientId, historyId, patient[0].patientId, 'Medical history entry');

    return { success: true, message: 'Medical history entry deleted successfully' };
  }

  // Update allergy (only the patient's own record)
  async updateAllergy(userId: string, allergyId: string, data: z.infer<typeof updateAllergySchema>) {
    await this.validatePatientUser(userId);
    const v = updateAllergySchema.parse(data);
    const patientId = await this.requirePatientId(userId);

    const updated = await db
      .update(patientAllergies)
      .set({
        allergenType: v.allergenType,
        allergenName: v.allergenName,
        reactionSeverity: v.reactionSeverity,
        symptoms: v.symptoms,
        treatmentNotes: v.treatmentNotes,
        firstOccurrence: toDateOrNull(v.firstOccurrence),
        lastOccurrence: toDateOrNull(v.lastOccurrence),
        // A change by the patient needs a fresh check by a clinician.
        verifiedByDoctor: false,
        verificationStatus: 'unverified',
        verifiedBy: null,
        verifiedAt: null,
        updatedAt: new Date(),
      })
      // PA10: an entry a clinician has checked is not changed silently; the patient asks for a correction.
      .where(and(eq(patientAllergies.allergyId, allergyId), eq(patientAllergies.patientId, patientId), sql`${patientAllergies.verificationStatus} <> 'verified'`))
      .returning();

    if (!updated[0]) {
      const [exists] = await db.select({ id: patientAllergies.allergyId }).from(patientAllergies).where(and(eq(patientAllergies.allergyId, allergyId), eq(patientAllergies.patientId, patientId))).limit(1);
      if (exists) throw new ValidationError('A clinician has checked this allergy. To change it, ask for a correction from your record.');
      throw new NotFoundError('Allergy');
    }
    return updated[0];
  }

  // Update medication (only the patient's own record)
  async updateMedication(userId: string, medicationId: string, data: z.infer<typeof updateMedicationSchema>) {
    await this.validatePatientUser(userId);
    const v = updateMedicationSchema.parse(data);
    const patientId = await this.requirePatientId(userId);

    const updated = await db
      .update(patientMedications)
      .set({
        medicationName: v.medicationName,
        genericName: v.genericName,
        dosage: v.dosage,
        frequency: v.frequency,
        route: v.route,
        pharmacyFilled: v.pharmacyFilled,
        sideEffects: v.sideEffects,
        isActive: v.isActive,
        startDate: toDateOrNull(v.startDate),
        endDate: toDateOrNull(v.endDate),
        // A change by the patient needs a fresh check by a clinician.
        verificationStatus: 'unverified',
        verifiedBy: null,
        verifiedAt: null,
        updatedAt: new Date(),
      })
      // PA10: an entry a clinician has checked is not changed silently; the patient asks for a correction.
      .where(and(eq(patientMedications.medicationId, medicationId), eq(patientMedications.patientId, patientId), sql`${patientMedications.verificationStatus} <> 'verified'`))
      .returning();

    if (!updated[0]) {
      const [exists] = await db.select({ id: patientMedications.medicationId }).from(patientMedications).where(and(eq(patientMedications.medicationId, medicationId), eq(patientMedications.patientId, patientId))).limit(1);
      if (exists) throw new ValidationError('A clinician has checked this medication. To change it, ask for a correction from your record.');
      throw new NotFoundError('Medication');
    }
    return updated[0];
  }

  // Patients may remove their own entries, but not ones a clinician has checked (PA10: verified
  // clinical records are not silently changed). Those need a correction through the doctor.
  private async deleteUnverified(
    table: typeof patientMedicalHistory | typeof patientAllergies | typeof patientMedications,
    idColumn: any,
    patientColumn: any,
    id: string,
    patientId: string,
    label: string,
  ) {
    const owned = and(eq(idColumn, id), eq(patientColumn, patientId));
    const deleted = await db
      .delete(table)
      .where(and(owned, sql`${table.verificationStatus} <> 'verified'`))
      .returning({ id: idColumn });
    if (deleted.length) return;
    const [exists] = await db.select({ id: idColumn }).from(table as any).where(owned).limit(1);
    if (exists) throw new ValidationError(`A clinician has checked this ${label.toLowerCase()}. Ask your doctor to correct or remove it.`);
    throw new NotFoundError(label);
  }

  private async requirePatientId(userId: string): Promise<string> {
    const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, userId)).limit(1);
    if (!patient) throw new NotFoundError('Patient profile');
    return patient.patientId;
  }

  // Delete allergy
  async deleteAllergy(userId: string, allergyId: string) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await this.deleteUnverified(patientAllergies, patientAllergies.allergyId, patientAllergies.patientId, allergyId, patient[0].patientId, 'Allergy');

    return { success: true, message: 'Allergy deleted successfully' };
  }

  // Delete medication
  async deleteMedication(userId: string, medicationId: string) {
    await this.validatePatientUser(userId);

    const patient = await db
      .select({ patientId: patients.patientId })
      .from(patients)
      .where(eq(patients.userId, userId))
      .limit(1);

    if (!patient[0]) {
      throw new NotFoundError('Patient profile');
    }

    await this.deleteUnverified(patientMedications, patientMedications.medicationId, patientMedications.patientId, medicationId, patient[0].patientId, 'Medication');

    return { success: true, message: 'Medication deleted successfully' };
  }
}

// Export validation schemas for use in controllers
export {
  createPatientProfileSchema,
  addMedicalHistorySchema,
  addAllergySchema,
  addMedicationSchema,
  updatePreferencesSchema,
};