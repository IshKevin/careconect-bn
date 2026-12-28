import { Router, type NextFunction, type Request, type Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { requireAdmin, requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity, auditRead } from '../middleware/auditMiddleware';
import { authRateLimit, paymentRateLimit } from '../middleware/rateLimit';
import { singleUpload } from '../middleware/upload';
import { PAYER_TYPES } from '../db/schemas/booking-billing';
import { NotFoundError, PaymentError, ValidationError } from '../utils/errors';
import {
  adminCatalogue,
  approvePrice,
  catalogueFor,
  featureHistory,
  purchaseUse,
  setPrice,
  updateFeature,
} from '../services/feature-catalogue.service';
import { FEATURE_KEYS } from '../services/feature-flag.service';
import {
  appointmentBilling,
  assertNoCardData,
  billingSummary,
  bookingQuote,
  chooseAfterDoctorCancelled,
  findByPayToken,
  getPaymentAccounts,
  getPaymentPanel,
  getTransfer,
  listBillingMessages,
  listClinicInvoices,
  listFlags,
  markBankTransferPaid,
  payLinkActor,
  payLinkView,
  recordPaymentWay,
  resolveFlag,
  runBillingSweep,
  setPaymentAccounts,
  transferSchema,
  updateTransfer,
} from '../services/booking-billing.service';
import { paymentService, pesapalBillingAddress } from '../services/payment.service';
import { PesapalClient } from '../services/pesapal.client';
import { storeFile } from '../services/file.service';
import { webLink } from '../services/site-url';
import { db } from '../config/database';
import { sql } from 'drizzle-orm';

// Physician demo changes, part "billing". Mounted in routes/index.ts:
//   /api/v1/features                       the feature catalogue the apps read; buying a paid use
//   /api/v1/billing/...                    booking quote, a visit's billing, transfer, payment panel, clinic invoices
//   /api/v1/pay/:token                     the pay page opened from a message (no account needed)
//   /api/v1/admin/feature-catalogue/...    switch features, set prices, approve DRAFT prices, history
//   /api/v1/admin/billing/...              messages (PAY-3), flags (paid twice), summary, run the sweep now
// Nothing here accepts card numbers, expiry dates, security codes, PINs or bank logins (PAY-6..8).

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  return result.data;
};
const id = (req: Request, name: string) => parse(uuid, req.params[name]);
const actor = (req: Request) => ({ userId: req.user!.userId, userType: req.user!.userType });
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.status(status).json({ success: true, data, requestId: req.requestId }), next);
const noCardData = (req: Request, _res: Response, next: NextFunction) => {
  try {
    assertNoCardData(req.body);
    next();
  } catch (error) {
    next(error);
  }
};

/** Signs in when a token is sent, carries on without one (the catalogue is public for signed-out visitors). */
const optionalAuth = (req: Request, res: Response, next: NextFunction) => (req.header('Authorization') ? requireAuth(req, res, next) : next());

// ------------------------------------------------------------------ feature catalogue (apps)

export const featuresRouter = Router();
featuresRouter.get('/', optionalAuth, wrap((req) => catalogueFor(req.user ? actor(req) : {})));
featuresRouter.post('/:key/purchase', requireAuth, requireRole(['patient']), noCardData, auditActivity, wrap((req) =>
  purchaseUse(actor(req), parse(z.enum(FEATURE_KEYS), req.params.key)), 201));

// ------------------------------------------------------------------ booking, transfer, payment panel

export const billingRouter = Router();
const patientOnly = [requireAuth, requireRole(['patient'])];

const quoteQuery = z.object({
  doctorId: uuid,
  serviceId: uuid.optional(),
  payerType: z.enum(PAYER_TYPES),
  insurerId: uuid.optional(),
  memberNumber: z.string().trim().max(60).optional(),
});
billingRouter.get('/booking-quote', ...patientOnly, wrap((req) => bookingQuote(actor(req), parse(quoteQuery, req.query) as Parameters<typeof bookingQuote>[1])));

