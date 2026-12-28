jest.mock('../config/database', () => ({ db: {} }));

import { assertNoCardData, looksLikeCardNumber, BOOKING_FEE_WORDING } from '../services/booking-billing.service';
import { bookingFeatureFor, CATALOGUE, draftPricesAllowed, featureForRequest, priceAt } from '../services/feature-catalogue.service';
import { FEATURE_KEYS } from '../services/feature-flag.service';
import { TEMPLATES } from '../services/notification-templates';
import type { FeaturePrice } from '../db/schemas';

const price = (over: Partial<FeaturePrice>): FeaturePrice => ({
  priceId: 'p',
  featureKey: 'doctor_booking',
  chargeMode: 'paid',
  amountRwf: 500,
  firstUseFree: false,
  exemptInsurerIds: [],
  paymentDeadlineHours: 12,
  status: 'draft',
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  effectiveUntil: null,
  reason: 'test',
  createdBy: null,
  approvedBy: null,
  approvedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

describe('card safety (PAY-6/7/8)', () => {
  it('recognises card numbers by length and Luhn check only', () => {
    expect(looksLikeCardNumber('4111 1111 1111 1111')).toBe(true);
    expect(looksLikeCardNumber('4111-1111-1111-1112')).toBe(false);
    expect(looksLikeCardNumber('0788555001')).toBe(false);
    expect(looksLikeCardNumber('Aunt Test Payer')).toBe(false);
  });
  it('refuses card, expiry, CVV, PIN and bank-login fields anywhere in a body', () => {
    for (const key of ['cardNumber', 'card_number', 'cvv', 'cvc', 'expiry', 'expMonth', 'pin', 'momoPin', 'pinCode', 'bankPassword', 'bankLogin', 'onlineBanking']) {
      expect(() => assertNoCardData({ [key]: 'x' })).toThrow(/never takes card numbers/);
      expect(() => assertNoCardData({ payer: { [key]: 'x' } })).toThrow();
    }
  });
  it('refuses a card number typed into a free-text field and accepts ordinary payment details', () => {
    expect(() => assertNoCardData({ payerName: '4111111111111111' })).toThrow(/card number/);
    expect(() => assertNoCardData({ payerKind: 'other', payerName: 'Aunt Test', payerPhone: '0788555001', paymentWay: 'card', bankReference: 'CLN-123' })).not.toThrow();
  });
});

describe('feature catalogue', () => {
  it('registers every catalogue entry under a known feature key', () => {
    for (const key of Object.keys(CATALOGUE)) expect(FEATURE_KEYS).toContain(key);
  });
  it('picks the price in force: latest started, not ended', () => {
    const at = new Date('2026-06-01T00:00:00Z');
    const old = price({ priceId: 'old', amountRwf: 500 });
    const newer = price({ priceId: 'new', amountRwf: 800, effectiveFrom: new Date('2026-05-01T00:00:00Z') });
    const future = price({ priceId: 'future', amountRwf: 900, effectiveFrom: new Date('2026-07-01T00:00:00Z') });
    const ended = price({ priceId: 'ended', amountRwf: 100, effectiveFrom: new Date('2026-05-15T00:00:00Z'), effectiveUntil: new Date('2026-05-20T00:00:00Z') });
    expect(priceAt([old, newer, future, ended], 'doctor_booking', at)?.priceId).toBe('new');
    expect(priceAt([old], 'facility_booking', at)).toBeNull();
    expect(priceAt([old, newer, future], 'doctor_booking', new Date('2026-08-01T00:00:00Z'))?.priceId).toBe('future');
  });
  it('maps requests to features: booking, public directory, chargeable uses', () => {
    expect(featureForRequest('POST', '/appointments/book', {}, true)).toEqual({ feature: 'doctor_booking', charge: false });
    expect(featureForRequest('POST', '/appointments/book', { serviceId: 's' }, true)).toEqual({ feature: 'facility_booking', charge: false });
    expect(bookingFeatureFor(null)).toBe('doctor_booking');
    expect(featureForRequest('POST', '/patient/symptoms', {}, true)).toEqual({ feature: 'symptom_diary', charge: true });
    expect(featureForRequest('GET', '/patient/symptoms', {}, true)).toEqual({ feature: 'symptom_diary', charge: false });
    expect(featureForRequest('POST', '/patient/symptoms', {}, false)).toBeNull();
    expect(featureForRequest('GET', '/health-check-unknown', {}, true)).toBeNull();
  });
  it('charges draft prices only outside production unless allowed', () => {
    expect(draftPricesAllowed({ NODE_ENV: 'production' })).toBe(false);
    expect(draftPricesAllowed({ NODE_ENV: 'production', ALLOW_DRAFT_PRICES: 'true' })).toBe(true);
    expect(draftPricesAllowed({ NODE_ENV: 'development' })).toBe(true);
  });
});

describe('billing messages', () => {
  const keys = ['booking-fee-request', 'booking-fee-reminder', 'booking-released', 'booking-fee-choice', 'clinic-invoice', 'clinic-invoice-reminder', 'transfer-reminder', 'payment-received'];
  it('exist and never carry symptoms, diagnosis or specialty', () => {
    for (const key of keys) {
      const t = TEMPLATES[key];
      expect(t).toBeDefined();
      expect(JSON.stringify(t.text)).not.toMatch(/symptom|diagnos|specialty|condition/i);
      expect(t.publicFields.join(' ')).not.toMatch(/symptom|diagnos|specialty|condition|reason/i);
    }
  });
  it('tell the patient the booking fee is not for care', () => {
    expect(BOOKING_FEE_WORDING).toMatch(/not for care/);
    expect(BOOKING_FEE_WORDING).toMatch(/optional/);
  });
});
