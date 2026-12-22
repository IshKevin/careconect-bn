import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { config } from '../config/env';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { callPartner, getPartner, PartnerCallError, presentPartner, rows, verifyPartnerCallback } from './partner-client.service';

// CC13: asking an outside emergency responder for help.
//
// Only partners a super admin has approved (with the agreement recorded) can be asked. A phone
// partner is called by the IsanoMed responder, who records what the partner said; an API partner
// is asked through isanomed-contracts dispatch v1 and answers through signed calls.
//
// IsanoMed never says help was sent unless the partner confirmed it: "dispatch_confirmed" needs a
// confirmation from the partner's signed call or a reference the partner gave on the phone, and
// that is the only state the patient is told "help is on the way" for. Everything else tells the
// patient to keep calling the emergency number themselves.

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const LIVE = ['requested', 'acknowledged', 'dispatch_confirmed'];

type Actor = { userId: string; isAdmin: boolean };

const present = (r: Record<string, unknown>) => ({
  dispatchId: String(r.dispatch_id),
  caseId: String(r.case_id),
  partnerId: String(r.partner_id),
  partnerName: r.partner_name as string,
  partnerChannel: r.partner_channel as 'api' | 'phone',
  partnerPhone: (r.partner_phone as string) ?? null,
  status: r.status as string,
  requestedAt: iso(r.requested_at),
  partnerReference: (r.partner_reference as string) ?? null,
  confirmationSource: (r.confirmation_source as string) ?? null,
  confirmedAt: iso(r.confirmed_at),
  etaMinutes: (r.eta_minutes as number) ?? null,
  lastError: (r.last_error as string) ?? null,
});

const select = sql`SELECT d.*, p.name AS partner_name, p.channel AS partner_channel, p.contact_phone AS partner_phone
  FROM emergency_dispatches d JOIN integration_partners p ON p.partner_id = d.partner_id`;

const load = async (dispatchId: string) => {
  const [r] = await rows(sql`${select} WHERE d.dispatch_id = ${dispatchId}`);
  if (!r) throw new NotFoundError('Dispatch request');
  return present(r);
};

const event = (dispatchId: string, to: string, source: 'staff' | 'partner_api' | 'system', actorUserId: string | null, detail: Record<string, unknown> = {}) =>
  rows(sql`INSERT INTO emergency_dispatch_events (dispatch_id, to_status, source, detail, actor_user_id) VALUES (${dispatchId}, ${to}, ${source}, ${JSON.stringify(detail)}::jsonb, ${actorUserId})`);

const loadCase = async (caseId: string) => {
  const [c] = await rows(sql`SELECT case_id, patient_user_id, level, status, owner_user_id, location FROM emergency_cases WHERE case_id = ${caseId}`);
  if (!c) throw new NotFoundError('Emergency');
  return c;
};

const assertHandles = (c: Record<string, unknown>, actor: Actor) => {
  if (!c.owner_user_id) throw new ConflictError('Acknowledge the emergency first');
  if (c.owner_user_id !== actor.userId && !actor.isAdmin) throw new AuthorizationError('Only the responder handling this emergency can do this');
};

/** Approved responders a responder can ask for help. */
export const availableDispatchPartners = async () =>
  (await rows(sql`SELECT * FROM integration_partners WHERE kind = 'emergency_dispatch' AND status = 'active' ORDER BY name`)).map((r) => {
    const p = presentPartner(r);
    return { partnerId: p.partnerId, name: p.name, channel: p.channel, contactPhone: p.contactPhone, connected: p.channel === 'phone' || p.secretConfigured };
  });

export const caseDispatches = async (caseId: string) => (await rows(sql`${select} WHERE d.case_id = ${caseId} ORDER BY d.requested_at`)).map(present);

