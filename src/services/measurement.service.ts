import { and, desc, eq, lt } from 'drizzle-orm';
import { db } from '../config/database';
import { patientMeasurements } from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { logger } from '../config/logger';
import { evaluate, type Evaluation } from './rules-engine.service';
import { patientProfile, raiseSignal, type PatientProfile } from './emergency.service';
import { getSettings } from './settings.service';
import { checkTrendsSafely } from './trend.service';

// PB04/PB05: manual measurements.
//
// CLINICAL REVIEW NEEDED before release: the limits and low/high thresholds below are general
// adult screening values chosen by engineering. A clinician must approve (or replace) them.
//  - hardMin/hardMax: physically implausible values; the request is refused (typing errors).
//  - low/high: plausible values outside the usual adult range, saved and marked.
//  - urgent: decided by the versioned vital-sign rule set in isanomed-clinical (EM05), not here.
// Adult ranges are not applied to children: their readings are saved as 'unassessed' until
// approved child rules exist (EM03).

export type MeasurementFlag = 'normal' | 'low' | 'high' | 'urgent' | 'unassessed';
const ADULT_BANDS = ['18-39', '40-64', '65+', 'unknown'];

interface Range {
  hardMin: number;
  hardMax: number;
  lowBelow?: number;
  highAbove?: number;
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
    range: { hardMin: 50, hardMax: 260, lowBelow: 90, highAbove: 139 },
    second: { label: 'Diastolic', range: { hardMin: 30, hardMax: 160, lowBelow: 60, highAbove: 89 } },
  },
  heart_rate: {
    label: 'Heart rate',
    units: ['bpm'],
    range: { hardMin: 20, hardMax: 250, lowBelow: 50, highAbove: 100 },
  },
  temperature: {
    label: 'Temperature',
    units: ['°C'],
    range: { hardMin: 30, hardMax: 45, lowBelow: 36, highAbove: 37.9 },
  },
  oxygen_saturation: {
    label: 'Oxygen saturation',
    units: ['%'],
    range: { hardMin: 50, hardMax: 100, lowBelow: 95 },
  },
  blood_glucose: {
    label: 'Blood glucose',
    units: ['mmol/L', 'mg/dL'],
    toCanonical: { 'mg/dL': (v) => v / 18 },
    range: { hardMin: 1, hardMax: 40, lowBelow: 4, highAbove: 10 },
  },
  respiratory_rate: {
    label: 'Breathing rate',
    units: ['breaths/min'],
    range: { hardMin: 4, hardMax: 70, lowBelow: 12, highAbove: 20 },
  },
  weight: { label: 'Weight', units: ['kg'], range: { hardMin: 1, hardMax: 400 } },
  height: { label: 'Height', units: ['cm'], range: { hardMin: 30, hardMax: 250 } },
  // Isano device readings. Only physical plausibility limits (to catch typing and sensor errors);
  // no low/high bands, because there are no approved clinical ranges for these.
  resting_heart_rate: { label: 'Resting heart rate', units: ['bpm'], range: { hardMin: 20, hardMax: 250 } },
  heart_rate_variability: { label: 'Heart rate variability', units: ['ms'], range: { hardMin: 1, hardMax: 500 } },
  steps: { label: 'Steps', units: ['steps'], range: { hardMin: 0, hardMax: 200_000 } },
  active_minutes: { label: 'Active minutes', units: ['min'], range: { hardMin: 0, hardMax: 1440 } },
  sleep_duration: { label: 'Sleep', units: ['h', 'min'], toCanonical: { min: (v) => v / 60 }, range: { hardMin: 0, hardMax: 24 } },
  body_fat: { label: 'Body fat', units: ['%'], range: { hardMin: 2, hardMax: 75 } },
};

/**
 * Where each reading type comes from in Android Health Connect (record type, and how the phone turns
 * it into one reading). Apple Health uses the matching HealthKit quantity types. The phone app reads
 * only the types the patient turned on and sends them through /measurements/import.
 */
