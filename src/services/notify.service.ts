import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { emailService } from './email.service';
import { maskEmail } from './delivery-ledger';
import { beat, registerWorker } from './worker-heartbeat';
import { maskPhone, parseSmsReport, sendSms, smsConfigured } from './channels/sms';
import { isExpoToken, maskToken, pushConfigured, pushReceipts, sendPush } from './channels/push';
import {
  CATEGORIES,
  CATEGORY_POLICY,
  CHANNELS,
  TEMPLATES,
  fill,
  textsFor,
  type Channel,
  type NotificationCategory,
  type NotificationTemplate,
} from './notification-templates';
import { webLink } from './site-url';

// Section 14: the notification layer.
//
// notify() writes the in-app notice first (it is the inbox and never depends on a provider), then
// one delivery per channel the person can receive and has not switched off. Each delivery is sent
// straight away and, if the provider fails, retried by the worker with growing gaps. A delivery
// is claimed with a conditional update before sending, and dedupe keys are unique, so the same
// message is never sent twice. A delivery interrupted mid-send is marked failed, not re-sent:
// re-sending an SMS that may already have arrived is an operator's decision (NT02, NT07).
//
// Where sending happens (NOTIFICATIONS_DELIVERY): 'inline' (default) sends from this process and
// runs the worker here; 'external' leaves queued deliveries to isanomed-notifications, which runs
// this same file (vendored) as its worker, and only wakes it. Sends whose caller waits for the
// result (sendNow, an admin's retry) always happen here. Several workers may run at once, in any
// mix of processes, without sending anything twice (IN12):
//   1. claimDue() leases a batch: FOR UPDATE SKIP LOCKED picks rows no other worker is picking, and
//      moves their next_attempt_at forward by the lease, so nobody else sees them as due. A worker
//      that dies holding a lease has sent nothing; the rows become due again when it runs out.
//   2. processDelivery() moves one row from queued to sending only if it still holds that lease
//      (or, without a lease, if the row is due). Only then is the provider called.
//   3. A row left in 'sending' (the worker died during the provider call) is marked failed after
//      SENDING_STALE_MINUTES and escalated if urgent, never sent again automatically.
//
// Urgent deliveries that fail for good are escalated to admins and to service monitoring (NT06).
// Content and full addresses are dropped once a delivery is final; failed ones keep them until an
// operator retries or acknowledges them.

const RETRY_GAPS_SECONDS = [30, 120, 600];
const SENDING_STALE_MINUTES = 5;
const CLAIM_BATCH = 20;
const CLAIM_BATCHES_PER_RUN = 5;
/** isanomed-notifications listens on this channel to start a run as soon as something is queued. */
export const WAKE_CHANNEL = 'notification_deliveries_queued';
const PUSH_RECEIPT_DELAY_MINUTES = 15;
const PHONE_CODE_MINUTES = 10;
const PHONE_CODES_PER_HOUR = 5;
const PHONE_CODE_TRIES = 5;

const rows = async <T = Record<string, unknown>>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

const NO_ESCALATION = Object.values(TEMPLATES).filter((t) => t.noEscalation).map((t) => t.name);
const notEscalated = NO_ESCALATION.length ? sql`template NOT IN (${sql.join(NO_ESCALATION.map((n) => sql`${n}`), sql`, `)})` : sql`true`;

const template = (name: string): NotificationTemplate => {
  const t = TEMPLATES[name];
  if (!t) throw new Error(`Unknown notification template ${name}`);
  return t;
};

// ------------------------------------------------------------------ recipients and preferences

interface Recipient {
  userId: string;
  active: boolean;
  email: string | null;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  language: string;
  devices: { deviceId: string; token: string }[];
}

const loadRecipient = async (userId: string): Promise<Recipient | null> => {
  const [u] = await rows(sql`
    SELECT u.user_id, u.account_status, u.email, u.email_verified, u.phone_number, u.phone_verified, coalesce(pp.language, 'en') AS language
    FROM users u LEFT JOIN patients p ON p.user_id = u.user_id LEFT JOIN patient_preferences pp ON pp.patient_id = p.patient_id
    WHERE u.user_id = ${userId}`);
  if (!u) return null;
  const devices = await rows<{ device_id: string; token: string }>(sql`SELECT device_id, token FROM push_devices WHERE user_id = ${userId} AND disabled_at IS NULL`);
  return {
    userId,
    active: u.account_status === 'active',
    email: (u.email as string) ?? null,
    emailVerified: Boolean(u.email_verified),
    phone: (u.phone_number as string) ?? null,
    phoneVerified: Boolean(u.phone_verified),
    language: String(u.language),
    devices: devices.map((d) => ({ deviceId: d.device_id, token: d.token })),
  };
};

const preferenceMap = async (userId: string) => {
  const prefs = await rows<{ category: string; channel: string; enabled: boolean }>(sql`SELECT category, channel, enabled FROM notification_preferences WHERE user_id = ${userId}`);
  return new Map(prefs.map((p) => [`${p.category}:${p.channel}`, p.enabled]));
};

const wants = (prefs: Map<string, boolean>, category: NotificationCategory, channel: Channel) => {
  const policy = CATEGORY_POLICY[category];
  if (policy.mandatory) return true;
  return prefs.get(`${category}:${channel}`) ?? policy.defaults[channel];
};

