import { Router } from 'express';
import {
  initiatePayment,
  completeDemoPayment,
  checkPaymentStatus,
  pesapalWebhook,
  paymentOptions,
  initiateMobileMoney,
  mobileMoneyWebhook,
} from '../controllers/payment.controller';
import { requireAuth } from '../middleware/authMiddleware';
import { paymentRateLimit } from '../middleware/rateLimit';

const router = Router();

/**
 * GET /api/v1/payments/options
 * Which ways to pay are configured (an unconfigured provider is listed as unavailable).
 */
router.get('/options', requireAuth, paymentOptions);

/**
 * POST /api/v1/payments/initiate
 * Create a Pesapal payment for an invoice. Body: { invoiceId }.
 */
router.post('/initiate', requireAuth, paymentRateLimit, initiatePayment);
router.post('/demo', requireAuth, paymentRateLimit, completeDemoPayment);

/**
 * POST /api/v1/payments/mobile-money
 * MTN MoMo or Airtel Money request to the payer's phone. Body: { invoiceId, operator, phoneNumber }.
 */
router.post('/mobile-money', requireAuth, paymentRateLimit, initiateMobileMoney);

/**
 * GET /api/v1/payments/status/:referenceId
 * Status of one payment (owner or admin).
 */
router.get('/status/:referenceId', requireAuth, checkPaymentStatus);

/**
 * GET|POST /api/v1/payments/webhook/pesapal
 * Public IPN endpoint. Register this URL with Pesapal (RegisterIPN).
 */
router.get('/webhook/pesapal', pesapalWebhook);
router.post('/webhook/pesapal', pesapalWebhook);

/**
 * POST|PUT /api/v1/payments/webhook/mtn-momo  (MTN_MOMO_CALLBACK_URL; MoMo calls it with PUT or POST)
 * POST /api/v1/payments/webhook/airtel         (registered in the Airtel developer portal)
 * Public. The status is always re-checked with the operator.
 */
router.post('/webhook/mtn-momo', mobileMoneyWebhook('mtn_momo'));
router.put('/webhook/mtn-momo', mobileMoneyWebhook('mtn_momo'));
router.post('/webhook/airtel', mobileMoneyWebhook('airtel_money'));

export default router;
