import { sql } from 'drizzle-orm';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { getPartner, presentPartner, rows, type PartnerKind } from './partner-client.service';
import { assertStepUp } from './settings.service';

// Section 13: the register of approved outside partners. A partner is recorded as a draft by an
// admin. Only a super admin, re-entering their password, can make it active, and only with the
// signed agreement's reference: from then on IsanoMed may call it (or, for a phone partner, ask
// responders to call it). Suspending stops all use at once. The secret is a server setting named
// by secret_env; this register only says which one.

type Actor = { userId: string; userType: string };
const KINDS: PartnerKind[] = ['insurance_eligibility', 'identity', 'emergency_dispatch'];

export const listPartners = async (kind?: PartnerKind) =>
  (await rows(sql`SELECT * FROM integration_partners WHERE ${kind ? sql`kind = ${kind}` : sql`true`} ORDER BY kind, name`)).map(presentPartner);

export interface PartnerInput {
  kind?: PartnerKind;
  name?: string;
  channel?: 'api' | 'phone';
  endpoint?: string | null;
  secretEnv?: string | null;
  contactPhone?: string | null;
}

const checkShape = (p: { kind: string; channel: string; endpoint: string | null; secretEnv: string | null; contactPhone: string | null }) => {
  if (!KINDS.includes(p.kind as PartnerKind)) throw new ValidationError('Unknown partner kind');
  if (p.channel === 'phone' && p.kind !== 'emergency_dispatch') throw new ValidationError('Only emergency responders can be phone partners');
  if (p.channel === 'phone' && !p.contactPhone) throw new ValidationError('A phone partner needs its phone number');
  if (p.endpoint && !/^https:\/\/[^\s]+$/.test(p.endpoint)) throw new ValidationError('The address must start with https://');
  if (p.secretEnv && !/^[A-Z][A-Z0-9_]{2,99}$/.test(p.secretEnv)) throw new ValidationError('The secret setting name must be like PARTNER_X_SECRET');
};

export const createPartner = async (actor: Actor, input: PartnerInput) => {
  const p = {
    kind: input.kind!,
    name: input.name?.trim() ?? '',
    channel: input.channel ?? 'api',
    endpoint: input.endpoint?.trim() || null,
    secretEnv: input.secretEnv?.trim() || null,
    contactPhone: input.contactPhone?.trim() || null,
  };
  if (p.name.length < 2) throw new ValidationError('Name the partner');
  checkShape(p);
  try {
    const [r] = await rows(sql`
      INSERT INTO integration_partners (kind, name, channel, endpoint, secret_env, contact_phone, created_by)
      VALUES (${p.kind}, ${p.name}, ${p.channel}, ${p.endpoint}, ${p.secretEnv}, ${p.contactPhone}, ${actor.userId}) RETURNING *`);
    return presentPartner(r);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('A partner of this kind with this name already exists');
    throw error;
  }
};

/** Changes to how a partner is reached send it back to draft: it must be approved again. */
export const updatePartner = async (partnerId: string, input: PartnerInput) => {
  const current = await getPartner(partnerId);
  const next = {
    kind: current.kind,
    name: input.name?.trim() ?? current.name,
    channel: input.channel ?? current.channel,
    endpoint: input.endpoint !== undefined ? input.endpoint?.trim() || null : current.endpoint,
    secretEnv: input.secretEnv !== undefined ? input.secretEnv?.trim() || null : current.secretEnv,
    contactPhone: input.contactPhone !== undefined ? input.contactPhone?.trim() || null : current.contactPhone,
  };
  checkShape(next);
  const connectionChanged = next.channel !== current.channel || next.endpoint !== current.endpoint || next.secretEnv !== current.secretEnv || next.contactPhone !== current.contactPhone;
  const [r] = await rows(sql`
    UPDATE integration_partners SET name = ${next.name}, channel = ${next.channel}, endpoint = ${next.endpoint}, secret_env = ${next.secretEnv},
      contact_phone = ${next.contactPhone},
      ${connectionChanged && current.status === 'active' ? sql`status = 'draft', status_reason = 'Connection details changed; approve again',` : sql``}
      updated_at = now()
    WHERE partner_id = ${partnerId} RETURNING *`);
  return presentPartner(r);
};

export const activatePartner = async (actor: Actor, partnerId: string, input: { agreementReference: string; password?: string }) => {
  if (actor.userType !== 'super_admin') throw new AuthorizationError('Only a super admin approves an outside partner');
  await assertStepUp(actor.userId, input.password);
  const ref = input.agreementReference?.trim();
  if (!ref || ref.length < 3) throw new ValidationError('Give the reference of the signed agreement');
  const p = await getPartner(partnerId);
  if (p.status === 'active') throw new ConflictError('This partner is already active');
  if (p.channel === 'api' && (!p.endpoint || !p.secretEnv)) throw new ConflictError('An API partner needs its address and secret setting first');
  const [r] = await rows(sql`
    UPDATE integration_partners SET status = 'active', status_reason = NULL, agreement_reference = ${ref}, agreement_approved_by = ${actor.userId},
      agreement_approved_at = now(), updated_at = now() WHERE partner_id = ${partnerId} RETURNING *`);
  return presentPartner(r);
};

export const suspendPartner = async (partnerId: string, reason: string) => {
  if (!reason || reason.trim().length < 5) throw new ValidationError('Say why');
  const [r] = await rows(sql`UPDATE integration_partners SET status = 'suspended', status_reason = ${reason.trim()}, updated_at = now()
    WHERE partner_id = ${partnerId} AND status <> 'suspended' RETURNING *`);
  if (!r) throw new NotFoundError('Active or draft partner');
  return presentPartner(r);
};