/** NT04: the person's choices, with what is fixed by policy and what they can receive at all. */
export const getPreferences = async (userId: string) => {
  const r = await loadRecipient(userId);
  if (!r) throw new NotFoundError('User');
  const prefs = await preferenceMap(userId);
  return {
    channels: {
      email: { available: Boolean(r.email && r.emailVerified), reason: r.email && r.emailVerified ? null : 'Confirm your email address to get emails' },
      sms: {
        available: smsConfigured() && Boolean(r.phone && r.phoneVerified),
        reason: !smsConfigured() ? 'Text messages are not available yet' : r.phone && r.phoneVerified ? null : 'Confirm your phone number to get text messages',
      },
      push: {
        available: pushConfigured() && r.devices.length > 0,
        reason: !pushConfigured() ? 'Phone alerts are not available yet' : r.devices.length ? null : 'Install the IsanoMed app and allow notifications',
      },
    },
    categories: CATEGORIES.map((category) => ({
      category,
      label: CATEGORY_POLICY[category].label,
      mandatory: CATEGORY_POLICY[category].mandatory,
      channels: Object.fromEntries(CHANNELS.map((channel) => [channel, wants(prefs, category, channel)])) as Record<Channel, boolean>,
    })),
  };
};

export const setPreference = async (userId: string, input: { category: string; channel: string; enabled: boolean }) => {
  if (!CATEGORIES.includes(input.category as NotificationCategory)) throw new ValidationError('Unknown category');
  if (!CHANNELS.includes(input.channel as Channel)) throw new ValidationError('Unknown channel');
  if (CATEGORY_POLICY[input.category as NotificationCategory].mandatory) {
    throw new ConflictError('These messages are always sent, so they cannot be switched off');
  }
  await rows(sql`
    INSERT INTO notification_preferences (user_id, category, channel, enabled) VALUES (${userId}, ${input.category}, ${input.channel}, ${input.enabled})
    ON CONFLICT (user_id, category, channel) DO UPDATE SET enabled = excluded.enabled, updated_at = now()`);
  return getPreferences(userId);
};

// ------------------------------------------------------------------ creating notifications

interface DeliveryDraft {
  notificationId: string | null;
  userId: string | null;
  label: string | null;
  channel: Channel;
  tpl: NotificationTemplate;
  destination: string | null;
  masked: string | null;
  payload: Record<string, unknown> | null;
  status: 'queued' | 'skipped';
  detail: string | null;
  dedupeKey: string;
}

const insertDelivery = async (d: DeliveryDraft) => {
  const [row] = await rows<{ delivery_id: string }>(sql`
    INSERT INTO notification_deliveries (notification_id, user_id, recipient_label, channel, template, category, urgency, destination, destination_masked,
      payload, status, detail, dedupe_key, max_attempts)
    VALUES (${d.notificationId}, ${d.userId}, ${d.label}, ${d.channel}, ${d.tpl.name}, ${d.tpl.category}, ${d.tpl.urgency}, ${d.destination}, ${d.masked},
      ${d.payload ? JSON.stringify(d.payload) : null}::jsonb, ${d.status}, ${d.detail}, ${d.dedupeKey}, 4)
    ON CONFLICT (dedupe_key) DO NOTHING RETURNING delivery_id`);
  return row?.delivery_id ?? null;
};

const surfaces = (tpl: NotificationTemplate, language: string, data: Record<string, string>) => {
  const { texts, language: lang, fallback } = textsFor(tpl, language);
  return {
    lang,
    fallback,
    inApp: { title: fill(texts.inApp.title, data).slice(0, 200), body: fill(texts.inApp.body, data).slice(0, 1000) },
    push: texts.push ? { title: fill(texts.push.title, data), body: fill(texts.push.body, data) } : null,
    sms: texts.sms ? fill(texts.sms, data) : null,
  };
};

const draftFor = (
  channel: Channel,
  tpl: NotificationTemplate,
  r: Recipient,
  prefs: Map<string, boolean>,
  rendered: ReturnType<typeof surfaces>,
  data: Record<string, string>,
  link: string | null,
  notificationId: string | null,
  dedupeKey: string,
): DeliveryDraft[] => {
  const base = { notificationId, userId: r.userId, label: null, channel, tpl, destination: null, masked: null, payload: null, status: 'skipped' as const };
  const skip = (detail: string, masked: string | null = null) => [{ ...base, masked, detail, dedupeKey: `${dedupeKey}:${channel}` }];
  if (!wants(prefs, tpl.category, channel)) return skip('switched_off_by_person');
  if (channel === 'email') {
    if (!tpl.emailTemplate) return [];
    if (!r.email) return skip('no_email');
    if (!r.emailVerified) return skip('email_not_verified', maskEmail(r.email));
    return [{ ...base, status: 'queued', detail: null, destination: r.email, masked: maskEmail(r.email), payload: { emailTemplate: tpl.emailTemplate, data }, dedupeKey: `${dedupeKey}:email` }];
  }
  if (channel === 'sms') {
    if (!rendered.sms) return [];
    if (!smsConfigured()) return skip('sms_not_configured');
    if (!r.phone) return skip('no_phone');
    if (!r.phoneVerified) return skip('phone_not_verified', maskPhone(r.phone));
    return [{ ...base, status: 'queued', detail: null, destination: r.phone, masked: maskPhone(r.phone), payload: { text: rendered.sms }, dedupeKey: `${dedupeKey}:sms` }];
  }
  if (!rendered.push) return [];
  if (!pushConfigured()) return skip('push_not_configured');
  if (!r.devices.length) return skip('no_device');
  return r.devices.map((d) => ({
    ...base,
    status: 'queued' as const,
    detail: null,
    destination: d.token,
    masked: maskToken(d.token),
    payload: { title: rendered.push!.title, body: rendered.push!.body, data: { ...(notificationId ? { notificationId } : {}), ...(link ? { path: link } : {}) } },
    dedupeKey: `${dedupeKey}:push:${d.deviceId}`,
  }));
};

