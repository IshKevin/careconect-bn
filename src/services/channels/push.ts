import { config } from '../../config/env';

// NT01: push through Expo's push service (the patient app is an Expo app).
//   POST {url}/send with [{ to, title, body, data, sound, priority }] -> data[i] is
//   { status: 'ok', id } (a ticket) or { status: 'error', message, details: { error } }.
//   POST {url}/getReceipts with { ids } -> data[id] = { status: 'ok' } or { status: 'error', details }.
// 'ok' in a receipt means Apple or Google accepted it for the device; nothing reports that a person
// saw it. DeviceNotRegistered means the app was removed or the token is stale: the device is
// disabled.

export type PushOutcome =
  | { ok: true; provider: 'expo'; providerMessageId: string }
  | { ok: false; provider: string; permanent: boolean; detail: string; deviceGone?: boolean };

export const pushConfigured = () => config.notifications.push.provider === 'expo';
export const isExpoToken = (token: string) => /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,100}\]$/.test(token);
export const maskToken = (token: string) => `${token.slice(0, 18)}…${token.slice(-4)}`;

const headers = () => ({
  'Content-Type': 'application/json',
  Accept: 'application/json',
  ...(config.notifications.push.accessToken ? { Authorization: `Bearer ${config.notifications.push.accessToken}` } : {}),
});

export const sendPush = async (
  token: string,
  message: { title: string; body: string; data: Record<string, string>; urgent: boolean },
): Promise<PushOutcome> => {
  if (!pushConfigured()) return { ok: false, provider: 'none', permanent: true, detail: 'push_not_configured' };
  let res: globalThis.Response;
  try {
    res = await fetch(`${config.notifications.push.url}/send`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify([{ to: token, title: message.title, body: message.body, data: message.data, sound: 'default', priority: message.urgent ? 'high' : 'default' }]),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    return { ok: false, provider: 'expo', permanent: false, detail: `unreachable: ${(error as Error).message}`.slice(0, 200) };
  }
  if (!res.ok) return { ok: false, provider: 'expo', permanent: res.status >= 400 && res.status < 500 && res.status !== 429, detail: `http_${res.status}` };
  try {
    const body = (await res.json()) as { data?: { status: string; id?: string; message?: string; details?: { error?: string } }[] };
    const ticket = body.data?.[0];
    if (ticket?.status === 'ok' && ticket.id) return { ok: true, provider: 'expo', providerMessageId: ticket.id };
    const error = ticket?.details?.error ?? 'error';
    return { ok: false, provider: 'expo', permanent: error !== 'MessageRateExceeded', detail: `${error}: ${ticket?.message ?? ''}`.slice(0, 200), deviceGone: error === 'DeviceNotRegistered' };
  } catch {
    return { ok: false, provider: 'expo', permanent: false, detail: 'unreadable_answer' };
  }
};

export const pushReceipts = async (ids: string[]): Promise<Record<string, { status: string; message?: string; details?: { error?: string } }>> => {
  if (!ids.length || !pushConfigured()) return {};
  const res = await fetch(`${config.notifications.push.url}/getReceipts`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`receipts http_${res.status}`);
  return ((await res.json()) as { data?: Record<string, { status: string }> }).data ?? {};
};
