// Redesign dashboards: GET /admin/data-collection, GET /patient/my-data, the export progress the
// data platform's fetch records, and the AI usage additions. The database, sign-in and the audit
// trail are faked; the routers, role checks, validation and error handler are the real ones.

type Chunk = { value?: string[]; queryChunks?: unknown[] };
const mockQueries: { text: string; params: unknown[] }[] = [];
const mockResults: unknown[][] = [];
const mockAudits: { action: string; userId?: string }[] = [];
const mockFinished: { status: number; extra?: Record<string, unknown> }[] = [];

const mockFlatten = (q: Chunk, params: unknown[]): string =>
  (q.queryChunks ?? [])
    .map((c) => {
      const chunk = c as Chunk;
      if (chunk && Array.isArray(chunk.value)) return chunk.value.join('');
      if (chunk && Array.isArray(chunk.queryChunks)) return mockFlatten(chunk, params);
      params.push(c);
      return '?';
    })
    .join('');

jest.mock('../config/database', () => {
  const execute = async (query: unknown) => {
    const params: unknown[] = [];
    mockQueries.push({ text: mockFlatten(query as Chunk, params).replace(/\s+/g, ' ').trim(), params });
    return mockResults.shift() ?? [];
  };
  return { db: { execute } };
});
jest.mock('../config/env', () => {
  const actual = jest.requireActual('../config/env');
  return { ...actual, config: { ...actual.config, analytics: { ...actual.config.analytics, exportToken: 'test-export-token-0123456789' } } };
});
jest.mock('../services/audit.service', () => ({
  recordAuditEvent: async (event: { action: string; userId?: string }) => {
    mockAudits.push(event);
    return 'log-1';
  },
  finishAuditEvent: async (_id: string, status: number, extra?: Record<string, unknown>) => {
    mockFinished.push({ status, extra });
  },
}));
jest.mock('../services/patient-record.service', () => ({
  getAccessHistory: async () => [
    { id: 'l1', at: new Date('2026-12-20T10:00:00Z'), who: 'Dr. A B', role: 'doctor', what: 'Viewed your health summary', outcome: 'allowed' },
  ],
}));
jest.mock('../services/consent.service', () => ({
  getConsentState: async () => [
    { purpose: 'privacy_notice', status: 'granted', recordedAt: new Date('2026-12-01T08:00:00Z') },
    { purpose: 'ai_assistance', status: 'withdrawn', recordedAt: new Date('2026-12-02T08:00:00Z') },
    { purpose: 'marketing', status: 'not_set', recordedAt: null },
  ],
}));
jest.mock('../middleware/authMiddleware', () => {
  const actual = jest.requireActual('../middleware/authMiddleware');
  return {
    ...actual,
    requireAuth: (req: { headers: Record<string, string>; user?: unknown }, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
      const header = req.headers['x-test-user'];
      if (!header) return res.status(401).json({ success: false });
      req.user = JSON.parse(header);
      next();
    },
    requireRole: (roles: string[]) => (req: { user?: { userType: string } }, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) =>
      req.user && roles.includes(req.user.userType) ? next() : res.status(403).json({ success: false }),
  };
});

import express from 'express';
import request from 'supertest';
import { dataCollectionAdminRouter, myDataRouter } from '../routes/data-insights.router';
import analyticsExportRouter from '../routes/analytics-export.router';
import { errorHandler } from '../middleware/errorHandler';
import { aiUsageExtras } from '../services/intake.service';
import { MY_DATA_CATEGORIES } from '../services/my-data.service';

const PATIENT_ID = '44444444-cb19-4214-bba1-5c53ba6169cc';
const as = (userType: string, userId = 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5') => JSON.stringify({ userId, userType });
const PATIENT = as('patient', PATIENT_ID);

const app = express();
app.use(express.json());
app.use('/api/v1/patient', myDataRouter);
app.use('/api/v1/admin', dataCollectionAdminRouter);
app.use('/api/v1/analytics', analyticsExportRouter);
app.use(errorHandler);

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  mockQueries.length = 0;
  mockResults.length = 0;
  mockAudits.length = 0;
  mockFinished.length = 0;
});