export interface NotifyInput {
  userId: string;
  template: string;
  data: Record<string, string>;
  /** App path or URL the notice opens. */
  link?: string;
  /** The same event never notifies twice. */
  dedupeKey: string;
  /** false when the in-app copy already exists elsewhere (facility notices). */
  inbox?: boolean;
}

/** Notifies a person. Never throws: a notification must not fail the action that caused it. */
export const notify = async (input: NotifyInput): Promise<{ notificationId: string | null; deliveries: string[] }> => {
  try {
    const tpl = template(input.template);
    const r = await loadRecipient(input.userId);
    if (!r || !r.active) return { notificationId: null, deliveries: [] };
    const rendered = surfaces(tpl, r.language, input.data);
    let notificationId: string | null = null;
    if (input.inbox !== false) {
      const [n] = await rows<{ notification_id: string }>(sql`
        INSERT INTO notifications (user_id, category, template, urgency, title, body, link, language, dedupe_key)
        VALUES (${r.userId}, ${tpl.category}, ${tpl.name}, ${tpl.urgency}, ${rendered.inApp.title}, ${rendered.inApp.body}, ${input.link ?? null}, ${rendered.lang}, ${input.dedupeKey})
        ON CONFLICT (dedupe_key) DO NOTHING RETURNING notification_id`);
      if (!n) return { notificationId: null, deliveries: [] }; // already notified about this event
      notificationId = n.notification_id;
    }
    const prefs = await preferenceMap(r.userId);
    const deliveries: string[] = [];
    for (const channel of tpl.channels) {
      for (const draft of draftFor(channel, tpl, r, prefs, rendered, input.data, input.link ?? null, notificationId, input.dedupeKey)) {
        const id = await insertDelivery(draft);
        if (id && draft.status === 'queued') deliveries.push(id);
      }
    }
    for (const id of deliveries) kick(id);
    return { notificationId, deliveries };
  } catch (error) {
    logger.error('Notification could not be created', { template: input.template, error: (error as Error).message });
    return { notificationId: null, deliveries: [] };
  }
};

/**
 * A message to an address that is not an IsanoMed account (an emergency contact) or that must go
 * out now whatever the person's settings (a phone code). With sendNow the first attempt is made
 * before returning, so the caller can record what happened.
 */
export const notifyAddress = async (input: {
  channel: 'sms';
  to: string;
  label?: string;
  userId?: string;
  template: string;
  data: Record<string, string>;
  dedupeKey: string;
  sendNow?: boolean;
}): Promise<{ deliveryId: string | null; status: string; detail: string | null; providerMessageId: string | null }> => {
  const tpl = template(input.template);
  const rendered = surfaces(tpl, 'en', input.data);
  if (!smsConfigured()) {
    const id = await insertDelivery({ notificationId: null, userId: input.userId ?? null, label: input.label ?? null, channel: 'sms', tpl, destination: null, masked: maskPhone(input.to), payload: null, status: 'skipped', detail: 'sms_not_configured', dedupeKey: input.dedupeKey });
    return { deliveryId: id, status: 'skipped', detail: 'sms_not_configured', providerMessageId: null };
  }
  const id = await insertDelivery({ notificationId: null, userId: input.userId ?? null, label: input.label ?? null, channel: 'sms', tpl, destination: input.to, masked: maskPhone(input.to), payload: { text: rendered.sms }, status: 'queued', detail: null, dedupeKey: input.dedupeKey });
  if (!id) {
    const [existing] = await rows(sql`SELECT delivery_id, status, detail, provider_message_id FROM notification_deliveries WHERE dedupe_key = ${input.dedupeKey}`);
    return { deliveryId: (existing?.delivery_id as string) ?? null, status: String(existing?.status ?? 'skipped'), detail: (existing?.detail as string) ?? 'duplicate', providerMessageId: (existing?.provider_message_id as string) ?? null };
  }
  if (input.sendNow) await processDelivery(id);
  else kick(id);
  const [after] = await rows(sql`SELECT status, detail, provider_message_id FROM notification_deliveries WHERE delivery_id = ${id}`);
  return { deliveryId: id, status: String(after.status), detail: (after.detail as string) ?? null, providerMessageId: (after.provider_message_id as string) ?? null };
};

// ------------------------------------------------------------------ sending

let wakePending = false;
const kick = (deliveryId: string) => {
  if (config.notifications.delivery === 'external') {
    // One wake-up per tick, however many deliveries were queued in it. If it is lost, the
    // service's own interval picks the delivery up.
    if (wakePending) return;
    wakePending = true;
    setImmediate(() => {
      wakePending = false;
      rows(sql`SELECT pg_notify(${WAKE_CHANNEL}, '')`).catch((error: unknown) => logger.warn('Notification service could not be woken', { error: (error as Error).message }));
    });
    return;
  }
  setImmediate(() => {
    processDelivery(deliveryId).catch((error: unknown) => logger.error('Delivery failed to process', { deliveryId, error: (error as Error).message }));
  });
};

