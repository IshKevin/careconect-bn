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
// Languages: English, Kinyarwanda and French; the person's saved language preference picks one.
// RELEASED_LANGUAGES are approved and always used. DRAFT_LANGUAGES (Kinyarwanda and French, written by
// developers, AI-assisted) are used only while drafts are allowed: ALLOW_DRAFT_TRANSLATIONS=true, or by
// default outside production. Otherwise the message goes in English. A language moves from DRAFT_LANGUAGES
// to RELEASED_LANGUAGES once a native speaker has reviewed every template. The tests fail if any template
// lacks a language or a translation uses other fields than English.

export type NotificationCategory = 'security' | 'emergency' | 'appointments' | 'reminders' | 'messages' | 'care' | 'billing' | 'operations' | 'support';
export type Channel = 'email' | 'sms' | 'push';
export type Language = 'en' | 'rw' | 'fr';
export const LANGUAGES: Language[] = ['en', 'rw', 'fr'];

export const CATEGORIES: NotificationCategory[] = ['security', 'emergency', 'appointments', 'reminders', 'messages', 'care', 'billing', 'operations', 'support'];
export const CHANNELS: Channel[] = ['email', 'sms', 'push'];
export const RELEASED_LANGUAGES: Language[] = ['en'];
/** DRAFT translation written by developers (AI-assisted). Must be reviewed by a native speaker before release. */
export const DRAFT_LANGUAGES: Language[] = ['rw', 'fr'];

