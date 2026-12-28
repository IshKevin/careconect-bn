// MTN MoMo and Airtel Money: number checks, the provider HTTP calls (mocked fetch), and the payment
// flow with fake providers and a fake database. No real provider or database is contacted.

const mockSelects: unknown[][] = [];
const mockWrites: { kind: 'insert' | 'update'; values: Record<string, unknown> }[] = [];
const mockExecuted: string[] = [];

const mockChain = (result: () => Promise<unknown>) => {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'for', 'limit', 'innerJoin', 'leftJoin', 'orderBy', 'returning']) c[m] = () => c;
  c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => result().then(resolve, reject);
  return c;
};

const mockDb = {
  select: jest.fn(() => mockChain(async () => mockSelects.shift() ?? [])),
  insert: () => ({
    values: (values: Record<string, unknown>) => {
      mockWrites.push({ kind: 'insert', values });
      return mockChain(async () => [{ transactionId: 'tx-id' }]);
    },
  }),
  update: () => ({
    set: (values: Record<string, unknown>) => {
      mockWrites.push({ kind: 'update', values });
      return mockChain(async () => []);
    },
  }),
  transaction: jest.fn(async (cb: (trx: unknown) => unknown) => cb(mockDb)),
  execute: async (query: { queryChunks?: unknown[] }) => {
    mockExecuted.push(JSON.stringify(query?.queryChunks ?? query));
    return [];
  },
};

jest.mock('../config/database', () => ({ db: mockDb }));
jest.mock('../config/env', () => ({
  config: {
    demoPaymentsEnabled: false,
    pesapal: { currency: 'RWF' },
    rwanda: { timezone: 'Africa/Kigali' },
    mobileMoneyExpiryMinutes: 15,
    mtnMomo: {
      baseUrl: 'https://sandbox.momodeveloper.mtn.com',
      targetEnvironment: 'sandbox',
      subscriptionKey: 'sub-key',
      apiUser: 'api-user',
      apiKey: 'api-key',
      callbackUrl: 'https://api.example.test/api/v1/payments/webhook/mtn-momo',
      currency: 'RWF',
    },
    airtelMoney: { baseUrl: 'https://openapiuat.airtel.africa', clientId: 'cid', clientSecret: 'secret', country: 'RW', currency: 'RWF' },
  },
}));
jest.mock('../config/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../services/access.service', () => ({ canActForPatient: jest.fn(), assertEmailVerified: jest.fn() }));
jest.mock('../services/email.service', () => ({ emailService: { sendTemplate: jest.fn() } }));
jest.mock('../services/events.service', () => ({ publishEvent: jest.fn() }));
jest.mock('../services/pesapal.client', () => ({ PesapalClient: jest.fn() }));
jest.mock('../services/jobs.service', () => ({ defineJob: jest.fn(), enqueue: jest.fn() }));

import { canActForPatient } from '../services/access.service';
import { emailService } from '../services/email.service';
import { publishEvent } from '../services/events.service';
import { enqueue } from '../services/jobs.service';
import { PaymentService, pesapalBillingAddress } from '../services/payment.service';
import { AirtelMoneyClient } from '../services/mobile-money/airtel-money.client';
import { MtnMomoClient } from '../services/mobile-money/mtn-momo.client';
import { checkPayerPhone, maskPhone, normalizeRwandaMobile, operatorOf } from '../services/mobile-money/phone';
import type { MobileMoneyProvider, VerifiedStatus } from '../services/mobile-money/types';
import { ProviderError } from '../services/mobile-money/types';

const PATIENT = 'c3f6b49b-1a44-48a5-bfeb-ffab39ab3569';
const INVOICE = '4a0cbfd1-9c44-4e26-a09e-5ce2a890c39a';
const REF = '8f6a1c2e-3b4d-4e5f-9a0b-1c2d3e4f5a6b';
const invoice = { invoiceId: INVOICE, patientId: PATIENT, invoiceNumber: 'INV-000123', totalAmount: '20000.00', patientShare: null, invoiceStatus: 'pending' };
const pendingTx = {
  id: 'tx-id', txRef: REF, invoiceId: INVOICE, patientId: PATIENT, provider: 'mtn_momo', status: 'pending', amount: '20000.00', currency: 'RWF',
  confirmationCode: null, paymentMethod: 'MTN MoMo', providerReference: null, failureReason: null, statusChecks: 0, lastCheckedAt: null,
  createdAt: new Date(), completedAt: null, orderTrackingId: null,
};