type Outcome = { ok: true; provider: string; providerMessageId: string | null } | { ok: false; provider: string; permanent: boolean; detail: string; final?: 'skipped'; deviceGone?: boolean };

const send = async (d: Record<string, unknown>): Promise<Outcome> => {
  const payload = d.payload as Record<string, unknown>;
  const to = String(d.destination);
  if (d.channel === 'email') {
    const result = await emailService.sendTemplateTracked({
      to,
      template: payload.emailTemplate as never,
      data: payload.data as Record<string, string>,
      idempotencyKey: `delivery-${String(d.delivery_id)}`,
      ledger: false,
    });
    if (result.status === 'accepted') return { ok: true, provider: 'resend', providerMessageId: result.providerMessageId ?? null };
    if (result.status === 'skipped') return { ok: false, provider: 'resend', permanent: true, detail: result.reason ?? 'skipped', final: 'skipped' };
    return { ok: false, provider: 'resend', permanent: result.reason === 'address_suppressed', detail: result.reason ?? 'provider_error' };
  }
  if (d.channel === 'sms') return sendSms(to, String(payload.text));
  return sendPush(to, { title: String(payload.title), body: String(payload.body), data: (payload.data as Record<string, string>) ?? {}, urgent: d.urgency === 'urgent' });
};

/** A lease on a queued delivery: its next_attempt_at as whole epoch milliseconds (see claimDue). */
export interface ClaimedDelivery {
  deliveryId: string;
  lease: number;
}

const leaseMs = sql`(extract(epoch FROM next_attempt_at) * 1000)::bigint`;

/**
 * Leases up to `limit` due deliveries for this worker, urgent first. Rows another worker is leasing
 * at the same moment are skipped, not waited for.
 */
export const claimDue = async (limit: number, leaseSeconds: number = config.notifications.claimLeaseSeconds): Promise<ClaimedDelivery[]> => {
  const claimed = await rows<{ delivery_id: string; lease: number; urgency: string; due_at: string }>(sql`
    UPDATE notification_deliveries d SET next_attempt_at = date_trunc('milliseconds', clock_timestamp()) + make_interval(secs => ${leaseSeconds})
    FROM (
      SELECT delivery_id, next_attempt_at FROM notification_deliveries
      WHERE status = 'queued' AND next_attempt_at <= now()
      ORDER BY urgency DESC, next_attempt_at LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) due
    WHERE d.delivery_id = due.delivery_id
    RETURNING d.delivery_id, (extract(epoch FROM d.next_attempt_at) * 1000)::bigint AS lease, d.urgency, due.next_attempt_at AS due_at`);
  return claimed
    .sort((a, b) => (a.urgency === b.urgency ? new Date(a.due_at).getTime() - new Date(b.due_at).getTime() : a.urgency === 'urgent' ? -1 : 1))
    .map((c) => ({ deliveryId: c.delivery_id, lease: Number(c.lease) }));
};

/**
 * Sends one delivery if it is queued and due (or, with a lease from claimDue, if this worker still
 * holds it). Safe to call more than once and from several processes: only one caller claims it.
 */
export const processDelivery = async (deliveryId: string, lease?: number) => {
  const claimable = lease === undefined ? sql`next_attempt_at <= now()` : sql`${leaseMs} = ${lease}::bigint`;
  const [d] = await rows(sql`
    UPDATE notification_deliveries SET status = 'sending', attempts = attempts + 1, updated_at = now()
    WHERE delivery_id = ${deliveryId} AND status = 'queued' AND ${claimable} RETURNING *`);
  if (!d) return null;
  let outcome: Outcome;
  try {
    outcome = await send(d);
  } catch (error) {
    outcome = { ok: false, provider: 'unknown', permanent: false, detail: `error: ${(error as Error).message}`.slice(0, 200) };
  }
  if (outcome.ok) {
    // Accepted by the provider. Content and the full address are no longer needed.
    await rows(sql`UPDATE notification_deliveries SET status = 'accepted', provider = ${outcome.provider}, provider_message_id = ${outcome.providerMessageId},
      accepted_at = now(), detail = NULL, payload = NULL, destination = NULL, updated_at = now() WHERE delivery_id = ${deliveryId}`);
    return 'accepted';
  }
  const fail = outcome as Extract<Outcome, { ok: false }>;
  if (fail.deviceGone) {
    await rows(sql`UPDATE push_devices SET disabled_at = now(), disabled_reason = 'device_not_registered' WHERE token = ${String(d.destination)} AND disabled_at IS NULL`);
  }
  if (fail.final === 'skipped') {
    await rows(sql`UPDATE notification_deliveries SET status = 'skipped', provider = ${fail.provider}, detail = ${fail.detail}, payload = NULL, destination = NULL, updated_at = now()
      WHERE delivery_id = ${deliveryId}`);
    return 'skipped';
  }
  const attempts = Number(d.attempts);
  if (!fail.permanent && attempts < Number(d.max_attempts)) {
    const gap = RETRY_GAPS_SECONDS[Math.min(attempts - 1, RETRY_GAPS_SECONDS.length - 1)];
    await rows(sql`UPDATE notification_deliveries SET status = 'queued', provider = ${fail.provider}, detail = ${fail.detail},
      next_attempt_at = now() + make_interval(secs => ${gap}), updated_at = now() WHERE delivery_id = ${deliveryId}`);
    return 'retrying';
  }
  await markFailed(deliveryId, fail.detail, fail.provider);
  return 'failed';
};

