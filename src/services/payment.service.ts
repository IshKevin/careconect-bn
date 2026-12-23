import { publishEvent } from './events.service';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { invoices, paymentTransactions, userProfiles, users } from '../db/schemas';
import type { PaymentTransaction, PaymentTransactionStatus } from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, PaymentError, ValidationError } from '../utils/errors';
import { PesapalClient, PesapalTransactionStatus } from './pesapal.client';
import { emailService } from './email.service';
import { assertEmailVerified, canActForPatient } from './access.service';
import { webLink } from './site-url';
import { defineJob, enqueue } from './jobs.service';
import { MtnMomoClient } from './mobile-money/mtn-momo.client';
import { AirtelMoneyClient } from './mobile-money/airtel-money.client';
import { checkPayerPhone, maskPhone, OPERATOR_NAMES, type MobileMoneyOperator } from './mobile-money/phone';
import { ProviderError, type FailureReason, type MobileMoneyProvider, type VerifiedStatus } from './mobile-money/types';

// ─── Validation ───────────────────────────────────────────────────────────────

export const initiatePaymentSchema = z.object({
  invoiceId: z.string().uuid('Invalid invoice ID'),
});

export const mobileMoneyPaymentSchema = z.object({
  invoiceId: z.string().uuid('Invalid invoice ID'),
  operator: z.enum(['mtn_momo', 'airtel_money'], { errorMap: () => ({ message: 'Choose MTN MoMo or Airtel Money' }) }),
  phoneNumber: z.string().trim().min(9, 'Enter the mobile number').max(20, 'Enter the mobile number'),
});

