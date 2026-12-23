import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { sensorAlertSettings, sensorEvents, type SensorEventKind, type SensorOutcome } from '../db/schemas';
import { AuthorizationError, ServiceUnavailableError } from '../utils/errors';
import { approvalRecord, releaseCheck } from './clinical-release.service';
import { raiseSignal } from './emergency.service';
import { getSettings } from './settings.service';

// EM18: "Explore optional fall or no-response detection. Measured false-positive and missed-event
// performance is approved before release." An exploration, OFF everywhere by default:
//   - SENSOR_ALERTS_ENABLED must be 'true' for anything here to run, and the patient must opt in.
//   - The detector settings (which events count, confidence thresholds, alert level) are a content
//     file in isanomed-clinical (clinical-content/sensor-alerts, DRAFT).
//   - An event that passes the detector raises an emergency through the existing workflow ONLY when an
//     approval record for those exact settings exists with the measured false-positive and missed-event
//     rates (approvals/sensor-alerts@<version>.json, "measuredPerformance"). Without it the event is
//     recorded as 'not_approved', which is what an evaluation in the field needs, and nobody is alerted.
//   - Production never offers the feature without that approval, even if the setting is on.
// evaluateDetector() replays labelled events and reports the rates (src/scripts/sensor-evaluate.ts).

export interface SensorConfig {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  kinds: Partial<Record<SensorEventKind, { minConfidence: number }>>;
  alertLevel: 'urgent' | 'emergency';
  advice: { en: string; rw?: string | null };
}

export interface MeasuredPerformance {
  falsePositiveRate: number;
  missedEventRate: number;
  events: number;
  dataset: string;
}

const configRef = () => config.clinicalContent.sensorAlertConfig;

