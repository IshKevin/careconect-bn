import type { EmailTemplateName } from './email.service';

// NT05 / NT08: every message the notification layer sends, in each language.
//
// Each template has four surfaces:
//   inApp   title and body in the app's inbox. Only the signed-in person sees it.
//   push    what a phone shows on its lock screen. PUBLIC.
//   sms     the text message. PUBLIC (shows on lock screens, stays on the phone).
//   email   the existing HTML email template (email.service.ts); its subject is PUBLIC.
//
// Public surfaces may only use the fields listed in `publicFields`, and each of those must be in
// PUBLIC_FIELD_ALLOWLIST or justified in `publicFieldReasons`. The privacy tests
// (notification-privacy.test.ts) render every public surface and fail on anything else. No
// diagnosis, symptom, medicine, test name, result, doctor specialty or facility name ever goes on
// a public surface.
//
// Languages: a template is sent in the person's language only when that language's text is
// approved. RELEASED_LANGUAGES lists the languages every template must have; the tests fail if a
// released language is missing anywhere. Kinyarwanda is added to it once translators have
// approved every template (DRAFT: needs translation and approval).

export type NotificationCategory = 'security' | 'emergency' | 'appointments' | 'reminders' | 'messages' | 'care' | 'billing' | 'operations' | 'support';
export type Channel = 'email' | 'sms' | 'push';
export type Language = 'en' | 'rw';

export const CATEGORIES: NotificationCategory[] = ['security', 'emergency', 'appointments', 'reminders', 'messages', 'care', 'billing', 'operations', 'support'];
export const CHANNELS: Channel[] = ['email', 'sms', 'push'];
export const RELEASED_LANGUAGES: Language[] = ['en'];

/**
 * DRAFT channel policy, for the product owner and DPO to approve.
 * mandatory: sent on every channel the person can receive, whatever their preferences.
 * defaults: whether a channel is on until the person changes it.
 */
export const CATEGORY_POLICY: Record<NotificationCategory, { mandatory: boolean; defaults: Record<Channel, boolean>; label: string }> = {
  security: { mandatory: true, defaults: { email: true, sms: true, push: false }, label: 'Account security' },
  emergency: { mandatory: true, defaults: { email: true, sms: true, push: true }, label: 'Emergencies' },
  appointments: { mandatory: false, defaults: { email: true, sms: false, push: true }, label: 'Appointment changes' },
  reminders: { mandatory: false, defaults: { email: true, sms: true, push: true }, label: 'Reminders' },
  messages: { mandatory: false, defaults: { email: true, sms: false, push: true }, label: 'Messages from your care team' },
  care: { mandatory: false, defaults: { email: true, sms: false, push: true }, label: 'Results, prescriptions and care updates' },
  billing: { mandatory: false, defaults: { email: true, sms: false, push: false }, label: 'Invoices and payments' },
  operations: { mandatory: false, defaults: { email: true, sms: false, push: true }, label: 'Work updates' },
  support: { mandatory: false, defaults: { email: true, sms: false, push: false }, label: 'Support requests' },
};

/** Fields any template may put on a public surface: none of them says anything about health. */
export const PUBLIC_FIELD_ALLOWLIST = ['date', 'time', 'code', 'minutes', 'number', 'link', 'level', 'emergencyNumber'] as const;

export interface Texts {
  inApp: { title: string; body: string };
  push?: { title: string; body: string };
  sms?: string;
}

export interface NotificationTemplate {
  name: string;
  category: NotificationCategory;
  urgency: 'normal' | 'urgent';
  /** Channels this template can go out on (in-app is always written for a signed-up person). */
  channels: Channel[];
  /** The HTML email used for the email channel. */
  emailTemplate?: EmailTemplateName;
  /** Data fields that may appear on push, SMS or email subject. */
  publicFields: string[];
  /** Why a field outside the allowlist is acceptable on a public surface. */
  publicFieldReasons?: Record<string, string>;
  /** A failure here is not escalated (avoids alert loops). */
  noEscalation?: boolean;
  text: Partial<Record<Language, Texts>> & { en: Texts };
}

