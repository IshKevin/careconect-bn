import { Resend } from 'resend';
import { eq } from 'drizzle-orm';
import { db } from '../config/database';
import { emailSuppressions } from '../db/schemas';
import { isDemoEmail } from '../db/demo-accounts';
import { getSettings } from './settings.service';
import { recordDirectEmail } from './delivery-ledger';

// Sent even when an admin turns appointment and payment emails off.
const SECURITY_TEMPLATES = new Set<string>(['password-reset', 'email-verify', 'emergency-contact-alert', 'emergency-responder-alert', 'service-alert', 'incident-alert']);
import { config } from '../config/env';
import { logger } from '../config/logger';

// Transactional email through Resend. Services call sendTemplate(); nothing else
// talks to the Resend SDK. Templates must never carry health details (see docs/roadmap/02-email.md).

export type EmailTemplateName =
  | 'password-reset'
  | 'email-verify'
  | 'appointment-confirmed'
  | 'invoice-issued'
  | 'payment-receipt'
  | 'emergency-contact-verify'
  | 'appointment-rescheduled'
  | 'appointment-cancelled'
  | 'appointment-reminder'
  | 'emergency-contact-alert'
  | 'emergency-responder-alert'
  | 'new-message'
  | 'facility-update'
  | 'support-update'
  | 'service-alert'
  | 'incident-alert';

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// The IsanoMed logo (isanomed-infra/brand/email), served by the patient web from public/brand/. Shown at
// half its pixel size for sharp rendering; it has its own white background so dark-mode clients keep it legible.
const emailLogoUrl = (): string => `${config.sites.app}/brand/email-logo-light.png`;

const layout = (title: string, bodyHtml: string): string => `<!doctype html>
<html lang="en">
  <body style="font-family: Arial, Helvetica, sans-serif; color: #1f2937; line-height: 1.5;">
    <div style="border-top: 4px solid #048679; padding-top: 8px;">
      <img src="${escapeHtml(emailLogoUrl())}" width="240" height="72" alt="IsanoMed" style="display: block; border: 0; outline: none; text-decoration: none;" />
    </div>
    <h2 style="color: #0f766e;">${escapeHtml(title)}</h2>
    ${bodyHtml}
    <p style="color: #6b7280; font-size: 12px;">IsanoMed. This is an automated message. Do not reply with health information.</p>
  </body>
</html>`;

