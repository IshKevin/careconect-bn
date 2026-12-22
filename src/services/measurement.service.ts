import { and, desc, eq, lt } from 'drizzle-orm';
import { db } from '../config/database';
import { patientMeasurements } from '../db/schemas';
import { NotFoundError, ValidationError } from '../utils/errors';

// PB04/PB05: manual measurements.
//
// CLINICAL REVIEW NEEDED before release: the limits and flag thresholds below are general adult
// screening values chosen by engineering. A clinician must approve (or replace) them, and they
// are not suitable for children or pregnancy. Two kinds of limit:
//  - hardMin/hardMax: physically implausible values; the request is refused (typing errors).
//  - flags: plausible values that are outside the usual range are saved and marked
//    low/high, or urgent when the patient should seek care now.

export type MeasurementFlag = 'normal' | 'low' | 'high' | 'urgent';

interface Range {
  hardMin: number;
  hardMax: number;
  urgentBelow?: number;
  lowBelow?: number;
  highAbove?: number;
  urgentAbove?: number;
}

interface MeasurementType {
  label: string;
  /** Allowed units; the first is the one flags are calculated in. */
  units: string[];
  /** Converts a value in another allowed unit to the first unit. */
  toCanonical?: Record<string, (value: number) => number>;
  range: Range;
  /** Blood pressure: value is systolic, value2 diastolic. */
  second?: { label: string; range: Range };
}

export const MEASUREMENT_TYPES: Record<string, MeasurementType> = {
  blood_pressure: {
    label: 'Blood pressure',
    units: ['mmHg'],
    range: { hardMin: 50, hardMax: 260, urgentBelow: 80, lowBelow: 90, highAbove: 139, urgentAbove: 179 },
    second: { label: 'Diastolic', range: { hardMin: 30, hardMax: 160, lowBelow: 60, highAbove: 89, urgentAbove: 119 } },
  },
  heart_rate: {
    label: 'Heart rate',
    units: ['bpm'],
    range: { hardMin: 20, hardMax: 250, urgentBelow: 40, lowBelow: 50, highAbove: 100, urgentAbove: 130 },
  },
  temperature: {
    label: 'Temperature',
    units: ['°C'],
    range: { hardMin: 30, hardMax: 45, urgentBelow: 35, lowBelow: 36, highAbove: 37.9, urgentAbove: 39.9 },
  },
  oxygen_saturation: {
    label: 'Oxygen saturation',
    units: ['%'],
    range: { hardMin: 50, hardMax: 100, urgentBelow: 92, lowBelow: 95 },
  },
  blood_glucose: {
    label: 'Blood glucose',
    units: ['mmol/L', 'mg/dL'],
    toCanonical: { 'mg/dL': (v) => v / 18 },
    range: { hardMin: 1, hardMax: 40, urgentBelow: 3, lowBelow: 4, highAbove: 10, urgentAbove: 16.7 },
  },
  respiratory_rate: {
    label: 'Breathing rate',
    units: ['breaths/min'],
    range: { hardMin: 4, hardMax: 70, urgentBelow: 8, lowBelow: 12, highAbove: 20, urgentAbove: 29 },
  },
  weight: { label: 'Weight', units: ['kg'], range: { hardMin: 1, hardMax: 400 } },
  height: { label: 'Height', units: ['cm'], range: { hardMin: 30, hardMax: 250 } },
};

export const MEASUREMENT_TYPE_KEYS = Object.keys(MEASUREMENT_TYPES);

const rank: Record<MeasurementFlag, number> = { normal: 0, low: 1, high: 1, urgent: 2 };
const worse = (a: MeasurementFlag, b: MeasurementFlag) => (rank[b] > rank[a] ? b : a);

const flagFor = (value: number, range: Range): MeasurementFlag => {
  if (range.urgentBelow !== undefined && value < range.urgentBelow) return 'urgent';
  if (range.urgentAbove !== undefined && value > range.urgentAbove) return 'urgent';
  if (range.lowBelow !== undefined && value < range.lowBelow) return 'low';
  if (range.highAbove !== undefined && value > range.highAbove) return 'high';
  return 'normal';
};

const checkHard = (label: string, value: number, range: Range, unit: string) => {
  if (!Number.isFinite(value) || value < range.hardMin || value > range.hardMax) {
    throw new ValidationError(`${label} must be between ${range.hardMin} and ${range.hardMax} ${unit}. Please check the reading.`);
  }
};

export interface MeasurementInput {
  type: string;
  value: number;
  value2?: number;
  unit: string;
  measuredAt: string;
  notes?: string;
}

