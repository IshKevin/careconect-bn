import { and, desc, eq, getTableColumns, lt } from 'drizzle-orm';
import { db } from '../config/database';
import { patientSymptomCheckins } from '../db/schemas';
import { ConflictError, ValidationError } from '../utils/errors';
import { logger } from '../config/logger';
import { evaluate } from './rules-engine.service';
import type { TriageLevel } from '../db/schemas';
import { adviceFor, patientProfile, raiseSignal } from './emergency.service';
import { getSettings } from './settings.service';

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
  /** IN17: made on the phone; a repeat with the same ID returns the check-in already saved. */
  clientRecordId?: string;
}

// IN17: a check-in sent again with the same client record ID (replayed after the reply was lost)
// returns the row saved the first time; raiseSignal is idempotent per check-in, so no second
// emergency signal is made. A different check-in under the same ID is refused (409).
const savedEarlier = async (patientUserId: string, input: CheckinInput, symptoms: string[], warningSigns: string[]) => {
  const [row] = input.clientRecordId
    ? await db
        .select()
        .from(patientSymptomCheckins)
        .where(and(eq(patientSymptomCheckins.patientUserId, patientUserId), eq(patientSymptomCheckins.clientRecordId, input.clientRecordId)))
        .limit(1)
    : [];
  const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  if (
    !row ||
    row.severity !== input.severity ||
    row.trend !== input.trend ||
    !sameList(row.symptoms, symptoms) ||
    !sameList([...row.warningSigns].sort(), [...warningSigns].sort())
  ) {
    throw new ConflictError('A different check-in was already saved with this record ID.');
  }
  return row;
};

// The client record ID is only for de-duplication; replies and lists leave it out.
const { clientRecordId: _hidden, ...checkinColumns } = getTableColumns(patientSymptomCheckins);

export const addCheckin = async (patientUserId: string, input: CheckinInput) => {
  const warningSigns = [...new Set(input.warningSigns ?? [])];
  const unknown = warningSigns.filter((sign) => !(sign in WARNING_SIGNS));
  if (unknown.length) throw new ValidationError(`Unknown warning sign: ${unknown.join(', ')}`);
  if (input.startedOn && input.startedOn > new Date().toISOString().slice(0, 10)) {
    throw new ValidationError('The start date cannot be in the future');
  }
  const symptoms = [...new Set(input.symptoms.map((s) => s.trim()).filter(Boolean))];
  if (!symptoms.length) throw new ValidationError('Enter at least one symptom');

  const [inserted] = await db
    .insert(patientSymptomCheckins)
    .values({
      patientUserId,
      symptoms,
      severity: input.severity,
      startedOn: input.startedOn ?? null,
      trend: input.trend,
      warningSigns,
      notes: input.notes || null,
      clientRecordId: input.clientRecordId ?? null,
    })
    .onConflictDoNothing()
    .returning();
  const { clientRecordId: _clientRecordId, ...created } = inserted ?? (await savedEarlier(patientUserId, input, symptoms, warningSigns));

  // Section 7: the approved red-flag rules decide the level. If they cannot be loaded, any
  // warning sign still counts as an emergency (fail safe).
  const facts = { 'checkin.warningSigns': warningSigns };
  const evaluation = evaluate('redFlags', facts, await patientProfile(patientUserId));
  const floor: TriageLevel = evaluation.ruleSet === null && warningSigns.length ? 'emergency' : 'information';
  const { emergencyNumber } = await getSettings();
  let level: TriageLevel = evaluation.level === 'information' ? floor : evaluation.level;
  let caseId: string | null = null;
  if (level !== 'information') {
    try {
      const raised = await raiseSignal({ patientUserId, source: 'checkin', sourceRef: created.checkinId, idempotencyKey: `checkin-${created.checkinId}`, facts, evaluation, floor });
      level = raised.level;
      caseId = raised.caseId;
    } catch (error) {
      // The patient still gets the advice below; the failure is logged for follow-up.
      logger.error('Could not raise an emergency signal for a check-in', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const urgent = level === 'emergency' || level === 'urgent';
  return {
    ...created,
    urgent,
    triageLevel: level,
    emergencyCaseId: caseId,
    emergencyNumber,
    advice: urgent
      ? adviceFor(evaluation, level, emergencyNumber) ?? EMERGENCY_ADVICE.replace(/\b912\b/g, emergencyNumber)
      : `Saved. If your symptoms get worse, book an appointment or call ${emergencyNumber} in an emergency.`,
  };
};

export const listCheckins = (patientUserId: string, filters: { before?: Date; limit?: number } = {}) =>
  db
    .select(checkinColumns)
    .from(patientSymptomCheckins)
    .where(
      and(
        eq(patientSymptomCheckins.patientUserId, patientUserId),
        filters.before ? lt(patientSymptomCheckins.createdAt, filters.before) : undefined,
      ),
    )
    .orderBy(desc(patientSymptomCheckins.createdAt))
    .limit(Math.min(filters.limit ?? 50, 200));