/** Draft translations are sent when ALLOW_DRAFT_TRANSLATIONS=true, and by default outside production. */
export const draftTranslationsAllowed = (env: Record<string, string | undefined> = process.env) =>
  env.ALLOW_DRAFT_TRANSLATIONS ? env.ALLOW_DRAFT_TRANSLATIONS === 'true' : env.NODE_ENV !== 'production';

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
    // Isano: a doctor decided on, or asked about, the patient's treatment request. Details only in the app
    // (never a medicine, symptom or decision on the lock screen).
    name: 'isano-request-update',
    category: 'care',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: { inApp: { title: 'Your treatment request was updated', body: 'A doctor has looked at your request. Open Isano to see their answer.' }, push: GENERIC_PUSH },
    },
  },
  {
    // Isano: a patient asked for treatment (or answered the doctor's question).
    name: 'isano-request-new',
    category: 'operations',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: {
        inApp: { title: 'Treatment request from a patient', body: 'A patient you care for asked for treatment through Isano. Open treatment requests to review it.' },
        push: { title: 'IsanoMed', body: 'You have a new work update. Open IsanoMed to see it.' },
      },
    },
  },
  {
    // Isano: a warning sign in a patient's session. The emergency workflow alerts responders; this tells the care team.
    name: 'isano-red-flag',
    category: 'operations',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: {
        inApp: { title: 'Warning sign in an Isano session', body: 'A patient you care for described a possible warning sign to Isano. They were told to call the emergency number, and an emergency case was opened.' },
        push: { title: 'IsanoMed', body: 'You have an urgent work update. Open IsanoMed to see it.' },
      },
    },
  },
  {
    // Online screening: a doctor took the patient's place in the video queue and the call is open.
    name: 'screening-visit-ready',
    category: 'care',
    urgency: 'urgent',
    channels: ['push'],
    publicFields: [],
    text: {
      en: { inApp: { title: 'A doctor is ready for your video call', body: 'Open IsanoMed now to join the call.' }, push: { title: 'IsanoMed', body: 'Your call is ready. Open IsanoMed to join.' } },
    },
  },
  {
    // Online screening: the doctor recorded the outcome of the video call. Details only in the app.
    name: 'screening-visit-outcome',
    category: 'care',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: { inApp: { title: 'Your video check is finished', body: 'Open IsanoMed to see what the doctor said and what to do next.' }, push: GENERIC_PUSH },
    },
  },
  {
    // Review queue: a doctor confirmed or corrected the engine's screening result. Details only in the app.
    name: 'screening-review-outcome',
    category: 'care',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: { inApp: { title: 'A doctor checked your screening result', body: 'Open IsanoMed to see the doctor’s answer.' }, push: GENERIC_PUSH },
    },
  },
  {
    // Review queue: a screening result needs a doctor (programme answers or an Isano session).
    name: 'screening-review-new',
    category: 'operations',
    urgency: 'normal',
    channels: ['push'],
    publicFields: [],
    text: {
      en: {
        inApp: { title: 'Screening result to review', body: 'A screening result needs a doctor’s review. Open the review queue to see it.' },
        push: { title: 'IsanoMed', body: 'You have a new work update. Open IsanoMed to see it.' },
      },
    },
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
  {
    // Owner oversight: a sensitive action (price or feature change, licence decision, role change, data export,
    // refund, billing flag, repeated refusals, failed job, emergency volume) for platform admins. The detail names
    // the action and who did it, never health content; SMS and push carry only the count and the link.
    name: 'oversight-alert',
    category: 'security',
    urgency: 'normal',
    channels: ['email', 'sms', 'push'],
    emailTemplate: 'service-alert',
    publicFields: ['number', 'link'],
    noEscalation: true,
    text: {
      en: {
        inApp: { title: 'Sensitive action on IsanoMed', body: '{detail}. Open the owner view in the data portal to see it.' },
        push: { title: 'IsanoMed owner alert', body: 'A sensitive action needs your attention. Open the data portal to see it.' },
        sms: 'IsanoMed owner alert: {number} sensitive action(s) to review. {link}',
      },
    },
  },
  // Physician demo changes (BOOK-4, PAY-3, PAY-4, PAY-13, PAY-14, PAY-17, PAY-18): booking service fee, clinic
  // invoices and mutuelle transfers. The text message is sent straight to the number being billed (the patient or the
  // payer they named), so these templates list push only; notify() adds the in-app copy. Wording from the owner's report
  // ("Message wording to start from"), shortened for SMS where it would not fit in two messages. Never symptoms,
  // diagnosis or specialty (PAY-2); never a request for a PIN or card details (PAY-6, PAY-7).
  {
    name: "booking-fee-request",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["doctorName", "date", "time", "amount", "deadline", "link"],
    publicFieldReasons: {
      doctorName: "The owner's booking fee message names the doctor who confirmed (physician demo report, message wording). A name only: never a specialty.",
      amount: "The amount to pay, in RWF. Says nothing about health.",
      deadline: "When the booking service fee must be paid to keep the slot (PAY-17). Says nothing about health.",
    },
    text: {
      en: {
        inApp: { title: "Pay the booking service fee", body: "Dr. {doctorName} has confirmed your visit on {date}, {time}. Pay the {amount} RWF booking service fee by {deadline} to keep your slot. This fee is for IsanoMed's booking service, not for care. You will pay the consultation fee to the clinic at your visit. Your operator's charges may apply." },
        push: { title: "IsanoMed", body: "Your visit on {date} at {time} is confirmed. Pay the booking service fee to keep your slot." },
        sms: "IsanoMed: Dr. {doctorName} confirmed your visit {date}, {time}. Pay {amount} RWF booking service fee by {deadline} to keep it: {link} Not for care; you pay the clinic at the visit. Operator charges may apply.",
      },
    },
  },
  {
    name: "booking-fee-reminder",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["date", "time", "amount", "deadline", "link"],
    publicFieldReasons: {
      amount: "The amount to pay, in RWF. Says nothing about health.",
      deadline: "When the booking service fee must be paid to keep the slot (PAY-17). Says nothing about health.",
    },
    text: {
      en: {
        inApp: { title: "Booking service fee not paid yet", body: "Pay the {amount} RWF booking service fee by {deadline} to keep your visit on {date} at {time}. After that the slot is released. This fee is for IsanoMed's booking service, not for care. Your operator's charges may apply." },
        push: { title: "IsanoMed", body: "Pay the booking service fee to keep your visit on {date} at {time}." },
        sms: "IsanoMed reminder: pay the {amount} RWF booking service fee by {deadline} to keep your visit on {date} at {time}: {link} It is not for care. Operator charges may apply.",
      },
    },
  },
  {
    name: "booking-released",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["date", "time"],
    text: {
      en: {
        inApp: { title: "Slot released", body: "The booking service fee for your visit on {date} at {time} was not paid in time, so the slot was released. You can book again, or go to the clinic directly." },
        push: { title: "IsanoMed", body: "Your slot on {date} at {time} was released because the booking fee was not paid." },
        sms: "IsanoMed: the booking service fee for your visit on {date} at {time} was not paid in time, so the slot was released. You can book again in the app or go to the clinic directly.",
      },
    },
  },
  {
    name: "booking-fee-choice",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["date", "time"],
    text: {
      en: {
        inApp: { title: "Your visit was cancelled", body: "The clinic cancelled your visit on {date} at {time}. Choose a refund of the booking service fee, or keep it for a new date." },
        push: { title: "IsanoMed", body: "Your visit on {date} at {time} was cancelled. Choose a refund or a new date." },
        sms: "IsanoMed: the clinic cancelled your visit on {date} at {time}. Open the app to choose a refund of the booking service fee or a new date.",
      },
    },
  },
  {
    name: "clinic-invoice",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["invoiceNumber", "facilityName", "patientName", "date", "amount", "paymentWay", "link"],
    publicFieldReasons: {
      invoiceNumber: "The invoice reference the payer quotes; says nothing about health.",
      facilityName: "The owner's payment message names the clinic that sends the invoice (physician demo report, PAY-4). Review: a clinic whose name shows a specialty would reveal it (PAY-2).",
      patientName: "The payment message names whose visit is billed, so a payer named by the patient knows what they pay (PAY-4, PAY-5). No health detail is included.",
      amount: "The amount to pay, in RWF. Says nothing about health.",
      paymentWay: "How the invoice is paid (MTN MoMo, Airtel Money, card or bank transfer). Says nothing about health.",
    },
    text: {
      en: {
        inApp: { title: "Invoice from the clinic", body: "Invoice {invoiceNumber} from {facilityName} for the visit of {patientName} on {date}. Please pay {amount} RWF by {paymentWay}. Your operator's charges may apply. Never share your PIN or card details by phone or message." },
        push: { title: "IsanoMed", body: "You have a new invoice. Open the app to see it." },
        sms: "IsanoMed: invoice {invoiceNumber} from {facilityName} for the visit of {patientName} on {date}. Please pay {amount} RWF by {paymentWay}: {link} Operator charges may apply. Never share your PIN or card details.",
      },
    },
  },
  {
    name: "clinic-invoice-reminder",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["invoiceNumber", "amount", "link"],
    publicFieldReasons: {
      invoiceNumber: "The invoice reference the payer quotes; says nothing about health.",
      amount: "The amount to pay, in RWF. Says nothing about health.",
    },
    text: {
      en: {
        inApp: { title: "Invoice not paid yet", body: "Invoice {invoiceNumber} for {amount} RWF is not paid yet. Your operator's charges may apply. Never share your PIN or card details by phone or message." },
        push: { title: "IsanoMed", body: "An invoice is not paid yet. Open the app to see it." },
        sms: "IsanoMed reminder: invoice {invoiceNumber} for {amount} RWF is not paid yet: {link} Operator charges may apply. Never share your PIN or card details.",
      },
    },
  },
  {
    name: "transfer-reminder",
    category: "reminders",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["date", "time"],
    text: {
      en: {
        inApp: { title: "Bring your transfer", body: "You booked with mutuelle de santé for {date}, {time}. Please request a transfer from your health centre before your visit and bring it with you. A missing transfer does not stop your booking." },
        push: { title: "IsanoMed", body: "You booked with mutuelle for {date}, {time}. Remember to request your transfer." },
        sms: "IsanoMed: you booked with mutuelle de santé for {date}, {time}. Please request a transfer from your health centre before your visit and bring it with you.",
      },
    },
  },
  {
    name: "payment-received",
    category: "billing",
    urgency: 'normal',
    channels: ['push'],
    publicFields: ["invoiceNumber", "amount"],
    publicFieldReasons: {
      invoiceNumber: "The invoice reference the payer quotes; says nothing about health.",
      amount: "The amount to pay, in RWF. Says nothing about health.",
    },
    text: {
      en: {
        inApp: { title: "Payment received", body: "We received {amount} RWF for invoice {invoiceNumber}. Thank you. Your receipt is in the app." },
        push: { title: "IsanoMed", body: "Your payment was received. Thank you." },
        sms: "IsanoMed: we received {amount} RWF for invoice {invoiceNumber}. Thank you. Keep this message as your receipt.",
      },
    },
  },
];


