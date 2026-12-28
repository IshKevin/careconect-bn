// Backend fixes found by the screen builds (28 Dec 2026): app attribution, payment panel by registered
// telephone, and platform admins' full view of safety events, with every patient shown audited.

const planted = 'PLANTED-CLINICAL-TEXT severe chest pain, suspected MI';
const tableRows = new Map<unknown, unknown[]>();

jest.mock('../config/database', () => {
  const chain = (rowsFor: () => unknown[]) => {
    const self: Record<string, unknown> = {};
    for (const m of ['innerJoin', 'leftJoin', 'where', 'orderBy']) self[m] = () => self;
    self.limit = async () => rowsFor();
    self.then = (resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rowsFor()).then(resolve, reject);
    return self;
  };
  return {
    db: {
      select: () => ({
        from: (table: unknown) => chain(() => tableRows.get(table) ?? []),
      }),
    },
  };
});
jest.mock('../services/professional.service', () => ({ nameOf: async () => 'Demo Person' }));
const auditRows: { action: string; details: Record<string, unknown> }[] = [];
jest.mock('../services/audit.service', () => ({
  recordAuditEvent: async (input: { action: string; details: Record<string, unknown> }) => {
    auditRows.push(input);
    return `log-${auditRows.length}`;
  },
  finishAuditEvent: async () => undefined,
}));

import { aiFeedback, clinicalAssessments, clinicalCaseEvents, emergencyCases, prescriptions, referrals } from '../db/schemas';
import { APP_HEADER, appFromHeaders, describe as describeAction } from '../services/oversight/classify';
import { currentContext, requestContext, withContextApp } from '../utils/request-context';
import { paymentWaySchema } from '../services/booking-billing.service';
import { listSafetyEvents } from '../services/safety-review.service';

describe('app attribution (owner oversight)', () => {
  it('trusts the X-IsanoMed-App header for known client apps, before Origin and User-Agent', () => {
    expect(APP_HEADER).toBe('X-IsanoMed-App');
    expect(appFromHeaders(undefined, 'curl/8', 'clinical_portal')).toBe('clinical_portal');
    expect(appFromHeaders('http://localhost:3001', 'Mozilla', 'data_portal')).toBe('data_portal');
    expect(appFromHeaders(undefined, undefined, ' Mobile ')).toBe('mobile');
    // Not a client app (or made up): ignored, the old rules apply.
    expect(appFromHeaders('http://localhost:3004', 'Mozilla', 'system')).toBe('facility_portal');
    expect(appFromHeaders(undefined, 'curl/8', 'evil')).toBeUndefined();
  });

  it('carries the app into audit rows written by services during the request', (done) => {
    const req = { requestId: 'r1', get: (h: string) => (h.toLowerCase() === 'x-isanomed-app' ? 'facility_portal' : undefined) };
    requestContext(req as never, {} as never, () => {
      expect(currentContext().app).toBe('facility_portal');
      expect(withContextApp({ outcome: 'success' })).toEqual({ outcome: 'success', app: 'facility_portal' });
      // An app the route already recorded is kept.
      expect(withContextApp({ app: 'mobile' })).toEqual({ app: 'mobile' });
      done();
    });
  });

  it('adds nothing outside a request', () => {
    expect(withContextApp({ outcome: 'success' })).toEqual({ outcome: 'success' });
  });
});

describe('payment panel: the registered telephone by reference', () => {
  it('accepts "use the registered telephone" without a number', () => {
    expect(paymentWaySchema.parse({ payerKind: 'patient', payerPhoneSource: 'registered', paymentWay: 'mtn_momo' })).toEqual({
      payerKind: 'patient',
      payerPhoneSource: 'registered',
      paymentWay: 'mtn_momo',
    });
  });

  it('still accepts a typed number and refuses unknown fields', () => {
    expect(paymentWaySchema.parse({ payerKind: 'other', payerName: 'Aunt Payer', payerPhone: '0788555001', payerAgreedByPatient: true, paymentWay: 'card' }).payerPhone).toBe('0788555001');
    expect(() => paymentWaySchema.parse({ payerKind: 'patient', payerPhoneSource: 'registered', paymentWay: 'card', cardNumber: '4111111111111111' })).toThrow();
    expect(() => paymentWaySchema.parse({ payerKind: 'patient', payerPhoneSource: 'someone', paymentWay: 'card' })).toThrow();
  });
});

describe('safety reviews: full detail for platform admins, every patient shown audited', () => {
  beforeAll(() => {
    const at = new Date('2026-12-20T10:00:00Z');
    tableRows.set(emergencyCases, [{ caseId: 'e1', patientUserId: 'p1', closedAt: at, level: 'critical', status: 'closed', outcome: planted, cancelReason: planted, closedBy: 'u1' }]);
    tableRows.set(aiFeedback, [{ f: { feedbackId: 'f1', action: 'rejected', comment: planted, createdAt: at, clinicianUserId: 'u2' }, patientUserId: 'p1', capability: 'intake_summary' }]);
    tableRows.set(clinicalAssessments, [{ assessmentId: 'a1', patientUserId: 'p2', createdAt: at, amendmentReason: planted, authorUserId: 'u3' }]);
    tableRows.set(prescriptions, [{ prescriptionId: 'rx1', patientUserId: 'p2', cancelledAt: at, cancelReason: planted, cancelledBy: 'u3' }]);
    tableRows.set(clinicalCaseEvents, [{ eventId: 'c1', createdAt: at, data: { reason: planted }, actorUserId: 'u3' }]);
    tableRows.set(referrals, [{ referralId: 'rf1', patientUserId: 'p3', respondedAt: at, updatedAt: at, responseNote: planted, respondedBy: 'u4' }]);
  });

  it('returns the clinical detail and logs one safety_review.viewed row per patient, with ids only', async () => {
    auditRows.length = 0;
    const events = await listSafetyEvents({ reviewed: 'all' }, { userId: 'admin1', userType: 'admin' });
    expect(events).toHaveLength(6);
    expect(events.find((e) => e.eventType === 'prescription_cancelled')?.summary).toBe(`Signed prescription cancelled: ${planted}`);
    expect(events.find((e) => e.eventType === 'emergency_case')?.summary).toContain('critical emergency closed');
    // p1, p2, p3 and one row for the event without a patient.
    expect(auditRows.map((r) => r.details.subjectUserId ?? null).sort()).toEqual(['p1', 'p2', 'p3', null].sort());
    expect(auditRows.every((r) => r.action === 'safety_review.viewed')).toBe(true);
    expect(JSON.stringify(auditRows)).not.toContain('PLANTED');
  });

  it('writes no audit row when called without a viewer (internal use)', async () => {
    auditRows.length = 0;
    await listSafetyEvents({ reviewed: 'all' });
    expect(auditRows).toHaveLength(0);
  });

  it('reads as "viewed safety review" in the owner feed, under record access', () => {
    expect(describeAction('safety_review.viewed')).toMatchObject({ category: 'record_access', verb: 'viewed', object: 'safety review' });
  });
});