export const templates: Record<EmailTemplateName, (data: Record<string, string>) => RenderedEmail> = {
  // Sent to the contact, not the patient: it names the patient and nothing about their health.
  'emergency-contact-verify': ({ patientName, link }) => ({
    subject: `${patientName} added you as an emergency contact on IsanoMed`,
    html: layout(
      'Confirm you are an emergency contact',
      `<p>${escapeHtml(patientName)} added you as an emergency contact on IsanoMed. You would only be contacted if they need help.</p>
       <p><a href="${escapeHtml(link)}">Confirm or decline</a> (the link expires in 7 days).</p>
       <p>If you do not know this person, choose decline.</p>`,
    ),
    text: `${patientName} added you as an emergency contact on IsanoMed. You would only be contacted if they need help. Confirm or decline (valid 7 days): ${link}`,
  }),

  // EM09: to a verified emergency contact who the patient allowed to be told. Who and when, and
  // where if the patient shared a location; never what is wrong (NT08).
  'emergency-contact-alert': ({ patientName, time, locationLink, emergencyNumber }) => ({
    subject: `${patientName} asked for help through IsanoMed`,
    html: layout(
      `${patientName} asked for help`,
      `<p>${escapeHtml(patientName)} asked for emergency help through IsanoMed at ${escapeHtml(time)}.</p>
       <p>Please try to reach them now. If you cannot reach them, or they need urgent care, call ${escapeHtml(emergencyNumber)}.</p>
       ${locationLink ? `<p>They shared their location: <a href="${escapeHtml(locationLink)}">open the map</a>.</p>` : ''}
       <p>You get this email because ${escapeHtml(patientName)} chose you as an emergency contact.</p>`,
    ),
    text: `${patientName} asked for emergency help through IsanoMed at ${time}. Please try to reach them now. If you cannot reach them, or they need urgent care, call ${emergencyNumber}.${locationLink ? ` Location: ${locationLink}` : ''}`,
  }),

  // EM13: to staff on the responder roster. No patient health details in the email; the console has them.
  'emergency-responder-alert': ({ level, time, link, tier }) => ({
    subject: `IsanoMed ${level} alert waiting for a responder${tier === '2' ? ' (escalated)' : ''}`,
    html: layout(
      `${level[0].toUpperCase()}${level.slice(1)} alert`,
      `<p>An IsanoMed ${escapeHtml(level)} alert raised at ${escapeHtml(time)} is waiting for a responder${tier === '2' ? ' and has been escalated to you' : ''}.</p>
       <p><a href="${escapeHtml(link)}">Open the alert</a> to acknowledge it.</p>`,
    ),
    text: `An IsanoMed ${level} alert raised at ${time} is waiting for a responder${tier === '2' ? ' (escalated)' : ''}. Open: ${link}`,
  }),

  // CL16/PC06: says only that a message is waiting. The content stays in IsanoMed.
  'new-message': ({ senderName, link }) => ({
    subject: 'You have a new message on IsanoMed',
    html: layout(
      'New message',
      `<p>${escapeHtml(senderName)} sent you a message on IsanoMed.</p>
       <p><a href="${escapeHtml(link)}">Sign in to read it</a>.</p>`,
    ),
    text: `${senderName} sent you a message on IsanoMed. Sign in to read it: ${link}`,
  }),

  // FA12: an operational notice to facility staff. Only the title is sent, never patient or clinical details.
  // Section 11. Support updates name the ticket only; the message itself stays in the app.
  'support-update': ({ number, title, link }) => ({
    // NT08: the subject is visible on lock screens; the title the person typed is not put in it.
    subject: `Your IsanoMed support request #${number} was updated`,
    html: layout(
      `Support request #${number}`,
      `<p>${escapeHtml(title)}.</p>
       <p><a href="${escapeHtml(link)}">Sign in to see it</a>.</p>`,
    ),
    text: `Support request #${number}: ${title}. Sign in to see it: ${link}`,
  }),
  'service-alert': ({ check, state, detail, link }) => ({
    subject: `IsanoMed ${state === 'resolved' ? 'recovered' : 'alert'}: ${check}`,
    html: layout(
      state === 'resolved' ? `${check} has recovered` : `${check} is failing`,
      `<p>${escapeHtml(detail)}</p>
       <p><a href="${escapeHtml(link)}">Open service monitoring</a>.</p>`,
    ),
    text: `${state === 'resolved' ? `${check} has recovered` : `${check} is failing`}. ${detail} ${link}`,
  }),
  // The incident's own text may mention a patient, so it stays in the app.
  'incident-alert': ({ number, severity, link }) => ({
    subject: `Safety incident #${number} (${severity})`,
    html: layout(
      `Safety incident #${number}`,
      `<p>A ${escapeHtml(severity)} safety incident needs attention.</p>
       <p><a href="${escapeHtml(link)}">Sign in to see it</a>.</p>`,
    ),
    text: `A ${severity} safety incident (#${number}) needs attention. Sign in to see it: ${link}`,
  }),
  'facility-update': ({ facilityName, title, link }) => ({
    // NT08: a facility's name or a notice title (e.g. a lab result) can hint at someone's health,
    // so the subject, which shows on lock screens and in inbox lists, says neither.
    subject: 'You have a new update on IsanoMed',
    html: layout(
      title,
      `<p>There is an update for ${escapeHtml(facilityName)} on IsanoMed: ${escapeHtml(title)}.</p>
       <p><a href="${escapeHtml(link)}">Sign in to see it</a>.</p>`,
    ),
    text: `There is an update for ${facilityName} on IsanoMed: ${title}. Sign in to see it: ${link}`,
  }),

  // Appointment emails say who and when, never why.
  'appointment-rescheduled': ({ doctorName, date, time }) => ({
    subject: 'Your IsanoMed appointment has moved',
    html: layout(
      'Appointment moved',
      `<p>Your appointment with ${escapeHtml(doctorName)} is now on ${escapeHtml(date)} at ${escapeHtml(time)}.</p>
       <p>Log in to IsanoMed to see the details.</p>`,
    ),
    text: `Your appointment with ${doctorName} is now on ${date} at ${time}. Log in to IsanoMed to see the details.`,
  }),

  'appointment-cancelled': ({ doctorName, date, time }) => ({
    subject: 'Your IsanoMed appointment was cancelled',
    html: layout(
      'Appointment cancelled',
      `<p>Your appointment with ${escapeHtml(doctorName)} on ${escapeHtml(date)} at ${escapeHtml(time)} was cancelled.</p>
       <p>Log in to IsanoMed to book another time.</p>`,
    ),
    text: `Your appointment with ${doctorName} on ${date} at ${time} was cancelled. Log in to IsanoMed to book another time.`,
  }),

  'appointment-reminder': ({ date, time }) => ({
    subject: 'Reminder: you have an IsanoMed appointment',
    html: layout(
      'Appointment reminder',
      `<p>You have an appointment on ${escapeHtml(date)} at ${escapeHtml(time)}.</p>
       <p>Log in to IsanoMed to see the details or to change it.</p>`,
    ),
    text: `You have an appointment on ${date} at ${time}. Log in to IsanoMed to see the details or to change it.`,
  }),

  'password-reset': ({ link }) => ({
    subject: 'Reset your IsanoMed password',
    html: layout(
      'Reset your password',
      `<p>We received a request to reset your password. The link below works once and expires in 30 minutes.</p>
       <p><a href="${escapeHtml(link)}">Reset password</a></p>
       <p>If you did not ask for this, you can ignore this email.</p>`,
    ),
    text: `Reset your IsanoMed password (valid 30 minutes, single use): ${link}\nIf you did not ask for this, ignore this email.`,
  }),

  'email-verify': ({ link }) => ({
    subject: 'Confirm your IsanoMed email address',
    html: layout(
      'Confirm your email',
      `<p>Please confirm your email address. The link expires in 24 hours.</p>
       <p><a href="${escapeHtml(link)}">Confirm email</a></p>`,
    ),
    text: `Confirm your IsanoMed email (valid 24 hours): ${link}`,
  }),

  'appointment-confirmed': ({ doctorName, date, time }) => ({
    subject: 'Your IsanoMed appointment is confirmed',
    html: layout(
      'Appointment confirmed',
      `<p>Your appointment with ${escapeHtml(doctorName)} is confirmed for ${escapeHtml(date)} at ${escapeHtml(time)}.</p>
       <p>Log in to IsanoMed to see the details.</p>`,
    ),
    text: `Your appointment with ${doctorName} is confirmed for ${date} at ${time}. Log in to IsanoMed to see the details.`,
  }),

  'invoice-issued': ({ invoiceNumber, link }) => ({
    subject: `A new IsanoMed invoice is available`,
    html: layout(
      'A new invoice is available',
      `<p>Invoice ${escapeHtml(invoiceNumber)} is ready in your IsanoMed account.</p>
       <p><a href="${escapeHtml(link)}">Sign in to review and pay your invoice</a></p>`,
    ),
    text: `Invoice ${invoiceNumber} is ready in your IsanoMed account. Sign in to review and pay: ${link}`,
  }),

  'payment-receipt': ({ invoiceNumber, amount, currency, paidAt }) => ({
    subject: `Payment received for invoice ${invoiceNumber}`,
    html: layout(
      'Payment received',
      `<p>We received your payment of ${escapeHtml(amount)} ${escapeHtml(currency)} for invoice ${escapeHtml(invoiceNumber)} on ${escapeHtml(paidAt)}.</p>`,
    ),
    text: `We received your payment of ${amount} ${currency} for invoice ${invoiceNumber} on ${paidAt}.`,
  }),
};

