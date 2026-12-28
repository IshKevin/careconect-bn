// Owner oversight: the event shape, the no-health-content rule, the alert rules and who may read the feed.
// The database, sign-in and the audit trail are faked; the router, validation and error handler are real.

const mockAudits: { action: string; userId?: string }[] = [];
const mockFinished: { status: number; extra?: Record<string, unknown> }[] = [];

jest.mock('../config/database', () => ({ db: { execute: async () => [] } }));
jest.mock('../services/notify.service', () => ({ notify: async () => ({ notificationId: 'n1', deliveries: [] }) }));
jest.mock('../services/audit.service', () => ({
  recordAuditEvent: async (event: { action: string; userId?: string }) => {
    mockAudits.push(event);
    return 'log-1';
  },
  finishAuditEvent: async (_id: string, status: number, extra?: Record<string, unknown>) => {
    mockFinished.push({ status, extra });
  },
}));
jest.mock('../services/oversight/oversight.service', () => {
  const actual = jest.requireActual('../services/oversight/oversight.service');
  return {
    ...actual,
    overview: async () => ({ actions: { today: 3 } }),
    listFeed: async () => ({ entries: [], nextCursor: null, latestAt: null }),
    exportFeedCsv: async () => ({ csv: 'time,app\r\n', rows: 0, truncated: false }),
    listAlerts: async () => ({ alerts: [], nextCursor: null, settings: {} }),
    userActivity: async () => null,
    facilityActivity: async () => ({ facility: { facilityId: 'f' } }),
    filterOptions: async () => ({ facilities: [] }),
    searchActors: async () => [],
    feedEntry: async () => null,
  };
});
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
import { oversightRouter } from '../routes/oversight.router';
import { errorHandler } from '../middleware/errorHandler';
import { appFromHeaders, appOf, CATEGORY_RULES, categoryOf, describe as describeAction, outcomeOf, targetOf } from '../services/oversight/classify';
import { CSV_COLUMNS, HEALTH_FIELD_PATTERN, toCsvRow, toFeedEntry, type OversightRawRow } from '../services/oversight/feed-entry';
import { ACTION_ALERT_RULES, ALERT_SETTINGS, alertRuleFor, decodeCursor, encodeCursor } from '../services/oversight/oversight.service';
import { TEMPLATES } from '../services/notification-templates';

const as = (userType: string) => JSON.stringify({ userId: 'a1a1a1a1-b2b2-4c3c-8d4d-e5e5e5e5e5e5', userType });
const app = express();
app.use('/api/v1/admin/oversight', oversightRouter);
app.use(errorHandler);

const raw = (over: Partial<OversightRawRow> = {}): OversightRawRow => ({
  logId: '11111111-1111-4111-8111-111111111111',
  at: new Date('2026-12-28T12:02:00Z'),
  action: 'POST /api/v1/emr/consultations/:consultationId/sign',
  details: {
    actorRole: 'doctor',
    target: { consultationId: '22222222-2222-4222-8222-222222222222' },
    subjectUserId: '33333333-3333-4333-8333-333333333333',
    requestId: 'req-1',
    app: 'clinical_portal',
    outcome: 'success',
    statusCode: 200,
  },
  ipAddress: '10.0.0.5',
  actorUserId: '44444444-4444-4444-8444-444444444444',
  actorType: 'doctor',
  actorFirstName: 'Aline',
  actorLastName: 'Uwase',
  actorMrn: null,
  subjectMrn: 'MRN-2026-0001',
  facilityId: '55555555-5555-4555-8555-555555555555',
  facilityName: 'Kigali Clinic',
  ...over,
});