// ------------------------------------------------------------------ Kinyarwanda and French
// DRAFT translation written by developers (AI-assisted). Must be reviewed by a native speaker before release.
// Same {fields} as English (tested). SMS texts use only plain GSM characters (straight apostrophes, no
// circumflex), so a message keeps the 160-character parts of English; toSmsText() enforces it.
const PUSH_GENERIC_RW = { title: 'IsanoMed', body: 'Ufite amakuru mashya. Fungura porogaramu uyarebe.' };
const PUSH_GENERIC_FR = { title: 'IsanoMed', body: 'Vous avez une nouvelle information. Ouvrez l’application pour la voir.' };

const TRANSLATIONS: Record<string, { rw: Texts; fr: Texts }> = {
  // Physician demo changes: booking service fee, clinic invoices, transfers (DRAFT translations).
  "booking-fee-request": {
    rw: {
      inApp: { title: "Ishyura amafaranga yo gufata gahunda", body: "Dr. {doctorName} yemeje gahunda yawe yo {date}, saa {time}. Ishyura {amount} RWF y'serivisi yo gufata gahunda bitarenze {deadline} kugira ngo umwanya wawe ugumeho. Aya mafaranga ni aya serivisi ya IsanoMed yo gufata gahunda, si ay'ubuvuzi. Amafaranga yo kwisuzumisha uzayishyura ivuriro igihe uje. Ikiguzi cy'ikigo cy'itumanaho gishobora kwiyongeraho." },
      push: { title: "IsanoMed", body: "Gahunda yawe yo {date}, saa {time} yemejwe. Ishyura amafaranga yo gufata gahunda kugira ngo umwanya ugumeho." },
      sms: "IsanoMed: Dr. {doctorName} yemeje gahunda yo {date}, {time}. Ishyura {amount} RWF yo gufata gahunda bitarenze {deadline}: {link} Si ay'ubuvuzi. Ivuriro urayishyura uje. Ikiguzi cy'itumanaho cyakwiyongeraho.",
    },
    fr: {
      inApp: { title: "Payez les frais de réservation", body: "Le Dr {doctorName} a confirmé votre visite du {date}, {time}. Payez les frais de service de réservation de {amount} RWF avant le {deadline} pour garder votre créneau. Ces frais sont pour le service de réservation d'IsanoMed, pas pour les soins. Vous paierez la consultation à la clinique lors de votre visite. Les frais de votre opérateur peuvent s'appliquer." },
      push: { title: "IsanoMed", body: "Votre visite du {date} à {time} est confirmée. Payez les frais de réservation pour garder votre créneau." },
      sms: "IsanoMed : Dr {doctorName} confirme votre visite du {date}, {time}. Payez la réservation, {amount} RWF, avant le {deadline} : {link} Pas pour les soins. Clinique payée sur place. Frais d'opérateur possibles.",
    },
  },
  "booking-fee-reminder": {
    rw: {
      inApp: { title: "Amafaranga yo gufata gahunda ntarishyurwa", body: "Ishyura {amount} RWF yo gufata gahunda bitarenze {deadline} kugira ngo gahunda yawe yo {date}, saa {time} igumeho. Nyuma y'icyo gihe umwanya urahabwa abandi. Aya mafaranga si ay'ubuvuzi. Ikiguzi cy'itumanaho gishobora kwiyongeraho." },
      push: { title: "IsanoMed", body: "Ishyura amafaranga yo gufata gahunda kugira ngo gahunda yo {date}, saa {time} igumeho." },
      sms: "IsanoMed yibutsa: ishyura {amount} RWF yo gufata gahunda bitarenze {deadline} kugira ngo gahunda yo {date}, saa {time} igumeho: {link} Si ay'ubuvuzi. Ikiguzi cy'itumanaho gishobora kwiyongeraho.",
    },
    fr: {
      inApp: { title: "Frais de réservation non payés", body: "Payez les frais de service de réservation de {amount} RWF avant le {deadline} pour garder votre visite du {date} à {time}. Ensuite, le créneau est libéré. Ces frais ne sont pas pour les soins. Les frais de votre opérateur peuvent s'appliquer." },
      push: { title: "IsanoMed", body: "Payez les frais de réservation pour garder votre visite du {date} à {time}." },
      sms: "Rappel IsanoMed : payez {amount} RWF de frais de réservation avant le {deadline} pour garder votre visite du {date} à {time} : {link} Pas pour les soins. Frais d'opérateur possibles.",
    },
  },
  "booking-released": {
    rw: {
      inApp: { title: "Umwanya wahawe abandi", body: "Amafaranga yo gufata gahunda yo {date}, saa {time} ntiyishyuwe ku gihe, umwanya uhabwa abandi. Ushobora gufata indi gahunda cyangwa ukajya ku ivuriro." },
      push: { title: "IsanoMed", body: "Umwanya wawe wo {date}, saa {time} wahawe abandi kuko amafaranga yo gufata gahunda atishyuwe." },
      sms: "IsanoMed: amafaranga yo gufata gahunda yo {date}, saa {time} ntiyishyuwe ku gihe, umwanya uhabwa abandi. Ushobora gufata indi gahunda muri porogaramu cyangwa ukajya ku ivuriro.",
    },
    fr: {
      inApp: { title: "Créneau libéré", body: "Les frais de réservation de votre visite du {date} à {time} n'ont pas été payés à temps : le créneau a été libéré. Vous pouvez réserver de nouveau ou aller directement à la clinique." },
      push: { title: "IsanoMed", body: "Votre créneau du {date} à {time} a été libéré car les frais de réservation n'ont pas été payés." },
      sms: "IsanoMed : les frais de réservation de votre visite du {date} à {time} n'ont pas été payés à temps, le créneau a été libéré. Réservez de nouveau dans l'application ou allez à la clinique.",
    },
  },
  "booking-fee-choice": {
    rw: {
      inApp: { title: "Gahunda yawe yahagaritswe", body: "Ivuriro ryahagaritse gahunda yawe yo {date}, saa {time}. Hitamo gusubizwa amafaranga yo gufata gahunda cyangwa kuyakoresha ku yindi tariki." },
      push: { title: "IsanoMed", body: "Gahunda yawe yo {date}, saa {time} yahagaritswe. Hitamo gusubizwa cyangwa indi tariki." },
      sms: "IsanoMed: ivuriro ryahagaritse gahunda yawe yo {date}, saa {time}. Fungura porogaramu uhitemo gusubizwa amafaranga yo gufata gahunda cyangwa indi tariki.",
    },
    fr: {
      inApp: { title: "Votre visite a été annulée", body: "La clinique a annulé votre visite du {date} à {time}. Choisissez le remboursement des frais de réservation, ou gardez-les pour une nouvelle date." },
      push: { title: "IsanoMed", body: "Votre visite du {date} à {time} a été annulée. Choisissez un remboursement ou une nouvelle date." },
      sms: "IsanoMed : la clinique a annulé votre visite du {date} à {time}. Ouvrez l'application pour choisir le remboursement des frais de réservation ou une nouvelle date.",
    },
  },
  "clinic-invoice": {
    rw: {
      inApp: { title: "Fagitire y'ivuriro", body: "Fagitire {invoiceNumber} ya {facilityName} y'isuzuma rya {patientName} ryo {date}. Ishyura {amount} RWF ukoresheje {paymentWay}. Ikiguzi cy'ikigo cy'itumanaho gishobora kwiyongeraho. Ntuzigere uha undi PIN cyangwa amakuru y'ikarita yawe kuri telefoni cyangwa mu butumwa." },
      push: { title: "IsanoMed", body: "Ufite fagitire nshya. Fungura porogaramu uyirebe." },
      sms: "IsanoMed: fagitire {invoiceNumber} ya {facilityName} y'isuzuma rya {patientName} ryo {date}. Ishyura {amount} RWF ukoresheje {paymentWay}: {link} Ikiguzi cy'itumanaho cyakwiyongeraho. Ntutange PIN cyangwa ikarita.",
    },
    fr: {
      inApp: { title: "Facture de la clinique", body: "Facture {invoiceNumber} de {facilityName} pour la visite de {patientName} le {date}. Veuillez payer {amount} RWF par {paymentWay}. Les frais de votre opérateur peuvent s'appliquer. Ne communiquez jamais votre code PIN ni votre carte par téléphone ou message." },
      push: { title: "IsanoMed", body: "Vous avez une nouvelle facture. Ouvrez l’application pour la voir." },
      sms: "IsanoMed : facture {invoiceNumber} de {facilityName}, visite de {patientName} le {date}. Payez {amount} RWF par {paymentWay} : {link} Frais d'opérateur possibles. Ne donnez jamais votre PIN ni votre carte.",
    },
  },
  "clinic-invoice-reminder": {
    rw: {
      inApp: { title: "Fagitire itarishyurwa", body: "Fagitire {invoiceNumber} ya {amount} RWF ntiyarishyurwa. Ikiguzi cy'ikigo cy'itumanaho gishobora kwiyongeraho. Ntuzigere uha undi PIN cyangwa amakuru y'ikarita yawe." },
      push: { title: "IsanoMed", body: "Hari fagitire itarishyurwa. Fungura porogaramu uyirebe." },
      sms: "IsanoMed yibutsa: fagitire {invoiceNumber} ya {amount} RWF ntiyarishyurwa: {link} Ikiguzi cy'itumanaho gishobora kwiyongeraho. Ntutange PIN cyangwa ikarita.",
    },
    fr: {
      inApp: { title: "Facture non payée", body: "La facture {invoiceNumber} de {amount} RWF n'est pas encore payée. Les frais de votre opérateur peuvent s'appliquer. Ne communiquez jamais votre code PIN ni votre carte." },
      push: { title: "IsanoMed", body: "Une facture n'est pas encore payée. Ouvrez l’application pour la voir." },
      sms: "Rappel IsanoMed : la facture {invoiceNumber} de {amount} RWF n'est pas payée : {link} Frais d'opérateur possibles. Ne donnez jamais votre PIN ni votre carte.",
    },
  },
  "transfer-reminder": {
    rw: {
      inApp: { title: "Zana transferi yawe", body: "Wafashe gahunda ukoresheje mituweli yo {date}, saa {time}. Saba transferi ku kigo nderabuzima cyawe mbere yo kuza, kandi uyizane. Kutagira transferi ntibibuza gahunda yawe." },
      push: { title: "IsanoMed", body: "Wafashe gahunda ukoresheje mituweli yo {date}, saa {time}. Wibuke gusaba transferi." },
      sms: "IsanoMed: wafashe gahunda ukoresheje mituweli yo {date}, saa {time}. Saba transferi ku kigo nderabuzima cyawe mbere yo kuza, kandi uyizane.",
    },
    fr: {
      inApp: { title: "Apportez votre transfert", body: "Vous avez réservé avec la mutuelle de santé pour le {date}, {time}. Demandez un transfert à votre centre de santé avant votre visite et apportez-le. Un transfert manquant n'annule pas votre réservation." },
      push: { title: "IsanoMed", body: "Vous avez réservé avec la mutuelle pour le {date}, {time}. Pensez à demander votre transfert." },
      sms: "IsanoMed : vous avez réservé avec la mutuelle de santé pour le {date}, {time}. Demandez un transfert à votre centre de santé avant la visite et apportez-le.",
    },
  },
  "payment-received": {
    rw: {
      inApp: { title: "Ubwishyu bwakiriwe", body: "Twakiriye {amount} RWF ya fagitire {invoiceNumber}. Murakoze. Inyemezabwishyu iri muri porogaramu." },
      push: { title: "IsanoMed", body: "Ubwishyu bwawe bwakiriwe. Murakoze." },
      sms: "IsanoMed: twakiriye {amount} RWF ya fagitire {invoiceNumber}. Murakoze. Bika ubu butumwa nk'inyemezabwishyu.",
    },
    fr: {
      inApp: { title: "Paiement reçu", body: "Nous avons reçu {amount} RWF pour la facture {invoiceNumber}. Merci. Votre reçu est dans l’application." },
      push: { title: "IsanoMed", body: "Votre paiement a été reçu. Merci." },
      sms: "IsanoMed : nous avons reçu {amount} RWF pour la facture {invoiceNumber}. Merci. Gardez ce message comme reçu.",
    },
  },
  'appointment-confirmed': {
    rw: {
      inApp: { title: 'Gahunda yemejwe', body: 'Gahunda yawe na {doctorName} ni {date}, saa {time}.' },
      push: { title: 'IsanoMed', body: 'Gahunda yawe yo {date}, saa {time} yemejwe.' },
      sms: 'IsanoMed: gahunda yawe yo {date}, saa {time} yemejwe. Ibisobanuro biri muri porogaramu.',
    },
    fr: {
      inApp: { title: 'Rendez-vous confirmé', body: 'Votre rendez-vous avec {doctorName} est le {date} à {time}.' },
      push: { title: 'IsanoMed', body: 'Votre rendez-vous du {date} à {time} est confirmé.' },
      sms: "IsanoMed : votre rendez-vous du {date} à {time} est confirmé. Les détails sont dans l'application.",
    },
  },
  'appointment-rescheduled': {
    rw: {
      inApp: { title: 'Gahunda yimuwe', body: 'Gahunda yawe na {doctorName} ubu ni {date}, saa {time}.' },
      push: { title: 'IsanoMed', body: 'Gahunda yawe yimuriwe {date}, saa {time}.' },
      sms: 'IsanoMed: gahunda yawe yimuriwe {date}, saa {time}. Ibisobanuro biri muri porogaramu.',
    },
    fr: {
      inApp: { title: 'Rendez-vous déplacé', body: 'Votre rendez-vous avec {doctorName} est maintenant le {date} à {time}.' },
      push: { title: 'IsanoMed', body: 'Votre rendez-vous est déplacé au {date} à {time}.' },
      sms: "IsanoMed : votre rendez-vous est déplacé au {date} à {time}. Les détails sont dans l'application.",
    },
  },
  'appointment-cancelled': {
    rw: {
      inApp: { title: 'Gahunda yahagaritswe', body: 'Gahunda yawe na {doctorName} yo {date}, saa {time} yahagaritswe.' },
      push: { title: 'IsanoMed', body: 'Gahunda yawe yo {date}, saa {time} yahagaritswe.' },
      sms: 'IsanoMed: gahunda yawe yo {date}, saa {time} yahagaritswe. Ushobora gufata indi muri porogaramu.',
    },
    fr: {
      inApp: { title: 'Rendez-vous annulé', body: 'Votre rendez-vous avec {doctorName} du {date} à {time} a été annulé.' },
      push: { title: 'IsanoMed', body: 'Votre rendez-vous du {date} à {time} a été annulé.' },
      sms: "IsanoMed : votre rendez-vous du {date} à {time} a été annulé. Vous pouvez en prendre un autre dans l'application.",
    },
  },
  'appointment-reminder': {
    rw: {
      inApp: { title: 'Kwibutsa gahunda', body: 'Ufite gahunda kwa muganga {date}, saa {time}.' },
      push: { title: 'IsanoMed irakwibutsa', body: 'Ufite gahunda kwa muganga {date}, saa {time}.' },
      sms: 'IsanoMed irakwibutsa: ufite gahunda kwa muganga {date}, saa {time}.',
    },
    fr: {
      inApp: { title: 'Rappel de rendez-vous', body: 'Vous avez un rendez-vous le {date} à {time}.' },
      push: { title: 'Rappel IsanoMed', body: 'Vous avez un rendez-vous le {date} à {time}.' },
      sms: 'Rappel IsanoMed : vous avez un rendez-vous le {date} à {time}.',
    },
  },
  'new-message': {
    rw: {
      inApp: { title: 'Ubutumwa bushya', body: '{senderName} yakoherereje ubutumwa.' },
      push: { title: 'IsanoMed', body: 'Ufite ubutumwa bushya. Fungura porogaramu ubusome.' },
      sms: 'IsanoMed: ufite ubutumwa bushya. Injira ubusome: {link}',
    },
    fr: {
      inApp: { title: 'Nouveau message', body: '{senderName} vous a envoyé un message.' },
      push: { title: 'IsanoMed', body: 'Vous avez un nouveau message. Ouvrez l’application pour le lire.' },
      sms: 'IsanoMed : vous avez un nouveau message. Connectez-vous pour le lire : {link}',
    },
  },
  'facility-update': {
    rw: { inApp: { title: '{title}', body: '{body}' }, push: PUSH_GENERIC_RW },
    fr: { inApp: { title: '{title}', body: '{body}' }, push: PUSH_GENERIC_FR },
  },
  'record-correction-decided': {
    // {outcome} is the decision word sent by the service ("accepted" / "declined"): localizeData() translates it.
    rw: {
      inApp: { title: 'Icyifuzo cyawe cyo gukosora cyasubijwe', body: 'Muganga yasubije icyifuzo cyawe cyo gukosora amakuru yawe: {outcome}. Gifungure urebe icyo yanditse.' },
      push: PUSH_GENERIC_RW,
    },
    fr: {
      inApp: { title: 'Votre demande de correction a reçu une réponse', body: 'Un soignant a répondu à votre demande de correction de votre dossier : {outcome}. Ouvrez-la pour lire sa note.' },
      push: PUSH_GENERIC_FR,
    },
  },
  'work-update': {
    rw: { inApp: { title: '{title}', body: '{body}' }, push: { title: 'IsanoMed', body: 'Ufite amakuru mashya y’akazi. Fungura IsanoMed uyarebe.' } },
    fr: { inApp: { title: '{title}', body: '{body}' }, push: { title: 'IsanoMed', body: 'Vous avez une nouvelle information de travail. Ouvrez IsanoMed pour la voir.' } },
  },
  'isano-request-update': {
    rw: { inApp: { title: 'Icyifuzo cyawe cy’ubuvuzi cyavuguruwe', body: 'Muganga yarebye icyifuzo cyawe. Fungura Isano urebe igisubizo cye.' }, push: PUSH_GENERIC_RW },
    fr: { inApp: { title: 'Votre demande de traitement a été mise à jour', body: 'Un médecin a examiné votre demande. Ouvrez Isano pour voir sa réponse.' }, push: PUSH_GENERIC_FR },
  },
  'isano-request-new': {
    rw: {
      inApp: { title: 'Icyifuzo cy’ubuvuzi cy’umurwayi', body: 'Umurwayi ukurikirana yasabye ubuvuzi binyuze kuri Isano. Fungura ibyifuzo by’ubuvuzi ubisuzume.' },
      push: { title: 'IsanoMed', body: 'Ufite amakuru mashya y’akazi. Fungura IsanoMed uyarebe.' },
    },
    fr: {
      inApp: { title: 'Demande de traitement d’un patient', body: 'Un patient que vous suivez a demandé un traitement via Isano. Ouvrez les demandes de traitement pour l’examiner.' },
      push: { title: 'IsanoMed', body: 'Vous avez une nouvelle information de travail. Ouvrez IsanoMed pour la voir.' },
    },
  },
  'isano-red-flag': {
    rw: {
      inApp: { title: 'Ikimenyetso cy’ibyihutirwa mu kiganiro na Isano', body: 'Umurwayi ukurikirana yabwiye Isano ikimenyetso gishobora kuba icy’ibyihutirwa. Yabwiwe guhamagara nimero y’ubutabazi, kandi dosiye y’ubutabazi yafunguwe.' },
      push: { title: 'IsanoMed', body: 'Ufite amakuru y’akazi yihutirwa. Fungura IsanoMed uyarebe.' },
    },
    fr: {
      inApp: { title: 'Signe d’alerte dans une session Isano', body: 'Un patient que vous suivez a décrit un possible signe d’alerte à Isano. On lui a dit d’appeler le numéro d’urgence et un dossier d’urgence a été ouvert.' },
      push: { title: 'IsanoMed', body: 'Vous avez une information de travail urgente. Ouvrez IsanoMed pour la voir.' },
    },
  },
  'screening-visit-ready': {
    rw: { inApp: { title: 'Muganga yiteguye ikiganiro cya videwo', body: 'Fungura IsanoMed nonaha winjire mu kiganiro.' }, push: { title: 'IsanoMed', body: 'Ikiganiro cyawe kiteguye. Fungura IsanoMed winjiremo.' } },
    fr: { inApp: { title: 'Un médecin est prêt pour votre appel vidéo', body: 'Ouvrez IsanoMed maintenant pour rejoindre l’appel.' }, push: { title: 'IsanoMed', body: 'Votre appel est prêt. Ouvrez IsanoMed pour le rejoindre.' } },
  },
  'screening-visit-outcome': {
    rw: { inApp: { title: 'Isuzuma ryawe kuri videwo ryarangiye', body: 'Fungura IsanoMed urebe icyo muganga yavuze n’icyo ukwiye gukora.' }, push: PUSH_GENERIC_RW },
    fr: { inApp: { title: 'Votre consultation vidéo est terminée', body: 'Ouvrez IsanoMed pour voir ce que le médecin a dit et la suite à donner.' }, push: PUSH_GENERIC_FR },
  },
  'screening-review-outcome': {
    rw: { inApp: { title: 'Muganga yarebye igisubizo cy’isuzuma ryawe', body: 'Fungura IsanoMed urebe igisubizo cya muganga.' }, push: PUSH_GENERIC_RW },
    fr: { inApp: { title: 'Un médecin a vérifié votre résultat de dépistage', body: 'Ouvrez IsanoMed pour voir la réponse du médecin.' }, push: PUSH_GENERIC_FR },
  },
  'screening-review-new': {
    rw: {
      inApp: { title: 'Igisubizo cy’isuzuma gikeneye kurebwa', body: 'Igisubizo cy’isuzuma gikeneye kurebwa na muganga. Fungura urutonde rwo gusuzuma ukirebe.' },
      push: { title: 'IsanoMed', body: 'Ufite amakuru mashya y’akazi. Fungura IsanoMed uyarebe.' },
    },
    fr: {
      inApp: { title: 'Résultat de dépistage à examiner', body: 'Un résultat de dépistage doit être examiné par un médecin. Ouvrez la file d’examen pour le voir.' },
      push: { title: 'IsanoMed', body: 'Vous avez une nouvelle information de travail. Ouvrez IsanoMed pour la voir.' },
    },
  },
  'emergency-contact-alert': {
    rw: {
      inApp: { title: 'Impuruza y’ubutabazi', body: '{patientName} yasabye ubufasha saa {time}.' },
      sms: 'IsanoMed: {patientName} yasabye ubufasha saa {time}. Mumuhamagare. Niba ari mu kaga, hamagara {emergencyNumber}. {link}',
    },
    fr: {
      inApp: { title: 'Alerte d’urgence', body: '{patientName} a demandé de l’aide à {time}.' },
      sms: "IsanoMed : {patientName} a demandé de l'aide à {time}. Appelez cette personne. En cas de danger, appelez le {emergencyNumber}. {link}",
    },
  },
  'emergency-contact-verify': {
    rw: {
      inApp: { title: 'Gusabwa kuba uwo guhamagara mu byihutirwa', body: '{patientName} yakwanditse nk’uwo guhamagara mu byihutirwa.' },
      sms: '{patientName} yakwanditse kuri IsanoMed nk\'uwo guhamagara mu byihutirwa. Emeza cyangwa wange: {link}',
    },
    fr: {
      inApp: { title: 'Demande de contact d’urgence', body: '{patientName} vous a ajouté comme contact d’urgence.' },
      sms: "{patientName} vous a ajouté comme contact d'urgence sur IsanoMed. Acceptez ou refusez : {link}",
    },
  },
  'emergency-responder-alert': {
    rw: {
      inApp: { title: 'Ubutabazi butegereje', body: 'Ikibazo ({level}) cyafunguwe saa {time} gitegereje umutabazi.' },
      push: { title: 'IsanoMed ubutabazi', body: 'Ikibazo ({level}) gitegereje umutabazi.' },
      sms: 'IsanoMed: ikibazo ({level}) cyafunguwe saa {time} gitegereje umutabazi. {link}',
    },
    fr: {
      inApp: { title: 'Urgence en attente', body: 'Un cas ({level}) ouvert à {time} attend un intervenant.' },
      push: { title: 'Urgence IsanoMed', body: 'Un cas ({level}) attend un intervenant.' },
      sms: 'IsanoMed : un cas ({level}) ouvert à {time} attend un intervenant. {link}',
    },
  },
  'phone-verify': {
    rw: {
      inApp: { title: 'Kwemeza telefoni', body: 'Kode yo kwemeza yoherejwe kuri telefoni yawe.' },
      sms: 'Kode yawe ya IsanoMed ni {code}. Irangira mu minota {minutes}. Ntuzayihe undi muntu.',
    },
    fr: {
      inApp: { title: 'Confirmation du téléphone', body: 'Un code de confirmation a été envoyé sur votre téléphone.' },
      sms: 'Votre code IsanoMed est {code}. Il expire dans {minutes} minutes. Ne le partagez avec personne.',
    },
  },
  'delivery-failed-alert': {
    rw: {
      inApp: { title: 'Ubutumwa bwihutirwa ntibwagezeyo', body: 'Ubutumwa bwihutirwa ({channel}) ntibwashoboye kugera: {detail}. Fungura igenzura ry’ubutumwa wongere ugerageze.' },
      push: { title: 'IsanoMed imikorere', body: 'Ubutumwa bwihutirwa ntibwashoboye kugera.' },
      sms: 'IsanoMed: ubutumwa bwihutirwa ({number}) ntibwagezeyo. Reba igenzura ry\'ubutumwa: {link}',
    },
    fr: {
      inApp: { title: 'Message urgent non remis', body: 'Un message urgent ({channel}) n’a pas pu être remis : {detail}. Ouvrez le suivi des envois pour réessayer.' },
      push: { title: 'IsanoMed exploitation', body: 'Un message urgent n’a pas pu être remis.' },
      sms: 'IsanoMed : messages urgents non remis : {number}. Voir le suivi des envois : {link}',
    },
  },
  'oversight-alert': {
    rw: {
      inApp: { title: 'Igikorwa cy’ingenzi kuri IsanoMed', body: '{detail}. Fungura igice cya nyir’urubuga muri data portal ukirebe.' },
      push: { title: 'IsanoMed: menyesha nyir’urubuga', body: 'Hari igikorwa cy’ingenzi gikeneye ko ukireba. Fungura data portal.' },
      sms: 'IsanoMed: ibikorwa by\'ingenzi {number} byo kureba. {link}',
    },
    fr: {
      inApp: { title: 'Action sensible sur IsanoMed', body: '{detail}. Ouvrez la vue propriétaire dans le portail de données pour la voir.' },
      push: { title: 'Alerte propriétaire IsanoMed', body: 'Une action sensible demande votre attention. Ouvrez le portail de données.' },
      sms: 'IsanoMed : actions sensibles a examiner : {number}. {link}',
    },
  },
  'security-alert': {
    rw: {
      inApp: { title: 'Hagaragaye ibikorwa biteye amakenga', body: '{detail}. Fungura ibyabaye ku mutekano ubisuzume.' },
      push: { title: 'IsanoMed umutekano', body: 'Hagaragaye ibikorwa biteye amakenga. Fungura porogaramu ubisuzume.' },
    },
    fr: {
      inApp: { title: 'Activité suspecte détectée', body: '{detail}. Ouvrez les événements de sécurité pour l’examiner.' },
      push: { title: 'Sécurité IsanoMed', body: 'Une activité suspecte a été détectée. Ouvrez l’application pour l’examiner.' },
    },
  },
};

