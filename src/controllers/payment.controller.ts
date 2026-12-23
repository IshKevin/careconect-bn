import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { logger } from '../config/logger';
import {
  paymentService,
  initiatePaymentSchema,
  mobileMoneyPaymentSchema,
  pesapalIpnSchema,
} from '../services/payment.service';

const transformZodErrors = (errors: z.ZodIssue[]) =>
  errors.map((e) => ({ field: e.path.join('.'), message: e.message, code: e.code }));

const requesterOf = (req: Request) => {
  if (!req.user) throw new Error('Authenticated request expected');
  return req.user;
};

/**
 * POST /api/v1/payments/initiate
 * Body: { invoiceId }. Returns the Pesapal checkout URL the frontend redirects to.
 */
export const initiatePayment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = initiatePaymentSchema.parse(req.body);
    const result = await paymentService.initiatePayment(input, requesterOf(req));

    res.status(201).json({
      success: true,
      data: result,
      message: 'Redirect the patient to the checkout URL to complete payment',
      requestId: req.requestId,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
    }
    next(error);
  }
};

/**
 * POST /api/v1/payments/demo
 * Completes a simulated payment only when demo payments are enabled for the deployment.
 */
export const completeDemoPayment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = initiatePaymentSchema.parse(req.body);
    const result = await paymentService.completeDemoPayment(input, requesterOf(req));

    res.status(201).json({
      success: true,
      data: result,
      message: 'Demo payment completed; no payment provider was contacted',
      requestId: req.requestId,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
    }
    next(error);
  }
};

/**
 * GET /api/v1/payments/status/:referenceId
 * Our status for a payment, refreshed from Pesapal while it is pending.
 */
export const checkPaymentStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await paymentService.getPaymentStatus(req.params.referenceId, requesterOf(req));
    res.json({ success: true, data: result, requestId: req.requestId });
  } catch (error) {
    next(error);
  }
};

/**
 * GET or POST /api/v1/payments/webhook/pesapal
 * Pesapal IPN. Public, so the handler never trusts the body: it re-checks the status
 * with Pesapal. Replies with the JSON receipt Pesapal expects. Returns 500 on a
 * transient failure so Pesapal retries.
 */
export const pesapalWebhook = async (req: Request, res: Response) => {
  const raw = req.method === 'GET' ? req.query : req.body;
  const parsed = pesapalIpnSchema.safeParse(raw ?? {});

  if (!parsed.success) {
    return res.status(400).json({ status: '400', message: 'Invalid IPN payload' });
  }

  try {
    const receipt = await paymentService.handleIpn(parsed.data);
    return res.status(200).json(receipt);
  } catch (error) {
    logger.error('Pesapal IPN processing failed', error);
    return res.status(500).json({ status: '500', message: 'Processing failed; retry' });
  }
};

/**
 * GET /api/v1/payments/options
 * Which ways to pay are configured right now (Pesapal checkout, MTN MoMo, Airtel Money, demo).
 */
export const paymentOptions = (req: Request, res: Response) => {
  res.json({ success: true, data: paymentService.paymentOptions(), requestId: req.requestId });
};

/**
 * POST /api/v1/payments/mobile-money
 * Body: { invoiceId, operator: 'mtn_momo' | 'airtel_money', phoneNumber }. Sends a payment request to
 * the payer's phone; the app then polls GET /payments/status/:referenceId.
 */
export const initiateMobileMoney = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = mobileMoneyPaymentSchema.parse(req.body);
    const result = await paymentService.initiateMobileMoney(input, requesterOf(req));
    res.status(201).json({
      success: true,
      data: result,
      message: 'Approve the payment on your phone',
      requestId: req.requestId,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
    }
    next(error);
  }
};

/**
 * POST|PUT /api/v1/payments/webhook/mtn-momo and /webhook/airtel
 * Public. The body only names the reference: the status is fetched from the operator before anything
 * changes, and every callback is recorded. Replies 200 unless processing failed, so the operator
 * retries only then; the background checks settle the payment either way.
 */
export const mobileMoneyWebhook = (operator: 'mtn_momo' | 'airtel_money') => async (req: Request, res: Response) => {
  try {
    const outcome = await paymentService.handleMobileMoneyCallback(operator, req.body, req.ip);
    return res.status(200).json({ received: true, outcome });
  } catch (error) {
    logger.error(`${operator} callback processing failed`, error);
    return res.status(500).json({ received: false });
  }
};
