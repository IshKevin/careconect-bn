jest.mock('../config/database', () => ({
  db: { select: jest.fn(), transaction: jest.fn() },
}));
jest.mock('../config/env', () => ({
  config: {
    demoPaymentsEnabled: true,
    pesapal: { currency: 'RWF' },
    rwanda: { timezone: 'Africa/Kigali' },
  },
}));
jest.mock('../config/logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));
jest.mock('../services/access.service', () => ({
  canActForPatient: jest.fn(),
}));
jest.mock('../services/email.service', () => ({
  emailService: { sendTemplate: jest.fn() },
}));
jest.mock('../services/events.service', () => ({ publishEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/pesapal.client', () => ({
  PesapalClient: jest.fn(),
}));

import { db } from '../config/database';
import { canActForPatient } from '../services/access.service';
import { emailService } from '../services/email.service';
import { PaymentService } from '../services/payment.service';

const mockDb = db as unknown as { select: jest.Mock; transaction: jest.Mock };
const mockCanActForPatient = canActForPatient as jest.Mock;
const mockSendTemplate = emailService.sendTemplate as jest.Mock;

describe('demo payments', () => {
  const invoice = {
    invoiceId: '4a0cbfd1-9c44-4e26-a09e-5ce2a890c39a',
    patientId: 'c3f6b49b-1a44-48a5-bfeb-ffab39ab3569',
    invoiceNumber: 'INV-DEMO-001',
    totalAmount: '25000.00',
    invoiceStatus: 'pending',
  };
  const patient = { email: 'patient@example.com' };
  const selectChain = {
    from: jest.fn(),
    leftJoin: jest.fn(),
    where: jest.fn(),
    for: jest.fn(),
    limit: jest.fn(),
  };
  const transactionSelectChain = {
    from: jest.fn(),
    where: jest.fn(),
    for: jest.fn(),
    limit: jest.fn(),
  };
  const insertChain = { values: jest.fn() };
  const updateChain = { set: jest.fn(), where: jest.fn() };
  const transaction = {
    select: jest.fn(() => transactionSelectChain),
    insert: jest.fn(() => insertChain),
    update: jest.fn(() => updateChain),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    for (const chain of [selectChain, transactionSelectChain]) {
      chain.from.mockReturnThis();
      chain.where.mockReturnThis();
      chain.for.mockReturnThis();
    }
    selectChain.leftJoin.mockReturnThis();
    selectChain.limit.mockResolvedValueOnce([invoice]).mockResolvedValueOnce([patient]);
    transactionSelectChain.limit.mockResolvedValue([invoice]);
    insertChain.values.mockReturnValue({ returning: jest.fn().mockResolvedValue([{ transactionId: 'tx-1' }]) });
    updateChain.set.mockReturnThis();
    updateChain.where.mockResolvedValue([]);
    transaction.select.mockReturnValue(transactionSelectChain);
    transaction.insert.mockReturnValue(insertChain);
    transaction.update.mockReturnValue(updateChain);
    mockCanActForPatient.mockResolvedValue(true);
    mockSendTemplate.mockResolvedValue(true);
    mockDb.select.mockReturnValue(selectChain);
    mockDb.transaction.mockImplementation((callback) => callback(transaction));
  });

  test('records a demo transaction and marks the invoice paid atomically', async () => {
    const result = await new PaymentService().completeDemoPayment(
      { invoiceId: invoice.invoiceId },
      { userId: invoice.patientId, userType: 'patient' },
    );

    expect(result).toMatchObject({
      status: 'completed',
      invoiceId: invoice.invoiceId,
      amount: invoice.totalAmount,
      currency: 'RWF',
      paymentMethod: 'demo',
    });
    expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: invoice.invoiceId,
      provider: 'demo',
      status: 'completed',
      amount: invoice.totalAmount,
      currency: 'RWF',
    }));
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ invoiceStatus: 'paid' }));
    expect(mockSendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      to: patient.email,
      template: 'payment-receipt',
    }));
  });

  test('does not record a demo payment when the requester cannot pay for the patient', async () => {
    mockCanActForPatient.mockResolvedValue(false);

    await expect(new PaymentService().completeDemoPayment(
      { invoiceId: invoice.invoiceId },
      { userId: 'a7b3b0d7-e771-4e52-8d0d-b5de63a04123', userType: 'patient' },
    )).rejects.toThrow('You can only pay invoices for yourself or a patient you are guardian for');

    expect(mockDb.transaction).not.toHaveBeenCalled();
  });
});
