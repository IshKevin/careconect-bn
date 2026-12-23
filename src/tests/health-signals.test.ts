// PB07 device readings, EM17 trend findings, EM18 sensor alerts and AI11 document extraction, with
// the database and neighbouring services replaced by stand-ins. Each db chain resolves to the next
// queued result (an empty list when none is queued).
import fs from 'fs';
import os from 'os';
import path from 'path';

const mockResults: unknown[][] = [];
const mockCalls: string[] = [];
const mockValues: unknown[] = [];
const mockChain = (): unknown => {
  const target = function () {};
  const proxy: unknown = new Proxy(target, {
    get(_t, prop) {
      if (prop === 'then') {
        const rows = mockResults.shift() ?? [];
        return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
      }
      if (prop === 'values' || prop === 'set') {
        return (v: unknown) => {
          mockValues.push(v);
          return proxy;
        };
      }
      return () => proxy;
    },
    apply: () => proxy,
  });
  return proxy;
};
jest.mock('../config/database', () => {
  const db: Record<string, unknown> = {};
  for (const op of ['select', 'update', 'insert', 'delete']) {
    db[op] = () => {
      mockCalls.push(op);
      return mockChain();
    };
  }
  db.transaction = (fn: (tx: unknown) => unknown) => {
    mockCalls.push('transaction');
    return fn(db);
  };
  return { db };
});
jest.mock('../services/access.service', () => ({ canReadMedicalRecord: jest.fn() }));
jest.mock('../services/emergency.service', () => ({
  patientProfile: jest.fn().mockResolvedValue({ ageBand: '40-64', sex: 'female' }),
  raiseSignal: jest.fn().mockResolvedValue({ level: 'urgent', caseId: '99999999-9999-4999-8999-999999999999', duplicate: false }),
}));
jest.mock('../services/settings.service', () => ({ getSettings: jest.fn().mockResolvedValue({ emergencyNumber: '912' }) }));
jest.mock('../services/consent.service', () => ({ assertConsent: jest.fn() }));
jest.mock('../services/document.service', () => ({ documentAccess: jest.fn() }));
jest.mock('../services/file.service', () => ({ getFileRow: jest.fn(), readFile: jest.fn() }));
jest.mock('../services/ai-client.service', () => ({ callAi: jest.fn() }));

import { config } from '../config/env';
import { canReadMedicalRecord } from '../services/access.service';
import { patientProfile, raiseSignal } from '../services/emergency.service';
import { getSettings } from '../services/settings.service';
import { assertConsent } from '../services/consent.service';
import { documentAccess } from '../services/document.service';
import { getFileRow, readFile } from '../services/file.service';
import { callAi } from '../services/ai-client.service';
import { evaluateRuleSet, loadRuleSet, clearRuleCache, type Facts } from '../services/rules-engine.service';
import { checkTrends, listFindingsForClinician, reviewFinding } from '../services/trend.service';
import { getDeviceIntegrations, importReadings, setDeviceImport } from '../services/device.service';
import {
  decideSensorAlert,
  evaluateDetector,
  getSensorSettings,
  receiveSensorEvent,
  sensorStatus,
  type LabelledSensorEvent,
} from '../services/sensor-alert.service';
import { extractDocument, reviewItem } from '../services/document-extraction.service';

const canRead = canReadMedicalRecord as jest.MockedFunction<typeof canReadMedicalRecord>;
const PATIENT = '22222222-2222-4222-8222-222222222222';
const NURSE = { userId: '44444444-4444-4444-8444-444444444444', userType: 'nurse' };
const contentDir = path.resolve(process.cwd(), config.clinicalContent.dir);
const original = { env: config.env, allowDraft: config.clinicalContent.allowDraft, dir: config.clinicalContent.dir, sensors: config.sensorAlerts.enabled };

beforeEach(() => {
  mockResults.length = 0;
  mockCalls.length = 0;
  mockValues.length = 0;
  jest.clearAllMocks();
  (getSettings as jest.Mock).mockResolvedValue({ emergencyNumber: '912' });
  (patientProfile as jest.Mock).mockResolvedValue({ ageBand: '40-64', sex: 'female' });
  (raiseSignal as jest.Mock).mockResolvedValue({ level: 'urgent', caseId: '99999999-9999-4999-8999-999999999999', duplicate: false });
  (config as { env: string }).env = original.env;
  config.clinicalContent.allowDraft = original.allowDraft;
  config.clinicalContent.dir = original.dir;
  config.sensorAlerts.enabled = original.sensors;
  clearRuleCache();
});