describe('event shape', () => {
  it('names the actor, role, action, target, facility, outcome, time, ip and app', () => {
    const e = toFeedEntry(raw());
    expect(e).toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      at: '2026-12-28T12:02:00.000Z',
      app: 'clinical_portal',
      category: 'consultations',
      verb: 'signed',
      object: 'consultation',
      summary: 'Signed consultation',
      action: 'POST /api/v1/emr/consultations/:consultationId/sign',
      actor: { userId: '44444444-4444-4444-8444-444444444444', name: 'Dr Aline Uwase', role: 'doctor', mrn: null },
      subject: { mrn: 'MRN-2026-0001' },
      target: { type: 'consultation', id: '22222222-2222-4222-8222-222222222222' },
      facility: { id: '55555555-5555-4555-8555-555555555555', name: 'Kigali Clinic' },
      outcome: 'success',
      statusCode: 200,
      ipAddress: '10.0.0.5',
      requestId: 'req-1',
      changedFields: null,
      changes: null,
      refusal: null,
    });
  });

  it('names patients by record number only', () => {
    const e = toFeedEntry(raw({ actorType: 'patient', actorFirstName: 'Grace', actorLastName: 'Mukamana', actorMrn: 'MRN-2026-0042' }));
    expect(e.actor).toEqual({ userId: '44444444-4444-4444-8444-444444444444', name: null, role: 'patient', mrn: 'MRN-2026-0042' });
    expect(JSON.stringify(e)).not.toMatch(/Grace|Mukamana/);
  });

  it('reads outcomes, refusals and system actors', () => {
    expect(outcomeOf({ outcome: 'failed', statusCode: 403 })).toBe('denied');
    expect(outcomeOf({ outcome: 'denied' })).toBe('denied');
    expect(outcomeOf({ statusCode: 500 })).toBe('failed');
    expect(outcomeOf({ outcome: 'in_progress' })).toBe('in_progress');
    expect(outcomeOf({ outcome: 'success', statusCode: 201 })).toBe('success');
    const refused = toFeedEntry(raw({ action: 'access.denied', details: { outcome: 'denied', reason: 'You are not part of this patient’s care team' } }));
    expect(refused).toMatchObject({ category: 'record_access', verb: 'refused', outcome: 'denied', refusal: 'You are not part of this patient’s care team' });
    const job = toFeedEntry(raw({ action: 'job.failed', actorUserId: null, actorType: null, actorFirstName: null, actorLastName: null, details: { job: 'reminders', app: 'system', outcome: 'failed', statusCode: 500 } }));
    expect(job).toMatchObject({ category: 'system', verb: 'failed', app: 'system', summary: 'Background job reminders failed', actor: { userId: null, role: 'system' } });
  });

  it('classifies the sensitive routes the owner named', () => {
    const cases: [string, string, string][] = [
      ['POST /api/v1/auth/login', 'sign_in', 'signed_in'],
      ['POST /api/v1/auth/logout', 'sign_in', 'signed_out'],
      ['PUT /api/v1/admin/feature-catalogue/:key', 'features_prices', 'changed'],
      ['POST /api/v1/admin/feature-catalogue/:key/prices', 'features_prices', 'set_price'],
      ['POST /api/v1/clinical/admin/credentials/:credentialId/review', 'licences', 'reviewed'],
      ['PATCH /api/v1/admin/users/:user_id', 'accounts', 'changed'],
      ['POST /api/v1/refunds/:refundId/decision', 'billing', 'decided'],
      ['POST /api/v1/admin/billing/flags/:flagId/resolve', 'billing', 'resolved'],
      ['POST /api/v1/payments/demo', 'billing', 'paid'],
      ['POST /api/v1/emergency/sos', 'emergencies', 'raised_sos'],
      ['POST /api/v1/clinical/prescriptions/:prescriptionId/sign', 'prescriptions', 'signed'],
      ['POST /api/v1/clinical/lab-orders', 'lab', 'created'],
      ['POST /api/v1/clinical/referrals/:referralId/respond', 'referrals', 'responded_to'],
      ['POST /api/v1/patient/screening-programmes/:programmeId/enrol', 'screening', 'enrolled'],
      ['POST /api/v1/patient/isano/sessions/:sessionId/treatment-request', 'ai', 'requested_treatment'],
      ['PUT /api/v1/patient/dependents/:patientUserId/consents/:purpose', 'consents_guardians', 'changed'],
      ['GET /api/v1/admin/oversight/feed.csv', 'exports', 'downloaded'],
      ['GET /api/v1/files/:fileId/download', 'files', 'downloaded'],
      ['POST /api/v1/emr/consultations/:consultationId/additions', 'consultations', 'added_to'],
      ['access.read_record', 'record_access', 'opened'],
    ];
    for (const [action, category, verb] of cases) {
      const words = describeAction(action);
      expect({ action, category: words.category, verb: words.verb }).toEqual({ action, category, verb });
    }
    expect(categoryOf('GET /api/v1/misc/specialties')).toBe('other');
  });

  it('category patterns use only regex syntax PostgreSQL also understands', () => {
    for (const r of CATEGORY_RULES) {
      expect(() => new RegExp(r.pattern)).not.toThrow();
      expect(r.pattern).not.toMatch(/\\b|\(\?<|\\d|\\w|\\s/);
    }
  });

  it('knows which app a request came from', () => {
    expect(appFromHeaders('http://localhost:3003', 'Mozilla')).toBe('clinical_portal');
    expect(appFromHeaders('https://admin.isanomed.org', undefined)).toBe('admin_portal');
    expect(appFromHeaders('https://data.isanomed.org/x', undefined)).toBe('data_portal');
    expect(appFromHeaders(undefined, 'okhttp/4.12.0')).toBe('mobile');
    expect(appFromHeaders(undefined, 'curl/8')).toBeUndefined();
    expect(appOf({ channel: 'ussd' })).toBe('ussd');
    expect(appOf({}, 'POST /api/v1/payments/webhook/airtel')).toBe('system');
    expect(appOf({ app: 'not-an-app' })).toBe('unknown');
  });

  it('names the target by its route parameter', () => {
    expect(targetOf({ facilityId: 'f1', orderId: 'o1' })).toEqual({ type: 'order', id: 'o1' });
    expect(targetOf({ invoice_id: 'i1' })).toEqual({ type: 'invoice', id: 'i1' });
    expect(targetOf({ facilityId: 'f1' })).toEqual({ type: 'facility', id: 'f1' });
    expect(targetOf(undefined)).toBeNull();
  });

  it('cursors round-trip and refuse junk', () => {
    const c = encodeCursor('2026-12-28T12:02:00.000Z', '11111111-1111-4111-8111-111111111111');
    expect(decodeCursor(c)).toEqual({ at: '2026-12-28T12:02:00.000Z', id: '11111111-1111-4111-8111-111111111111' });
    expect(decodeCursor('junk')).toBeNull();
  });
});

