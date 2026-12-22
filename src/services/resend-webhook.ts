import { createHmac, timingSafeEqual } from 'crypto';
import { db } from '../config/database';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { emailSuppressions, emergencyCases, emergencyNotifications } from '../db/schemas';
import { logger } from '../config/logger';
import { recordFacilityNoticeDelivery } from './facility-notification.service';
import { recordEmailEvent } from './notify.service';

// Resend signs webhooks with Svix. Signed content is "<svix-id>.<svix-timestamp>.<raw body>",
// HMAC-SHA256 with the base64-decoded part of the "whsec_" secret, base64 encoded.
const TOLERANCE_SECONDS = 5 * 60;

export interface SvixHeaders {
  id?: string;
  timestamp?: string;
  signature?: string;
}

export const verifyResendSignature = (rawBody: Buffer, headers: SvixHeaders, secret: string): boolean => {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return false;

  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > TOLERANCE_SECONDS) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(rawBody).digest();

  // The header may carry several signatures ("v1,<sig> v1,<sig>") during key rotation.
  return signature.split(' ').some((entry) => {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
};

interface ResendEvent {
  type: string;
  data?: { to?: string[] | string; email_id?: string };
}

/**
 * EM09/EM13: emergency notifications are only marked delivered when the provider says so.
 * A later bounce overrides an earlier delivered event; delivered never overrides failed.
 */
const recordEmergencyDelivery = async (event: ResendEvent): Promise<void> => {
  const id = event.data?.email_id;
  if (!id) return;
  if (event.type === 'email.delivered') {
    await db
      .update(emergencyNotifications)
      .set({ status: 'delivered', updatedAt: new Date() })
      .where(and(eq(emergencyNotifications.providerMessageId, id), eq(emergencyNotifications.status, 'accepted')));
  } else if (event.type === 'email.bounced' || event.type === 'email.complained') {
    const failed = await db
      .update(emergencyNotifications)
      .set({ status: 'failed', detail: event.type === 'email.bounced' ? 'bounced' : 'complained', updatedAt: new Date() })
      .where(and(eq(emergencyNotifications.providerMessageId, id), inArray(emergencyNotifications.status, ['accepted', 'delivered'])))
      .returning({ caseId: emergencyNotifications.caseId });
    // EM13: a failed alert on a case nobody has taken yet must be visible in the console.
    for (const { caseId } of failed) {
      await db
        .update(emergencyCases)
        .set({ needsAttention: 'delivery_failed', updatedAt: new Date() })
        .where(and(eq(emergencyCases.caseId, caseId), isNull(emergencyCases.acknowledgedAt), inArray(emergencyCases.status, ['open', 'escalated'])));
    }
  }
};

/** Records bounced and complained addresses so later transactional mail is skipped. */
export const handleResendEvent = async (event: ResendEvent): Promise<{ suppressed: number }> => {
  await recordEmergencyDelivery(event);
  if (event.data?.email_id) {
    await recordFacilityNoticeDelivery(event.type, event.data.email_id);
    await recordEmailEvent(event.type, event.data.email_id);
  }
  const reason = event.type === 'email.bounced' ? 'bounced' : event.type === 'email.complained' ? 'complained' : null;
  if (!reason) return { suppressed: 0 };

  const recipients = Array.isArray(event.data?.to) ? event.data!.to : event.data?.to ? [event.data.to] : [];
  for (const email of recipients) {
    await db
      .insert(emailSuppressions)
      .values({ email: email.toLowerCase(), reason })
      .onConflictDoNothing();
  }
  logger.info('Email suppression recorded', { reason, count: recipients.length });
  return { suppressed: recipients.length };
};