describe('GET /admin/data-collection', () => {
  it('is for admins only', async () => {
    await request(app).get('/api/v1/admin/data-collection').expect(401);
    for (const role of ['patient', 'doctor', 'nurse', 'staff', 'sponsor']) {
      await request(app).get('/api/v1/admin/data-collection').set('x-test-user', as(role)).expect(403);
    }
    expect(mockQueries).toHaveLength(0);
  });

  it('checks the window', async () => {
    for (const hours of ['0', '169', 'abc', '1.5']) {
      await request(app).get(`/api/v1/admin/data-collection?hours=${hours}`).set('x-test-user', as('admin')).expect(400);
    }
    expect(mockQueries).toHaveLength(0);
  });

  it('returns the agreed shape, with nothing invented', async () => {
    mockResults.push(
      [{ hour: '2026-12-24T09:00:00Z', events: 0 }, { hour: '2026-12-24T10:00:00Z', events: 3 }],
      [
        { entity: 'emergency_case', inserts: 1, updates: 1, deletes: 0, snapshots: 0, total: 2 },
        { entity: 'appointment', inserts: 1, updates: 0, deletes: 0, snapshots: 0, total: 1 },
      ],
      [{ seq: '120', at: '2026-12-24T10:30:00Z' }],
      [{ seq: '100', at: '2026-12-24T10:00:00Z' }],
      [{ n: 20 }],
    );
    const res = await request(app).get('/api/v1/admin/data-collection?hours=2').set('x-test-user', as('super_admin')).expect(200);
    const d = res.body.data;
    expect(res.body.success).toBe(true);
    expect(d.windowHours).toBe(2);
    expect(d.totals).toEqual({ events: 3, entities: 2 });
    expect(d.perHour).toEqual([{ hour: '2026-12-24T09:00:00.000Z', events: 0 }, { hour: '2026-12-24T10:00:00.000Z', events: 3 }]);
    expect(d.byEntity[0]).toEqual({ entity: 'emergency_case', inserts: 1, updates: 1, deletes: 0, snapshots: 0 });
    expect(d.bySource).toBeNull();
    expect(d.pipeline).toEqual({
      latestEventAt: '2026-12-24T10:30:00.000Z',
      latestSeq: 120,
      exportedSeq: 100,
      lastExportAt: '2026-12-24T10:00:00.000Z',
      pendingEvents: 20,
      consumerConfigured: true,
    });
    expect(d.privacy.pseudonymised).toBe(true);
    expect(typeof d.privacy.note).toBe('string');
    expect(mockQueries[0].params).toContain(1); // hours - 1 before the current hour
  });

  it('reports null progress when the data platform never fetched', async () => {
    mockResults.push([], [], [{ seq: null, at: null }], []);
    const res = await request(app).get('/api/v1/admin/data-collection').set('x-test-user', as('admin')).expect(200);
    expect(res.body.data.windowHours).toBe(24);
    expect(res.body.data.totals).toEqual({ events: 0, entities: 0 });
    expect(res.body.data.pipeline).toMatchObject({ latestEventAt: null, latestSeq: null, exportedSeq: null, lastExportAt: null, pendingEvents: null });
  });
});

describe('GET /analytics/events records the export progress', () => {
  it('stores the cursor the platform now holds', async () => {
    mockResults.push(
      [
        { seq: '7', event_id: 'e7', entity: 'appointment', entity_id: 'x', op: 'insert', occurred_at: '2026-12-24T10:00:00Z', payload: {} },
        { seq: '9', event_id: 'e9', entity: 'appointment', entity_id: 'x', op: 'update', occurred_at: '2026-12-24T10:01:00Z', payload: {} },
      ],
      [{ seq: '1' }],
    );
    const res = await request(app).get('/api/v1/analytics/events?after=5').set('authorization', 'Bearer test-export-token-0123456789').expect(200);
    expect(res.body.data.nextCursor).toBe(9);
    const insert = mockQueries.find((q) => q.text.startsWith('INSERT INTO analytics_export_state'));
    expect(insert?.params).toEqual(['data_platform', 9, 2]);
  });

  it('records nothing for a refused caller', async () => {
    await request(app).get('/api/v1/analytics/events').set('authorization', 'Bearer wrong').expect(401);
    expect(mockQueries).toHaveLength(0);
  });
});

