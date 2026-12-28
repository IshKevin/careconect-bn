import { Router } from 'express';
import { patientIdentitySchema, refuseRemovedFields } from '../services/patient-identity.service';
import { AuthController } from '../controllers/auth.controller';
import { authMiddleware } from '../middleware/authMiddleware';
import { z } from 'zod';
import { requestEmailVerification, confirmEmailVerification } from '../services/email-verification.service';
import { ValidationError } from '../utils/errors';
import { authRateLimit, loginRateLimit, phoneCodeRateLimit } from '../middleware/rateLimit';
import {
  phoneSignInOptions,
  registerWithPhone,
  requestCode,
  resetPasswordWithCode,
  signInWithCode,
  type PhoneRegistration,
} from '../services/phone-auth.service';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';
import { auditContext } from '../middleware/auditMiddleware';
import { maskPhone } from '../services/channels/sms';
import { logger } from '../config/logger';
import type { Request } from 'express';

const router = Router();
const authController = new AuthController();

router.post('/login', loginRateLimit, authController.login.bind(authController));
router.post('/register', authRateLimit, authController.register.bind(authController));
router.post('/logout', authMiddleware, authController.logout.bind(authController));
router.post('/refresh-token', authController.refreshToken.bind(authController));
router.post('/forgot-password', authRateLimit, authController.forgotPassword.bind(authController));
router.post('/reset-password', authRateLimit, authController.resetPassword.bind(authController));
router.post('/change-password', authMiddleware, authController.changePassword.bind(authController));

// EML-04: email verification. Request needs sign-in; confirm uses the emailed link.
router.post('/email-verification/request', authMiddleware, async (req, res, next) => {
  try {
    const result = await requestEmailVerification(req.user!.userId);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

router.post('/email-verification/confirm', authRateLimit, async (req, res, next) => {
  try {
    const parsed = z.object({ token: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) throw new ValidationError('Verification token is required');
    const result = await confirmEmailVerification(parsed.data.token);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------- Rwanda access: phone and SMS code
// Patients only. Staff keep email and password.

const phoneSchema = z.string().trim().min(9).max(20);
const parseBody = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> => {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ValidationError('Invalid request', parsed.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return parsed.data;
};

// Sign-ins are audited like password sign-ins: the masked number on failure, the account on success.
const auditPhoneAuth = async (req: Request, userId: string | undefined, statusCode: number, phone?: string) => {
  try {
    const logId = await recordAuditEvent({
      userId,
      action: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
      ipAddress: req.ip,
      details: { requestId: req.requestId, userAgent: req.get('User-Agent'), ...auditContext(req), method: 'sms_code', ...(phone && !userId ? { attemptedPhone: maskPhone(phone) } : {}) },
    });
    await finishAuditEvent(logId, statusCode);
  } catch (error) {
    logger.error('Failed to record phone sign-in activity', { error: (error as Error).message });
  }
};
const statusOf = (error: unknown) => (typeof error === 'object' && error && 'statusCode' in error ? Number((error as { statusCode: number }).statusCode) : 500);

router.get('/phone/options', (_req, res) => {
  res.json({ success: true, data: phoneSignInOptions() });
});

// The same answer whether or not the number has an account.
router.post('/phone/request-code', phoneCodeRateLimit, async (req, res, next) => {
  try {
    const body = parseBody(z.object({ phoneNumber: phoneSchema, purpose: z.enum(['sign_in', 'reset']).default('sign_in') }), req.body);
    const result = await requestCode({ phoneNumber: body.phoneNumber, purpose: body.purpose, ip: req.ip });
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
});

// Signs in, or (new number) answers needs_registration with a short-lived ticket for /phone/register.
router.post('/phone/verify', loginRateLimit, async (req, res, next) => {
  let phone: string | undefined;
  try {
    const body = parseBody(z.object({ phoneNumber: phoneSchema, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') }), req.body);
    phone = body.phoneNumber;
    const result = await signInWithCode(body as { phoneNumber: string; code: string }, { userAgent: req.get('User-Agent'), ipAddress: req.ip });
    if (result.status === 'signed_in') await auditPhoneAuth(req, result.user.userId, 200);
    res.json({ success: true, data: result });
  } catch (error) {
    await auditPhoneAuth(req, undefined, statusOf(error), phone);
    next(error);
  }
});

router.post('/phone/register', authRateLimit, async (req, res, next) => {
  try {
    const body = parseBody(
      z.object({
        registrationToken: z.string().min(1),
        firstName: z.string().trim().min(1, 'First name is required').max(100),
        lastName: z.string().trim().min(1, 'Last name is required').max(100),
        email: z.string().trim().email('Invalid email format').max(255).optional(),
        password: z.string().min(8, 'Password must be at least 8 characters').max(128).optional(),
      }).merge(patientIdentitySchema).strict(),
      (refuseRemovedFields(req.body), req.body),
    );
    const result = await registerWithPhone(body as PhoneRegistration, { userAgent: req.get('User-Agent'), ipAddress: req.ip });
    await auditPhoneAuth(req, result.user.userId, 201);
    res.status(201).json({ success: true, data: { status: 'signed_in', ...result } });
  } catch (error) {
    next(error);
  }
});

// PF04: account recovery by SMS. Ends every session, like the email reset.
router.post('/phone/reset-password', authRateLimit, async (req, res, next) => {
  try {
    const body = parseBody(
      z
        .object({
          phoneNumber: phoneSchema,
          code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
          newPassword: z.string().min(8, 'Password must be at least 8 characters').max(128, 'Password too long'),
          confirmPassword: z.string().min(1, 'Password confirmation is required'),
        })
        .refine((data) => data.newPassword === data.confirmPassword, { message: "Passwords don't match", path: ['confirmPassword'] }),
      req.body,
    );
    const { userId } = await resetPasswordWithCode(body as { phoneNumber: string; code: string; newPassword: string });
    await auditPhoneAuth(req, userId, 200);
    res.json({ success: true, data: { message: 'Password reset successful' } });
  } catch (error) {
    next(error);
  }
});

export { router as authRouter };