/** Validates a reading and works out its flag. Exported for unit tests. */
export const assessMeasurement = (input: MeasurementInput): { flag: MeasurementFlag; canonicalValue: number } => {
  const type = MEASUREMENT_TYPES[input.type];
  if (!type) throw new ValidationError(`Unknown measurement type. Use one of: ${MEASUREMENT_TYPE_KEYS.join(', ')}`);
  if (!type.units.includes(input.unit)) {
    throw new ValidationError(`${type.label} must be entered in ${type.units.join(' or ')}`);
  }

  const canonicalUnit = type.units[0];
  const convert = type.toCanonical?.[input.unit];
  const canonicalValue = convert ? convert(input.value) : input.value;
  checkHard(type.label, canonicalValue, type.range, canonicalUnit);
  let flag = flagFor(canonicalValue, type.range);

  if (type.second) {
    if (input.value2 === undefined) throw new ValidationError(`${type.label} needs both numbers (for example 120/80)`);
    checkHard(type.second.label, input.value2, type.second.range, canonicalUnit);
    if (input.value2 >= input.value) throw new ValidationError('The first blood pressure number must be higher than the second');
    flag = worse(flag, flagFor(input.value2, type.second.range));
  } else if (input.value2 !== undefined) {
    throw new ValidationError(`${type.label} takes a single value`);
  }

  return { flag, canonicalValue };
};

const MAX_FUTURE_MS = 10 * 60_000;
const MAX_AGE_MS = 5 * 365 * 86_400_000;

export const addMeasurement = async (
  patientUserId: string,
  input: MeasurementInput,
  recordedBy: { userId: string; source: 'patient' | 'clinician' },
) => {
  const measuredAt = new Date(input.measuredAt);
  if (Number.isNaN(measuredAt.getTime())) throw new ValidationError('Enter when the reading was taken');
  if (measuredAt.getTime() > Date.now() + MAX_FUTURE_MS) throw new ValidationError('The reading time cannot be in the future');
  if (measuredAt.getTime() < Date.now() - MAX_AGE_MS) throw new ValidationError('Readings older than 5 years cannot be added');

  const { flag } = assessMeasurement(input);
  const [created] = await db
    .insert(patientMeasurements)
    .values({
      patientUserId,
      type: input.type,
      value: String(input.value),
      value2: input.value2 === undefined ? null : String(input.value2),
      unit: input.unit,
      flag,
      measuredAt,
      source: recordedBy.source,
      recordedBy: recordedBy.userId,
      notes: input.notes || null,
    })
    .returning();
  return { ...present(created), advice: adviceFor(flag) };
};

const adviceFor = (flag: MeasurementFlag) =>
  flag === 'urgent'
    ? 'This reading is outside the safe range. If you feel unwell, call 912 or go to the nearest health facility now.'
    : flag === 'normal'
      ? null
      : 'This reading is outside the usual range. Mention it to your doctor, and take it again later.';

const present = (row: typeof patientMeasurements.$inferSelect) => ({
  measurementId: row.measurementId,
  type: row.type,
  label: MEASUREMENT_TYPES[row.type]?.label ?? row.type,
  value: Number(row.value),
  value2: row.value2 === null ? null : Number(row.value2),
  unit: row.unit,
  flag: row.flag as MeasurementFlag,
  measuredAt: row.measuredAt,
  source: row.source,
  notes: row.notes,
  createdAt: row.createdAt,
});

export const listMeasurements = async (patientUserId: string, filters: { type?: string; before?: Date; limit?: number }) => {
  const conditions = [eq(patientMeasurements.patientUserId, patientUserId)];
  if (filters.type) conditions.push(eq(patientMeasurements.type, filters.type));
  if (filters.before) conditions.push(lt(patientMeasurements.measuredAt, filters.before));
  const rows = await db
    .select()
    .from(patientMeasurements)
    .where(and(...conditions))
    .orderBy(desc(patientMeasurements.measuredAt))
    .limit(Math.min(filters.limit ?? 100, 500));
  return rows.map(present);
};

/** Patients may delete their own entries; clinician entries stay. */
export const deleteMeasurement = async (patientUserId: string, measurementId: string) => {
  const [row] = await db
    .select({ source: patientMeasurements.source })
    .from(patientMeasurements)
    .where(and(eq(patientMeasurements.measurementId, measurementId), eq(patientMeasurements.patientUserId, patientUserId)))
    .limit(1);
  if (!row) throw new NotFoundError('Measurement');
  if (row.source !== 'patient') throw new ValidationError('A clinician recorded this reading. Ask them to correct it.');
  await db.delete(patientMeasurements).where(eq(patientMeasurements.measurementId, measurementId));
  return { removed: true };
};

export const measurementTypesForClient = () =>
  MEASUREMENT_TYPE_KEYS.map((key) => ({
    type: key,
    label: MEASUREMENT_TYPES[key].label,
    units: MEASUREMENT_TYPES[key].units,
    twoValues: Boolean(MEASUREMENT_TYPES[key].second),
  }));
