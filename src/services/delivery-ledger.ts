import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';

// NT06: emails sent directly by older code (password resets, receipts, emergency alerts) are
// recorded in notification_deliveries too, so delivery monitoring sees every email. Only a masked
// address is kept, and no content: these rows cannot be retried from monitoring, only followed up.

const URGENT = new Set(['emergency-contact-alert', 'emergency-responder-alert']);
const CATEGORY: Record<string, string> = {
  'password-reset': 'security',
  'email-verify': 'security',
  'emergency-contact-verify': 'security',
  'emergency-contact-alert': 'emergency',
  'emergency-responder-alert': 'emergency',
  'appointment-confirmed': 'appointments',
  'appointment-rescheduled': 'appointments',
  'appointment-cancelled': 'appointments',
  'appointment-reminder': 'reminders',
  'new-message': 'messages',
  'invoice-issued': 'billing',
  'payment-receipt': 'billing',
  'facility-update': 'operations',
  'support-update': 'support',
  'service-alert': 'operations',
  'incident-alert': 'operations',
};

export const maskEmail = (email: string) => {
  const [local, domain] = email.split('@');
  if (!domain) return '•••';
  return `${local.slice(0, 1)}•••@${domain}`;
};

export const recordDirectEmail = async (input: {
  to: string;
  template: string;
  status: 'accepted' | 'skipped' | 'failed';
  reason?: string;
  providerMessageId?: string;
}) => {
  try {
    const failed = input.status === 'failed';
    await db.execute(sql`
      INSERT INTO notification_deliveries (channel, template, category, urgency, source, destination_masked, status, detail, attempts,
        provider, provider_message_id, accepted_at, failed_at)
      VALUES ('email', ${input.template}, ${CATEGORY[input.template] ?? 'operations'}, ${URGENT.has(input.template) ? 'urgent' : 'normal'}, 'direct',
        ${maskEmail(input.to)}, ${input.status}, ${input.reason ?? null}, 1, 'resend', ${input.providerMessageId ?? null},
        ${input.status === 'accepted' ? sql`now()` : null}, ${failed ? sql`now()` : null})`);
  } catch (error) {
    logger.warn('Could not record an email in the delivery log', { template: input.template, error: (error as Error).message });
  }
};