export interface SendTemplateOptions {
  to: string;
  template: EmailTemplateName;
  data: Record<string, string>;
  /** Stops a retry from sending the same email twice (for example, a payment reference). */
  idempotencyKey?: string;
  /** Record the send in the delivery log (NT06). The notification queue records its own sends. */
  ledger?: boolean;
}

export interface SendResult {
  status: 'accepted' | 'skipped' | 'failed';
  providerMessageId?: string;
  reason?: string;
}

/**
 * Recent send outcomes, kept in memory for monitoring (AD13). Only attempts that reached the
 * provider count; skipped sends (demo addresses, notifications off) are not failures.
 */
const recentSends: { at: number; ok: boolean }[] = [];
const noteSend = (ok: boolean) => {
  recentSends.push({ at: Date.now(), ok });
  if (recentSends.length > 500) recentSends.splice(0, recentSends.length - 500);
};
export const emailSendStats = (windowMinutes = 60) => {
  const since = Date.now() - windowMinutes * 60_000;
  const recent = recentSends.filter((s) => s.at >= since);
  const failed = recent.filter((s) => !s.ok).length;
  return { windowMinutes, attempted: recent.length, failed, configured: !!config.email.resendApiKey };
};

export class EmailService {
  private client: Resend | null;

  constructor() {
    this.client = config.email.resendApiKey ? new Resend(config.email.resendApiKey) : null;
  }