// ------------------------------------------------------------------------------- EM17

describe('trend rules (EM17)', () => {
  const ruleSet = loadRuleSet(config.clinicalContent.trendRules, { allowDraft: true });
  const file = JSON.parse(fs.readFileSync(path.join(contentDir, 'test-cases/reading-trends/0.1.0.json'), 'utf8')) as {
    cases: Array<{ name: string; profile?: { ageBand?: string }; facts: Facts; expect: { level?: string; rules?: string[]; applies?: boolean } }>;
  };

  it('the draft rule set loads in development and is refused where drafts are not allowed', () => {
    expect(ruleSet?.status).toBe('draft');
    expect(loadRuleSet(config.clinicalContent.trendRules, { allowDraft: false })).toBeNull();
  });

  it.each(file.cases.map((c) => [c.name, c] as const))('shared case: %s', (_n, c) => {
    const result = evaluateRuleSet(ruleSet!, c.facts, c.profile ?? {});
    if (c.expect.applies !== undefined) expect(result.applies).toBe(c.expect.applies);
    if (c.expect.level !== undefined) expect(result.level).toBe(c.expect.level);
    if (c.expect.rules !== undefined) expect(result.matched.map((m) => m.id).sort()).toEqual([...c.expect.rules].sort());
  });

  it('only ever gives "watch": findings are review items, not emergencies', () => {
    expect(ruleSet!.rules.every((r) => r.level === 'watch')).toBe(true);
  });

  const reading = (h: number, value: number) => ({
    measurementId: `00000000-0000-4000-8000-${String(h).padStart(12, '0')}`,
    patientUserId: PATIENT,
    type: 'heart_rate',
    value: String(value),
    value2: null,
    unit: 'bpm',
    measuredAt: new Date(Date.now() - (48 - h) * 3_600_000),
  });

  it('a sustained rise opens one review item with the readings that made it', async () => {
    mockResults.push([reading(30, 95), reading(20, 80), reading(10, 72)]); // newest first, as queried
    mockResults.push([{ findingId: 'f1', ruleId: 'heart-rate-rising' }]); // insert returning
    const touched = await checkTrends(PATIENT, ['heart_rate']);
    expect(touched).toHaveLength(1);
    expect(mockCalls).toEqual(['select', 'insert']);
    const inserted = mockValues[0] as { ruleId: string; measurementIds: string[]; measurementType: string };
    expect(inserted.ruleId).toBe('heart-rate-rising');
    expect(inserted.measurementType).toBe('heart_rate');
    expect(inserted.measurementIds).toHaveLength(3);
    expect(raiseSignal).not.toHaveBeenCalled();
  });

  it('readings that do not rise steadily open nothing', async () => {
    mockResults.push([reading(30, 80), reading(20, 95), reading(10, 72)]);
    expect(await checkTrends(PATIENT, ['heart_rate'])).toEqual([]);
    expect(mockCalls).toEqual(['select']);
  });

  it('nothing is checked where the trend rules are not approved (production)', async () => {
    config.clinicalContent.allowDraft = false;
    expect(await checkTrends(PATIENT, ['heart_rate'])).toEqual([]);
    expect(mockCalls).toEqual([]);
    const list = await listFindingsForClinician(NURSE, 'open');
    expect(list.available).toBe(false);
    expect(list.message).toMatch(/not available yet/);
  });

  it('only clinicians see findings, and only for patients they may read', async () => {
    await expect(listFindingsForClinician({ userId: PATIENT, userType: 'patient' })).rejects.toThrow(/Only clinicians/);
    const f = (patientUserId: string) => ({ f: { findingId: 'x', patientUserId, measurementIds: [], status: 'open' }, first: 'A', last: 'B' });
    mockResults.push([f(PATIENT), f('other-patient')]);
    canRead.mockImplementation(async (_u, p) => p === PATIENT);
    const list = await listFindingsForClinician(NURSE, 'open');
    expect(list.findings.map((x) => x.patientUserId)).toEqual([PATIENT]);
  });

  it('a clinician outside the care team cannot review a finding; a reviewed one cannot be reviewed again', async () => {
    mockResults.push([{ findingId: 'x', patientUserId: PATIENT, status: 'open' }]);
    canRead.mockResolvedValue(false);
    await expect(reviewFinding(NURSE, 'x', { outcome: 'reviewed' })).rejects.toThrow(/not found/i);
    mockResults.push([{ findingId: 'x', patientUserId: PATIENT, status: 'dismissed' }]);
    canRead.mockResolvedValue(true);
    await expect(reviewFinding(NURSE, 'x', { outcome: 'reviewed' })).rejects.toThrow(/already been reviewed/);
    expect(mockCalls).not.toContain('update');
  });
});