billingRouter.get('/credits', ...patientOnly, wrap(async (req) => {
  const found = (await db.execute(sql`
    SELECT credit_id, amount, reason, created_at, used_on FROM booking_credits WHERE patient_id = ${req.user!.userId} ORDER BY created_at DESC LIMIT 100`)) as unknown as Record<string, unknown>[];
  return found.map((c) => ({ creditId: c.credit_id, amountRwf: Number(c.amount), reason: c.reason, createdAt: c.created_at, usedOn: c.used_on ?? null }));
}));

billingRouter.get('/appointments/:appointmentId', requireAuth, auditRead, wrap((req) => appointmentBilling(actor(req), id(req, 'appointmentId'))));
billingRouter.post('/appointments/:appointmentId/booking-fee/choice', ...patientOnly, noCardData, auditActivity, wrap((req) =>
  chooseAfterDoctorCancelled(actor(req), id(req, 'appointmentId'), parse(z.object({ choice: z.enum(['refund', 'new_date']) }).strict(), req.body).choice)));

billingRouter.get('/appointments/:appointmentId/transfer', requireAuth, wrap((req) => getTransfer(actor(req), id(req, 'appointmentId'))));
billingRouter.put('/appointments/:appointmentId/transfer', requireAuth, noCardData, auditActivity, wrap((req) =>
  updateTransfer(actor(req), id(req, 'appointmentId'), parse(transferSchema, req.body))));
// BOOK-5: the patient uploads the transfer note (PDF, JPEG or PNG, field "file"); the transfer is then received.
billingRouter.post('/appointments/:appointmentId/transfer/note', requireAuth, singleUpload, auditActivity, wrap(async (req) => {
  const appointmentId = id(req, 'appointmentId');
  const issuingFacility = typeof req.body?.issuingFacility === 'string' && req.body.issuingFacility.trim() ? req.body.issuingFacility.trim().slice(0, 200) : undefined;
  const current = await getTransfer(actor(req), appointmentId); // checks access first
  const [owner] = (await db.execute(sql`SELECT patient_id FROM appointments WHERE appointment_id = ${appointmentId}`)) as unknown as { patient_id: string }[];
  const stored = await storeFile({ purpose: 'patient_document', ownerUserId: req.user!.userId, subjectUserId: owner.patient_id, file: req.file });
  return updateTransfer(actor(req), appointmentId, { status: 'received', issuingFacility: issuingFacility ?? current.issuingFacility ?? undefined }, stored.fileId);
}, 201));

// PAY-1..9: the treating doctor's payment panel, separate from the clinical record.
billingRouter.get('/appointments/:appointmentId/payment', requireAuth, requireRole(['doctor']), auditRead, wrap((req) => getPaymentPanel(actor(req), id(req, 'appointmentId'))));
billingRouter.put('/appointments/:appointmentId/payment', requireAuth, requireRole(['doctor']), noCardData, auditActivity, wrap((req) =>
  recordPaymentWay(actor(req), id(req, 'appointmentId'), req.body)));

// Clinic billing staff: their clinic's invoices; bank transfers marked paid; the clinic's accounts.
billingRouter.get('/facilities/:facilityId/invoices', requireAuth, auditRead, wrap((req) =>
  listClinicInvoices(actor(req), id(req, 'facilityId'), parse(z.object({ status: z.string().optional(), limit: z.coerce.number().int().optional() }), req.query))));
billingRouter.post('/facilities/:facilityId/invoices/:invoiceId/mark-paid', requireAuth, noCardData, auditActivity, wrap((req) =>
  markBankTransferPaid(actor(req), id(req, 'facilityId'), id(req, 'invoiceId'), req.body)));
billingRouter.get('/facilities/:facilityId/payment-accounts', requireAuth, wrap((req) => getPaymentAccounts(actor(req), id(req, 'facilityId'))));
billingRouter.put('/facilities/:facilityId/payment-accounts', requireAuth, noCardData, auditActivity, wrap((req) => setPaymentAccounts(actor(req), id(req, 'facilityId'), req.body)));

// ------------------------------------------------------------------ the pay page (public)

export const payLinkRouter = Router();
const pesapal = new PesapalClient();
const token = (req: Request) => parse(z.string().regex(/^[A-Za-z0-9_-]{16,64}$/, 'Invalid link'), req.params.token);