for (const t of list) Object.assign(t.text, TRANSLATIONS[t.name] ?? {});

// ------------------------------------------------------------------ language-specific values

const RW_DAYS = ['Ku cyumweru', 'Kuwa mbere', 'Kuwa kabiri', 'Kuwa gatatu', 'Kuwa kane', 'Kuwa gatanu', 'Kuwa gatandatu'];
const RW_MONTHS = ['Mutarama', 'Gashyantare', 'Werurwe', 'Mata', 'Gicurasi', 'Kamena', 'Nyakanga', 'Kanama', 'Nzeri', 'Ukwakira', 'Ugushyingo', 'Ukuboza'];
const FR_DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const FR_MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const EN_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A calendar day ("2026-12-30") written out in a language: "Wednesday, 30 December 2026", "Kuwa gatatu, 30 Ukuboza 2026", "mercredi 30 décembre 2026". */
export const formatDay = (day: string, language: Language): string | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const weekday = new Date(Date.UTC(y, mo, d)).getUTCDay();
  if (language === 'rw') return `${RW_DAYS[weekday]}, ${d} ${RW_MONTHS[mo]} ${y}`;
  if (language === 'fr') return `${FR_DAYS[weekday]} ${d} ${FR_MONTHS[mo]} ${y}`;
  return `${EN_DAYS[weekday]}, ${d} ${EN_MONTHS[mo]} ${y}`;
};