// ------------------------------------------------------------------------------- PB07

describe('device readings (PB07)', () => {
  it('only approved integrations are offered and accepted', async () => {
    expect(config.devices.approvedIntegrations).toEqual(['health_connect']);
    mockResults.push([{ types: ['heart_rate'] }]);
    const { integrations } = await getDeviceIntegrations(PATIENT);
    expect(integrations.map((i) => i.integration)).toEqual(['health_connect']);
    await expect(setDeviceImport(PATIENT, 'apple_health', ['heart_rate'])).rejects.toThrow(/not approved/);
    await expect(importReadings(PATIENT, { integration: 'some_app', readings: [] })).rejects.toThrow(/not approved/);
    await expect(setDeviceImport(PATIENT, 'health_connect', ['mood'])).rejects.toThrow(/cannot be imported/);
  });

  it('nothing is imported before the patient turns it on', async () => {
    mockResults.push([]); // no opt-in row
    await expect(
      importReadings(PATIENT, { integration: 'health_connect', readings: [{ deviceReadingId: 'a', type: 'heart_rate', value: 70, unit: 'bpm', measuredAt: new Date().toISOString(), quality: 'automatic' }] }),
    ).rejects.toThrow(/Turn on importing/);
  });

  it('keeps source, times and quality; refuses types the patient did not turn on; a repeat is a duplicate', async () => {
    const measuredAt = new Date(Date.now() - 3_600_000).toISOString();
    const saved = {
      measurementId: 'm1', patientUserId: PATIENT, type: 'heart_rate', value: '70', value2: null, unit: 'bpm', flag: 'normal', measuredAt: new Date(measuredAt),
      source: 'import', notes: null, createdAt: new Date(), importIntegration: 'health_connect', importDevice: 'Watch', importApp: 'Fit', deviceReadingId: 'hc-1',
      receivedAt: new Date(), quality: 'automatic', qualityConfidence: '0.900',
    };
    mockResults.push([{ types: ['heart_rate'] }]); // opt-in
    mockResults.push([saved]); // first reading inserted
    mockResults.push([]); // second reading: insert conflicted
    mockResults.push([saved]); // ... and the saved row is the same reading
    const result = await importReadings(PATIENT, {
      integration: 'health_connect',
      readings: [
        { deviceReadingId: 'hc-1', type: 'heart_rate', value: 70, unit: 'bpm', measuredAt, device: 'Watch', app: 'Fit', quality: 'automatic', confidence: 0.9 },
        { deviceReadingId: 'hc-1', type: 'heart_rate', value: 70, unit: 'bpm', measuredAt, device: 'Watch', app: 'Fit', quality: 'automatic', confidence: 0.9 },
        { deviceReadingId: 'hc-2', type: 'weight', value: 70, unit: 'kg', measuredAt, quality: 'manual_entry' },
      ],
    });
    expect(result.results.map((r) => r.status)).toEqual(['imported', 'duplicate', 'rejected']);
    expect(result).toMatchObject({ imported: 1, duplicates: 1, rejected: 1 });
    const row = mockValues[0] as Record<string, unknown>;
    expect(row).toMatchObject({ source: 'import', importIntegration: 'health_connect', importDevice: 'Watch', importApp: 'Fit', deviceReadingId: 'hc-1', quality: 'automatic', qualityConfidence: '0.9' });
    expect(row.receivedAt).toBeInstanceOf(Date);
    expect((row.measuredAt as Date).toISOString()).toBe(measuredAt);
  });

  it('an implausible imported value is rejected by the same checks as a typed one', async () => {
    mockResults.push([{ types: ['heart_rate'] }]);
    const result = await importReadings(PATIENT, {
      integration: 'health_connect',
      readings: [{ deviceReadingId: 'x', type: 'heart_rate', value: 900, unit: 'bpm', measuredAt: new Date().toISOString(), quality: 'unknown' }],
    });
    expect(result.results[0]).toMatchObject({ status: 'rejected' });
    expect(result.results[0].reason).toMatch(/between/);
  });
});

