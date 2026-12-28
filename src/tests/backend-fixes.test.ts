// Backend fixes found by the screen builds (28 Dec 2026): app attribution, payment panel by registered
// telephone, and no clinical free text in the platform admin's safety review list.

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

import { aiFeedback, clinicalAssessments, clinicalCaseEvents, emergencyCases, prescriptions, referrals } from '../db/schemas';
import { APP_HEADER, appFromHeaders } from '../services/oversight/classify';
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

describe('safety reviews: no clinical free text for the platform admin', () => {
  beforeAll(() => {
    const at = new Date('2026-12-20T10:00:00Z');
    tableRows.set(emergencyCases, [{ caseId: 'e1', patientUserId: 'p1', closedAt: at, level: 'critical', status: 'closed', outcome: planted, cancelReason: planted, closedBy: 'u1' }]);
    tableRows.set(aiFeedback, [{ f: { feedbackId: 'f1', action: 'rejected', comment: planted, createdAt: at, clinicianUserId: 'u2' }, patientUserId: 'p1', capability: 'intake_summary' }]);
    tableRows.set(clinicalAssessments, [{ assessmentId: 'a1', patientUserId: 'p1', createdAt: at, amendmentReason: planted, authorUserId: 'u3' }]);
    tableRows.set(prescriptions, [{ prescriptionId: 'rx1', patientUserId: 'p1', cancelledAt: at, cancelReason: planted, cancelledBy: 'u3' }]);
    tableRows.set(clinicalCaseEvents, [{ eventId: 'c1', createdAt: at, data: { reason: planted }, actorUserId: 'u3' }]);
    tableRows.set(referrals, [{ referralId: 'rf1', patientUserId: 'p1', respondedAt: at, updatedAt: at, responseNote: planted, respondedBy: 'u4' }]);
  });

  it('lists every kind of event, saying what happened but never the clinical text', async () => {
    const events = await listSafetyEvents({ reviewed: 'all' });
    expect(events.map((e) => e.eventType).sort()).toEqual(
      ['ai_summary_rejected', 'assessment_amended', 'case_escalated', 'emergency_case', 'prescription_cancelled', 'referral_declined'].sort(),
    );
    const text = JSON.stringify(events);
    expect(text).not.toContain('PLANTED');
    expect(text).not.toContain('chest pain');
    expect(text).not.toContain('critical');
    expect(events.find((e) => e.eventType === 'prescription_cancelled')?.summary).toBe('Signed prescription cancelled (reason kept in the clinical record)');
  });
});