const fakeProvider = (operator: 'mtn_momo' | 'airtel_money', status?: Partial<VerifiedStatus>): MobileMoneyProvider & { requestToPay: jest.Mock; getStatus: jest.Mock } => ({
  operator,
  isConfigured: () => true,
  requestToPay: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn().mockResolvedValue({ status: 'pending', amount: null, currency: null, providerReference: null, failureReason: null, raw: {}, ...status }),
});

beforeEach(() => {
  mockSelects.length = 0;
  mockWrites.length = 0;
  mockExecuted.length = 0;
  jest.clearAllMocks();
  mockDb.select.mockImplementation(() => mockChain(async () => mockSelects.shift() ?? []));
  mockDb.transaction.mockImplementation(async (cb: (trx: unknown) => unknown) => cb(mockDb));
  (canActForPatient as jest.Mock).mockResolvedValue(true);
  (enqueue as jest.Mock).mockResolvedValue(undefined);
  (publishEvent as jest.Mock).mockResolvedValue(undefined);
  (emailService.sendTemplate as jest.Mock).mockResolvedValue(true);
});

describe('Rwandan mobile numbers', () => {
  it('normalizes the usual ways of writing a number', () => {
    expect(normalizeRwandaMobile('0788 123 456')).toBe('+250788123456');
    expect(normalizeRwandaMobile('788123456')).toBe('+250788123456');
    expect(normalizeRwandaMobile('+250 (73) 123-4567')).toBe('+250731234567');
    expect(normalizeRwandaMobile('250791234567')).toBe('+250791234567');
    expect(normalizeRwandaMobile('0252123456')).toBeNull(); // a landline
    expect(normalizeRwandaMobile('+254712345678')).toBeNull(); // Kenya
  });

  it('tells the operator by prefix: MTN 078/079, Airtel 072/073', () => {
    expect(operatorOf('+250788123456')).toBe('mtn_momo');
    expect(operatorOf('+250798123456')).toBe('mtn_momo');
    expect(operatorOf('+250728123456')).toBe('airtel_money');
    expect(operatorOf('+250738123456')).toBe('airtel_money');
    expect(operatorOf('+250758123456')).toBeNull();
  });

  it('explains a number that belongs to the other operator', () => {
    expect(checkPayerPhone('0788123456', 'mtn_momo')).toEqual({ ok: true, e164: '+250788123456' });
    const wrong = checkPayerPhone('0731234567', 'mtn_momo');
    expect(wrong.ok).toBe(false);
    expect(!wrong.ok && wrong.message).toMatch(/Airtel Money number/);
    const unknown = checkPayerPhone('0751234567', 'airtel_money');
    expect(!unknown.ok && unknown.message).toMatch(/072 or 073/);
    expect(checkPayerPhone('12345', 'mtn_momo').ok).toBe(false);
  });

  it('masks a number for admin views', () => {
    expect(maskPhone('+250788123456')).toBe('+25078•••••56');
    expect(maskPhone(null)).toBeNull();
  });
});