// ------------------------------------------------------------------------------- EM18

describe('sensor alerts (EM18, exploration)', () => {
  const draft = { kinds: { fall: { minConfidence: 0.8 }, no_response: { minConfidence: 0 } } };

  it('the detector decides from kind, confidence and the patient cancelling', () => {
    expect(decideSensorAlert({ kind: 'fall', confidence: 0.9 }, draft)).toBe('alert');
    expect(decideSensorAlert({ kind: 'fall', confidence: 0.5 }, draft)).toBe('below_threshold');
    expect(decideSensorAlert({ kind: 'fall' }, draft)).toBe('below_threshold');
    expect(decideSensorAlert({ kind: 'fall', confidence: 0.99, cancelledByPatient: true }, draft)).toBe('cancelled_by_patient');
    expect(decideSensorAlert({ kind: 'no_response' }, { kinds: { fall: { minConfidence: 0.8 } } })).toBe('below_threshold');
  });

  it('the evaluation harness reports false-positive and missed-event rates on labelled events', () => {
    const file = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sensor-events.synthetic.json'), 'utf8')) as { synthetic: boolean; events: LabelledSensorEvent[] };
    expect(file.synthetic).toBe(true);
    const report = evaluateDetector(file.events, draft);
    expect(report.byKind.fall).toMatchObject({ truePositives: 4, missedEvents: 1, falsePositives: 1, trueNegatives: 4, falsePositiveRate: 0.2, missedEventRate: 0.2 });
    expect(report.byKind.no_response).toMatchObject({ truePositives: 2, missedEvents: 1, falsePositives: 1, trueNegatives: 1, missedEventRate: 0.3333 });
    expect(report.overall).toMatchObject({ events: 15, falsePositiveRate: 0.2857, missedEventRate: 0.25, falseAlarmShare: 0.25 });
  });

  it('is off by default: no toggle, events refused', async () => {
    expect(config.sensorAlerts.enabled).toBe(false);
    const s = await getSensorSettings(PATIENT);
    expect(s).toMatchObject({ available: false, enabled: false, alertsActive: false });
    await expect(receiveSensorEvent(PATIENT, { clientEventId: 'c', kind: 'fall', occurredAt: new Date().toISOString(), confidence: 1 })).rejects.toThrow(/not available/);
    expect(mockCalls).toEqual([]);
  });

  it('switched on without an approval of measured performance: recorded, nobody alerted', async () => {
    config.sensorAlerts.enabled = true;
    expect(sensorStatus()).toMatchObject({ available: true, canRaise: false });
    mockResults.push([{ enabled: true }]); // opted in
    mockResults.push([]); // no earlier event
    mockResults.push([{ eventId: 'e1', clientEventId: 'c1', kind: 'fall', outcome: 'not_approved', caseId: null }]);
    const result = await receiveSensorEvent(PATIENT, { clientEventId: 'c1', kind: 'fall', occurredAt: new Date().toISOString(), confidence: 0.95 });
    expect(result.outcome).toBe('not_approved');
    expect(result.message).toMatch(/Nobody was alerted.*912/);
    expect((mockValues[0] as { outcome: string }).outcome).toBe('not_approved');
    expect(raiseSignal).not.toHaveBeenCalled();
  });

  it('a patient who has not opted in is refused', async () => {
    config.sensorAlerts.enabled = true;
    mockResults.push([]);
    await expect(receiveSensorEvent(PATIENT, { clientEventId: 'c2', kind: 'fall', occurredAt: new Date().toISOString(), confidence: 1 })).rejects.toThrow(/Turn on/);
  });

  describe('with an approval record of measured performance', () => {
    let dir: string;
    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-'));
      fs.mkdirSync(path.join(dir, 'clinical-content/sensor-alerts'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'approvals'), { recursive: true });
      const cfg = JSON.parse(fs.readFileSync(path.join(contentDir, 'clinical-content/sensor-alerts/0.1.0.json'), 'utf8'));
      fs.writeFileSync(path.join(dir, 'clinical-content/sensor-alerts/0.1.0.json'), JSON.stringify({ ...cfg, status: 'approved' }));
      fs.writeFileSync(
        path.join(dir, 'approvals/sensor-alerts@0.1.0.json'),
        JSON.stringify({
          content: 'sensor-alerts', version: '0.1.0', approvedBy: 'Test Only', role: 'Test', approvedOn: '2026-12-23', scope: 'Unit test fixture, not a real approval',
          measuredPerformance: { falsePositiveRate: 0.2, missedEventRate: 0.2, events: 15, dataset: 'tests/fixtures/sensor-events.synthetic.json' },
        }),
      );
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('raises an emergency through the existing workflow, with its own source', async () => {
      config.sensorAlerts.enabled = true;
      config.clinicalContent.dir = dir;
      expect(sensorStatus()).toMatchObject({ available: true, canRaise: true });
      mockResults.push([{ enabled: true }]);
      mockResults.push([]);
      mockResults.push([{ eventId: 'e1' }]); // recorded first
      mockResults.push([{ eventId: 'e1', clientEventId: 'c3', kind: 'fall', outcome: 'alert_raised', caseId: '99999999-9999-4999-8999-999999999999' }]);
      const result = await receiveSensorEvent(PATIENT, { clientEventId: 'c3', kind: 'fall', occurredAt: new Date().toISOString(), confidence: 0.95 });
      expect(result.outcome).toBe('alert_raised');
      expect(raiseSignal).toHaveBeenCalledWith(expect.objectContaining({ source: 'sensor', idempotencyKey: 'sensor-c3', patientUserId: PATIENT }));
    });

    it('production refuses it without the approval, and offers it with one', () => {
      config.sensorAlerts.enabled = true;
      (config as { env: string }).env = 'production';
      config.clinicalContent.allowDraft = false;
      expect(sensorStatus().available).toBe(false); // the repository's draft settings
      config.clinicalContent.dir = dir;
      expect(sensorStatus()).toMatchObject({ available: true, canRaise: true });
    });
  });
});

