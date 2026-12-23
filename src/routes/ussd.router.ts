import { Router, type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity } from '../middleware/auditMiddleware';
import { ValidationError } from '../utils/errors';
import { handleUssd, type UssdDeps } from '../services/ussd/menu';
import { fillText, ussdText } from '../services/ussd/texts';
import { getPinStatus, removePin, setPin } from '../services/ussd/pin.service';

// Rwanda access: USSD for basic phones.
//   POST /api/v1/ussd/africastalking[/:token]   Africa's Talking USSD callback (form-encoded), plain-text reply
//   GET|PUT|DELETE /api/v1/ussd/pin             the signed-in patient's USSD PIN (app and website)
// The callback is refused unless USSD_ENABLED=true, the token matches USSD_WEBHOOK_TOKEN (in the
// path, or the X-Ussd-Token header) and, when USSD_ALLOWED_IPS is set, the caller's IP is listed.

const sameSecret = (given: string | undefined, expected: string | undefined) => {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const plain = (res: Response, status: number, text: string) => res.status(status).type('text/plain').send(text);

const callbackSchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  serviceCode: z.string().trim().max(40).optional(),
  phoneNumber: z.string().trim().max(20).optional(),
  networkCode: z.string().trim().max(20).optional(),
  text: z.string().max(400).optional().default(''),
});

export const createUssdRouter = (deps: () => UssdDeps): Router => {
  const router = Router();

  const callback = async (req: Request, res: Response) => {
    if (!config.ussd.enabled) return plain(res, 503, 'END This service is not available.');
    const token = req.params.token ?? req.get('X-Ussd-Token') ?? undefined;
    if (!sameSecret(token, config.ussd.webhookToken)) return plain(res, 403, 'Forbidden');
    if (config.ussd.allowedIps.length && !config.ussd.allowedIps.includes(req.ip ?? '')) {
      logger.warn('USSD callback refused: caller IP not allowed');
      return plain(res, 403, 'Forbidden');
    }
    const parsed = callbackSchema.safeParse(req.body);
    if (!parsed.success) return plain(res, 400, 'END Invalid request.');
    const d = deps();
    try {
      // Never logged: the text holds the PIN the person typed.
      const reply = await handleUssd({ sessionId: parsed.data.sessionId, phoneNumber: parsed.data.phoneNumber ?? null, text: parsed.data.text }, d);
      return plain(res, 200, reply);
    } catch (error) {
      logger.error('USSD callback failed', { error: (error as Error).message });
      return plain(res, 200, `END ${fillText(ussdText(null).unavailable, { number: await d.emergencyNumber().catch(() => '912') })}`);
    }
  };

  router.post('/africastalking', (req, res, next: NextFunction) => {
    callback(req, res).catch(next);
  });
  router.post('/africastalking/:token', (req, res, next: NextFunction) => {
    callback(req, res).catch(next);
  });

  // ---- the patient's PIN (set in the app or on the website)
  const pinBody = z
    .object({ pin: z.string().regex(/^\d{4}$/, 'The PIN must be 4 digits'), confirmPin: z.string() })
    .refine((b) => b.pin === b.confirmPin, { message: 'The two PINs are not the same', path: ['confirmPin'] });

  router.get('/pin', requireAuth, requireRole(['patient']), async (req, res, next) => {
    try {
      res.json({ success: true, data: await getPinStatus(req.user!.userId) });
    } catch (error) {
      next(error);
    }
  });

  router.put('/pin', requireAuth, requireRole(['patient']), auditActivity, async (req, res, next) => {
    try {
      const parsed = pinBody.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid request', parsed.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
      }
      res.json({ success: true, data: await setPin(req.user!.userId, parsed.data.pin) });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/pin', requireAuth, requireRole(['patient']), auditActivity, async (req, res, next) => {
    try {
      res.json({ success: true, data: await removePin(req.user!.userId) });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