describe('no health content (owner decision)', () => {
  // Values that must never reach the owner. If a future change copies details wholesale, this fails.
  const SECRETS = {
    symptoms: 'crushing chest pain',
    diagnosis: 'Plasmodium falciparum malaria',
    notes: 'patient disclosed HIV status',
    reading: '182/121 mmHg',
    messageText: 'I feel like ending my life',
    isanoConversation: 'Isano: take paracetamol 1g',
    prescription: 'amoxicillin 500mg tds',
    labResult: 'HbA1c 11.2%',
    sexualHistory: 'two partners',
    body: { complaint: 'vomiting blood', vitals: { temperature: 39.4 } },
  };
  const leaky = (category: string) =>
    raw({
      action: category,
      details: {
        ...SECRETS,
        actorRole: 'doctor',
        target: { consultationId: '22222222-2222-4222-8222-222222222222' },
        outcome: 'success',
        statusCode: 200,
        changes: {
          diagnosis: { from: 'none', to: SECRETS.diagnosis },
          notes: { from: '', to: SECRETS.notes },
          medication: { from: null, to: SECRETS.prescription },
          price: { from: 500, to: 1000 },
          enabled: { from: false, to: true },
        },
      },
    });
  const routes = [
    'POST /api/v1/emr/consultations/:consultationId/sign',
    'PATCH /api/v1/emr/consultations/:consultationId',
    'POST /api/v1/patient/isano/sessions/:sessionId/messages',
    'POST /api/v1/clinical/lab-orders',
    'PUT /api/v1/admin/feature-catalogue/:key',
    'PATCH /api/v1/admin/users/:user_id',
    'access.read_record',
    'emr.sexual_history.view',
  ];

  it.each(routes)('%s: no clinical value or field survives into the feed entry or CSV', (action) => {
    const entry = toFeedEntry(leaky(action));
    const out = `${JSON.stringify(entry)}\n${toCsvRow(entry)}`;
    const values = JSON.stringify(SECRETS).match(/"[^"]{6,}"/g)!.map((v) => v.slice(1, -1)).filter((v) => !Object.keys(SECRETS).includes(v));
    for (const v of values) expect(out).not.toContain(v);
    expect(out).not.toContain('39.4');
    for (const field of ['symptoms', 'diagnosis', 'notes', 'reading', 'messageText', 'isanoConversation', 'labResult', 'sexualHistory', 'complaint', 'vitals', 'medication']) {
      expect(out).not.toContain(`"${field}"`);
    }
  });

  it('only allowlisted keys exist on an entry', () => {
    const keys = Object.keys(toFeedEntry(leaky('POST /api/v1/emr/consultations/:consultationId/sign'))).sort();
    expect(keys).toEqual(
      ['action', 'actor', 'app', 'at', 'category', 'changedFields', 'changes', 'facility', 'id', 'ipAddress', 'object', 'outcome', 'refusal', 'requestId', 'statusCode', 'subject', 'summary', 'target', 'verb'].sort(),
    );
  });

  it('shows price and switch values for feature changes, without the clinical-looking fields', () => {
    const e = toFeedEntry(leaky('PUT /api/v1/admin/feature-catalogue/:key'));
    expect(e.changes).toEqual({ price: { from: 500, to: 1000 }, enabled: { from: false, to: true } });
    expect(e.changedFields).toEqual(['price', 'enabled']);
  });

  it('from a new price row only the named price fields are shown', () => {
    const e = toFeedEntry(
      raw({
        action: 'POST /api/v1/admin/feature-catalogue/:key/prices',
        details: { changes: { key: 'health_education', price: { priceId: 'p1', chargeMode: 'paid', amountRwf: 1500, status: 'draft', createdBy: 'u1', notes: 'secret' } } },
      }),
    );
    expect(e.changes).toEqual({
      key: { from: null, to: 'health_education' },
      'price.chargeMode': { from: null, to: 'paid' },
      'price.amountRwf': { from: null, to: 1500 },
      'price.status': { from: null, to: 'draft' },
    });
    expect(JSON.stringify(e)).not.toContain('secret');
  });

  it('long refusal text is dropped (it could quote a record)', () => {
    const e = toFeedEntry(raw({ action: 'access.denied', details: { outcome: 'denied', reason: 'x'.repeat(200) } }));
    expect(e.refusal).toBeNull();
  });

  it('the health field pattern catches the usual clinical names', () => {
    for (const f of ['symptoms', 'diagnosisCode', 'clinicalNotes', 'allergies', 'bloodPressure', 'messageText', 'treatmentPlan', 'labResult']) expect(HEALTH_FIELD_PATTERN.test(f)).toBe(true);
    for (const f of ['price', 'enabled', 'userType', 'accountStatus', 'amount']) expect(HEALTH_FIELD_PATTERN.test(f)).toBe(false);
  });

  it('CSV neutralises spreadsheet formulas', () => {
    const e = toFeedEntry(raw({ facilityName: '=HYPERLINK("http://x")' }));
    expect(toCsvRow(e)).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(CSV_COLUMNS).toContain('patient_mrn');
  });
});