// ------------------------------------------------------------------------------- AI11

describe('document extraction (AI11)', () => {
  const access = documentAccess as jest.MockedFunction<typeof documentAccess>;
  const doc = { documentId: 'd1', patientUserId: PATIENT, fileId: 'file1', title: 'Discharge letter', sharedWithCareTeam: true } as never;
  const item = {
    itemId: 'i1', extractionId: 'x1', documentId: 'd1', patientUserId: PATIENT, kind: 'medication', text: 'Metformin 500 mg', detail: 'twice daily', page: 1,
    sourceQuote: 'Medication: Metformin 500 mg twice daily', quoteChecked: true, status: 'unverified', reviewedBy: null,
  };

  it('needs the AI assistance consent and a clean file, and is unavailable where the list is a refused draft', async () => {
    access.mockResolvedValue({ doc, view: 'all' });
    (assertConsent as jest.Mock).mockRejectedValueOnce(new Error('no consent'));
    await expect(extractDocument({ userId: PATIENT, userType: 'patient' }, 'd1')).rejects.toThrow(/no consent/);

    (getFileRow as jest.Mock).mockResolvedValueOnce({ scanStatus: 'pending', contentType: 'application/pdf' });
    await expect(extractDocument({ userId: PATIENT, userType: 'patient' }, 'd1')).rejects.toThrow(/malware/);

    config.clinicalContent.allowDraft = false;
    await expect(extractDocument({ userId: PATIENT, userType: 'patient' }, 'd1')).rejects.toThrow(/not available yet/);
    expect(callAi).not.toHaveBeenCalled();
  });

  it('sponsors cannot run it', async () => {
    access.mockResolvedValue({ doc, view: 'all' });
    await expect(extractDocument({ userId: 'sp', userType: 'sponsor' }, 'd1')).rejects.toThrow(/Only the patient or their care team/);
  });

  it('sends the file and the allowed kinds, and stores every item as unverified', async () => {
    access.mockResolvedValue({ doc, view: 'all' });
    (getFileRow as jest.Mock).mockResolvedValue({ scanStatus: 'clean', contentType: 'application/pdf' });
    (readFile as jest.Mock).mockResolvedValue({ data: Buffer.from('%PDF-1.4') });
    (callAi as jest.Mock).mockResolvedValue({
      ok: true,
      runId: 'run1',
      result: { items: [{ kind: 'medication', text: 'Metformin 500 mg', detail: null, page: 1, sourceQuote: 'Metformin 500 mg', quoteChecked: true }], pages: 1, textLayer: true, notice: 'n' },
    });
    mockResults.push([{ extractionId: 'x1' }]); // extraction inserted
    mockResults.push([]); // items inserted
    await extractDocument({ userId: PATIENT, userType: 'patient' }, 'd1');
    const [capability, body] = (callAi as jest.Mock).mock.calls[0];
    expect(capability).toBe('documents');
    expect(body.document).toMatchObject({ id: 'd1', contentType: 'application/pdf' });
    expect(body.extractable.map((k: { kind: string }) => k.kind)).toEqual(['medication', 'allergy', 'condition', 'test_result']);
    const items = mockValues[1] as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ documentId: 'd1', page: 1, sourceQuote: 'Metformin 500 mg', kind: 'medication' });
    expect(items[0].status).toBeUndefined(); // the column default: unverified
  });

  it('a clinician outside the care team, or a sponsor, cannot review; a reviewed item cannot be reviewed again', async () => {
    mockResults.push([item]);
    access.mockResolvedValueOnce({ doc, view: 'shared' });
    canRead.mockResolvedValue(false);
    await expect(reviewItem(NURSE, 'i1', { decision: 'accept' })).rejects.toThrow(/Only the patient or their care team/);
    mockResults.push([item]);
    access.mockResolvedValueOnce({ doc, view: 'all' });
    await expect(reviewItem({ userId: 'sp', userType: 'sponsor' }, 'i1', { decision: 'accept' })).rejects.toThrow(/Only the patient or their care team/);
    mockResults.push([{ ...item, status: 'accepted' }]);
    access.mockResolvedValueOnce({ doc, view: 'all' });
    await expect(reviewItem({ userId: PATIENT, userType: 'patient' }, 'i1', { decision: 'reject' })).rejects.toThrow(/already been reviewed/);
    expect(mockCalls).not.toContain('insert');
  });

  it('the patient accepting adds an unverified entry marked as from the document', async () => {
    mockResults.push([item]);
    access.mockResolvedValueOnce({ doc, view: 'all' });
    mockResults.push([{ patientId: 'p1' }]);
    mockResults.push([{ id: 'med1' }]);
    mockResults.push([{ ...item, status: 'accepted', reviewedBy: PATIENT, reviewerRole: 'patient', recordKind: 'medication', recordId: 'med1' }]);
    const result = await reviewItem({ userId: PATIENT, userType: 'patient' }, 'i1', { decision: 'accept' });
    expect(result).toMatchObject({ status: 'accepted', recordKind: 'medication', recordId: 'med1' });
    expect(mockValues[0]).toMatchObject({ source: 'document', sourceDocumentId: 'd1', verificationStatus: 'unverified', medicationName: 'Metformin 500 mg' });
  });

  it('a clinician accepting (with a correction) adds a clinician-verified entry and keeps the AI text', async () => {
    mockResults.push([{ ...item, kind: 'allergy', text: 'Penicilin' }]);
    access.mockResolvedValueOnce({ doc, view: 'shared' });
    canRead.mockResolvedValue(true);
    mockResults.push([{ patientId: 'p1' }]);
    mockResults.push([{ id: 'al1' }]);
    mockResults.push([{ ...item, status: 'accepted' }]);
    await reviewItem(NURSE, 'i1', { decision: 'accept', text: 'Penicillin' });
    expect(mockValues[0]).toMatchObject({ source: 'document', sourceDocumentId: 'd1', verificationStatus: 'verified', verifiedBy: NURSE.userId, allergenName: 'Penicillin' });
    expect(mockValues[1]).toMatchObject({ status: 'accepted', acceptedText: 'Penicillin', reviewerRole: 'nurse' });
  });
});
