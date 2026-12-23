// 0030 location reviews: an admin resolves a district value that matched none of the 30 districts.
// The database, sign-in and the audit trail are faked; the admin router, its role check, validation,
// audit middleware and error handler are the real ones.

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
  return { db: { execute, transaction: async (fn: (tx: unknown) => unknown) => fn({ execute }) } };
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
import adminRouter from '../routes/admin.router';
import { errorHandler } from '../middleware/errorHandler';
import { resolveLocationReview } from '../services/location-review.service';

const REVIEW = '1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9';
const FACILITY = '9f8e7d6c-5b4a-4392-8180-7f6e5d4c3b2a';
const ORG = '2a3b4c5d-6e7f-4801-9213-a4b5c6d7e8f0';
const ADMIN = JSON.stringify({ userId: 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5', userType: 'admin' });
const DOCTOR = JSON.stringify({ userId: 'd1d1d1d1-b2b2-4c3c-8d4d-e5e5e5e5e5e5', userType: 'doctor' });

const review = (over: Record<string, unknown> = {}) => ({
  review_id: REVIEW, table_name: 'facilities', row_id: FACILITY, column_name: 'district', old_value: 'Kigali town', resolved_at: null, ...over,
});

const app = express();
app.use(express.json());
app.use('/api/v1/admin', adminRouter);
app.use(errorHandler);

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  mockQueries.length = 0;
  mockResults.length = 0;
  mockAudits.length = 0;
  mockFinished.length = 0;
});

describe('POST /admin/location-reviews/:reviewId/resolve', () => {
  it('is for admins only', async () => {
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).send({ action: 'keep' }).expect(401);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', DOCTOR).send({ action: 'keep' }).expect(403);
    expect(mockQueries).toHaveLength(0);
  });

  it('checks the request before touching anything', async () => {
    await request(app).post('/api/v1/admin/location-reviews/not-a-uuid/resolve').set('x-test-user', ADMIN).send({ action: 'keep' }).expect(400);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', ADMIN).send({ action: 'set_district' }).expect(400);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', ADMIN).send({ action: 'set_district', district: 'Atlantis' }).expect(400);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', ADMIN).send({ action: 'delete_everything' }).expect(400);
    expect(mockQueries).toHaveLength(0);
  });

  it('gives a facility the chosen district, closes the review and records the change in the audit trail', async () => {
    mockResults.push([review()], [{ facility_id: FACILITY }], [{ resolved_at: '2026-12-23T08:00:00Z' }]);
    const res = await request(app)
      .post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`)
      .set('x-test-user', ADMIN)
      .send({ action: 'set_district', district: 'gasabo district' })
      .expect(200);
    expect(res.body.data).toMatchObject({ action: 'set_district', changed: true, oldValue: 'Kigali town', newValue: 'Gasabo' });
    expect(mockQueries[1].text).toMatch(/^UPDATE facilities SET district = \?/);
    expect(mockQueries[1].params).toEqual(['Gasabo', FACILITY, 'Kigali town']);
    expect(mockQueries[2].text).toMatch(/^UPDATE location_reviews SET resolved_at = now\(\)/);
    await flush();
    expect(mockAudits).toEqual([expect.objectContaining({ action: 'POST /api/v1/admin/location-reviews/:reviewId/resolve' })]);
    expect(mockFinished[0]).toEqual({ status: 200, extra: { changes: { district: { from: 'Kigali town', to: 'Gasabo' } } } });
  });

  it('answers 404 for an unknown review and 409 for one already resolved', async () => {
    mockResults.push([]);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', ADMIN).send({ action: 'keep' }).expect(404);
    mockResults.push([review({ resolved_at: '2026-12-01T00:00:00Z' })]);
    await request(app).post(`/api/v1/admin/location-reviews/${REVIEW}/resolve`).set('x-test-user', ADMIN).send({ action: 'keep' }).expect(409);
    expect(mockQueries.some((q) => q.text.startsWith('UPDATE'))).toBe(false);
  });
});

describe('resolveLocationReview', () => {
  it('keeps the value as it is and only closes the review', async () => {
    mockResults.push([review({ table_name: 'organizations', row_id: ORG })], [{ resolved_at: 'now' }]);
    const result = await resolveLocationReview(REVIEW, { action: 'keep' });
    expect(result).toMatchObject({ changed: false, newValue: 'Kigali town' });
    expect(mockQueries.map((q) => q.text.split(' ').slice(0, 2).join(' '))).toEqual(['SELECT *', 'UPDATE location_reviews']);
  });

  it('clears an organization’s district only while it still holds the old value', async () => {
    mockResults.push([review({ table_name: 'organizations', row_id: ORG })], [], [{ resolved_at: 'now' }]);
    const result = await resolveLocationReview(REVIEW, { action: 'remove' });
    expect(mockQueries[1].text).toMatch(/^UPDATE organizations SET district = \? .* AND district = \?/);
    expect(mockQueries[1].params).toEqual([null, ORG, 'Kigali town']);
    // Someone already changed it: nothing changed, the review is still closed.
    expect(result).toMatchObject({ changed: false, newValue: null });
  });

  it('replaces a delivery area name in the list', async () => {
    mockResults.push([review({ column_name: 'delivery_districts', old_value: 'Remera' })], [{ facility_id: FACILITY }], [{ resolved_at: 'now' }]);
    const result = await resolveLocationReview(REVIEW, { action: 'set_district', district: 'Gasabo' });
    expect(mockQueries[1].text).toMatch(/^UPDATE facilities f SET delivery_districts/);
    expect(mockQueries[1].params).toEqual(expect.arrayContaining(['Remera', 'Gasabo', FACILITY]));
    expect(result).toMatchObject({ changed: true, columnName: 'delivery_districts', newValue: 'Gasabo' });
  });

  it('refuses a set_district without a district and rows it does not know how to change', async () => {
    await expect(resolveLocationReview(REVIEW, { action: 'set_district' })).rejects.toThrow('Choose a district');
    mockResults.push([review({ table_name: 'users' })]);
    await expect(resolveLocationReview(REVIEW, { action: 'remove' })).rejects.toThrow('cannot be changed');
    expect(mockQueries.some((q) => q.text.startsWith('UPDATE'))).toBe(false);
  });
});