const OUTCOME_WORDS: Record<string, Record<Language, string>> = {
  accepted: { en: 'accepted', rw: 'cyemewe', fr: 'acceptée' },
  declined: { en: 'declined', rw: 'cyanzwe', fr: 'refusée' },
};

/**
 * Values that depend on the language: `day` (an ISO date sent with the data) is written out as `date`,
 * and known decision words are translated. Everything else is used as given.
 */
export const localizeData = (data: Record<string, string>, language: Language): Record<string, string> => {
  const out = { ...data };
  const date = out.day ? formatDay(out.day, language) : null;
  if (date) out.date = date;
  if (out.outcome && OUTCOME_WORDS[out.outcome]) out.outcome = OUTCOME_WORDS[out.outcome][language];
  return out;
};

// Characters a phone sends in the 7-bit GSM alphabet (160 per part). One character outside it makes the
// whole message UCS-2 (70 per part), so translated SMS are written with these only.
const GSM7 = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
const SMS_REPLACE: Record<string, string> = { '’': "'", '‘': "'", '“': '"', '”': '"', 'â': 'a', 'ê': 'e', 'î': 'i', 'ô': 'o', 'û': 'u', 'ç': 'c', 'ë': 'e', 'ï': 'i', 'È': 'E', 'Ê': 'E', 'À': 'A', 'Â': 'A', 'Ô': 'O', 'Î': 'I', 'Û': 'U', '…': '...', '\u00a0': ' ', '\u202f': ' ' };