describe('MTN MoMo client (mocked HTTP)', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
    fetchMock.mockReset();
  });
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

  it('gets a token, then sends a request to pay with our reference and the payer number', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { access_token: 'tok', expires_in: 3600 })).mockResolvedValueOnce(reply(202, undefined));
    await new MtnMomoClient().requestToPay({ reference: REF, amount: 5000, phone: '+250788123456', description: 'IsanoMed invoice INV-1' });
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe('https://sandbox.momodeveloper.mtn.com/collection/token/');
    expect(tokenInit.headers.Authorization).toBe(`Basic ${Buffer.from('api-user:api-key').toString('base64')}`);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://sandbox.momodeveloper.mtn.com/collection/v1_0/requesttopay');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'X-Reference-Id': REF,
      'X-Target-Environment': 'sandbox',
      'Ocp-Apim-Subscription-Key': 'sub-key',
      'X-Callback-Url': 'https://api.example.test/api/v1/payments/webhook/mtn-momo',
    });
    expect(JSON.parse(init.body)).toEqual({
      amount: '5000', currency: 'RWF', externalId: REF,
      payer: { partyIdType: 'MSISDN', partyId: '250788123456' },
      payerMessage: 'IsanoMed invoice INV-1', payeeNote: 'IsanoMed invoice INV-1',
    });
  });

  it('reads SUCCESSFUL, FAILED with a reason, and PENDING', async () => {
    const client = new MtnMomoClient();
    fetchMock
      .mockResolvedValueOnce(reply(200, { access_token: 'tok', expires_in: 3600 }))
      .mockResolvedValueOnce(reply(200, { status: 'SUCCESSFUL', amount: '5000', currency: 'RWF', financialTransactionId: '123456', externalId: REF }))
      .mockResolvedValueOnce(reply(200, { status: 'FAILED', reason: 'APPROVAL_REJECTED', amount: '5000', currency: 'RWF' }))
      .mockResolvedValueOnce(reply(200, { status: 'FAILED', reason: { code: 'NOT_ENOUGH_FUNDS' } }))
      .mockResolvedValueOnce(reply(200, { status: 'PENDING' }));
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'completed', amount: 5000, currency: 'RWF', providerReference: '123456' });
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'failed', failureReason: 'declined' });
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'failed', failureReason: 'insufficient_funds' });
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'pending', failureReason: null });
  });

  it('reports a reference MTN does not know as not found', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { access_token: 'tok' })).mockResolvedValueOnce(reply(404, { code: 'RESOURCE_NOT_FOUND' }));
    await expect(new MtnMomoClient().getStatus(REF)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('Airtel Money client (mocked HTTP)', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    global.fetch = fetchMock as unknown as typeof fetch;
    fetchMock.mockReset();
  });
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });

  it('sends the collection with the number without country code', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { access_token: 'atok', expires_in: '180' }))
      .mockResolvedValueOnce(reply(200, { data: { transaction: { id: REF, status: 'Success.' } }, status: { success: true, code: '200' } }));
    await new AirtelMoneyClient().requestToPay({ reference: REF, amount: 5000, phone: '+250731234567', description: 'IsanoMed invoice INV-1' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://openapiuat.airtel.africa/merchant/v1/payments/');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer atok', 'X-Country': 'RW', 'X-Currency': 'RWF' });
    expect(JSON.parse(init.body)).toEqual({
      reference: 'IsanoMed invoice INV-1',
      subscriber: { country: 'RW', currency: 'RWF', msisdn: '731234567' },
      transaction: { amount: 5000, country: 'RW', currency: 'RWF', id: REF },
    });
  });

  it('treats a refusal in the body as an error', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { access_token: 'atok' }))
      .mockResolvedValueOnce(reply(200, { status: { success: false, response_code: 'DP00800001010', message: 'Not allowed' } }));
    await expect(new AirtelMoneyClient().requestToPay({ reference: REF, amount: 5000, phone: '+250731234567', description: 'x' })).rejects.toBeInstanceOf(ProviderError);
  });

  it('maps TS, TF and TIP', async () => {
    const client = new AirtelMoneyClient();
    fetchMock
      .mockResolvedValueOnce(reply(200, { access_token: 'atok' }))
      .mockResolvedValueOnce(reply(200, { data: { transaction: { id: REF, status: 'TS', airtel_money_id: 'AM123' } }, status: { success: true } }))
      .mockResolvedValueOnce(reply(200, { data: { transaction: { id: REF, status: 'TF' } }, status: { response_code: 'DP00800001007' } }))
      .mockResolvedValueOnce(reply(200, { data: { transaction: { id: REF, status: 'TIP' } }, status: {} }))
      .mockResolvedValueOnce(reply(200, { data: { transaction: { id: 'someone-else', status: 'TS' } }, status: {} }));
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'completed', providerReference: 'AM123', amount: null });
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'failed', failureReason: 'insufficient_funds' });
    await expect(client.getStatus(REF)).resolves.toMatchObject({ status: 'pending' });
    await expect(client.getStatus(REF)).rejects.toMatchObject({ code: 'mismatch' });
  });
});