payLinkRouter.get('/:token', authRateLimit, wrap((req) => payLinkView(token(req), paymentService.paymentOptions())));

/** Card or mobile money on Pesapal's own page. IsanoMed never sees the card. */
payLinkRouter.post('/:token/checkout', paymentRateLimit, noCardData, wrap(async (req) => {
  const t = token(req);
  const inv = await findByPayToken(t);
  if (inv.invoice_status !== 'pending') throw new ValidationError(`This invoice is ${inv.invoice_status}`);
  if (inv.payment_way === 'bank_transfer') throw new ValidationError('This invoice is paid by bank transfer to the clinic’s account shown on it');
  if (!config.pesapal.ipnId || !config.pesapal.callbackUrl) {
    logger.error('Pay link refused: Pesapal is not fully configured (PESAPAL_IPN_ID and PESAPAL_CALLBACK_URL are required)');
    throw new PaymentError('Online payment is not available yet. Please try again later, or contact support@isanomed.org.');
  }
  const amount = Number(inv.total_amount);
  const txRef = uuidv4();
  await db.execute(sql`
    INSERT INTO payment_transactions (tx_ref, invoice_id, patient_id, provider, amount, currency, status, payer_phone)
    VALUES (${txRef}, ${inv.invoice_id}, ${inv.patient_id}, 'pesapal', ${inv.total_amount}, ${config.pesapal.currency}, 'pending', ${inv.payer_phone})`);
  try {
    const order = await pesapal.submitOrder({
      merchantReference: txRef,
      amount,
      currency: config.pesapal.currency,
      description: `IsanoMed invoice ${inv.invoice_number}`,
      callbackUrl: webLink(`/pay/${t}/return`),
      notificationId: config.pesapal.ipnId,
      billingAddress: pesapalBillingAddress({ phoneNumber: inv.payer_phone, firstName: inv.payer_name?.split(' ')[0] ?? null, lastName: inv.payer_name?.split(' ').slice(1).join(' ') || null }),
    });
    await db.execute(sql`UPDATE payment_transactions SET order_tracking_id = ${order.order_tracking_id}, updated_at = now() WHERE tx_ref = ${txRef}`);
    return { referenceId: txRef, redirectUrl: order.redirect_url, status: 'pending' };
  } catch (error) {
    await db.execute(sql`UPDATE payment_transactions SET status = 'failed', updated_at = now() WHERE tx_ref = ${txRef}`);
    logger.error(`Pesapal checkout failed for pay link ${txRef}: ${error instanceof Error ? error.message : String(error)}`);
    throw new PaymentError('We could not start the payment right now. Please try again in a few minutes.');
  }
}, 201));

/** A request the payer approves on their own phone with their PIN (PAY-7). */
payLinkRouter.post('/:token/mobile-money', paymentRateLimit, noCardData, wrap(async (req) => {
  const inv = await findByPayToken(token(req));
  if (inv.payment_way === 'bank_transfer') throw new ValidationError('This invoice is paid by bank transfer');
  const body = parse(z.object({ operator: z.enum(['mtn_momo', 'airtel_money']), phoneNumber: z.string().trim().min(9).max(20) }).strict(), req.body);
  return paymentService.initiateMobileMoney({ invoiceId: inv.invoice_id, ...body }, payLinkActor(inv));
}, 201));

/** Demo payments (local and test environments only: DEMO_PAYMENTS_ENABLED=true). */
payLinkRouter.post('/:token/demo', paymentRateLimit, wrap(async (req) => {
  const inv = await findByPayToken(token(req));
  if (inv.payment_way === 'bank_transfer') throw new ValidationError('This invoice is paid by bank transfer');
  return paymentService.completeDemoPayment({ invoiceId: inv.invoice_id }, payLinkActor(inv));
}, 201));