export const isGsm7 = (text: string) => GSM7.test(text);

/** SMS text in plain GSM characters (curly quotes and circumflex letters replaced). */
export const toSmsText = (text: string) => (isGsm7(text) ? text : [...text].map((c) => (isGsm7(c) ? c : SMS_REPLACE[c] ?? '?')).join(''));

export const TEMPLATES: Record<string, NotificationTemplate> = Object.fromEntries(list.map((t) => [t.name, t]));

export const fill = (text: string, data: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => data[key] ?? '');
export const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/**
 * The text for the person's language: an approved language always, a draft one only while drafts are
 * allowed; English otherwise (fallback says so).
 */
export const textsFor = (
  template: NotificationTemplate,
  language: string,
  allowDraft: boolean = draftTranslationsAllowed(),
): { texts: Texts; language: Language; fallback: boolean; draft: boolean } => {
  const lang = language as Language;
  if (RELEASED_LANGUAGES.includes(lang) && template.text[lang]) return { texts: template.text[lang]!, language: lang, fallback: false, draft: false };
  if (allowDraft && DRAFT_LANGUAGES.includes(lang) && template.text[lang]) return { texts: template.text[lang]!, language: lang, fallback: false, draft: true };
  return { texts: template.text.en, language: 'en', fallback: lang !== 'en', draft: false };
};
