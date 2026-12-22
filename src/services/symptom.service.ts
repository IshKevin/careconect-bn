import { and, desc, eq, lt } from 'drizzle-orm';
import { db } from '../config/database';
import { patientSymptomCheckins } from '../db/schemas';
import { ValidationError } from '../utils/errors';

// PB03: symptom check-ins. IsanoMed does not diagnose: a check-in is a record for the patient and
// their doctor. When the patient ticks a warning sign, the reply tells them to get help now.
//
// CLINICAL REVIEW NEEDED before release: this warning-sign list and the advice text were written
// by engineering and must be approved by a clinician. Mental-health crisis handling is deliberately
// not included here; it needs its own clinician-approved pathway (PD09).

export const WARNING_SIGNS: Record<string, string> = {
  chest_pain: 'Chest pain or pressure',
  difficulty_breathing: 'Difficulty breathing',
  fainting: 'Fainting or very hard to wake',
  severe_bleeding: 'Heavy bleeding that does not stop',
  stroke_signs: 'Face drooping, weak arm or leg, or trouble speaking',
  confusion: 'Sudden confusion',
  seizure: 'A seizure (fit)',
};

export const TRENDS = ['new', 'better', 'same', 'worse'] as const;
export type Trend = (typeof TRENDS)[number];

export const EMERGENCY_ADVICE =
  'These can be signs of an emergency. Call 912 (SAMU ambulance) or go to the nearest hospital now. Do not wait for an online appointment.';

export interface CheckinInput {
  symptoms: string[];
  severity: number;
  startedOn?: string;
  trend: Trend;
  warningSigns?: string[];
  notes?: string;
}

export const addCheckin = async (patientUserId: string, input: CheckinInput) => {
  const warningSigns = [...new Set(input.warningSigns ?? [])];
  const unknown = warningSigns.filter((sign) => !(sign in WARNING_SIGNS));
  if (unknown.length) throw new ValidationError(`Unknown warning sign: ${unknown.join(', ')}`);
  if (input.startedOn && input.startedOn > new Date().toISOString().slice(0, 10)) {
    throw new ValidationError('The start date cannot be in the future');
  }
  const symptoms = [...new Set(input.symptoms.map((s) => s.trim()).filter(Boolean))];
  if (!symptoms.length) throw new ValidationError('Enter at least one symptom');

  const [created] = await db
    .insert(patientSymptomCheckins)
    .values({
      patientUserId,
      symptoms,
      severity: input.severity,
      startedOn: input.startedOn ?? null,
      trend: input.trend,
      warningSigns,
      notes: input.notes || null,
    })
    .returning();

  const urgent = warningSigns.length > 0;
  return {
    ...created,
    urgent,
    advice: urgent ? EMERGENCY_ADVICE : 'Saved. If your symptoms get worse, book an appointment or call 912 in an emergency.',
  };
};

export const listCheckins = (patientUserId: string, filters: { before?: Date; limit?: number } = {}) =>
  db
    .select()
    .from(patientSymptomCheckins)
    .where(
      and(
        eq(patientSymptomCheckins.patientUserId, patientUserId),
        filters.before ? lt(patientSymptomCheckins.createdAt, filters.before) : undefined,
      ),
    )
    .orderBy(desc(patientSymptomCheckins.createdAt))
    .limit(Math.min(filters.limit ?? 50, 200));
