import rateLimit from 'express-rate-limit';
import { createHash } from 'crypto';
import { config } from '../config/env';

// Brute-force protection for credential endpoints, keyed by client IP.
export const authRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again in 15 minutes.' } },
});

// Login: only failed attempts count, so password guessing is still stopped, while many people signing in
// from one network (an office, or a room trying the demo accounts) are not locked out.
export const loginRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many failed sign-in attempts. Try again in 15 minutes.' } },
});

// Asking for an SMS sign-in code costs a text message: a tighter per-IP limit than other auth routes.
// Per-number and per-IP limits are also counted in the database (phone-auth.service).
export const phoneCodeRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many codes asked for. Try again in 15 minutes.' } },
});

// Payment initiation, keyed by the signed-in user (falls back to IP).
export const paymentRateLimit = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.userId ?? req.ip ?? 'unknown',
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many payment attempts. Try again later.' } },
});

// Section 15 (IN14): a ceiling on every API route, against scraping and runaway clients. Signed-in
// callers are counted per access token (hashed; never stored), so people sharing one network are not
// limited together; others per IP. Provider callbacks, health and metrics are not limited here.
// USSD callbacks come from the provider's few addresses for every caller; they have their own checks.
const EXEMPT = [/^\/health$/, /^\/metrics$/, /\/webhooks?\//, /\/ussd\/africastalking/];
export const apiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: () => config.apiRateLimitPerMinute,
  skip: (req) => config.apiRateLimitPerMinute === 0 || EXEMPT.some((re) => re.test(req.path)),
  keyGenerator: (req) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return `t:${createHash('sha256').update(auth.slice(7)).digest('hex').slice(0, 32)}`;
    return `ip:${req.ip ?? 'unknown'}`;
  },
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Slow down and try again in a minute.' } },
});