const markFailed = async (deliveryId: string, detail: string, provider?: string) => {
  const [f] = await rows(sql`UPDATE notification_deliveries SET status = 'failed', detail = ${detail.slice(0, 300)}, provider = coalesce(${provider ?? null}, provider),
      failed_at = now(), updated_at = now() WHERE delivery_id = ${deliveryId} AND status <> 'failed' RETURNING *`);
  if (f) await escalate(f);
};

// ------------------------------------------------------------------ escalation (NT06)

const escalate = async (d: Record<string, unknown>) => {
  if (d.urgency !== 'urgent' || d.escalated_at || d.resolved_at) return;
  const tpl = TEMPLATES[String(d.template)];
  if (tpl?.noEscalation) return;
  const [claimed] = await rows(sql`UPDATE notification_deliveries SET escalated_at = now() WHERE delivery_id = ${String(d.delivery_id)} AND escalated_at IS NULL RETURNING delivery_id`);
  if (!claimed) return;
  const admins = await rows<{ user_id: string }>(sql`SELECT user_id FROM users WHERE user_type IN ('admin', 'super_admin') AND account_status = 'active'`);
  const link = webLink('/admin/notifications?status=failed');
  for (const a of admins) {
    await notify({
      userId: a.user_id,
      template: 'delivery-failed-alert',
      data: {
        channel: String(d.channel),
        detail: String(d.detail ?? 'unknown'),
        number: '1',
        link,
        // for the service-alert email
        check: `Urgent ${String(d.channel)} message (${String(d.template)})`,
        state: 'failing',
      },
      link: '/admin/notifications?status=failed',
      dedupeKey: `escalation:${String(d.delivery_id)}:${a.user_id}`,
    });
  }
  logger.warn('Urgent message not delivered; escalated', { deliveryId: d.delivery_id, channel: d.channel, template: d.template, admins: admins.length });
};

