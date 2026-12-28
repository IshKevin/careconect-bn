import { Request, Response } from 'express';
import { refuseRemovedFields } from '../services/patient-identity.service';
import { AuthService } from '../services/auth.service';
import {
  userLoginSchema,
  userRegistrationSchema,
  changePasswordSchema,
  resetPasswordSchema,
  resetPasswordConfirmSchema,
} from '../db/schemas/users';
import { z, ZodIssue } from 'zod';
import { logger } from '../config/logger';
import { finishAuditEvent, recordAuditEvent } from '../services/audit.service';
import { auditContext } from '../middleware/auditMiddleware';
import { maskEmail } from '../services/delivery-ledger';
import { maskPhone } from '../services/channels/sms';
import { createHmac } from 'crypto';
import { config } from '../config/env';

// IN09: lets security monitoring tell how many different accounts one address tried, without
// storing the addresses. Keyed, so it cannot be reversed by hashing guesses.
const attemptKey = (email: string) =>
  createHmac('sha256', `${config.jwt.secret}:attempted-email`).update(email.trim().toLowerCase()).digest('hex').slice(0, 24);

// Define the expected error shape for validation errors
interface ValidationErrorItem {
  field: string;
  message: string;
  code: string;
}

// Define the AppError interface (moved from errors.ts)
interface AppError extends Error {
  statusCode: number;
  code: string;
  message: string;
  details?: any[] | any;
}

// Type guard for AppError
function isAppError(error: any): error is AppError {
  return (
    error != null &&
    typeof error === 'object' &&
    'statusCode' in error &&
    'code' in error &&
    'message' in error
  );
}

// Transform ZodIssue to ValidationErrorItem
const transformZodErrors = (errors: ZodIssue[]): ValidationErrorItem[] => {
  return errors.map((error) => ({
    field: error.path.join('.'),
    message: error.message,
    code: error.code,
  }));
};

export class AuthController {
  private authService: AuthService;

  constructor() {
    this.authService = new AuthService();
  }

  async login(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const data = userLoginSchema.parse(req.body);
      let result;
      try {
        result = await this.authService.login(data, { userAgent: req.get('User-Agent'), ipAddress: req.ip });
      } catch (loginError) {
        // Failed sign-ins are security events (PF17). The attempted address is kept, never the password.
        if (isAppError(loginError)) {
          await this.recordAuthActivity(
            req,
            undefined,
            loginError.statusCode,
            data.email
              ? { attemptedEmail: maskEmail(data.email.trim().toLowerCase()), attemptedEmailKey: attemptKey(data.email) }
              : { attemptedPhone: maskPhone(data.phoneNumber ?? ''), attemptedPhoneKey: attemptKey(data.phoneNumber ?? '') },
          );
        }
        throw loginError;
      }
      await this.recordAuthActivity(req, result.user.userId, 200);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(200)
        .json({ success: true, data: result, requestId: req.requestId });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
      }
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  async register(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      refuseRemovedFields(req.body);
      const data = userRegistrationSchema.parse(req.body);
      const result = await this.authService.register(data);
      await this.recordAuthActivity(req, result.userId, 201);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(201)
        .json({ success: true, data: result, requestId: req.requestId });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
      }
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  async logout(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const sessionId = req.user?.sessionId;
      if (!sessionId) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, message: 'Token is required', requestId: req.requestId });
      }
      await this.authService.logout(sessionId);
      await this.recordAuthActivity(req, req.user?.userId, 204);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(204)
        .send();
    } catch (error) {
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  private async recordAuthActivity(
    req: Request,
    userId: string | undefined,
    statusCode: number,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    const action = `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`;
    try {
      const logId = await recordAuditEvent({
        userId,
        action,
        ipAddress: req.ip,
        details: { ...details, requestId: req.requestId, userAgent: req.get('User-Agent'), ...auditContext(req) },
      });
      await finishAuditEvent(logId, statusCode);
    } catch (error) {
      logger.error('Failed to record authentication activity', {
        action,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async refreshToken(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const { refreshToken } = req.body;
      if (!refreshToken) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, message: 'Refresh token is required', requestId: req.requestId });
      }
      const result = await this.authService.refreshToken(refreshToken);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(200)
        .json({ success: true, data: result, requestId: req.requestId });
    } catch (error) {
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  async forgotPassword(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const data = resetPasswordSchema.parse(req.body);
      await this.authService.forgotPassword(data);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(200)
        .json({ success: true, data: { message: 'Password reset email sent' }, requestId: req.requestId });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
      }
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  async resetPassword(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const data = resetPasswordConfirmSchema.parse(req.body);
      await this.authService.resetPassword(data);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(200)
        .json({ success: true, data: { message: 'Password reset successful' }, requestId: req.requestId });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
      }
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }

  async changePassword(req: Request, res: Response): Promise<Response> {
    const startTime = Date.now();
    try {
      const data = changePasswordSchema.parse(req.body);
      const userId = req.user?.userId; // Assuming userId is set by auth middleware
      if (!userId) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(401)
          .json({ success: false, message: 'Authentication required', requestId: req.requestId });
      }
      await this.authService.changePassword(userId, data, req.user?.sessionId);
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(200)
        .json({ success: true, data: { message: 'Password changed successfully' }, requestId: req.requestId });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(400)
          .json({ success: false, errors: transformZodErrors(error.errors), requestId: req.requestId });
      }
      if (isAppError(error)) {
        return res
          .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
          .status(error.statusCode)
          .json({
            success: false,
            code: error.code,
            message: error.message,
            details: Array.isArray(error.details) ? error.details : [error.details],
            requestId: req.requestId,
          });
      }
      return res
        .setHeader('X-Response-Time', `${Date.now() - startTime}ms`)
        .status(500)
        .json({ success: false, message: 'Internal server error', requestId: req.requestId });
    }
  }
}