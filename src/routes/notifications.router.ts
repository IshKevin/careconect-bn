import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { config } from '../config/env';
import { requireAuth, requireRole } from '../middleware/authMiddleware';
import { auditActivity } from '../middleware/auditMiddleware';
import { authRateLimit } from '../middleware/rateLimit';
import { AuthenticationError, ValidationError } from '../utils/errors';
import {
  acknowledgeDelivery,
  confirmPhone,
  deliverySummary,
  getPreferences,
  handleSmsReport,
  listDeliveries,
  listDevices,
  listInbox,
  markAllRead,
  markRead,
  registerDevice,
  removeDevice,
  retryDelivery,
  setPreference,
  startPhoneVerification,
} from '../services/notify.service';

// Section 14. Mounted at /api/v1:
//   /notifications/...                inbox, preferences, push devices (any signed-in person)
//   /users/me/phone-verification      confirm a phone number by SMS code
//   /admin/notifications/...          delivery monitoring (admins)
//   /webhooks/sms/africastalking/:token   SMS delivery reports (provider, secret in the path)

const uuid = z.string().uuid();
const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ValidationError('Invalid request', result.error.errors.map((e) => ({ field: e.path.join('.'), message: e.message })));
  }
  return result.data;
};
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).then((data) => res.json({ success: true, data }), next);
const me = (req: Request) => req.user!.userId;
const admin = [requireAuth, requireRole(['admin', 'super_admin'])];

export const notificationsRouter = Router();
const r = notificationsRouter;

// ---- inbox
r.get('/notifications', requireAuth, wrap((req) => {
  const q = parse(z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
  return listInbox(me(req), { unreadOnly: q.unread === 'true', limit: q.limit });
}));
r.post('/notifications/read-all', requireAuth, wrap((req) => markAllRead(me(req))));
r.post('/notifications/:notificationId/read', requireAuth, wrap((req) => markRead(me(req), parse(uuid, req.params.notificationId))));

// ---- preferences (NT04)
r.get('/notifications/preferences', requireAuth, wrap((req) => getPreferences(me(req))));
r.put('/notifications/preferences', requireAuth, auditActivity, wrap((req) =>
  setPreference(me(req), parse(z.object({ category: z.string().max(20), channel: z.enum(['email', 'sms', 'push']), enabled: z.boolean() }), req.body) as { category: string; channel: string; enabled: boolean })));

// ---- push devices (NT01)
r.get('/notifications/devices', requireAuth, wrap((req) => listDevices(me(req))));
r.post('/notifications/devices', requireAuth, wrap((req) =>
  registerDevice(me(req), parse(z.object({ token: z.string().min(10).max(200), platform: z.enum(['ios', 'android']), appVersion: z.string().max(30).optional() }), req.body) as { token: string; platform: 'ios' | 'android'; appVersion?: string })));
r.delete('/notifications/devices', requireAuth, wrap((req) => removeDevice(me(req), parse(z.object({ token: z.string().min(10).max(200) }), req.body).token)));

// ---- phone confirmation (NT02, NT03)
r.post('/users/me/phone-verification', requireAuth, authRateLimit, auditActivity, wrap((req) => startPhoneVerification(me(req))));
r.post('/users/me/phone-verification/confirm', requireAuth, authRateLimit, auditActivity, wrap((req) =>
  confirmPhone(me(req), parse(z.object({ code: z.string().trim() }), req.body).code)));

// ---- delivery monitoring (NT06)
r.get('/admin/notifications/summary', ...admin, wrap(() => deliverySummary()));
r.get('/admin/notifications/deliveries', ...admin, wrap((req) => {
  const q = parse(z.object({
    status: z.enum(['queued', 'sending', 'accepted', 'delivered', 'failed', 'skipped', 'cancelled']).optional(),
    channel: z.enum(['email', 'sms', 'push']).optional(),
    urgent: z.enum(['true', 'false']).optional(),
    unresolved: z.enum(['true', 'false']).optional(),
    userId: uuid.optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }), req.query);
  return listDeliveries({ status: q.status, channel: q.channel, urgentOnly: q.urgent === 'true', unresolvedOnly: q.unresolved === 'true', userId: q.userId, limit: q.limit });
}));
r.post('/admin/notifications/deliveries/:deliveryId/retry', ...admin, auditActivity, wrap((req) =>
  retryDelivery(me(req), parse(uuid, req.params.deliveryId), parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {}).note)));
r.post('/admin/notifications/deliveries/:deliveryId/acknowledge', ...admin, auditActivity, wrap((req) =>
  acknowledgeDelivery(me(req), parse(uuid, req.params.deliveryId), parse(z.object({ note: z.string().trim().min(3).max(500) }), req.body).note)));

// ---- SMS delivery reports. The provider does not sign them, so the address carries a secret.
r.post('/webhooks/sms/africastalking/:token', (req: Request, res: Response, next: NextFunction) => {
  const expected = config.notifications.sms.webhookToken;
  const given = Buffer.from(String(req.params.token));
  if (!expected || given.length !== Buffer.byteLength(expected) || !timingSafeEqual(given, Buffer.from(expected))) {
    return next(new AuthenticationError('Unknown delivery report address'));
  }
  handleSmsReport((req.body ?? {}) as Record<string, unknown>).then(() => res.status(200).send('ok'), next);
});