const GENERIC_PUSH = { title: 'IsanoMed', body: 'You have a new update. Open the app to see it.' };

const list: NotificationTemplate[] = [
  {
    name: 'appointment-confirmed',
    category: 'appointments',
    urgency: 'normal',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'appointment-confirmed',
    publicFields: ['date', 'time'],
    text: {
      en: {
        inApp: { title: 'Appointment confirmed', body: 'Your appointment with {doctorName} is on {date} at {time}.' },
        push: { title: 'IsanoMed', body: 'Your appointment on {date} at {time} is confirmed.' },
        sms: 'IsanoMed: your appointment on {date} at {time} is confirmed. Details are in the app.',
      },
    },
  },
  {
    name: 'appointment-rescheduled',
    category: 'appointments',
    urgency: 'normal',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'appointment-rescheduled',
    publicFields: ['date', 'time'],
    text: {
      en: {
        inApp: { title: 'Appointment moved', body: 'Your appointment with {doctorName} is now on {date} at {time}.' },
        push: { title: 'IsanoMed', body: 'Your appointment has moved to {date} at {time}.' },
        sms: 'IsanoMed: your appointment has moved to {date} at {time}. Details are in the app.',
      },
    },
  },
  {
    name: 'appointment-cancelled',
    category: 'appointments',
    urgency: 'normal',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'appointment-cancelled',
    publicFields: ['date', 'time'],
    text: {
      en: {
        inApp: { title: 'Appointment cancelled', body: 'Your appointment with {doctorName} on {date} at {time} was cancelled.' },
        push: { title: 'IsanoMed', body: 'Your appointment on {date} at {time} was cancelled.' },
        sms: 'IsanoMed: your appointment on {date} at {time} was cancelled. You can book again in the app.',
      },
    },
  },
  {
    name: 'appointment-reminder',
    category: 'reminders',
    urgency: 'normal',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'appointment-reminder',
    publicFields: ['date', 'time'],
    text: {
      en: {
        inApp: { title: 'Appointment reminder', body: 'You have an appointment on {date} at {time}.' },
        push: { title: 'IsanoMed reminder', body: 'You have an appointment on {date} at {time}.' },
        sms: 'IsanoMed reminder: you have an appointment on {date} at {time}.',
      },
    },
  },
  {
    name: 'new-message',
    category: 'messages',
    urgency: 'normal',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'new-message',
    publicFields: ['link'],
    text: {
      en: {
        inApp: { title: 'New message', body: '{senderName} sent you a message.' },
        push: { title: 'IsanoMed', body: 'You have a new message. Open the app to read it.' },
        sms: 'IsanoMed: you have a new message. Sign in to read it: {link}',
      },
    },
  },
  {
    // Facility notices (lab results ready, pharmacy updates, staff work). The in-app copy is the
    // facility notice itself, so this template only adds the phone alert.
    name: 'facility-update',
    category: 'care',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: { en: { inApp: { title: '{title}', body: '{body}' }, push: GENERIC_PUSH } },
  },
  {
    // PA10: a clinician answered the patient's correction request. Details only in the app.
    name: 'record-correction-decided',
    category: 'care',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: {
        inApp: { title: 'Your correction request was answered', body: 'A clinician has {outcome} your request to correct your record. Open it to see their note.' },
        push: GENERIC_PUSH,
      },
    },
  },
  {
    name: 'work-update',
    category: 'operations',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: { en: { inApp: { title: '{title}', body: '{body}' }, push: { title: 'IsanoMed', body: 'You have a new work update. Open IsanoMed to see it.' } } },
  },
  {
    name: 'emergency-contact-alert',
    category: 'emergency',
    urgency: 'urgent',
    channels: ['sms'],
    publicFields: ['patientName', 'time', 'emergencyNumber', 'link'],
    publicFieldReasons: { patientName: 'The contact must know who asked for help; the patient chose them and allowed this alert (EM09). No health detail is included.' },
    text: {
      en: {
        inApp: { title: 'Emergency alert', body: '{patientName} asked for help at {time}.' },
        sms: 'IsanoMed: {patientName} asked for help at {time}. Please call them. If they are in danger call {emergencyNumber}. {link}',
      },
    },
  },
  {
    name: 'emergency-contact-verify',
    category: 'security',
    urgency: 'normal',
    channels: ['sms'],
    publicFields: ['patientName', 'link'],
    publicFieldReasons: { patientName: 'The person must know who is asking them to be an emergency contact. No health detail is included.' },
    text: {
      en: {
        inApp: { title: 'Emergency contact request', body: '{patientName} added you as an emergency contact.' },
        sms: '{patientName} added you as an emergency contact on IsanoMed. Confirm or decline: {link}',
      },
    },
  },
  {
    name: 'emergency-responder-alert',
    category: 'emergency',
    urgency: 'urgent',
    channels: ['sms', 'push'],
    publicFields: ['level', 'time', 'link'],
    text: {
      en: {
        inApp: { title: 'Emergency waiting', body: 'An {level} case opened at {time} is waiting for a responder.' },
        push: { title: 'IsanoMed emergency', body: 'An {level} case is waiting for a responder.' },
        sms: 'IsanoMed: an {level} case opened at {time} is waiting for a responder. {link}',
      },
    },
  },
  {
    name: 'phone-verify',
    category: 'security',
    urgency: 'urgent',
    channels: ['sms'],
    publicFields: ['code', 'minutes'],
    noEscalation: true,
    text: {
      en: {
        inApp: { title: 'Phone confirmation', body: 'A confirmation code was sent to your phone.' },
        sms: 'Your IsanoMed code is {code}. It expires in {minutes} minutes. Never share it with anyone.',
      },
    },
  },
  {
    // NT06: sent to admins when an urgent message could not be delivered.
    name: 'delivery-failed-alert',
    category: 'operations',
    urgency: 'urgent',
    channels: ['email', 'push', 'sms'],
    emailTemplate: 'service-alert',
    publicFields: ['number', 'link'],
    noEscalation: true,
    text: {
      en: {
        inApp: { title: 'Urgent message not delivered', body: 'An urgent {channel} message could not be delivered: {detail}. Open delivery monitoring to retry or follow up.' },
        push: { title: 'IsanoMed operations', body: 'An urgent message could not be delivered.' },
        sms: 'IsanoMed: {number} urgent message(s) could not be delivered. Check delivery monitoring: {link}',
      },
    },
  },
  {
    // IN09: sent to admins when suspicious access is detected. No personal details: the event id only.
    name: 'security-alert',
    category: 'operations',
    urgency: 'urgent',
    channels: ['email', 'push'],
    emailTemplate: 'service-alert',
    publicFields: ['link'],
    noEscalation: true,
    text: {
      en: {
        inApp: { title: 'Suspicious activity detected', body: '{detail}. Open security events to review it.' },
        push: { title: 'IsanoMed security', body: 'Suspicious activity was detected. Open the app to review it.' },
      },
    },
  },
];

export const TEMPLATES: Record<string, NotificationTemplate> = Object.fromEntries(list.map((t) => [t.name, t]));

export const fill = (text: string, data: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => data[key] ?? '');
export const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/** The approved text for a language, falling back to English when that language is not released. */
export const textsFor = (template: NotificationTemplate, language: string): { texts: Texts; language: Language; fallback: boolean } => {
  const lang = language as Language;
  if (RELEASED_LANGUAGES.includes(lang) && template.text[lang]) return { texts: template.text[lang]!, language: lang, fallback: false };
  return { texts: template.text.en, language: 'en', fallback: lang !== 'en' };
};