describe('paying by mobile money', () => {
  it('lists an unconfigured provider as unavailable and refuses it, never faking success', async () => {
    const off: MobileMoneyProvider = { ...fakeProvider('airtel_money'), isConfigured: () => false };
    const service = new PaymentService({ mtn_momo: fakeProvider('mtn_momo'), airtel_money: off });
    expect(service.paymentOptions().mobileMoney).toEqual([{ operator: 'mtn_momo', available: true }, { operator: 'airtel_money', available: false }]);
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'airtel_money', phoneNumber: '0731234567' }, { userId: PATIENT, userType: 'patient' }))
      .rejects.toThrow('Airtel Money payments are not available yet');
    expect(mockWrites).toHaveLength(0);
  });

  it('refuses a number of the other operator before touching the invoice', async () => {
    const service = new PaymentService({ mtn_momo: fakeProvider('mtn_momo'), airtel_money: fakeProvider('airtel_money') });
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '0731234567' }, { userId: PATIENT, userType: 'patient' }))
      .rejects.toThrow(/Airtel Money number/);
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it('refuses someone who may not pay for this patient', async () => {
    (canActForPatient as jest.Mock).mockResolvedValue(false);
    const mtn = fakeProvider('mtn_momo');
    mockSelects.push([invoice]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '0788123456' }, { userId: 'a7b3b0d7-e771-4e52-8d0d-b5de63a04123', userType: 'patient' }))
      .rejects.toThrow('You can only pay invoices for yourself or a patient you are guardian for');
    expect(mtn.requestToPay).not.toHaveBeenCalled();
    expect(mockWrites).toHaveLength(0);
  });

  it('records one attempt with the amount due, asks MTN, and queues status checks', async () => {
    const mtn = fakeProvider('mtn_momo');
    mockSelects.push([invoice], [{ ...invoice, patientShare: '2000.00' }], []);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    const started = await service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '078 812 3456' }, { userId: PATIENT, userType: 'patient' });
    expect(started).toMatchObject({ provider: 'mtn_momo', status: 'pending', payerPhone: '+25078•••••56', amount: { amount: '2000.00', currency: 'RWF' } });
    expect(mockWrites).toEqual([{ kind: 'insert', values: expect.objectContaining({ txRef: started.referenceId, provider: 'mtn_momo', payerPhone: '+250788123456', amount: '2000.00', status: 'pending' }) }]);
    expect(mtn.requestToPay).toHaveBeenCalledWith(expect.objectContaining({ reference: started.referenceId, amount: 2000, phone: '+250788123456' }));
    expect(enqueue).toHaveBeenCalledWith('mobile-money-status', { txRef: started.referenceId, attempt: 0 }, expect.objectContaining({ jobId: `mobile-money-status-${started.referenceId}-0` }));
  });

  it('refuses a second request while one is waiting on a phone', async () => {
    const mtn = fakeProvider('mtn_momo');
    mockSelects.push([invoice], [invoice], [{ txRef: 'earlier' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '0788123456' }, { userId: PATIENT, userType: 'patient' }))
      .rejects.toThrow(/already waiting/);
    expect(mtn.requestToPay).not.toHaveBeenCalled();
  });

  it('refuses amounts that are not whole francs', async () => {
    mockSelects.push([invoice], [{ ...invoice, totalAmount: '2000.50' }]);
    const service = new PaymentService({ mtn_momo: fakeProvider('mtn_momo'), airtel_money: fakeProvider('airtel_money') });
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '0788123456' }, { userId: PATIENT, userType: 'patient' }))
      .rejects.toThrow(/whole francs/);
  });

  it('marks the attempt failed when the operator refuses the request (4xx)', async () => {
    const mtn = fakeProvider('mtn_momo');
    mtn.requestToPay.mockRejectedValue(new ProviderError('bad payer', 400));
    mockSelects.push([invoice], [invoice], []);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.initiateMobileMoney({ invoiceId: INVOICE, operator: 'mtn_momo', phoneNumber: '0788123456' }, { userId: PATIENT, userType: 'patient' }))
      .rejects.toThrow(/could not send the request to MTN MoMo/);
    expect(mockWrites[1]).toEqual({ kind: 'update', values: expect.objectContaining({ status: 'failed', failureReason: 'provider_error' }) });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('mobile money callbacks', () => {
  it('ignores what the callback says and acts on the status MTN gives', async () => {
    // The body claims success; MTN's own status API says it is still pending.
    const mtn = fakeProvider('mtn_momo', { status: 'pending' });
    mockSelects.push([pendingTx], [pendingTx], [{ status: 'pending' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    const outcome = await service.handleMobileMoneyCallback('mtn_momo', { externalId: REF, status: 'SUCCESSFUL', amount: '20000' }, '10.0.0.1');
    expect(mtn.getStatus).toHaveBeenCalledWith(REF);
    expect(outcome).toBe('unchanged');
    expect(mockWrites.some((w) => w.values.status === 'completed' || w.values.invoiceStatus === 'paid')).toBe(false);
    expect(publishEvent).not.toHaveBeenCalled();
    expect(mockExecuted.join(' ')).toContain('payment_callbacks');
  });

  it('completes the payment and the invoice once, when MTN confirms the amount', async () => {
    const mtn = fakeProvider('mtn_momo', { status: 'completed', amount: 20000, currency: 'RWF', providerReference: 'FT-1' });
    mockSelects.push([pendingTx], [pendingTx], [invoice], [{ email: 'p@example.com' }], [{ status: 'completed' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    const outcome = await service.handleMobileMoneyCallback('mtn_momo', { externalId: REF }, '10.0.0.1');
    expect(outcome).toBe('applied');
    expect(mockWrites).toEqual([
      { kind: 'update', values: expect.objectContaining({ status: 'completed', providerReference: 'FT-1', failureReason: null }) },
      { kind: 'update', values: expect.objectContaining({ invoiceStatus: 'paid' }) },
    ]);
    expect(publishEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'payment.succeeded', data: expect.objectContaining({ provider: 'mtn_momo' }) }), expect.anything());
    expect(emailService.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `receipt-${REF}` }));
  });

  it('changes nothing on a duplicate callback for a completed payment', async () => {
    const mtn = fakeProvider('mtn_momo', { status: 'completed', amount: 20000, currency: 'RWF' });
    const done = { ...pendingTx, status: 'completed' };
    mockSelects.push([done], [done], [{ status: 'completed' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.handleMobileMoneyCallback('mtn_momo', { externalId: REF }, '10.0.0.1')).resolves.toBe('unchanged');
    expect(mockWrites).toHaveLength(0);
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('marks the payment invalid when the amount MTN reports differs', async () => {
    const mtn = fakeProvider('mtn_momo', { status: 'completed', amount: 200, currency: 'RWF' });
    mockSelects.push([pendingTx], [pendingTx], [{ status: 'invalid' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await service.handleMobileMoneyCallback('mtn_momo', { externalId: REF }, '10.0.0.1');
    expect(mockWrites).toEqual([{ kind: 'update', values: expect.objectContaining({ status: 'invalid', failureReason: 'amount_mismatch' }) }]);
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('records a callback for an unknown reference or the wrong provider and changes nothing', async () => {
    const airtel = fakeProvider('airtel_money');
    mockSelects.push([pendingTx]); // an MTN payment named in an Airtel callback
    const service = new PaymentService({ mtn_momo: fakeProvider('mtn_momo'), airtel_money: airtel });
    await expect(service.handleMobileMoneyCallback('airtel_money', { transaction: { id: REF, status_code: 'TS' } }, '10.0.0.2')).resolves.toBe('unknown_reference');
    expect(airtel.getStatus).not.toHaveBeenCalled();
    expect(mockWrites).toHaveLength(0);
    expect(mockExecuted.join(' ')).toContain('payment_callbacks');
  });

  it('gives up a request MTN never received, after a grace period', async () => {
    const mtn = fakeProvider('mtn_momo');
    mtn.getStatus.mockRejectedValue(new ProviderError('not found', 404, 'not_found'));
    const old = { ...pendingTx, createdAt: new Date(Date.now() - 10 * 60_000) };
    mockSelects.push([old], [old], [{ status: 'failed' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.handleMobileMoneyCallback('mtn_momo', { externalId: REF })).resolves.toBe('applied');
    expect(mockWrites[0]).toEqual({ kind: 'update', values: expect.objectContaining({ status: 'failed', failureReason: 'provider_error' }) });
  });
});

describe('payment status for the app', () => {
  it('re-checks a pending mobile money payment and lets only the payer see it', async () => {
    const mtn = fakeProvider('mtn_momo', { status: 'failed', failureReason: 'expired' });
    mockSelects.push([pendingTx], [pendingTx], [{ ...pendingTx, status: 'failed', failureReason: 'expired' }]);
    const service = new PaymentService({ mtn_momo: mtn, airtel_money: fakeProvider('airtel_money') });
    await expect(service.getPaymentStatus(REF, { userId: PATIENT, userType: 'patient' })).resolves.toMatchObject({ status: 'failed', failureReason: 'expired', provider: 'mtn_momo' });

    (canActForPatient as jest.Mock).mockResolvedValue(false);
    mockSelects.push([pendingTx]);
    await expect(service.getPaymentStatus(REF, { userId: 'a7b3b0d7-e771-4e52-8d0d-b5de63a04123', userType: 'patient' })).rejects.toThrow(/only view payments/);
  });
});

describe('Pesapal billing address for patients with no email', () => {
  it('leaves the email out for a phone-only patient', () => {
    const address = pesapalBillingAddress({ email: null, phoneNumber: '+250788123456', firstName: 'Aline', lastName: null });
    expect(address).toEqual({ phone_number: '+250788123456', first_name: 'Aline', last_name: 'IsanoMed' });
    expect(address).not.toHaveProperty('email_address');
  });

  it('sends both when the patient has both', () => {
    expect(pesapalBillingAddress({ email: 'a@example.com', phoneNumber: '+250788123456' })).toMatchObject({
      email_address: 'a@example.com',
      phone_number: '+250788123456',
    });
  });

  it('refuses before any payment is recorded when there is neither', () => {
    expect(() => pesapalBillingAddress({ email: null, phoneNumber: null })).toThrow(/email address or a phone number/);
  });
});
