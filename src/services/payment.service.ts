import { publishEvent } from './events.service';
import { eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { invoices, paymentTransactions, userProfiles, users } from '../db/schemas';
import type { PaymentTransactionStatus } from '../db/schemas';
import { AuthorizationError, NotFoundError, PaymentError, ValidationError } from '../utils/errors';
import { PesapalClient, PesapalTransactionStatus } from './pesapal.client';
import { emailService } from './email.service';
import { assertEmailVerified, canActForPatient } from './access.service';
import { webLink } from './site-url';

// ─── Validation ───────────────────────────────────────────────────────────────

export const initiatePaymentSchema = z.object({
  invoiceId: z.string().uuid('Invalid invoice ID'),
});

export const pesapalIpnSchema = z.object({
  OrderTrackingId: z.string().min(1).optional(),
  OrderMerchantReference: z.string().optional(),
  OrderNotificationType: z.string().optional(),
});

export type InitiatePaymentInput = z.infer<typeof initiatePaymentSchema>;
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

export interface PaymentStatusResult {
  referenceId: string;
  status: PaymentTransactionStatus;
  invoiceId: string;
  amount: string;
  currency: string;
  paymentMethod: string | null;
  paidAt?: string | null;
}

export interface IpnReceipt {
  orderNotificationType: string;
  orderTrackingId: string;
  orderMerchantReference: string;
  status: '200' | '400';
}

// Pesapal's payment_status_description → our status. Anything unknown stays pending.
const STATUS_MAP: Record<string, PaymentTransactionStatus> = {
  COMPLETED: 'completed',
  FAILED: 'failed',
  REVERSED: 'reversed',
  INVALID: 'invalid',
};

const toLocalDate = (date: Date): string =>
  date.toLocaleDateString('en-GB', { timeZone: config.rwanda.timezone, day: '2-digit', month: 'short', year: 'numeric' });

// ─── Service ──────────────────────────────────────────────────────────────────

export class PaymentService {
  private readonly pesapal = new PesapalClient();

  /**
   * Creates a payment attempt for an invoice and returns the Pesapal checkout URL.
   * The amount always comes from the invoice, never from the client.
   */
  async initiatePayment(input: InitiatePaymentInput, requester: Requester): Promise<InitiatePaymentResult> {
    if (!config.pesapal.ipnId || !config.pesapal.callbackUrl) {
      // The patient sees this message; the missing setting goes to the log for the operator.
      logger.error('Payment refused: Pesapal is not fully configured (PESAPAL_IPN_ID and PESAPAL_CALLBACK_URL are required)');
      throw new PaymentError('Online payment is not available yet. Please try again later, or contact support@isanomed.org.');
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

    const amount = Number(invoice.totalAmount);
    if (!(amount > 0)) throw new ValidationError('Invoice amount must be greater than zero');

    // The person paying fills in Pesapal's checkout: the patient, or the sponsor paying on their behalf.
    const [payer] = await db
      .select({ email: users.email, phoneNumber: users.phoneNumber, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
      .from(users)
      .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
      .where(eq(users.userId, requester.userType === 'sponsor' ? requester.userId : invoice.patientId))
      .limit(1);
    if (!payer) throw new NotFoundError('Patient');

    // After checkout Pesapal sends the browser back here. Sponsors cannot open patient pages, so they get their own.
    const callbackUrl =
      requester.userType === 'sponsor' ? webLink('/sponsor/invoices/return') : config.pesapal.callbackUrl;

    const txRef = uuidv4();
    await db.insert(paymentTransactions).values({
      txRef,
      invoiceId: invoice.invoiceId,
      patientId: invoice.patientId,
      amount: invoice.totalAmount,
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
        billingAddress: {
          email_address: payer.email,
          phone_number: payer.phoneNumber ?? undefined,
          first_name: payer.firstName ?? 'Patient',
          last_name: payer.lastName ?? 'IsanoMed',
        },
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

      const invoiceAmount = Number(lockedInvoice.totalAmount);
      if (!(invoiceAmount > 0)) throw new ValidationError('Invoice amount must be greater than zero');
      amount = lockedInvoice.totalAmount;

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

    const [patient] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.userId, invoice.patientId))
      .limit(1);
    if (patient) {
      await emailService.sendTemplate({
        to: patient.email,
        template: 'payment-receipt',
        data: {
          invoiceNumber: invoice.invoiceNumber,
          amount,
          currency: config.pesapal.currency,
          paidAt: toLocalDate(completedAt),
        },
        idempotencyKey: `receipt-${txRef}`,
      });
    }

    return {
      referenceId: txRef,
      status: 'completed',
      invoiceId: invoice.invoiceId,
      amount,
      currency: config.pesapal.currency,
      paymentMethod: 'demo',
      paidAt: completedAt.toISOString(),
    };
  }

  /**
   * Returns our status for a payment. While it is still pending, asks Pesapal
   * directly so the patient sees the result even if the IPN is late.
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
    }

    const [current] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.txRef, txRef)).limit(1);
    return {
      referenceId: current.txRef,
      status: current.status,
      invoiceId: current.invoiceId,
      amount: current.amount,
      currency: current.currency,
      paymentMethod: current.paymentMethod,
      paidAt: current.completedAt?.toISOString() ?? null,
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

  /**
   * Applies a verified Pesapal status. Runs under a row lock and is idempotent:
   * a completed payment is never applied twice, and an invoice is marked paid only
   * when the amount and currency match what we charged.
   */
  private async applyStatus(txRef: string, remote: PesapalTransactionStatus): Promise<void> {
    const mapped = STATUS_MAP[remote.payment_status_description] ?? 'pending';
    let justCompleted = false;
    let invoiceNumber = '';
    let invoicePaidAmount = '';

    await db.transaction(async (trx) => {
      const [tx] = await trx
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.txRef, txRef))
        .for('update')
        .limit(1);
      if (!tx) throw new NotFoundError('Payment');
      if (tx.status === 'completed') return; // already applied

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

      const completedNow = next === 'completed';
      // Section 16.2: the money is confirmed by the provider, whatever the invoice's state.
      if (completedNow) {
        await publishEvent(
          {
            type: 'payment.succeeded',
            subjectId: tx.id,
            actor: { kind: 'system' },
            data: { invoiceId: tx.invoiceId ?? null, payerUserId: tx.patientId, amount: { amount: tx.amount, currency: tx.currency }, provider: 'pesapal' },
          },
          trx,
        );
      }
      await trx
        .update(paymentTransactions)
        .set({
          status: next,
          confirmationCode: remote.confirmation_code ?? tx.confirmationCode,
          paymentMethod: remote.payment_method ?? tx.paymentMethod,
          rawStatus: remote as unknown as Record<string, unknown>,
          completedAt: completedNow ? new Date() : tx.completedAt,
          updatedAt: new Date(),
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
        .set({ invoiceStatus: 'paid', paidAt: new Date(), updatedAt: new Date() })
        .where(eq(invoices.invoiceId, invoice.invoiceId));

      justCompleted = true;
      invoiceNumber = invoice.invoiceNumber;
      invoicePaidAmount = tx.amount;
    });

    if (justCompleted) {
      const [patient] = await db.select({ email: users.email }).from(users).innerJoin(paymentTransactions, eq(paymentTransactions.patientId, users.userId)).where(eq(paymentTransactions.txRef, txRef)).limit(1);
      if (patient) {
        await emailService.sendTemplate({
          to: patient.email,
          template: 'payment-receipt',
          data: {
            invoiceNumber,
            amount: invoicePaidAmount,
            currency: config.pesapal.currency,
            paidAt: toLocalDate(new Date()),
          },
          idempotencyKey: `receipt-${txRef}`,
        });
      }
    }
  }
}

export const paymentService = new PaymentService();
