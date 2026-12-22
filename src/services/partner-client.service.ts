import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { AuthenticationError, AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';

// Section 13: calls to and from approved outside partners (insurers' eligibility services,
// identity providers, emergency responders).
//
// The wire format is IsanoMed's own (isanomed-contracts/schemas/integrations). A partner, or a
// gateway in front of it, implements it under a signed agreement. Every call is signed with
// HMAC-SHA256 over "<timestamp>.<body>" using the partner's secret, which lives in a server
// setting named by the partner record and never in the database.
//
// A partner that is not active, has no secret configured, times out or answers with anything
// outside the contract gives an error. Callers record errors as errors, never as success.

export type PartnerKind = 'insurance_eligibility' | 'identity' | 'emergency_dispatch';

export interface Partner {
  partnerId: string;
  kind: PartnerKind;
  name: string;
  channel: 'api' | 'phone';
  endpoint: string | null;
  secretEnv: string | null;
  contactPhone: string | null;
  agreementReference: string | null;
  agreementApprovedAt: string | null;
  status: 'draft' | 'active' | 'suspended';
  statusReason: string | null;
  secretConfigured: boolean;
  createdAt: string;
}

export class PartnerCallError extends Error {
  constructor(
    message: string,
    public readonly kind: 'not_configured' | 'unreachable' | 'bad_response' | 'refused',
  ) {
    super(message);
  }
}

const MAX_SKEW_SECONDS = 300;
const timeoutMs = () => config.partnerTimeoutMs;

/** Raw SQL helper for the section 13 tables. */
export const rows = async <T = Record<string, unknown>>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

const secretFor = (secretEnv: string | null): string | null => {
  const value = secretEnv ? process.env[secretEnv] : undefined;
  return value && value.length >= 32 ? value : null;
};

export const presentPartner = (r: Record<string, unknown>): Partner => ({
  partnerId: String(r.partner_id),
  kind: r.kind as PartnerKind,
  name: String(r.name),
  channel: r.channel as Partner['channel'],
  endpoint: (r.endpoint as string) ?? null,
  secretEnv: (r.secret_env as string) ?? null,
  contactPhone: (r.contact_phone as string) ?? null,
  agreementReference: (r.agreement_reference as string) ?? null,
  agreementApprovedAt: iso(r.agreement_approved_at),
  status: r.status as Partner['status'],
  statusReason: (r.status_reason as string) ?? null,
  secretConfigured: Boolean(secretFor((r.secret_env as string) ?? null)),
  createdAt: iso(r.created_at)!,
});

export const getPartner = async (partnerId: string, kind?: PartnerKind): Promise<Partner> => {
  const [r] = await rows(sql`SELECT * FROM integration_partners WHERE partner_id = ${partnerId}`);
  if (!r || (kind && r.kind !== kind)) throw new NotFoundError('Partner not found');
  return presentPartner(r);
};

/** True only for an active API partner whose secret is configured on this server. */
export const partnerUsable = (partner: Partner) =>
  partner.status === 'active' && partner.channel === 'api' && Boolean(partner.endpoint) && partner.secretConfigured;

export const sign = (secret: string, timestamp: string, body: string) => createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Signed POST to a partner. Returns the parsed JSON object, or throws PartnerCallError. */
export const callPartner = async (partner: Partner, path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
  if (partner.status !== 'active') throw new PartnerCallError(`${partner.name} is not an active partner`, 'not_configured');
  const secret = secretFor(partner.secretEnv);
  if (partner.channel !== 'api' || !partner.endpoint || !secret) {
    throw new PartnerCallError(`${partner.name} has no working connection configured on this server`, 'not_configured');
  }
  const body = JSON.stringify({ ...payload, requestId: payload.requestId ?? randomUUID() });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  let res: globalThis.Response;
  try {
    const base = partner.endpoint.endsWith('/') ? partner.endpoint : `${partner.endpoint}/`;
    res = await fetch(new URL(path, base), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-IsanoMed-Timestamp': timestamp,
        'X-IsanoMed-Signature': `sha256=${sign(secret, timestamp, body)}`,
      },
      body,
      signal: controller.signal,
    });
  } catch (error) {
    logger.warn('Partner call failed', { partnerId: partner.partnerId, error: (error as Error).message });
    throw new PartnerCallError(`${partner.name} could not be reached`, 'unreachable');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 401 || res.status === 403) throw new PartnerCallError(`${partner.name} refused the request`, 'refused');
  if (!res.ok) throw new PartnerCallError(`${partner.name} answered with an error (${res.status})`, 'bad_response');
  try {
    const json = (await res.json()) as unknown;
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('not an object');
    return json as Record<string, unknown>;
  } catch {
    throw new PartnerCallError(`${partner.name} answered with something that is not valid`, 'bad_response');
  }
};

/**
 * Checks a signed call from a partner: an active partner of the right kind, a recent timestamp, a
 * valid signature and a nonce not seen before. Throws on anything else.
 */
export const verifyPartnerCallback = async (
  partnerId: string,
  kind: PartnerKind,
  headers: { timestamp?: string; signature?: string },
  rawBody: string,
  nonce: unknown,
): Promise<Partner> => {
  let partner: Partner;
  try {
    partner = await getPartner(partnerId, kind);
  } catch {
    throw new AuthenticationError('Unknown partner');
  }
  const secret = secretFor(partner.secretEnv);
  if (partner.status !== 'active' || !secret) throw new AuthorizationError('This partner is not active');
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > MAX_SKEW_SECONDS) throw new AuthenticationError('Stale or missing timestamp');
  const given = Buffer.from((headers.signature ?? '').replace(/^sha256=/, ''), 'hex');
  const expected = Buffer.from(sign(secret, String(headers.timestamp), rawBody), 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new AuthenticationError('Bad signature');
  if (typeof nonce !== 'string' || nonce.length < 8 || nonce.length > 100) throw new ValidationError('A nonce is required');
  const inserted = await rows(sql`INSERT INTO partner_callback_nonces (partner_id, nonce) VALUES (${partnerId}, ${nonce}) ON CONFLICT DO NOTHING RETURNING nonce`);
  if (!inserted.length) throw new ConflictError('This call was already received');
  return partner;
};