/** For service monitoring: urgent failures nobody has dealt with yet. */
export const unresolvedUrgentFailures = async () =>
  Number((await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM notification_deliveries WHERE status = 'failed' AND urgency = 'urgent' AND resolved_at IS NULL`))[0].n);

// ------------------------------------------------------------------ provider reports

/** Called by the SMS provider's delivery report. */
export const handleSmsReport = async (body: Record<string, unknown>) => {
  const report = parseSmsReport(body);
  if (!report) return { updated: 0 };
  let updated = 0;
  if (report.outcome === 'delivered') {
    updated += (await rows(sql`UPDATE notification_deliveries SET status = 'delivered', delivered_at = now(), updated_at = now()
      WHERE provider_message_id = ${report.providerMessageId} AND channel = 'sms' AND status = 'accepted' RETURNING delivery_id`)).length;
    await rows(sql`UPDATE emergency_notifications SET status = 'delivered', updated_at = now() WHERE provider_message_id = ${report.providerMessageId} AND status = 'accepted'`);
  } else {
    const failed = await rows<{ delivery_id: string }>(sql`SELECT delivery_id FROM notification_deliveries WHERE provider_message_id = ${report.providerMessageId} AND channel = 'sms' AND status IN ('accepted', 'delivered')`);
    for (const f of failed) await markFailed(f.delivery_id, report.detail ?? 'failed');
    updated += failed.length;
    const em = await rows<{ case_id: string }>(sql`UPDATE emergency_notifications SET status = 'failed', detail = ${report.detail ?? 'failed'}, updated_at = now()
      WHERE provider_message_id = ${report.providerMessageId} AND status IN ('accepted', 'delivered') RETURNING case_id`);
    for (const { case_id } of em) {
      await rows(sql`UPDATE emergency_cases SET needs_attention = 'delivery_failed', updated_at = now()
        WHERE case_id = ${case_id} AND acknowledged_at IS NULL AND status IN ('open', 'escalated')`);
    }
  }
  return { updated };
};

/** Called from the Resend webhook for every email event. */
export const recordEmailEvent = async (type: string, providerMessageId: string) => {
  if (type === 'email.delivered') {
    await rows(sql`UPDATE notification_deliveries SET status = 'delivered', delivered_at = now(), updated_at = now()
      WHERE provider_message_id = ${providerMessageId} AND channel = 'email' AND status = 'accepted'`);
  } else if (type === 'email.bounced' || type === 'email.complained') {
    const failed = await rows<{ delivery_id: string }>(sql`SELECT delivery_id FROM notification_deliveries
      WHERE provider_message_id = ${providerMessageId} AND channel = 'email' AND status IN ('accepted', 'delivered')`);
    for (const f of failed) await markFailed(f.delivery_id, type === 'email.bounced' ? 'bounced' : 'complained');
  }
};

const checkPushReceipts = async () => {
  if (!pushConfigured()) return 0;
  const pending = await rows<{ delivery_id: string; provider_message_id: string }>(sql`
    SELECT delivery_id, provider_message_id FROM notification_deliveries
    WHERE channel = 'push' AND status = 'accepted' AND provider_message_id IS NOT NULL
      AND accepted_at < now() - make_interval(mins => ${PUSH_RECEIPT_DELAY_MINUTES}) AND accepted_at > now() - interval '1 day' LIMIT 300`);
  if (!pending.length) return 0;
  const receipts = await pushReceipts(pending.map((p) => p.provider_message_id));
  for (const p of pending) {
    const receipt = receipts[p.provider_message_id];
    if (!receipt) continue;
    if (receipt.status === 'ok') {
      await rows(sql`UPDATE notification_deliveries SET status = 'delivered', delivered_at = now(), updated_at = now() WHERE delivery_id = ${p.delivery_id} AND status = 'accepted'`);
    } else {
      if (receipt.details?.error === 'DeviceNotRegistered') {
        await rows(sql`UPDATE push_devices SET disabled_at = now(), disabled_reason = 'device_not_registered'
          WHERE disabled_at IS NULL AND device_id IN (SELECT split_part(dedupe_key, ':push:', 2)::uuid FROM notification_deliveries WHERE delivery_id = ${p.delivery_id} AND dedupe_key LIKE '%:push:%')`);
      }
      await markFailed(p.delivery_id, `${receipt.details?.error ?? 'error'}: ${receipt.message ?? ''}`.slice(0, 200));
    }
  }
  return pending.length;
};

// ------------------------------------------------------------------ the worker

/** One pass: interrupted sends, due retries, push receipts, escalation of direct-email failures. */
export const runDispatcher = async () => {
  // Checked and changed in one statement, so a send that finishes meanwhile is not marked failed.
  const interrupted = await rows(sql`
    UPDATE notification_deliveries SET status = 'failed', detail = 'interrupted_while_sending: may or may not have been sent; check before retrying',
      failed_at = now(), updated_at = now()
    WHERE status = 'sending' AND updated_at < now() - make_interval(mins => ${SENDING_STALE_MINUTES}) RETURNING *`);
  for (const i of interrupted) await escalate(i);
  let processed = 0;
  const outcomes: Record<string, number> = {};
  for (let batch = 0; batch < CLAIM_BATCHES_PER_RUN; batch++) {
    const claimed = await claimDue(CLAIM_BATCH);
    for (const c of claimed) {
      const outcome = await processDelivery(c.deliveryId, c.lease);
      if (!outcome) continue; // the lease ran out and another worker took it
      processed++;
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
    if (claimed.length < CLAIM_BATCH) break;
  }
  const receipts = await checkPushReceipts().catch((error: unknown) => {
    logger.warn('Push receipts could not be read', { error: (error as Error).message });
    return 0;
  });
  // Emails sent directly by older code fail through the provider's webhook; escalate those too.
  // Templates that are never escalated are left out, or 50 of them would hide every other failure.
  const unescalated = await rows(sql`SELECT * FROM notification_deliveries WHERE status = 'failed' AND urgency = 'urgent' AND escalated_at IS NULL AND resolved_at IS NULL
    AND ${notEscalated} LIMIT 50`);
  for (const f of unescalated) await escalate(f);
  return { interrupted: interrupted.length, processed, outcomes, receipts, escalated: unescalated.length };
};

let timer: NodeJS.Timeout | null = null;
export const startNotificationWorker = (intervalSeconds: number) => {
  if (timer || intervalSeconds <= 0) return;
  registerWorker('notifications', intervalSeconds * 1000);
  const run = () =>
    runDispatcher()
      .then(() => beat('notifications', true))
      .catch((error: unknown) => {
        const message = (error as Error).message;
        beat('notifications', false, message);
        logger.error('Notification worker run failed', { error: message });
      });
  timer = setInterval(run, intervalSeconds * 1000);
  timer.unref();
  setTimeout(run, 5_000).unref();
};

// ------------------------------------------------------------------ inbox

export const listInbox = async (userId: string, opts: { unreadOnly?: boolean; limit?: number } = {}) => {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const unreadFilter = opts.unreadOnly ? sql`AND read_at IS NULL` : sql``;
  const items = await rows(sql`
    SELECT * FROM (
      SELECT notification_id, 'notification' AS source, category, title, body, link, urgency, read_at, created_at, NULL::text AS facility_name
      FROM notifications WHERE user_id = ${userId} ${unreadFilter}
      UNION ALL
      SELECT fn.notification_id, 'facility' AS source, 'care' AS category, fn.title, fn.body, fn.link, 'normal' AS urgency, fn.read_at, fn.created_at, f.name AS facility_name
      FROM facility_notifications fn JOIN facilities f ON f.facility_id = fn.facility_id WHERE fn.recipient_user_id = ${userId} ${opts.unreadOnly ? sql`AND fn.read_at IS NULL` : sql``}
    ) x ORDER BY created_at DESC LIMIT ${limit}`);
  const [counts] = await rows<{ n: number }>(sql`SELECT
    (SELECT count(*) FROM notifications WHERE user_id = ${userId} AND read_at IS NULL) + (SELECT count(*) FROM facility_notifications WHERE recipient_user_id = ${userId} AND read_at IS NULL) AS n`);
  return {
    unread: Number(counts.n),
    items: items.map((i) => ({
      notificationId: String(i.notification_id),
      source: i.source as 'notification' | 'facility',
      category: String(i.category),
      title: String(i.title),
      body: String(i.body),
      link: (i.link as string) ?? null,
      urgent: i.urgency === 'urgent',
      facilityName: (i.facility_name as string) ?? null,
      readAt: iso(i.read_at),
      createdAt: iso(i.created_at),
    })),
  };
};

export const markRead = async (userId: string, notificationId: string) => {
  const a = await rows(sql`UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE notification_id = ${notificationId} AND user_id = ${userId} RETURNING notification_id`);
  const b = a.length ? [] : await rows(sql`UPDATE facility_notifications SET read_at = coalesce(read_at, now()), updated_at = now()
    WHERE notification_id = ${notificationId} AND recipient_user_id = ${userId} RETURNING notification_id`);
  if (!a.length && !b.length) throw new NotFoundError('Notification');
  return { notificationId, read: true };
};

export const markAllRead = async (userId: string) => {
  const a = await rows(sql`UPDATE notifications SET read_at = now() WHERE user_id = ${userId} AND read_at IS NULL RETURNING notification_id`);
  const b = await rows(sql`UPDATE facility_notifications SET read_at = now(), updated_at = now() WHERE recipient_user_id = ${userId} AND read_at IS NULL RETURNING notification_id`);
  return { marked: a.length + b.length };
};

// ------------------------------------------------------------------ devices (NT01)

export const registerDevice = async (userId: string, input: { token: string; platform: 'ios' | 'android'; appVersion?: string }) => {
  if (!isExpoToken(input.token)) throw new ValidationError('This is not a valid push token');
  // A token belongs to one installation; if someone else signs in on that phone it moves to them.
  await rows(sql`
    INSERT INTO push_devices (user_id, token, platform, app_version) VALUES (${userId}, ${input.token}, ${input.platform}, ${input.appVersion ?? null})
    ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, app_version = excluded.app_version,
      last_seen_at = now(), disabled_at = NULL, disabled_reason = NULL`);
  return { registered: true, pushAvailable: pushConfigured() };
};

export const removeDevice = async (userId: string, token: string) => {
  await rows(sql`UPDATE push_devices SET disabled_at = now(), disabled_reason = 'signed_out' WHERE token = ${token} AND user_id = ${userId} AND disabled_at IS NULL`);
  return { removed: true };
};

export const listDevices = async (userId: string) =>
  (await rows(sql`SELECT device_id, platform, app_version, created_at, last_seen_at FROM push_devices WHERE user_id = ${userId} AND disabled_at IS NULL ORDER BY last_seen_at DESC`)).map((d) => ({
    deviceId: String(d.device_id),
    platform: String(d.platform),
    appVersion: (d.app_version as string) ?? null,
    createdAt: iso(d.created_at),
    lastSeenAt: iso(d.last_seen_at),
  }));

// ------------------------------------------------------------------ phone confirmation (NT02, NT03)

const codeHash = (verificationId: string, code: string) => createHmac('sha256', `phone-code:${config.encryption.key}`).update(`${verificationId}:${code}`).digest('hex');

export const startPhoneVerification = async (userId: string) => {
  const r = await loadRecipient(userId);
  if (!r) throw new NotFoundError('User');
  if (!r.phone) throw new ValidationError('Add a phone number to your profile first');
  if (r.phoneVerified) throw new ConflictError('This phone number is already confirmed');
  if (!smsConfigured()) throw new ConflictError('Text messages are not available yet, so phone numbers cannot be confirmed');
  const [recent] = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM phone_verifications WHERE user_id = ${userId} AND created_at > now() - interval '1 hour'`);
  if (Number(recent.n) >= PHONE_CODES_PER_HOUR) throw new ConflictError('Too many codes were sent. Try again in an hour.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const [v] = await rows<{ verification_id: string }>(sql`
    INSERT INTO phone_verifications (user_id, phone_number, code_hash, expires_at)
    VALUES (${userId}, ${r.phone}, 'pending', now() + make_interval(mins => ${PHONE_CODE_MINUTES})) RETURNING verification_id`);
  await rows(sql`UPDATE phone_verifications SET code_hash = ${codeHash(v.verification_id, code)} WHERE verification_id = ${v.verification_id}`);
  const sent = await notifyAddress({
    channel: 'sms',
    to: r.phone,
    userId,
    template: 'phone-verify',
    data: { code, minutes: String(PHONE_CODE_MINUTES) },
    dedupeKey: `phone-verify:${v.verification_id}`,
    sendNow: true,
  });
  if (!['accepted', 'delivered'].includes(sent.status)) throw new ConflictError('The code could not be sent. Check the number and try again later.');
  return { sentTo: maskPhone(r.phone), expiresInMinutes: PHONE_CODE_MINUTES };
};

export const confirmPhone = async (userId: string, code: string) => {
  if (!/^\d{6}$/.test(code)) throw new ValidationError('Enter the 6-digit code');
  const [v] = await rows(sql`
    SELECT v.*, u.phone_number AS current_phone FROM phone_verifications v JOIN users u ON u.user_id = v.user_id
    WHERE v.user_id = ${userId} AND v.used_at IS NULL ORDER BY v.created_at DESC LIMIT 1`);
  if (!v || new Date(v.expires_at as string) < new Date()) throw new ValidationError('The code has expired. Ask for a new one.');
  if (v.current_phone !== v.phone_number) throw new ValidationError('Your phone number changed. Ask for a new code.');
  if (Number(v.attempts) >= PHONE_CODE_TRIES) throw new ValidationError('Too many wrong codes. Ask for a new one.');
  const given = Buffer.from(codeHash(String(v.verification_id), code), 'hex');
  const expected = Buffer.from(String(v.code_hash), 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    await rows(sql`UPDATE phone_verifications SET attempts = attempts + 1 WHERE verification_id = ${String(v.verification_id)}`);
    throw new ValidationError('That code is not right');
  }
  await rows(sql`UPDATE phone_verifications SET used_at = now() WHERE verification_id = ${String(v.verification_id)}`);
  await rows(sql`UPDATE users SET phone_verified = ${new Date().toISOString()}, updated_at = now() WHERE user_id = ${userId} AND phone_number = ${String(v.phone_number)}`);
  return { phoneVerified: true };
};

// ------------------------------------------------------------------ delivery monitoring (admin)

const presentDelivery = (d: Record<string, unknown>) => ({
  deliveryId: String(d.delivery_id),
  notificationId: (d.notification_id as string) ?? null,
  userId: (d.user_id as string) ?? null,
  recipientName: (d.recipient_name as string) || (d.recipient_label as string) || null,
  channel: String(d.channel),
  template: String(d.template),
  category: String(d.category),
  urgent: d.urgency === 'urgent',
  source: String(d.source),
  destination: (d.destination_masked as string) ?? null,
  status: String(d.status),
  detail: (d.detail as string) ?? null,
  attempts: Number(d.attempts),
  provider: (d.provider as string) ?? null,
  createdAt: iso(d.created_at),
  acceptedAt: iso(d.accepted_at),
  deliveredAt: iso(d.delivered_at),
  failedAt: iso(d.failed_at),
  nextAttemptAt: d.status === 'queued' ? iso(d.next_attempt_at) : null,
  escalatedAt: iso(d.escalated_at),
  resolvedAt: iso(d.resolved_at),
  resolution: (d.resolution as string) ?? null,
  resolutionNote: (d.resolution_note as string) ?? null,
  canRetry: d.status === 'failed' && d.source === 'queue' && d.payload !== null && d.destination !== null && !d.resolved_at,
});

export const listDeliveries = async (filters: { status?: string; channel?: string; urgentOnly?: boolean; unresolvedOnly?: boolean; userId?: string; limit?: number }) => {
  const where: SQL[] = [sql`true`];
  if (filters.status) where.push(sql`d.status = ${filters.status}`);
  if (filters.channel) where.push(sql`d.channel = ${filters.channel}`);
  if (filters.urgentOnly) where.push(sql`d.urgency = 'urgent'`);
  if (filters.unresolvedOnly) where.push(sql`d.resolved_at IS NULL`);
  if (filters.userId) where.push(sql`d.user_id = ${filters.userId}`);
  const list = await rows(sql`
    SELECT d.*, nullif(trim(concat_ws(' ', up.first_name, up.last_name)), '') AS recipient_name
    FROM notification_deliveries d LEFT JOIN user_profiles up ON up.user_id = d.user_id
    WHERE ${sql.join(where, sql` AND `)} ORDER BY d.created_at DESC LIMIT ${Math.min(Math.max(filters.limit ?? 100, 1), 500)}`);
  return list.map(presentDelivery);
};

export const deliverySummary = async () => {
  const byChannel = await rows(sql`
    SELECT channel, status, count(*)::int AS n FROM notification_deliveries WHERE created_at > now() - interval '24 hours' GROUP BY channel, status`);
  const summary: Record<string, Record<string, number>> = {};
  for (const r of byChannel) (summary[String(r.channel)] ??= {})[String(r.status)] = Number(r.n);
  return {
    last24Hours: summary,
    unresolvedFailures: Number((await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM notification_deliveries WHERE status = 'failed' AND resolved_at IS NULL`))[0].n),
    unresolvedUrgentFailures: await unresolvedUrgentFailures(),
    queued: Number((await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM notification_deliveries WHERE status IN ('queued', 'sending')`))[0].n),
    providers: {
      email: Boolean(config.email.resendApiKey),
      sms: config.notifications.sms.provider,
      push: config.notifications.push.provider,
    },
    worker: { intervalSeconds: config.notifications.intervalSeconds },
  };
};

export const retryDelivery = async (adminUserId: string, deliveryId: string, note?: string) => {
  const [d] = await rows(sql`SELECT * FROM notification_deliveries WHERE delivery_id = ${deliveryId}`);
  if (!d) throw new NotFoundError('Delivery');
  if (!presentDelivery(d).canRetry) {
    throw new ConflictError(d.source === 'direct' ? 'This email was sent directly by another part of the system; send it again from there' : 'Only an unresolved failed message can be retried');
  }
  const [r] = await rows(sql`UPDATE notification_deliveries SET status = 'queued', next_attempt_at = now(), attempts = 0, failed_at = NULL, detail = NULL,
      escalated_at = NULL, resolved_by = ${adminUserId}, resolution = 'retried', resolution_note = ${note?.trim() || null}, updated_at = now()
    WHERE delivery_id = ${deliveryId} AND status = 'failed' AND resolved_at IS NULL RETURNING delivery_id`);
  // Left unresolved: if the retry fails too, it shows up again as a failure to deal with.
  if (!r) throw new ConflictError('This message changed meanwhile; reload');
  await processDelivery(deliveryId);
  const [after] = await rows(sql`SELECT d.*, NULL AS recipient_name FROM notification_deliveries d WHERE delivery_id = ${deliveryId}`);
  return presentDelivery(after);
};

export const acknowledgeDelivery = async (adminUserId: string, deliveryId: string, note: string) => {
  if (!note?.trim()) throw new ValidationError('Say what was done (for example, the patient was phoned)');
  const [r] = await rows(sql`UPDATE notification_deliveries SET resolved_at = now(), resolved_by = ${adminUserId}, resolution = 'acknowledged',
      resolution_note = ${note.trim().slice(0, 500)}, payload = NULL, destination = NULL, updated_at = now()
    WHERE delivery_id = ${deliveryId} AND status = 'failed' AND resolved_at IS NULL RETURNING *`);
  if (!r) throw new ConflictError('Only an unresolved failed message can be acknowledged');
  return presentDelivery(r);
};