export const loadSensorConfig = (): SensorConfig | null => {
  const [id, version] = configRef().split('@');
  try {
    const file = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'clinical-content', id, `${version}.json`);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as SensorConfig;
    if (doc.id !== id || doc.version !== version || !doc.kinds || !['urgent', 'emergency'].includes(doc.alertLevel)) throw new Error('malformed');
    return doc;
  } catch (error) {
    logger.error(`Sensor alert settings ${configRef()} could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
};

/** The approval record's measured performance, when it exists and is complete. */
export const measuredApproval = (cfg: Pick<SensorConfig, 'id' | 'version'>): MeasuredPerformance | null => {
  const record = approvalRecord(cfg.id, cfg.version) as (ReturnType<typeof approvalRecord> & { measuredPerformance?: MeasuredPerformance }) | null;
  const p = record?.measuredPerformance;
  const rate = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 1;
  if (!p || !rate(p.falsePositiveRate) || !rate(p.missedEventRate) || !Number.isInteger(p.events) || !p.dataset) return null;
  return p;
};

export const sensorStatus = () => {
  const cfg = config.sensorAlerts.enabled ? loadSensorConfig() : null;
  const usable = Boolean(cfg && releaseCheck(cfg).usable);
  const approval = cfg ? measuredApproval(cfg) : null;
  const canRaise = Boolean(config.sensorAlerts.enabled && usable && approval);
  // Production refuses to offer it at all without approved, measured performance.
  const available = Boolean(config.sensorAlerts.enabled && usable && (config.env !== 'production' || canRaise));
  if (config.sensorAlerts.enabled && config.env === 'production' && !canRaise) {
    logger.error('SENSOR_ALERTS_ENABLED is true but the sensor alert settings have no approved, measured performance: sensor alerts stay off');
  }
  return { cfg, available, canRaise, approval };
};

// ------------------------------------------------------------------ the detector (pure)

export interface SensorEventInput {
  kind: SensorEventKind;
  confidence?: number | null;
  cancelledByPatient?: boolean;
}

export type SensorDecision = 'alert' | 'below_threshold' | 'cancelled_by_patient';

/** What the detector settings say about one event. No I/O; the evaluation replays this exact function. */
export const decideSensorAlert = (event: SensorEventInput, cfg: Pick<SensorConfig, 'kinds'>): SensorDecision => {
  if (event.cancelledByPatient) return 'cancelled_by_patient';
  const kind = cfg.kinds[event.kind];
  if (!kind) return 'below_threshold';
  return (event.confidence ?? 0) >= kind.minConfidence ? 'alert' : 'below_threshold';
};

export interface LabelledSensorEvent extends SensorEventInput {
  /** Ground truth: a real fall, or a real failure to respond. */
  actual: boolean;
}

const ratio = (a: number, b: number) => (b === 0 ? null : Math.round((a / b) * 10000) / 10000);

/**
 * Replays labelled events through the detector. falsePositiveRate: share of non-events that would
 * alert; missedEventRate: share of real events that would not; falseAlarmShare: share of alerts that
 * were not real events. Reported overall and per kind.
 */
export const evaluateDetector = (events: LabelledSensorEvent[], cfg: Pick<SensorConfig, 'kinds'>) => {
  const tally = (list: LabelledSensorEvent[]) => {
    let tp = 0, fp = 0, fn = 0, tn = 0;
    for (const e of list) {
      const alert = decideSensorAlert(e, cfg) === 'alert';
      if (e.actual && alert) tp++;
      else if (e.actual) fn++;
      else if (alert) fp++;
      else tn++;
    }
    return {
      events: list.length,
      actualEvents: tp + fn,
      alerts: tp + fp,
      truePositives: tp,
      falsePositives: fp,
      missedEvents: fn,
      trueNegatives: tn,
      falsePositiveRate: ratio(fp, fp + tn),
      missedEventRate: ratio(fn, tp + fn),
      falseAlarmShare: ratio(fp, tp + fp),
    };
  };
  const kinds = [...new Set(events.map((e) => e.kind))].sort();
  return { overall: tally(events), byKind: Object.fromEntries(kinds.map((k) => [k, tally(events.filter((e) => e.kind === k))])) };
};

// ------------------------------------------------------------------ patients

const optedIn = async (patientUserId: string) => {
  const [row] = await db.select({ enabled: sensorAlertSettings.enabled }).from(sensorAlertSettings).where(eq(sensorAlertSettings.patientUserId, patientUserId)).limit(1);
  return row?.enabled ?? false;
};

const UNAVAILABLE = 'Fall and no-response alerts are not available.';

export const getSensorSettings = async (patientUserId: string) => {
  const { cfg, available, canRaise } = sensorStatus();
  return {
    available,
    enabled: available ? await optedIn(patientUserId) : false,
    alertsActive: available && canRaise,
    kinds: available && cfg ? (Object.keys(cfg.kinds) as SensorEventKind[]) : [],
    message: !available
      ? UNAVAILABLE
      : canRaise
        ? 'When your device reports a possible fall, or you do not answer a check, responders are alerted.'
        : 'Trial only: events from your device are recorded to test the feature. Nobody is alerted yet. In an emergency, call for help yourself.',
  };
};

export const setSensorSettings = async (patientUserId: string, enabled: boolean) => {
  if (!sensorStatus().available) throw new ServiceUnavailableError(UNAVAILABLE);
  await db
    .insert(sensorAlertSettings)
    .values({ patientUserId, enabled, updatedAt: new Date() })
    .onConflictDoUpdate({ target: sensorAlertSettings.patientUserId, set: { enabled, updatedAt: new Date() } });
  return getSensorSettings(patientUserId);
};

export interface SensorEventBody extends SensorEventInput {
  clientEventId: string;
  occurredAt: string;
  device?: string | null;
}

const MESSAGES: Record<SensorOutcome, string> = {
  alert_raised: 'Responders have been alerted.',
  alert_failed: 'We could not alert responders. If you need help, call {number} now.',
  not_approved: 'Recorded for the trial. Nobody was alerted. If you need help, call {number} now.',
  below_threshold: 'Recorded. Nobody was alerted.',
  cancelled_by_patient: 'Recorded. You said you are OK, so nobody was alerted.',
};

export const receiveSensorEvent = async (patientUserId: string, body: SensorEventBody) => {
  const { cfg, available, canRaise } = sensorStatus();
  if (!available || !cfg) throw new ServiceUnavailableError(UNAVAILABLE);
  if (!(await optedIn(patientUserId))) throw new AuthorizationError('Turn on fall and no-response alerts first');
  const { emergencyNumber } = await getSettings();
  const view = (row: typeof sensorEvents.$inferSelect) => ({
    eventId: row.eventId,
    clientEventId: row.clientEventId,
    kind: row.kind,
    outcome: row.outcome,
    caseId: row.caseId,
    message: MESSAGES[row.outcome].replace('{number}', emergencyNumber),
  });

  const raise = async (eventId: string): Promise<{ outcome: SensorOutcome; caseId: string | null }> => {
    try {
      const raised = await raiseSignal({
        patientUserId,
        source: 'sensor',
        sourceRef: eventId,
        idempotencyKey: `sensor-${body.clientEventId}`,
        facts: { 'sensor.kind': body.kind, 'sensor.confidence': body.confidence ?? null },
        evaluation: {
          ruleSet: `${cfg.id}@${cfg.version}`,
          applies: true,
          level: cfg.alertLevel,
          matched: [{ id: `sensor-${body.kind}`, level: cfg.alertLevel, advice: cfg.advice.en }],
        },
      });
      return { outcome: 'alert_raised', caseId: raised.caseId };
    } catch (error) {
      logger.error('Sensor alert could not be raised', { error: error instanceof Error ? error.message : String(error) });
      return { outcome: 'alert_failed', caseId: null };
    }
  };

  // A repeat (lost reply) returns what was recorded; an alert that failed is tried again.
  const [earlier] = await db
    .select()
    .from(sensorEvents)
    .where(and(eq(sensorEvents.patientUserId, patientUserId), eq(sensorEvents.clientEventId, body.clientEventId)))
    .limit(1);
  if (earlier) {
    if (earlier.outcome !== 'alert_failed' || !canRaise) return view(earlier);
    const retried = await raise(earlier.eventId);
    const [row] = await db.update(sensorEvents).set(retried).where(eq(sensorEvents.eventId, earlier.eventId)).returning();
    return view(row);
  }

  const decision = decideSensorAlert(body, cfg);
  const eventId = randomUUID();
  const base = {
    eventId,
    patientUserId,
    clientEventId: body.clientEventId,
    kind: body.kind,
    occurredAt: new Date(body.occurredAt),
    confidence: body.confidence === undefined || body.confidence === null ? null : String(body.confidence),
    device: body.device || null,
    cancelledByPatient: Boolean(body.cancelledByPatient),
    configVersion: `${cfg.id}@${cfg.version}`,
  };
  if (decision !== 'alert' || !canRaise) {
    const outcome: SensorOutcome = decision === 'alert' ? 'not_approved' : decision;
    const [row] = await db.insert(sensorEvents).values({ ...base, outcome }).onConflictDoNothing().returning();
    return row ? view(row) : receiveSensorEvent(patientUserId, body);
  }
  // Recorded before alerting, so the event is never lost; the outcome is filled in after.
  const [row] = await db.insert(sensorEvents).values({ ...base, outcome: 'alert_failed' }).onConflictDoNothing().returning();
  if (!row) return receiveSensorEvent(patientUserId, body);
  const raised = await raise(eventId);
  const [updated] = await db.update(sensorEvents).set(raised).where(eq(sensorEvents.eventId, eventId)).returning();
  return view(updated);
};