export const HEALTH_CONNECT_MAPPING: Record<string, { record: string; note: string; appleHealth: string | null }> = {
  blood_pressure: { record: 'BloodPressureRecord', note: 'systolic -> value, diastolic -> value2 (mmHg)', appleHealth: 'HKCorrelationTypeIdentifierBloodPressure' },
  heart_rate: { record: 'HeartRateRecord', note: 'each sample (beatsPerMinute)', appleHealth: 'HKQuantityTypeIdentifierHeartRate' },
  resting_heart_rate: { record: 'RestingHeartRateRecord', note: 'beatsPerMinute', appleHealth: 'HKQuantityTypeIdentifierRestingHeartRate' },
  heart_rate_variability: { record: 'HeartRateVariabilityRmssdRecord', note: 'heartRateVariabilityMillis (RMSSD)', appleHealth: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN (SDNN, not RMSSD)' },
  steps: { record: 'StepsRecord', note: 'summed per local day; one reading per day, measuredAt = end of the last interval', appleHealth: 'HKQuantityTypeIdentifierStepCount' },
  active_minutes: { record: 'ExerciseSessionRecord', note: 'session minutes summed per local day', appleHealth: 'HKQuantityTypeIdentifierAppleExerciseTime' },
  sleep_duration: { record: 'SleepSessionRecord', note: 'session length in hours, measuredAt = session end', appleHealth: 'HKCategoryTypeIdentifierSleepAnalysis (asleep stages summed)' },
  oxygen_saturation: { record: 'OxygenSaturationRecord', note: 'percentage', appleHealth: 'HKQuantityTypeIdentifierOxygenSaturation (x100)' },
  respiratory_rate: { record: 'RespiratoryRateRecord', note: 'rate (breaths/min)', appleHealth: 'HKQuantityTypeIdentifierRespiratoryRate' },
  temperature: { record: 'BodyTemperatureRecord', note: 'temperature in °C', appleHealth: 'HKQuantityTypeIdentifierBodyTemperature' },
  blood_glucose: { record: 'BloodGlucoseRecord', note: 'level in mmol/L', appleHealth: 'HKQuantityTypeIdentifierBloodGlucose' },
  weight: { record: 'WeightRecord', note: 'kg', appleHealth: 'HKQuantityTypeIdentifierBodyMass' },
  height: { record: 'HeightRecord', note: 'metres x 100 -> cm', appleHealth: 'HKQuantityTypeIdentifierHeight' },
  body_fat: { record: 'BodyFatRecord', note: 'percentage', appleHealth: 'HKQuantityTypeIdentifierBodyFatPercentage (x100)' },
};

/** Isano: how a reading was captured. */
export const CAPTURE_METHODS = ['manual', 'photo', 'health_connect', 'apple_health', 'phone_sensor'] as const;
export type CaptureMethod = (typeof CAPTURE_METHODS)[number];

export const MEASUREMENT_TYPE_KEYS = Object.keys(MEASUREMENT_TYPES);

const rank: Record<MeasurementFlag, number> = { unassessed: 0, normal: 0, low: 1, high: 1, urgent: 2 };
const worse = (a: MeasurementFlag, b: MeasurementFlag) => (rank[b] > rank[a] ? b : a);

const flagFor = (value: number, range: Range): MeasurementFlag => {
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
  /** IN17: made on the phone; a repeat with the same ID returns the reading already saved. */
  clientRecordId?: string;
  /** PB07: set for readings imported from an approved integration (source 'import'). */
  imported?: ImportedFrom;
  /** Isano: how it was captured; a photo reading names the checked photo it was read from. */
  captureMethod?: CaptureMethod;
  sourceFileId?: string;
}

export const READING_QUALITIES = ['automatic', 'active', 'manual_entry', 'unknown'] as const;
export type ReadingQuality = (typeof READING_QUALITIES)[number];

/** PB07: where an imported reading came from, and how it was measured. */
export interface ImportedFrom {
  integration: string;
  deviceReadingId: string;
  device?: string | null;
  app?: string | null;
  /** How the source recorded it: by the device on its own, during an active session, typed in, or not said. */
  quality: ReadingQuality;
  /** The source's confidence in the value (0 to 1), when it gives one. */
  confidence?: number | null;
}

/** Validates a reading and works out its flag. Exported for unit tests. */
export const assessMeasurement = (
  input: MeasurementInput,
  profile: Pick<PatientProfile, 'ageBand'> & { sex?: string } = { ageBand: 'unknown' },
): { flag: MeasurementFlag; canonicalValue: number; evaluation: Evaluation; facts: Record<string, string | number> } => {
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

  const facts: Record<string, string | number> = { 'measurement.type': input.type, 'measurement.value': canonicalValue };
  if (input.value2 !== undefined) facts['measurement.value2'] = input.value2;
  const evaluation = evaluate('vitalSigns', facts, profile);
  if (!ADULT_BANDS.includes(profile.ageBand)) flag = 'unassessed';
  if (evaluation.level === 'urgent' || evaluation.level === 'emergency') flag = 'urgent';

  return { flag, canonicalValue, evaluation, facts };
};

// IN17: a create sent again with the same client record ID (an offline reading replayed after the
// reply was lost) returns the row saved the first time. The rest of addMeasurement runs again on it;
// raiseSignal is idempotent per reading, so no second emergency signal is made. A different reading
// under the same ID is refused (409) rather than answered with the old one.
const savedEarlier = async (patientUserId: string, input: MeasurementInput, measuredAt: Date) => {
  const [row] = input.imported
    ? await db
        .select()
        .from(patientMeasurements)
        .where(
          and(
            eq(patientMeasurements.patientUserId, patientUserId),
            eq(patientMeasurements.importIntegration, input.imported.integration),
            eq(patientMeasurements.deviceReadingId, input.imported.deviceReadingId),
          ),
        )
        .limit(1)
    : input.clientRecordId
    ? await db
        .select()
        .from(patientMeasurements)
        .where(and(eq(patientMeasurements.patientUserId, patientUserId), eq(patientMeasurements.clientRecordId, input.clientRecordId)))
        .limit(1)
    : [];
  // Stored with two decimals.
  const same = (stored: string | null, sent: number | undefined) =>
    stored === null ? sent === undefined : sent !== undefined && Math.abs(Number(stored) - sent) < 0.006;
  if (
    !row ||
    row.type !== input.type ||
    row.unit !== input.unit ||
    row.measuredAt.getTime() !== measuredAt.getTime() ||
    !same(row.value, input.value) ||
    !same(row.value2, input.value2)
  ) {
    throw new ConflictError('A different reading was already saved with this record ID.');
  }
  return row;
};

const MAX_FUTURE_MS = 10 * 60_000;
const MAX_AGE_MS = 5 * 365 * 86_400_000;

/** Saves a reading; `inserted` is false when it was a repeat of one already saved (IN17, PB07). */
export const saveMeasurement = async (
  patientUserId: string,
  input: MeasurementInput,
  recordedBy: { userId: string; source: 'patient' | 'clinician' | 'import' },
  options: { skipTrends?: boolean } = {},
) => {
  if ((recordedBy.source === 'import') !== Boolean(input.imported)) throw new ValidationError('Imported readings need their source details');
  const measuredAt = new Date(input.measuredAt);
  if (Number.isNaN(measuredAt.getTime())) throw new ValidationError('Enter when the reading was taken');
  if (measuredAt.getTime() > Date.now() + MAX_FUTURE_MS) throw new ValidationError('The reading time cannot be in the future');
  if (measuredAt.getTime() < Date.now() - MAX_AGE_MS) throw new ValidationError('Readings older than 5 years cannot be added');

  const { flag, evaluation, facts } = assessMeasurement(input, await patientProfile(patientUserId));
  const [inserted] = await db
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
      clientRecordId: input.clientRecordId ?? null,
      captureMethod:
        input.captureMethod ??
        (input.imported ? (input.imported.integration === 'apple_health' || input.imported.integration === 'health_connect' ? input.imported.integration : null) : recordedBy.source === 'patient' ? 'manual' : null),
      sourceFileId: input.sourceFileId ?? null,
      ...(input.imported
        ? {
            importIntegration: input.imported.integration,
            importDevice: input.imported.device || null,
            importApp: input.imported.app || null,
            deviceReadingId: input.imported.deviceReadingId,
            receivedAt: new Date(),
            quality: input.imported.quality,
            qualityConfidence: input.imported.confidence === undefined || input.imported.confidence === null ? null : String(input.imported.confidence),
          }
        : {}),
    })
    .onConflictDoNothing()
    .returning();
  const created = inserted ?? (await savedEarlier(patientUserId, input, measuredAt));
  // EM17: a new reading may complete a trend for the care team to review (never blocks saving).
  if (inserted && !options.skipTrends) await checkTrendsSafely(patientUserId, [input.type]);

  // EM05: a dangerous reading opens (or joins) an emergency case for responders to review.
  let emergencyCaseId: string | null = null;
  if (flag === 'urgent') {
    try {
      const raised = await raiseSignal({
        patientUserId,
        source: 'measurement',
        sourceRef: created.measurementId,
        idempotencyKey: `measurement-${created.measurementId}`,
        facts,
        evaluation,
      });
      emergencyCaseId = raised.caseId;
    } catch (error) {
      logger.error('Could not raise an emergency signal for a reading', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  const ruleAdvice = evaluation.matched[0]?.advice;
  // Without a usable rule set nothing can be called urgent, so out-of-range advice says when to call.
  const advice =
    (flag === 'urgent' && ruleAdvice) ||
    (evaluation.ruleSet === null && (flag === 'low' || flag === 'high')
      ? 'This reading is outside the usual range. If you feel unwell, call 912 or go to the nearest health facility now.'
      : adviceFor(flag));
  const { emergencyNumber } = await getSettings();
  return {
    reading: { ...present(created), advice: advice ? advice.replace(/\b912\b/g, emergencyNumber) : advice, emergencyCaseId },
    inserted: Boolean(inserted),
  };
};

export const addMeasurement = async (...args: Parameters<typeof saveMeasurement>) => (await saveMeasurement(...args)).reading;

const adviceFor = (flag: MeasurementFlag) =>
  flag === 'urgent'
    ? 'This reading is outside the safe range. If you feel unwell, call 912 or go to the nearest health facility now.'
    : flag === 'normal'
      ? null
      : flag === 'unassessed'
        ? 'Saved. Adult ranges are not used for children, so ask your doctor what this reading means.'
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
  captureMethod: (row.captureMethod as CaptureMethod | null) ?? null,
  sourceFileId: row.sourceFileId ?? null,
  createdAt: row.createdAt,
  // PB07: where an imported reading came from; null for readings typed in.
  imported: row.importIntegration
    ? {
        integration: row.importIntegration,
        device: row.importDevice,
        app: row.importApp,
        deviceReadingId: row.deviceReadingId,
        receivedAt: row.receivedAt,
        quality: row.quality,
        confidence: row.qualityConfidence === null ? null : Number(row.qualityConfidence),
      }
    : null,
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
  if (row.source !== 'patient' && row.source !== 'import') throw new ValidationError('A clinician recorded this reading. Ask them to correct it.');
  await db.delete(patientMeasurements).where(eq(patientMeasurements.measurementId, measurementId));
  return { removed: true };
};

export const measurementTypesForClient = () =>
  MEASUREMENT_TYPE_KEYS.map((key) => ({
    type: key,
    label: MEASUREMENT_TYPES[key].label,
    units: MEASUREMENT_TYPES[key].units,
    twoValues: Boolean(MEASUREMENT_TYPES[key].second),
    limits: { min: MEASUREMENT_TYPES[key].range.hardMin, max: MEASUREMENT_TYPES[key].range.hardMax },
    healthConnect: HEALTH_CONNECT_MAPPING[key]?.record ?? null,
  }));