describe('alerts', () => {
  it('maps the sensitive actions to alert kinds', () => {
    expect(alertRuleFor('POST /api/v1/admin/feature-catalogue/:key/prices')?.kind).toBe('price_change');
    expect(alertRuleFor('POST /api/v1/admin/feature-catalogue/prices/:priceId/approve')?.kind).toBe('price_change');
    expect(alertRuleFor('PUT /api/v1/admin/feature-flags/:key')?.kind).toBe('feature_change');
    expect(alertRuleFor('POST /api/v1/clinical/admin/credentials/:credentialId/review')?.kind).toBe('licence_decision');
    expect(alertRuleFor('PATCH /api/v1/admin/users/:user_id')?.kind).toBe('role_change');
    expect(alertRuleFor('PATCH /api/v1/facilities/:facilityId/memberships/:membershipId')?.kind).toBe('role_change');
    expect(alertRuleFor('GET /api/v1/admin/oversight/feed.csv')?.kind).toBe('data_export');
    expect(alertRuleFor('GET /api/v1/fhir/clinical/patients/:patientId/fhir')?.kind).toBe('data_export');
    expect(alertRuleFor('POST /api/v1/refunds/:refundId/decision')?.kind).toBe('refund');
    expect(alertRuleFor('job.failed')?.kind).toBe('failed_job');
    expect(alertRuleFor('GET /api/v1/analytics/events')).toBeUndefined();
    expect(alertRuleFor('POST /api/v1/emr/consultations/:consultationId/sign')).toBeUndefined();
    for (const r of ACTION_ALERT_RULES) expect(r.pattern).not.toMatch(/\\b|\(\?<|\\d|\\w|\\s/);
  });

  it('thresholds are marked DRAFT', () => {
    expect(ALERT_SETTINGS.draft).toBe(true);
    expect(ALERT_SETTINGS.repeatedRefusals).toBeGreaterThan(1);
  });

  it('the notification puts only the count and the link on SMS and push', () => {
    const t = TEMPLATES['oversight-alert'];
    expect(t.category).toBe('security');
    expect(t.channels).toEqual(expect.arrayContaining(['email', 'sms']));
    for (const lang of ['en', 'rw', 'fr'] as const) {
      const texts = t.text[lang]!;
      expect(texts.sms).toBeDefined();
      expect(`${texts.sms} ${texts.push?.title} ${texts.push?.body}`).not.toContain('{detail}');
    }
  });
});

describe('who may read the owner feed', () => {
  beforeEach(() => {
    mockAudits.length = 0;
    mockFinished.length = 0;
  });

  it.each(['admin', 'super_admin'])('%s (platform admin) gets 200', async (role) => {
    for (const path of ['/overview', '/feed', '/alerts', '/filters']) {
      const res = await request(app).get(`/api/v1/admin/oversight${path}`).set('x-test-user', as(role));
      expect({ path, status: res.status }).toEqual({ path, status: 200 });
    }
  });

  it.each(['doctor', 'nurse', 'patient', 'staff', 'sponsor'])('%s gets 403 (facility admins are staff accounts)', async (role) => {
    for (const path of ['/overview', '/feed', '/feed.csv', '/alerts', '/users/44444444-4444-4444-8444-444444444444']) {
      const res = await request(app).get(`/api/v1/admin/oversight${path}`).set('x-test-user', as(role));
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
  });

  it('signed out gets 401', async () => {
    expect((await request(app).get('/api/v1/admin/oversight/feed')).status).toBe(401);
  });

  it('is watch-only: nothing can be changed', async () => {
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(app)[method]('/api/v1/admin/oversight/alerts').set('x-test-user', as('admin'));
      expect(res.status).toBe(404);
    }
  });

  it('validates filters', async () => {
    const bad = await request(app).get('/api/v1/admin/oversight/feed?category=nope').set('x-test-user', as('admin'));
    expect(bad.status).toBe(400);
    const good = await request(app).get('/api/v1/admin/oversight/feed?category=billing&outcome=denied&from=2026-12-01&app=mobile').set('x-test-user', as('admin'));
    expect(good.status).toBe(200);
  });

  it('the CSV export is itself audited, and the page views are not', async () => {
    await request(app).get('/api/v1/admin/oversight/feed').set('x-test-user', as('admin'));
    expect(mockAudits).toHaveLength(0);
    const res = await request(app).get('/api/v1/admin/oversight/feed.csv').set('x-test-user', as('admin'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="isanomed-activity-/);
    await new Promise((r) => setImmediate(r));
    expect(mockAudits.map((a) => a.action)).toEqual(['GET /api/v1/admin/oversight/feed.csv']);
  });

  it('an unknown user is a 404', async () => {
    const res = await request(app).get('/api/v1/admin/oversight/users/44444444-4444-4444-8444-444444444444').set('x-test-user', as('admin'));
    expect(res.status).toBe(404);
  });
});