describe('GET /patient/my-data', () => {
  it('is for the patient themselves only', async () => {
    await request(app).get('/api/v1/patient/my-data').expect(401);
    for (const role of ['admin', 'super_admin', 'doctor', 'nurse', 'staff', 'sponsor']) {
      await request(app).get('/api/v1/patient/my-data').set('x-test-user', as(role)).expect(403);
    }
    expect(mockQueries).toHaveLength(0);
    expect(mockAudits).toHaveLength(0);
  });

  it('returns the inventory and audits the read with the patient as subject', async () => {
    mockResults.push(
      [
        { id: 'profile', count: 1, last: '2026-12-01T00:00:00Z' },
        { id: 'appointments', count: 3, last: '2026-12-20T00:00:00Z' },
        { id: 'ai_runs', count: 2, last: '2026-12-22T00:00:00Z' },
      ],
      [{ n: 4 }],
    );
    const res = await request(app).get('/api/v1/patient/my-data').set('x-test-user', PATIENT).expect(200);
    const d = res.body.data;
    expect(d.categories.map((c: { id: string }) => c.id)).toEqual([...MY_DATA_CATEGORIES]);
    expect(d.categories.find((c: { id: string }) => c.id === 'appointments')).toEqual({ id: 'appointments', count: 3, lastUpdatedAt: '2026-12-20T00:00:00.000Z' });
    expect(d.categories.find((c: { id: string }) => c.id === 'messages')).toEqual({ id: 'messages', count: 0, lastUpdatedAt: null });
    expect(d.consents).toEqual([
      { purpose: 'privacy_notice', status: 'granted', updatedAt: '2026-12-01T08:00:00.000Z' },
      { purpose: 'ai_assistance', status: 'withdrawn', updatedAt: '2026-12-02T08:00:00.000Z' },
      { purpose: 'marketing', status: 'never', updatedAt: null },
    ]);
    expect(d.access).toEqual({ last30Days: 4, latest: [{ at: '2026-12-20T10:00:00.000Z', actorRole: 'doctor', action: 'Viewed your health summary' }] });
    expect(d.ai).toEqual({ runs: 2, lastRunAt: '2026-12-22T00:00:00.000Z', consent: 'withdrawn' });
    expect(d.sharing.analytics).toBe('pseudonymised');
    expect(d.retention.status).toBe('draft');
    // Every count is about the signed-in patient only.
    expect(mockQueries.every((q) => q.params.every((p) => p === PATIENT_ID))).toBe(true);
    await flush();
    expect(mockAudits).toEqual([expect.objectContaining({ action: 'GET /api/v1/patient/my-data', userId: PATIENT_ID })]);
    expect(mockFinished[0]).toEqual({ status: 200, extra: { subjectUserId: PATIENT_ID } });
  });
});

describe('aiUsageExtras', () => {
  it('returns every day, consent counts and feedback by real action name', async () => {
    mockResults.push(
      [
        { day: '2026-12-23', runs: 0, failed: 0, avg_latency_ms: null },
        { day: '2026-12-24', runs: 4, failed: 1, avg_latency_ms: 812 },
      ],
      [{ granted: 3, withdrawn: 1, never: 5 }],
      [{ approved: 2, edited: 1, rejected: 0 }],
    );
    const extras = await aiUsageExtras(2);
    expect(extras).toEqual({
      perDay: [
        { day: '2026-12-23', runs: 0, failed: 0, avgLatencyMs: null },
        { day: '2026-12-24', runs: 4, failed: 1, avgLatencyMs: 812 },
      ],
      consent: { granted: 3, withdrawn: 1, never: 5 },
      feedback: { approved: 2, edited: 1, rejected: 0 },
    });
    expect(mockQueries[1].text).toContain("purpose = 'ai_assistance'");
  });
});