export const pesapalIpnSchema = z.object({
  OrderTrackingId: z.string().min(1).optional(),
  OrderMerchantReference: z.string().optional(),
  OrderNotificationType: z.string().optional(),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>;
export type MobileMoneyPaymentInput = z.infer<typeof mobileMoneyPaymentSchema>;
export type PesapalIpnParams = z.infer<typeof pesapalIpnSchema>;

export interface Requester {
  userId: string;
  userType: string;
}

export interface InitiatePaymentResult {
  referenceId: string;
  redirectUrl: string;
  status: 'pending';
}

export interface MobileMoneyStarted {
  referenceId: string;
  provider: MobileMoneyOperator;
  status: 'pending';
  payerPhone: string;
  amount: { amount: string; currency: string };
}

export interface PaymentStatusResult {
  referenceId: string;
  status: PaymentTransactionStatus;
  invoiceId: string;
  amount: string;
  currency: string;
  paymentMethod: string | null;
  provider?: PaymentTransaction['provider'];
  paidAt?: string | null;
  failureReason?: FailureReason | null;
}

export interface IpnReceipt {
  orderNotificationType: string;
  orderTrackingId: string;
  orderMerchantReference: string;
  status: '200' | '400';
}

export type CallbackOutcome = 'applied' | 'unchanged' | 'unknown_reference' | 'check_failed' | 'invalid';

// Pesapal's payment_status_description → our status. Anything unknown stays pending.
const STATUS_MAP: Record<string, PaymentTransactionStatus> = {
  COMPLETED: 'completed',
  FAILED: 'failed',
  REVERSED: 'reversed',
  INVALID: 'invalid',
};

const MOBILE_PROVIDERS = ['mtn_momo', 'airtel_money'] as const;
const isMobileProvider = (p: string): p is MobileMoneyOperator => (MOBILE_PROVIDERS as readonly string[]).includes(p);

/** Seconds between the background status checks after a request is sent (about 20 minutes in all). */
export const STATUS_CHECK_DELAYS_MS = [15_000, 30_000, 45_000, 60_000, 120_000, 300_000, 600_000];
/** A provider that says it has never heard of the reference after this long: the request never arrived. */
const NOT_FOUND_GRACE_MS = 2 * 60_000;
/** A status refresh from the app at most this often per payment, so polling does not hammer the provider. */
const MIN_RECHECK_MS = 5_000;

const UNAVAILABLE = 'Online payment is not available yet. Please try again later, or contact support@isanomed.org.';

const toLocalDate = (date: Date): string =>
  date.toLocaleDateString('en-GB', { timeZone: config.rwanda.timezone, day: '2-digit', month: 'short', year: 'numeric' });

/** What the patient pays through IsanoMed: their share when the bill is split with an insurer, else the total. */
export const amountDueOf = (invoice: { totalAmount: string; patientShare?: string | null }): string =>
  invoice.patientShare ?? invoice.totalAmount;

/**
 * Pesapal's billing address: it needs an email address or a phone number. Patients who signed up
 * with a phone number have no email, so the email is left out rather than sent as null.
 */
export const pesapalBillingAddress = (payer: { email?: string | null; phoneNumber?: string | null; firstName?: string | null; lastName?: string | null }) => {
  const email = payer.email?.trim() || undefined;
  const phone = payer.phoneNumber?.trim() || undefined;
  if (!email && !phone) {
    throw new ValidationError('Add an email address or a phone number to your account before paying by card');
  }
  return {
    ...(email ? { email_address: email } : {}),
    ...(phone ? { phone_number: phone } : {}),
    first_name: payer.firstName?.trim() || 'Patient',
    last_name: payer.lastName?.trim() || 'IsanoMed',
  };
};

interface Settlement {
  status: PaymentTransactionStatus;
  confirmationCode?: string | null;
  paymentMethod?: string | null;
  providerReference?: string | null;
  failureReason?: FailureReason | null;
  raw: Record<string, unknown>;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class PaymentService {
  private readonly pesapal = new PesapalClient();
  private readonly mobile: Record<MobileMoneyOperator, MobileMoneyProvider>;

  constructor(providers: Partial<Record<MobileMoneyOperator, MobileMoneyProvider>> = {}) {
    this.mobile = {
      mtn_momo: providers.mtn_momo ?? new MtnMomoClient(),
      airtel_money: providers.airtel_money ?? new AirtelMoneyClient(),
    };
  }

  /** Which ways to pay are configured. Nothing here is faked: an unconfigured provider is unavailable. */
  paymentOptions() {
    return {
      currency: config.pesapal.currency,
      checkout: Boolean(config.pesapal.consumerKey && config.pesapal.consumerSecret && config.pesapal.ipnId && config.pesapal.callbackUrl),
      demo: config.demoPaymentsEnabled,
      mobileMoney: MOBILE_PROVIDERS.map((operator) => ({ operator, available: this.mobile[operator].isConfigured() })),
    };
  }

  /**
   * Creates a payment attempt for an invoice and returns the Pesapal checkout URL.
   * The amount always comes from the invoice, never from the client.
   */
  async initiatePayment(input: InitiatePaymentInput, requester: Requester): Promise<InitiatePaymentResult> {
    if (!config.pesapal.ipnId || !config.pesapal.callbackUrl) {
      // The patient sees this message; the missing setting goes to the log for the operator.
      logger.error('Payment refused: Pesapal is not fully configured (PESAPAL_IPN_ID and PESAPAL_CALLBACK_URL are required)');
      throw new PaymentError(UNAVAILABLE);
    }

    const [invoice] = await db.select().from(invoices).where(eq(invoices.invoiceId, input.invoiceId)).limit(1);
    if (!invoice) throw new NotFoundError('Invoice');

    await assertEmailVerified(requester.userId);
    if (!(await canActForPatient(requester, invoice.patientId))) {
      throw new AuthorizationError('You can only pay invoices for yourself or a patient you sponsor');
    }
    if (invoice.invoiceStatus === 'paid') throw new ValidationError('Invoice is already paid');
    if (invoice.invoiceStatus === 'cancelled' || invoice.invoiceStatus === 'refunded') {
      throw new ValidationError('Cannot pay a cancelled or refunded invoice');
    }

    const due = amountDueOf(invoice);
    const amount = Number(due);
    if (!(amount > 0)) throw new ValidationError('There is nothing to pay on this invoice');

    // The person paying fills in Pesapal's checkout: the patient, or the sponsor paying on their behalf.
    const [payer] = await db
      .select({ email: users.email, phoneNumber: users.phoneNumber, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
      .from(users)
      .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
      .where(eq(users.userId, requester.userType === 'sponsor' ? requester.userId : invoice.patientId))
      .limit(1);
    if (!payer) throw new NotFoundError('Patient');
    const billingAddress = pesapalBillingAddress(payer);

    // After checkout Pesapal sends the browser back here. Sponsors cannot open patient pages, so they get their own.
    const callbackUrl =
      requester.userType === 'sponsor' ? webLink('/sponsor/invoices/return') : config.pesapal.callbackUrl;

    const txRef = uuidv4();
    await db.insert(paymentTransactions).values({
      txRef,
      invoiceId: invoice.invoiceId,
      patientId: invoice.patientId,
      amount: due,
      currency: config.pesapal.currency,
      status: 'pending',
    });

    try {
      const order = await this.pesapal.submitOrder({
        merchantReference: txRef,
        amount,
        currency: config.pesapal.currency,
        description: `IsanoMed invoice ${invoice.invoiceNumber}`,
        callbackUrl,
        notificationId: config.pesapal.ipnId,
        billingAddress,
      });

      await db
        .update(paymentTransactions)
        .set({ orderTrackingId: order.order_tracking_id, updatedAt: new Date() })
        .where(eq(paymentTransactions.txRef, txRef));

      return { referenceId: txRef, redirectUrl: order.redirect_url, status: 'pending' };
    } catch (error) {
      await db
        .update(paymentTransactions)
        .set({ status: 'failed', updatedAt: new Date() })
        .where(eq(paymentTransactions.txRef, txRef));
      // Pesapal's own error text (credentials, IPN, amounts) is for the operator, not the patient.
      logger.error(`Pesapal checkout failed for ${txRef}: ${error instanceof Error ? error.message : String(error)}`);
      throw new PaymentError('We could not start the payment right now. Please try again in a few minutes, or contact support@isanomed.org.');
    }
  }

  /**
   * Sends an MTN MoMo or Airtel Money payment request to the payer's phone. The payer approves it
   * there with their PIN; the app then polls the status. One reference per attempt, and only one
   * attempt per invoice may wait for approval at a time, so a double tap cannot charge twice.
   */
  async initiateMobileMoney(input: MobileMoneyPaymentInput, requester: Requester): Promise<MobileMoneyStarted> {
    const operator = input.operator;
    const provider = this.mobile[operator];
    if (!provider.isConfigured()) {
      logger.error(`Payment refused: ${OPERATOR_NAMES[operator]} is not configured`);
      throw new PaymentError(`${OPERATOR_NAMES[operator]} payments are not available yet. Please choose another way to pay, or try again later.`);
    }
    const phone = checkPayerPhone(input.phoneNumber, operator);
    if (!phone.ok) {
      const message = (phone as { message: string }).message;
      throw new ValidationError(message, [{ field: 'phoneNumber', message }]);
    }
    const e164 = (phone as { e164: string }).e164;

    const [invoice] = await db.select().from(invoices).where(eq(invoices.invoiceId, input.invoiceId)).limit(1);
    if (!invoice) throw new NotFoundError('Invoice');
    if (!(await canActForPatient(requester, invoice.patientId))) {
      throw new AuthorizationError('You can only pay invoices for yourself or a patient you sponsor');
    }

    const txRef = uuidv4();
    let due = '';
    await db.transaction(async (trx) => {
      const [locked] = await trx.select().from(invoices).where(eq(invoices.invoiceId, input.invoiceId)).for('update').limit(1);
      if (!locked) throw new NotFoundError('Invoice');
      if (locked.invoiceStatus === 'paid') throw new ValidationError('Invoice is already paid');
      if (locked.invoiceStatus === 'cancelled' || locked.invoiceStatus === 'refunded') {
        throw new ValidationError('Cannot pay a cancelled or refunded invoice');
      }
      due = amountDueOf(locked);
      const amount = Number(due);
      if (!(amount > 0)) throw new ValidationError('There is nothing to pay on this invoice');
      // Rwandan francs have no smaller unit, and mobile money takes whole amounts only.
      if (!Number.isInteger(amount)) {
        logger.error('Mobile money refused: invoice amount is not whole francs', { invoiceId: locked.invoiceId, due });
        throw new ValidationError('This bill cannot be paid by mobile money because its amount is not in whole francs. Please contact the facility.');
      }

      const since = new Date(Date.now() - config.mobileMoneyExpiryMinutes * 60_000);
      const [waiting] = await trx
        .select({ txRef: paymentTransactions.txRef })
        .from(paymentTransactions)
        .where(and(
          eq(paymentTransactions.invoiceId, locked.invoiceId),
          eq(paymentTransactions.status, 'pending'),
          inArray(paymentTransactions.provider, [...MOBILE_PROVIDERS]),
          gt(paymentTransactions.createdAt, since),
        ))
        .limit(1);
      if (waiting) {
        throw new ConflictError('A payment request for this bill is already waiting on a phone. Approve or decline it there, or wait a few minutes and try again.');
      }

      await trx.insert(paymentTransactions).values({
        txRef,
        invoiceId: locked.invoiceId,
        patientId: locked.patientId,
        provider: operator,
        paymentMethod: OPERATOR_NAMES[operator],
        payerPhone: e164,
        amount: due,
        currency: config.pesapal.currency,
        status: 'pending',
      });
    });

    try {
      await provider.requestToPay({ reference: txRef, amount: Number(due), phone: e164, description: `IsanoMed invoice ${invoice.invoiceNumber}` });
    } catch (error) {
      const status = error instanceof ProviderError ? error.status : undefined;
      logger.error(`${OPERATOR_NAMES[operator]} request failed for ${txRef}: ${error instanceof Error ? error.message : String(error)}`);
      // A 4xx means the operator refused it: nothing was sent to the phone. A timeout or 5xx may
      // still have reached the operator, so the attempt stays pending and the status checks settle it.
      if (status !== undefined && status >= 400 && status < 500) {
        await db
          .update(paymentTransactions)
          .set({ status: 'failed', failureReason: 'provider_error', updatedAt: new Date() })
          .where(eq(paymentTransactions.txRef, txRef));
        throw new PaymentError(`We could not send the request to ${OPERATOR_NAMES[operator]}. Check the number and try again, or choose another way to pay.`);
      }
    }

    await this.scheduleStatusCheck(txRef, 0);
    return {
      referenceId: txRef,
      provider: operator,
      status: 'pending',
      payerPhone: maskPhone(e164)!,
      amount: { amount: due, currency: config.pesapal.currency },
    };
  }

  private async scheduleStatusCheck(txRef: string, attempt: number) {
    if (attempt >= STATUS_CHECK_DELAYS_MS.length) return; // reconciliation takes over from here
    try {
      await enqueue('mobile-money-status', { txRef, attempt }, { jobId: `mobile-money-status-${txRef}-${attempt}`, delayMs: STATUS_CHECK_DELAYS_MS[attempt] });
    } catch (error) {
      // The app's own polling and reconciliation still settle the payment.
      logger.error('Mobile money status check could not be queued', { txRef, error: (error as Error).message });
    }
  }

  /** Background job: asks the provider, and queues the next check while it is still pending. */
  async runStatusCheck(txRef: string, attempt: number) {
    const [tx] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    if (!tx || tx.status !== 'pending' || !isMobileProvider(tx.provider)) return;
    const outcome = await this.checkMobileMoney(tx);
    const [after] = await db.select({ status: paymentTransactions.status }).from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    if (after?.status === 'pending') await this.scheduleStatusCheck(txRef, attempt + 1);
    return outcome;
  }

  /**
   * Asks the operator for the real status of a mobile money attempt and applies it. The only way a
   * mobile money payment changes state.
   */
  async checkMobileMoney(tx: PaymentTransaction): Promise<CallbackOutcome> {
    if (!isMobileProvider(tx.provider)) return 'invalid';
    const provider = this.mobile[tx.provider];
    if (!provider.isConfigured()) {
      logger.error(`Cannot check ${OPERATOR_NAMES[tx.provider]} payment ${tx.txRef}: provider not configured`);
      return 'check_failed';
    }
    let verified: VerifiedStatus;
    try {
      verified = await provider.getStatus(tx.txRef);
    } catch (error) {
      const notFound = error instanceof ProviderError && error.code === 'not_found';
      if (notFound && Date.now() - new Date(tx.createdAt).getTime() > NOT_FOUND_GRACE_MS) {
        // The operator never received the request (the first call failed in transit).
        verified = { status: 'failed', amount: null, currency: null, providerReference: null, failureReason: 'provider_error', raw: { notFound: true } };
      } else {
        await db
          .update(paymentTransactions)
          .set({ lastCheckedAt: new Date(), statusChecks: sql`${paymentTransactions.statusChecks} + 1` })
          .where(eq(paymentTransactions.txRef, tx.txRef));
        logger.warn(`${OPERATOR_NAMES[tx.provider]} status check failed for ${tx.txRef}: ${(error as Error).message}`);
        return 'check_failed';
      }
    }

    let settlement: Settlement = {
      status: verified.status,
      providerReference: verified.providerReference,
      confirmationCode: verified.providerReference,
      failureReason: verified.failureReason,
      raw: verified.raw,
    };
    if (verified.status === 'completed') {
      const providerCurrency = tx.provider === 'mtn_momo' ? config.mtnMomo.currency : config.airtelMoney.currency;
      const amountMatches = verified.amount === null || Math.round(verified.amount * 100) === Math.round(Number(tx.amount) * 100);
      const currencyMatches = verified.currency === null || verified.currency === providerCurrency;
      if (!amountMatches || !currencyMatches) {
        logger.error(`${OPERATOR_NAMES[tx.provider]} amount or currency mismatch; payment marked invalid`, {
          txRef: tx.txRef,
          expected: `${tx.amount} ${providerCurrency}`,
          received: `${verified.amount} ${verified.currency}`,
        });
        settlement = { ...settlement, status: 'invalid', failureReason: 'amount_mismatch' };
      }
    }
    return this.settle(tx.txRef, settlement);
  }

  /**
   * A callback from MTN or Airtel. The body is never trusted: it only names the reference, and the
   * status comes from asking the operator. Every callback is recorded with what came of it.
   */
  async handleMobileMoneyCallback(operator: MobileMoneyOperator, body: unknown, ipAddress?: string): Promise<CallbackOutcome> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    let reference: string | null = null;
    let kept: Record<string, unknown> = {};
    if (operator === 'mtn_momo') {
      // MoMo sends the request-to-pay object: externalId is our reference.
      reference = typeof b.externalId === 'string' ? b.externalId : typeof b.referenceId === 'string' ? b.referenceId : null;
      kept = { externalId: b.externalId, status: b.status, reason: b.reason, financialTransactionId: b.financialTransactionId, amount: b.amount, currency: b.currency };
    } else {
      const t = (b.transaction && typeof b.transaction === 'object' ? b.transaction : {}) as Record<string, unknown>;
      reference = typeof t.id === 'string' ? t.id : null;
      kept = { transaction: { id: t.id, status_code: t.status_code, message: t.message, airtel_money_id: t.airtel_money_id } };
    }

    let outcome: CallbackOutcome = 'invalid';
    let transactionId: string | null = null;
    let verifiedStatus: string | null = null;
    try {
      if (reference && reference.length <= 200) {
        const [tx] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, reference)).limit(1);
        if (!tx || tx.provider !== operator) {
          outcome = 'unknown_reference';
          logger.warn(`${OPERATOR_NAMES[operator]} callback for an unknown reference`, { reference });
        } else {
          transactionId = tx.id;
          outcome = await this.checkMobileMoney(tx);
          const [after] = await db.select({ status: paymentTransactions.status }).from(paymentTransactions).where(eq(paymentTransactions.id, tx.id)).limit(1);
          verifiedStatus = after?.status ?? null;
        }
      }
    } finally {
      await db.execute(sql`
        INSERT INTO payment_callbacks (provider, reference, transaction_id, outcome, verified_status, body, ip_address)
        VALUES (${operator}, ${reference?.slice(0, 200) ?? null}, ${transactionId}, ${outcome}, ${verifiedStatus}, ${JSON.stringify(kept)}::jsonb, ${ipAddress?.slice(0, 64) ?? null})`);
    }
    return outcome;
  }

  /**
   * Completes a simulated payment for demos. This is disabled unless the
   * deployment explicitly enables demo payments; no provider is contacted.
   */
  async completeDemoPayment(input: InitiatePaymentInput, requester: Requester): Promise<PaymentStatusResult> {
    if (!config.demoPaymentsEnabled) {
      throw new ValidationError('Demo payments are not enabled');
    }
    if (!['patient', 'sponsor'].includes(requester.userType)) {
      throw new AuthorizationError('Only patients and their sponsors can make demo payments');
    }

    const [invoice] = await db.select().from(invoices).where(eq(invoices.invoiceId, input.invoiceId)).limit(1);
    if (!invoice) throw new NotFoundError('Invoice');
    if (!(await canActForPatient(requester, invoice.patientId))) {
      throw new AuthorizationError('You can only pay invoices for yourself or a patient you sponsor');
    }

    const txRef = uuidv4();
    const completedAt = new Date();
    let amount = '';

    await db.transaction(async (trx) => {
      const [lockedInvoice] = await trx
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceId, input.invoiceId))
        .for('update')
        .limit(1);
      if (!lockedInvoice) throw new NotFoundError('Invoice');
      if (lockedInvoice.invoiceStatus === 'paid') throw new ValidationError('Invoice is already paid');
      if (lockedInvoice.invoiceStatus === 'cancelled' || lockedInvoice.invoiceStatus === 'refunded') {
        throw new ValidationError('Cannot pay a cancelled or refunded invoice');
      }

      amount = amountDueOf(lockedInvoice);
      if (!(Number(amount) > 0)) throw new ValidationError('Invoice amount must be greater than zero');

      const [created] = await trx.insert(paymentTransactions).values({
        txRef,
        invoiceId: lockedInvoice.invoiceId,
        patientId: lockedInvoice.patientId,
        provider: 'demo',
        paymentMethod: 'demo',
        confirmationCode: `DEMO-${txRef.slice(0, 8).toUpperCase()}`,
        amount,
        currency: config.pesapal.currency,
        status: 'completed',
        rawStatus: { demo: true },
        completedAt,
        updatedAt: completedAt,
      }).returning({ transactionId: paymentTransactions.id });
      await publishEvent(
        {
          type: 'payment.succeeded',
          subjectId: created.transactionId,
          data: { invoiceId: lockedInvoice.invoiceId, payerUserId: lockedInvoice.patientId, amount: { amount, currency: config.pesapal.currency }, provider: 'demo' },
        },
        trx,
      );

      await trx
        .update(invoices)
        .set({ invoiceStatus: 'paid', paidAt: completedAt, updatedAt: completedAt })
        .where(eq(invoices.invoiceId, lockedInvoice.invoiceId));
    });

    await this.sendReceipt(invoice.patientId, invoice.invoiceNumber, amount, completedAt, txRef);

    return {
      referenceId: txRef,
      status: 'completed',
      invoiceId: invoice.invoiceId,
      amount,
      currency: config.pesapal.currency,
      paymentMethod: 'demo',
      provider: 'demo',
      paidAt: completedAt.toISOString(),
    };
  }

  /**
   * Returns our status for a payment. While it is still pending, asks the provider
   * directly so the patient sees the result even if the callback is late.
   */
  async getPaymentStatus(txRef: string, requester: Requester): Promise<PaymentStatusResult> {
    const [tx] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    if (!tx) throw new NotFoundError('Payment');

    if (!(await canActForPatient(requester, tx.patientId))) {
      throw new AuthorizationError('You can only view payments for yourself or a patient you sponsor');
    }

    if (tx.status === 'pending' && tx.orderTrackingId) {
      const remote = await this.pesapal.getTransactionStatus(tx.orderTrackingId);
      await this.applyStatus(txRef, remote);
    } else if (tx.status === 'pending' && isMobileProvider(tx.provider)) {
      const lastChecked = tx.lastCheckedAt ? new Date(tx.lastCheckedAt).getTime() : 0;
      if (Date.now() - lastChecked >= MIN_RECHECK_MS) await this.checkMobileMoney(tx);
    }

    const [current] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    return {
      referenceId: current.txRef,
      status: current.status,
      invoiceId: current.invoiceId,
      amount: current.amount,
      currency: current.currency,
      paymentMethod: current.paymentMethod,
      provider: current.provider,
      paidAt: current.completedAt?.toISOString() ?? null,
      failureReason: (current.failureReason as FailureReason | null) ?? null,
    };
  }

  /**
   * Handles a Pesapal IPN. The notification itself is not trusted: we look up the
   * real status and act only on that. Unknown or mismatched references change nothing.
   */
  async handleIpn(params: PesapalIpnParams): Promise<IpnReceipt> {
    const orderTrackingId = params.OrderTrackingId;
    const notificationType = params.OrderNotificationType ?? 'IPNCHANGE';

    if (!orderTrackingId) {
      return { orderNotificationType: notificationType, orderTrackingId: '', orderMerchantReference: '', status: '400' };
    }

    const [tx] = await db
      .select()
      .from(paymentTransactions)
      .where(eq(paymentTransactions.orderTrackingId, orderTrackingId))
      .limit(1);

    if (!tx) {
      logger.warn('Pesapal IPN for unknown order tracking id', { orderTrackingId });
      return { orderNotificationType: notificationType, orderTrackingId, orderMerchantReference: params.OrderMerchantReference ?? '', status: '200' };
    }

    const remote = await this.pesapal.getTransactionStatus(orderTrackingId);
    if (remote.merchant_reference !== tx.txRef) {
      logger.error('Pesapal IPN reference mismatch; no change made', { orderTrackingId, txRef: tx.txRef });
      return { orderNotificationType: notificationType, orderTrackingId, orderMerchantReference: tx.txRef, status: '200' };
    }

    await this.applyStatus(tx.txRef, remote);

    return { orderNotificationType: notificationType, orderTrackingId, orderMerchantReference: tx.txRef, status: '200' };
  }

  /** Applies a verified Pesapal status: checks amount and currency, then settles. */
  private async applyStatus(txRef: string, remote: PesapalTransactionStatus): Promise<void> {
    const mapped = STATUS_MAP[remote.payment_status_description] ?? 'pending';
    const [tx] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    if (!tx) throw new NotFoundError('Payment');
    let next: PaymentTransactionStatus = mapped;
    if (mapped === 'completed') {
      const amountMatches = Number(remote.amount) === Number(tx.amount);
      const currencyMatches = remote.currency === tx.currency;
      if (!amountMatches || !currencyMatches) {
        logger.error('Pesapal amount or currency mismatch; payment marked invalid', {
          txRef,
          expected: `${tx.amount} ${tx.currency}`,
          received: `${remote.amount} ${remote.currency}`,
        });
        next = 'invalid';
      }
    }
    await this.settle(txRef, {
      status: next,
      confirmationCode: remote.confirmation_code ?? null,
      paymentMethod: remote.payment_method ?? null,
      failureReason: next === 'invalid' && mapped === 'completed' ? 'amount_mismatch' : null,
      raw: remote as unknown as Record<string, unknown>,
    });
  }

  /**
   * Records a status the server verified with the provider. Runs under a row lock and is
   * idempotent: a completed payment is never applied twice, the same status again changes nothing,
   * and an invoice is marked paid only once.
   */
  private async settle(txRef: string, outcome: Settlement): Promise<CallbackOutcome> {
    let justCompleted = false;
    let changed = false;
    let invoiceNumber = '';
    let invoicePaidAmount = '';
    let patientId = '';
    const now = new Date();

    await db.transaction(async (trx) => {
      const [tx] = await trx
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.txRef, txRef))
        .for('update')
        .limit(1);
      if (!tx) throw new NotFoundError('Payment');
      if (tx.status === 'completed') return; // already applied
      if (outcome.status === tx.status) {
        await trx
          .update(paymentTransactions)
          .set({ lastCheckedAt: now, statusChecks: (tx.statusChecks ?? 0) + 1 })
          .where(eq(paymentTransactions.txRef, txRef));
        return;
      }
      changed = true;

      const completedNow = outcome.status === 'completed';
      // Section 16.2: the money is confirmed by the provider, whatever the invoice's state.
      if (completedNow) {
        await publishEvent(
          {
            type: 'payment.succeeded',
            subjectId: tx.id,
            actor: { kind: 'system' },
            data: { invoiceId: tx.invoiceId ?? null, payerUserId: tx.patientId, amount: { amount: tx.amount, currency: tx.currency }, provider: tx.provider },
          },
          trx,
        );
      }
      await trx
        .update(paymentTransactions)
        .set({
          status: outcome.status,
          confirmationCode: outcome.confirmationCode ?? tx.confirmationCode,
          paymentMethod: outcome.paymentMethod ?? tx.paymentMethod,
          providerReference: outcome.providerReference ?? tx.providerReference,
          failureReason: completedNow ? null : outcome.failureReason ?? tx.failureReason,
          rawStatus: outcome.raw,
          completedAt: completedNow ? now : tx.completedAt,
          lastCheckedAt: now,
          statusChecks: (tx.statusChecks ?? 0) + 1,
          updatedAt: now,
        })
        .where(eq(paymentTransactions.txRef, txRef));

      if (!completedNow) return;

      const [invoice] = await trx.select().from(invoices).where(eq(invoices.invoiceId, tx.invoiceId)).for('update').limit(1);
      if (!invoice) throw new NotFoundError('Invoice');

      if (invoice.invoiceStatus === 'paid' || invoice.invoiceStatus === 'cancelled') {
        // Money arrived for an invoice that is already settled or cancelled. Needs manual review.
        logger.error('Payment completed for an invoice that is already settled', {
          txRef,
          invoiceId: invoice.invoiceId,
          invoiceStatus: invoice.invoiceStatus,
        });
        return;
      }

      await trx
        .update(invoices)
        .set({ invoiceStatus: 'paid', paidAt: now, updatedAt: now })
        .where(eq(invoices.invoiceId, invoice.invoiceId));

      justCompleted = true;
      invoiceNumber = invoice.invoiceNumber;
      invoicePaidAmount = tx.amount;
      patientId = tx.patientId;
    });

    if (justCompleted) await this.sendReceipt(patientId, invoiceNumber, invoicePaidAmount, now, txRef);
    return changed ? 'applied' : 'unchanged';
  }

  private async sendReceipt(patientId: string, invoiceNumber: string, amount: string, paidAt: Date, txRef: string) {
    const [patient] = await db.select({ email: users.email }).from(users).where(eq(users.userId, patientId)).limit(1);
    // People who signed up with a phone number only have no email; the app shows the receipt.
    if (!patient?.email) return;
    await emailService.sendTemplate({
      to: patient.email,
      template: 'payment-receipt',
      data: { invoiceNumber, amount, currency: config.pesapal.currency, paidAt: toLocalDate(paidAt) },
      idempotencyKey: `receipt-${txRef}`,
    });
  }

  /** Admin list of payment attempts with their provider. The payer's number is masked. */
  async listPayments(filters: { provider?: string; status?: string; limit?: number } = {}) {
    const conditions = [];
    if (filters.provider) conditions.push(eq(paymentTransactions.provider, filters.provider as PaymentTransaction['provider']));
    if (filters.status) conditions.push(eq(paymentTransactions.status, filters.status as PaymentTransactionStatus));
    const list = await db
      .select({ tx: paymentTransactions, invoiceNumber: invoices.invoiceNumber })
      .from(paymentTransactions)
      .innerJoin(invoices, eq(invoices.invoiceId, paymentTransactions.invoiceId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(paymentTransactions.createdAt))
      .limit(Math.min(Math.max(filters.limit ?? 200, 1), 500));
    return list.map(({ tx, invoiceNumber }) => ({
      transactionId: tx.id,
      referenceId: tx.txRef,
      invoiceId: tx.invoiceId,
      invoiceNumber,
      provider: tx.provider,
      status: tx.status,
      amount: { amount: tx.amount, currency: tx.currency },
      payerPhone: maskPhone(tx.payerPhone),
      providerReference: tx.providerReference ?? tx.confirmationCode ?? null,
      failureReason: tx.failureReason ?? null,
      createdAt: tx.createdAt.toISOString(),
      completedAt: tx.completedAt?.toISOString() ?? null,
    }));
  }
}

export const paymentService = new PaymentService();

// PF21: the status checks after a mobile money request. Safe to run twice: settling is idempotent.
defineJob('mobile-money-status', async (data) => paymentService.runStatusCheck(String(data.txRef), Number(data.attempt ?? 0)), { attempts: 3, backoffMs: 10_000 });
