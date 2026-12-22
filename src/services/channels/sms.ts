import { randomUUID } from 'crypto';
import { config } from '../../config/env';
import { logger } from '../../config/logger';

// NT02: SMS through a provider adapter. Africa's Talking is the default provider for Rwanda; the
// rest of the system only sees sendSms() and parseSmsReport(), so another provider can be added
// here without changing callers.
//
// Africa's Talking, as used here (check against their sandbox before go-live):
//   POST {base}/version1/messaging, form-encoded username, to, message[, from], header apiKey.
//   Answer: SMSMessageData.Recipients[] with statusCode 100/101/102 (processed/sent/queued) and a
//   messageId; other codes are failures. Delivery reports are form posts with id and status
//   (Success = delivered; Failed or Rejected = failed, with failureReason).

export type SendOutcome =
  | { ok: true; provider: string; providerMessageId: string }
  | { ok: false; provider: string; permanent: boolean; detail: string };

const PERMANENT_CODES = new Set([401, 402, 403, 404, 406, 407]);

export const smsConfigured = () => config.notifications.sms.provider !== 'none';

export const maskPhone = (phone: string) => (phone.length > 6 ? `${phone.slice(0, 4)}•••${phone.slice(-3)}` : '•••');

export const sendSms = async (to: string, message: string): Promise<SendOutcome> => {
  const sms = config.notifications.sms;
  if (sms.provider === 'none') return { ok: false, provider: 'none', permanent: true, detail: 'sms_not_configured' };
  if (sms.provider === 'log') {
    // Never logs the text: it may hold a one-time code.
    logger.info(`SMS recorded, not sent (SMS_PROVIDER=log): to ${maskPhone(to)}, ${message.length} characters`);
    return { ok: true, provider: 'log', providerMessageId: `log-${randomUUID()}` };
  }

  const form = new URLSearchParams({ username: sms.username!, to, message });
  if (sms.senderId) form.set('from', sms.senderId);
  let res: globalThis.Response;
  try {
    res = await fetch(`${sms.baseUrl}/version1/messaging`, {
      method: 'POST',
      headers: { apiKey: sms.apiKey!, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    return { ok: false, provider: 'africastalking', permanent: false, detail: `unreachable: ${(error as Error).message}`.slice(0, 200) };
  }
  if (!res.ok) {
    // 4xx other than rate limiting means the request itself is wrong (credentials, sender id).
    const permanent = res.status >= 400 && res.status < 500 && res.status !== 429;
    return { ok: false, provider: 'africastalking', permanent, detail: `http_${res.status}` };
  }
  try {
    const body = (await res.json()) as { SMSMessageData?: { Recipients?: { statusCode?: number; status?: string; messageId?: string }[] } };
    const r = body.SMSMessageData?.Recipients?.[0];
    if (!r) return { ok: false, provider: 'africastalking', permanent: true, detail: 'no_recipient_accepted' };
    if ([100, 101, 102].includes(Number(r.statusCode)) && r.messageId) return { ok: true, provider: 'africastalking', providerMessageId: r.messageId };
    return { ok: false, provider: 'africastalking', permanent: PERMANENT_CODES.has(Number(r.statusCode)), detail: `${r.statusCode} ${r.status ?? ''}`.trim().slice(0, 200) };
  } catch {
    return { ok: false, provider: 'africastalking', permanent: false, detail: 'unreadable_answer' };
  }
};

/** A delivery report from the provider: the message id and what happened, or null to ignore. */
export const parseSmsReport = (body: Record<string, unknown>): { providerMessageId: string; outcome: 'delivered' | 'failed'; detail?: string } | null => {
  const id = typeof body.id === 'string' ? body.id : null;
  const status = String(body.status ?? '');
  if (!id) return null;
  if (status === 'Success') return { providerMessageId: id, outcome: 'delivered' };
  if (status === 'Failed' || status === 'Rejected') {
    return { providerMessageId: id, outcome: 'failed', detail: `${status}${body.failureReason ? `: ${String(body.failureReason)}` : ''}`.slice(0, 200) };
  }
  return null; // Sent, Submitted, Buffered: still on its way
};