payLinkRouter.get('/:token/status/:referenceId', authRateLimit, wrap(async (req) => {
  const inv = await findByPayToken(token(req)).catch(() => null);
  const ref = parse(z.string().min(8).max(80), req.params.referenceId);
  const [tx] = (await db.execute(sql`SELECT invoice_id, patient_id FROM payment_transactions WHERE tx_ref = ${ref}`)) as unknown as { invoice_id: string; patient_id: string }[];
  // The link stops working once the invoice is paid; the reference still shows its own status.
  if (!tx || (inv && tx.invoice_id !== inv.invoice_id)) throw new NotFoundError('Payment');
  return paymentService.getPaymentStatus(ref, { userId: tx.patient_id, userType: 'patient' });
}));

// ------------------------------------------------------------------ admin

export const billingAdminRouter = Router();
const admin = [requireAuth, requireAdmin];
const confirmFields = { reason: z.string().trim().min(3, 'Give a reason').max(500), password: z.string().min(1).optional(), expectedVersion: z.number().int().optional() };

billingAdminRouter.get('/feature-catalogue', ...admin, auditRead, wrap(() => adminCatalogue()));
billingAdminRouter.get('/feature-catalogue/:key/history', ...admin, auditRead, wrap((req) => featureHistory(parse(z.enum(FEATURE_KEYS), req.params.key))));
billingAdminRouter.put('/feature-catalogue/:key', ...admin, auditActivity, wrap(async (req, res) => {
  const key = parse(z.enum(FEATURE_KEYS), req.params.key);
  const body = parse(z.object({
    enabled: z.boolean().optional(),
    audience: z.array(z.string()).nullable().optional(),
    availableFrom: z.string().datetime({ offset: true }).nullable().optional(),
    availableUntil: z.string().datetime({ offset: true }).nullable().optional(),
    ...confirmFields,
  }).strict(), req.body);
  const result = await updateFeature(actor(req), key, body as Parameters<typeof updateFeature>[2]);
  res.locals.auditChanges = { key, ...result.changes, reason: body.reason };
  return { ...result.flag, change: result.change };
}));
billingAdminRouter.post('/feature-catalogue/:key/prices', ...admin, auditActivity, wrap(async (req, res) => {
  const key = parse(z.enum(FEATURE_KEYS), req.params.key);
  const body = parse(z.object({
    chargeMode: z.enum(['free', 'paid']),
    amountRwf: z.number().int().min(0).max(10_000_000).optional(),
    firstUseFree: z.boolean().optional(),
    exemptInsurerIds: z.array(uuid).max(50).optional(),
    paymentDeadlineHours: z.number().int().min(1).max(72).nullable().optional(),
    effectiveFrom: z.string().datetime({ offset: true }).optional(),
    effectiveUntil: z.string().datetime({ offset: true }).nullable().optional(),
    approved: z.boolean().optional(),
    ...confirmFields,
  }).strict(), req.body);
  const result = await setPrice(actor(req), key, body as Parameters<typeof setPrice>[2]);
  res.locals.auditChanges = { key, price: result.price, reason: body.reason };
  return result;
}, 201));
billingAdminRouter.post('/feature-catalogue/prices/:priceId/approve', ...admin, auditActivity, wrap(async (req, res) => {
  const body = parse(z.object({ reason: confirmFields.reason, password: confirmFields.password }).strict(), req.body);
  const approved = await approvePrice(actor(req), id(req, 'priceId'), body as Parameters<typeof approvePrice>[2]);
  res.locals.auditChanges = { approved, reason: body.reason };
  return approved;
}));

billingAdminRouter.get('/billing/summary', ...admin, wrap(() => billingSummary()));
billingAdminRouter.get('/billing/messages', ...admin, auditRead, wrap((req) =>
  listBillingMessages(parse(z.object({ status: z.string().max(20).optional(), kind: z.string().max(30).optional(), limit: z.coerce.number().int().optional() }), req.query))));
billingAdminRouter.get('/billing/flags', ...admin, auditRead, wrap((req) => listFlags(req.query.all !== '1')));
billingAdminRouter.post('/billing/flags/:flagId/resolve', ...admin, auditActivity, wrap((req) =>
  resolveFlag(actor(req), id(req, 'flagId'), parse(z.object({ resolution: z.string().max(500) }).strict(), req.body).resolution)));
billingAdminRouter.post('/billing/run-sweep', ...admin, auditActivity, wrap(() => runBillingSweep()));