export const requestDispatch = async (caseId: string, actor: Actor, partnerId: string) => {
  const c = await loadCase(caseId);
  if (!['open', 'acknowledged', 'escalated'].includes(c.status as string)) throw new ConflictError('This emergency is closed');
  assertHandles(c, actor);
  const partner = await getPartner(partnerId, 'emergency_dispatch');
  if (partner.status !== 'active') throw new ConflictError('This responder is not an approved partner');
  const dispatchId = randomUUID();
  try {
    await rows(sql`INSERT INTO emergency_dispatches (dispatch_id, case_id, partner_id, requested_by) VALUES (${dispatchId}, ${caseId}, ${partnerId}, ${actor.userId})`);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('This responder has already been asked for this emergency');
    throw error;
  }
  await event(dispatchId, 'requested', 'staff', actor.userId, { channel: partner.channel });
  if (partner.channel === 'phone') return load(dispatchId); // the responder calls and records the answer

  const [p] = await rows(sql`SELECT u.phone_number, a.date_of_birth, a.gender FROM users u LEFT JOIN user_profiles a ON a.user_id = u.user_id WHERE u.user_id = ${c.patient_user_id}`);
  try {
    const answer = await callPartner(partner, 'dispatch', {
      requestId: dispatchId,
      dispatchId,
      level: c.level,
      location: c.location ?? null,
      contactPhone: p?.phone_number ?? null,
      sex: ['male', 'female'].includes(p?.gender as string) ? p.gender : null,
      callbackUrl: config.publicApiUrl ? `${config.publicApiUrl}/api/v1/integrations/emergency/${partnerId}/events` : null,
    });
    const ref = typeof answer.reference === 'string' && answer.reference.length > 0 && answer.reference.length <= 200 ? answer.reference : null;
    if (answer.status === 'received' && ref) {
      await rows(sql`UPDATE emergency_dispatches SET status = 'acknowledged', partner_reference = ${ref}, updated_at = now() WHERE dispatch_id = ${dispatchId}`);
      await event(dispatchId, 'acknowledged', 'partner_api', null, { reference: ref });
    } else if (answer.status === 'declined') {
      await rows(sql`UPDATE emergency_dispatches SET status = 'declined', partner_reference = ${ref}, updated_at = now() WHERE dispatch_id = ${dispatchId}`);
      await event(dispatchId, 'declined', 'partner_api', null, { reference: ref });
    } else {
      throw new PartnerCallError(`${partner.name} answered outside the agreed format`, 'bad_response');
    }
  } catch (error) {
    if (!(error instanceof PartnerCallError)) throw error;
    await rows(sql`UPDATE emergency_dispatches SET status = 'failed', last_error = ${error.message}, updated_at = now() WHERE dispatch_id = ${dispatchId}`);
    await event(dispatchId, 'failed', 'system', null, { error: error.message });
  }
  return load(dispatchId);
};

/** The responder records what a phone partner said. A confirmation needs the partner's reference. */
export const recordPhoneOutcome = async (dispatchId: string, actor: Actor, input: { outcome: 'dispatch_confirmed' | 'declined'; partnerReference?: string; etaMinutes?: number; note?: string }) => {
  const d = await load(dispatchId);
  assertHandles(await loadCase(d.caseId), actor);
  if (d.partnerChannel !== 'phone') throw new ConflictError('This responder answers through its own connection');
  if (!['requested', 'acknowledged'].includes(d.status)) throw new ConflictError(`This request is already ${d.status}`);
  const ref = input.partnerReference?.trim();
  if (input.outcome === 'dispatch_confirmed' && !ref) throw new ValidationError('Record the reference the responder gave for the dispatch');
  if (input.outcome === 'declined' && !input.note?.trim()) throw new ValidationError('Say what the responder said');
  await rows(sql`UPDATE emergency_dispatches SET status = ${input.outcome}, partner_reference = ${ref ?? null},
    confirmation_source = ${input.outcome === 'dispatch_confirmed' ? 'phone_call' : null}, confirmed_by = ${input.outcome === 'dispatch_confirmed' ? actor.userId : null},
    confirmed_at = ${input.outcome === 'dispatch_confirmed' ? sql`now()` : null}, eta_minutes = ${input.etaMinutes ?? null}, updated_at = now()
    WHERE dispatch_id = ${dispatchId}`);
  await event(dispatchId, input.outcome, 'staff', actor.userId, { reference: ref ?? null, note: input.note ?? null, etaMinutes: input.etaMinutes ?? null });
  return load(dispatchId);
};