  /**
   * Sends a templated email. Failures are logged and not thrown, so a provider
   * outage never fails the user's request (password reset, payment callback).
   */
  async sendTemplate(options: SendTemplateOptions): Promise<boolean> {
    return (await this.sendTemplateTracked(options)).status === 'accepted';
  }

  /**
   * Like sendTemplate, but says what happened. 'accepted' means the provider took the message, not
   * that it arrived; delivery is confirmed later by the provider's webhook (providerMessageId).
   */
  async sendTemplateTracked(options: SendTemplateOptions): Promise<SendResult> {
    // A patient who signed up with a phone number only has no email address (migration 0029).
    if (!options.to) {
      logger.info(`Email skipped (no email address on the account): ${options.template}`);
      return { status: 'skipped', reason: 'no_email_address' };
    }
    const result = await this.attempt(options);
    if (options.ledger !== false) {
      await recordDirectEmail({ to: options.to, template: options.template, status: result.status, reason: result.reason, providerMessageId: result.providerMessageId });
    }
    return result;
  }

  private async attempt(options: SendTemplateOptions): Promise<SendResult> {
    const rendered = templates[options.template](options.data);

    if (!this.client) {
      logger.warn(`Email not sent (Resend not configured): ${options.template}`);
      return { status: 'skipped', reason: 'email_not_configured' };
    }

    // Admin setting: appointment confirmations and receipts can be switched off. Security emails always go out.
    if (!SECURITY_TEMPLATES.has(options.template) && !(await getSettings()).emailNotifications) {
      logger.info(`Email skipped (notifications turned off by an admin): ${options.template}`);
      return { status: 'skipped', reason: 'notifications_off' };
    }

    // Demo accounts use a domain with no mailbox; sending there would only bounce.
    if (isDemoEmail(options.to)) {
      logger.info(`Email skipped (demo account): ${options.template}`);
      return { status: 'skipped', reason: 'demo_address' };
    }

    // Skip addresses that bounced or complained earlier (see resend-webhook.ts).
    const [suppressed] = await db
      .select({ email: emailSuppressions.email })
      .from(emailSuppressions)
      .where(eq(emailSuppressions.email, options.to.toLowerCase()))
      .limit(1);
    if (suppressed) {
      logger.warn(`Email skipped (address suppressed): ${options.template}`);
      return { status: 'failed', reason: 'address_suppressed' };
    }

    const attempts = 3;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const { data, error } = await this.client.emails.send(
          {
            from: config.email.fromAddress,
            to: options.to,
            subject: rendered.subject,
            html: rendered.html,
            text: rendered.text,
            ...(config.email.replyTo ? { replyTo: config.email.replyTo } : {}),
          },
          options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined,
        );

        if (!error) {
          noteSend(true);
          return { status: 'accepted', providerMessageId: data?.id };
        }
        logger.error(`Resend error on attempt ${attempt}: ${error.message}`);
      } catch (error) {
        logger.error(`Resend request failed on attempt ${attempt}`, error);
      }
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
    noteSend(false);
    return { status: 'failed', reason: 'provider_error' };
  }
}

export const emailService = new EmailService();
