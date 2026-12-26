import { and, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { deviceImportSettings } from '../db/schemas';
import { AuthorizationError, BaseError, ValidationError } from '../utils/errors';
import { checkTrendsSafely } from './trend.service';
import { MEASUREMENT_TYPES, saveMeasurement, type ReadingQuality } from './measurement.service';

// PB07: "Import supported readings through approved integrations. Source, timestamp and measurement
// quality are retained." The phone reads the platform's health store (Android Health Connect today)
// only for the reading types the patient turned on, and sends the readings here. Each one is saved
// in patient_measurements like a manual reading (same checks, same vital-sign rules, same emergency
// path) but labelled source 'import', with the integration, device, app, the time it was measured,
// the time it was received, and the quality the source reported. A reading sent twice (same device
// reading id) is saved once. Which integrations are approved is an owner decision
// (APPROVED_DEVICE_INTEGRATIONS, DRAFT).

export const DEVICE_INTEGRATIONS: Record<string, { label: string; readingTypes: string[] }> = {
  health_connect: {
    label: 'Health Connect (Android)',
    readingTypes: ['blood_pressure', 'heart_rate', 'resting_heart_rate', 'heart_rate_variability', 'steps', 'active_minutes', 'sleep_duration', 'temperature', 'oxygen_saturation', 'blood_glucose', 'respiratory_rate', 'weight', 'height', 'body_fat'],
  },
  apple_health: {
    label: 'Apple Health (iPhone)',
    readingTypes: ['blood_pressure', 'heart_rate', 'resting_heart_rate', 'heart_rate_variability', 'steps', 'active_minutes', 'sleep_duration', 'temperature', 'oxygen_saturation', 'blood_glucose', 'respiratory_rate', 'weight', 'height', 'body_fat'],
  },
};

export const approvedIntegrations = () => config.devices.approvedIntegrations.filter((k) => DEVICE_INTEGRATIONS[k]);

const assertApproved = (integration: string) => {
  if (!approvedIntegrations().includes(integration)) throw new AuthorizationError('This app or device is not approved for importing readings');
};

const enabledTypes = async (patientUserId: string, integration: string) => {
  const [row] = await db
    .select({ types: deviceImportSettings.readingTypes })
    .from(deviceImportSettings)
    .where(and(eq(deviceImportSettings.patientUserId, patientUserId), eq(deviceImportSettings.integration, integration)))
    .limit(1);
  return row?.types ?? [];
};

export const getDeviceIntegrations = async (patientUserId: string) => {
  const integrations = [];
  for (const key of approvedIntegrations()) {
    integrations.push({
      integration: key,
      label: DEVICE_INTEGRATIONS[key].label,
      readingTypes: DEVICE_INTEGRATIONS[key].readingTypes.map((t) => ({ type: t, label: MEASUREMENT_TYPES[t]?.label ?? t })),
      enabledTypes: await enabledTypes(patientUserId, key),
    });
  }
  return { integrations };
};

/** The patient's opt-in for one integration: the reading types it may import. Empty turns it off. */
export const setDeviceImport = async (patientUserId: string, integration: string, readingTypes: string[]) => {
  assertApproved(integration);
  const supported = DEVICE_INTEGRATIONS[integration].readingTypes;
  const unknown = readingTypes.filter((t) => !supported.includes(t));
  if (unknown.length) throw new ValidationError(`These readings cannot be imported from ${DEVICE_INTEGRATIONS[integration].label}: ${unknown.join(', ')}`);
  const types = [...new Set(readingTypes)];
  await db
    .insert(deviceImportSettings)
    .values({ patientUserId, integration, readingTypes: types, updatedAt: new Date() })
    .onConflictDoUpdate({ target: [deviceImportSettings.patientUserId, deviceImportSettings.integration], set: { readingTypes: types, updatedAt: new Date() } });
  return { integration, enabledTypes: types };
};

export interface ImportedReadingInput {
  deviceReadingId: string;
  type: string;
  value: number;
  value2?: number;
  unit: string;
  measuredAt: string;
  device?: string | null;
  app?: string | null;
  quality: ReadingQuality;
  confidence?: number | null;
}

export const importReadings = async (patientUserId: string, input: { integration: string; readings: ImportedReadingInput[] }) => {
  assertApproved(input.integration);
  const allowed = await enabledTypes(patientUserId, input.integration);
  if (!allowed.length) throw new AuthorizationError('Turn on importing for this app first');
  const results: Array<{ deviceReadingId: string; status: 'imported' | 'duplicate' | 'rejected'; measurementId?: string; flag?: string; reason?: string }> = [];
  const savedTypes = new Set<string>();
  let emergencyCaseId: string | null = null;
  for (const r of input.readings) {
    if (!allowed.includes(r.type)) {
      results.push({ deviceReadingId: r.deviceReadingId, status: 'rejected', reason: 'Importing this kind of reading is turned off' });
      continue;
    }
    try {
      const { reading, inserted } = await saveMeasurement(
        patientUserId,
        {
          type: r.type,
          value: r.value,
          value2: r.value2,
          unit: r.unit,
          measuredAt: r.measuredAt,
          imported: { integration: input.integration, deviceReadingId: r.deviceReadingId, device: r.device, app: r.app, quality: r.quality, confidence: r.confidence },
        },
        { userId: patientUserId, source: 'import' },
        { skipTrends: true },
      );
      if (inserted) savedTypes.add(r.type);
      emergencyCaseId = emergencyCaseId ?? reading.emergencyCaseId;
      results.push({ deviceReadingId: r.deviceReadingId, status: inserted ? 'imported' : 'duplicate', measurementId: reading.measurementId, flag: reading.flag });
    } catch (error) {
      // One bad reading (implausible value, wrong unit, a different reading under a used id) does not stop the rest.
      if (!(error instanceof BaseError) || error.statusCode >= 500) throw error;
      results.push({ deviceReadingId: r.deviceReadingId, status: 'rejected', reason: error.message });
    }
  }
  if (savedTypes.size) await checkTrendsSafely(patientUserId, [...savedTypes]);
  const count = (s: string) => results.filter((x) => x.status === s).length;
  return { imported: count('imported'), duplicates: count('duplicate'), rejected: count('rejected'), emergencyCaseId, results };
};