export const cancelDispatch = async (dispatchId: string, actor: Actor, reason: string) => {
  const d = await load(dispatchId);
  assertHandles(await loadCase(d.caseId), actor);
  if (!reason || reason.trim().length < 5) throw new ValidationError('Say why');
  if (!LIVE.includes(d.status)) throw new ConflictError(`This request is already ${d.status}`);
  if (d.partnerChannel === 'api' && d.status !== 'requested') {
    // Tell the partner; whatever it answers, the request is no longer live on our side.
    try {
      await callPartner(await getPartner(d.partnerId), 'dispatch/cancel', { dispatchId, reason: reason.trim() });
    } catch {
      /* recorded below as cancelled by IsanoMed; the responder must also phone the partner */
    }
  }
  await rows(sql`UPDATE emergency_dispatches SET status = 'cancelled', updated_at = now() WHERE dispatch_id = ${dispatchId}`);
  await event(dispatchId, 'cancelled', 'staff', actor.userId, { reason: reason.trim() });
  return load(dispatchId);
};

const PARTNER_MOVES: Record<string, string[]> = {
  acknowledged: ['requested'],
  dispatch_confirmed: ['requested', 'acknowledged'],
  declined: ['requested', 'acknowledged'],
  cancelled: ['requested', 'acknowledged', 'dispatch_confirmed'],
};

/** A signed call from an API partner about one of its requests. */
export const partnerDispatchEvent = async (partnerId: string, headers: { timestamp?: string; signature?: string }, rawBody: string, body: Record<string, unknown>) => {
  await verifyPartnerCallback(partnerId, 'emergency_dispatch', headers, rawBody, body.nonce);
  const status = String(body.status ?? '');
  if (!PARTNER_MOVES[status]) throw new ValidationError('Unknown status');
  const ref = typeof body.reference === 'string' ? body.reference.trim().slice(0, 200) : '';
  if (status === 'dispatch_confirmed' && !ref) throw new ValidationError('A confirmation needs the partner reference');
  const eta = body.etaMinutes === undefined || body.etaMinutes === null ? null : Number(body.etaMinutes);
  if (eta !== null && (!Number.isInteger(eta) || eta < 0 || eta > 600)) throw new ValidationError('Bad etaMinutes');
  const [d] = await rows(sql`SELECT status FROM emergency_dispatches WHERE dispatch_id = ${String(body.dispatchId ?? '')}::uuid AND partner_id = ${partnerId}`).catch(() => []);
  if (!d) throw new NotFoundError('Dispatch request');
  if (!PARTNER_MOVES[status].includes(d.status as string)) throw new ConflictError(`Cannot move from ${d.status} to ${status}`);
  await rows(sql`UPDATE emergency_dispatches SET status = ${status}, partner_reference = coalesce(${ref || null}, partner_reference),
    confirmation_source = ${status === 'dispatch_confirmed' ? 'partner_api' : sql`confirmation_source`},
    confirmed_at = ${status === 'dispatch_confirmed' ? sql`now()` : sql`confirmed_at`}, eta_minutes = coalesce(${eta}, eta_minutes), updated_at = now()
    WHERE dispatch_id = ${String(body.dispatchId)}`);
  await event(String(body.dispatchId), status, 'partner_api', null, { reference: ref || null, etaMinutes: eta });
  return { received: true };
};

/** What the patient is told. Only a confirmed dispatch says help is coming. */
export const patientDispatchView = async (caseId: string) =>
  (await caseDispatches(caseId))
    .filter((d) => d.status === 'dispatch_confirmed' || d.status === 'requested' || d.status === 'acknowledged')
    .map((d) =>
      d.status === 'dispatch_confirmed'
        ? { responder: d.partnerName, confirmed: true, confirmedAt: d.confirmedAt, etaMinutes: d.etaMinutes, message: `${d.partnerName} confirmed that help has been sent.` }
        : { responder: d.partnerName, confirmed: false, confirmedAt: null, etaMinutes: null, message: `IsanoMed has asked ${d.partnerName} for help. This is not confirmed yet: keep calling the emergency number if you can.` },
    );

/** Close-case rule: "ambulance sent" needs a confirmed dispatch or the reference the responder was given. */
export const assertDispatchConfirmed = async (caseId: string, confirmationReference?: string) => {
  const [d] = await rows(sql`SELECT 1 FROM emergency_dispatches WHERE case_id = ${caseId} AND status = 'dispatch_confirmed' LIMIT 1`);
  if (d) return { via: 'dispatch' as const };
  if (confirmationReference?.trim()) return { via: 'reference' as const, reference: confirmationReference.trim() };
  throw new ValidationError('Record the ambulance dispatch (or the reference the ambulance service gave) before closing with "ambulance sent"');
};
