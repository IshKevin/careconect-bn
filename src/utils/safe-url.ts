/**
 * IN15: request addresses as they may be logged. The query string is dropped (it can carry tokens),
 * and path segments that are secrets (the SMS provider's webhook token) are replaced.
 */
const SECRET_SEGMENTS = [/^(\/api\/v\d+\/webhooks\/sms\/[^/]+\/)[^/?#]+/i, /^(\/webhooks\/sms\/[^/]+\/)[^/?#]+/i];

export const safeUrl = (url: string | undefined): string => {
  const path = (url ?? '').split('?')[0];
  for (const re of SECRET_SEGMENTS) {
    if (re.test(path)) return path.replace(re, '$1[redacted]');
  }
  return path;
};
