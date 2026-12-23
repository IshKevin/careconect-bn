// USSD menu text, one table per language. Every screen must fit in 182 characters with the
// "CON " / "END " prefix (tested in src/tests/ussd.test.ts). Placeholders are {name}.
//
// Only English is written. 'rw' and 'fr' are DRAFT copies of English, marked so, waiting for the
// translation pass (the owners review Kinyarwanda and French). Never put diagnoses, values or
// medicine names in any of these texts: a basic phone is often shared.

export type UssdLanguage = 'en' | 'rw' | 'fr';
export const USSD_LANGUAGES: UssdLanguage[] = ['en', 'rw', 'fr'];

export interface UssdTexts {
  /** DRAFT marker: true while the table is an untranslated copy of English. */
  draft: boolean;
  months: string[];
  chooseLanguage: string;
  main: string;
  emergency: string;
  emergencyNoAccount: string;
  sosSent: string;
  sosAlreadySent: string;
  sosFailed: string;
  noAccount: string;
  noPin: string;
  enterPin: string;
  wrongPin: string;
  locked: string;
  appointmentsNone: string;
  appointmentsList: string;
  cancelConfirm: string;
  cancelled: string;
  cancelRefused: string;
  results: string;
  remindersOn: string;
  remindersOff: string;
  remindersSaved: string;
  stateOn: string;
  stateOff: string;
  invalid: string;
  languageSaved: string;
  error: string;
  unavailable: string;
}

const en: UssdTexts = {
  draft: false,
  months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  // Language names are shown in their own language, so this screen is the same in every table.
  chooseLanguage: 'IsanoMed\n1 English\n2 Kinyarwanda\n3 Français',
  main: 'IsanoMed\n1 Emergency\n2 My appointments\n3 Results and prescriptions\n4 SMS reminders\n5 Change language',
  emergency: 'Emergency: call {number} now.\n1 Send SOS to IsanoMed\n0 Back',
  emergencyNoAccount: 'Emergency: call {number} now.',
  sosSent: 'SOS sent. The IsanoMed emergency team has been told. Call {number} now if you can.',
  sosAlreadySent: 'An SOS was sent a few minutes ago. The team has been told. Call {number} now.',
  sosFailed: 'The SOS could not be sent. Call {number} now.',
  noAccount: 'No confirmed IsanoMed account uses this number. Register in the IsanoMed app or ask at your health facility.',
  noPin: 'First set a USSD PIN in the IsanoMed app or website, in Settings.',
  enterPin: 'Enter your 4-digit IsanoMed PIN',
  wrongPin: 'Wrong PIN. Tries left: {left}\nEnter your 4-digit PIN',
  locked: 'Too many wrong PINs. Try again in {minutes} minutes.',
  appointmentsNone: 'You have no upcoming appointments.\n0 Back',
  appointmentsList: 'Your next appointments:\n{list}\nChoose one to cancel it\n0 Back',
  cancelConfirm: 'Cancel this appointment?\n{item}\n1 Yes, cancel\n0 No',
  cancelled: 'Your appointment is cancelled.',
  cancelRefused: 'This appointment can no longer be cancelled here. Please contact your health facility.',
  results: 'In the last 30 days you have {results} new results and {prescriptions} new prescriptions. See them in the IsanoMed app or at your facility.\n0 Back',
  remindersOn: 'SMS reminders are ON.\n1 Turn off\n0 Back',
  remindersOff: 'SMS reminders are OFF.\n1 Turn on\n0 Back',
  remindersSaved: 'Saved. SMS reminders are now {state}.',
  stateOn: 'ON',
  stateOff: 'OFF',
  invalid: 'Not a valid choice.',
  languageSaved: 'Language saved.',
  error: 'Sorry, something went wrong. Try again later. In an emergency call {number}.',
  unavailable: 'This service is not available now. In an emergency call {number}.',
};

// DRAFT: copies of English until the translation pass. Replace each string and set draft: false.
const rw: UssdTexts = { ...en, draft: true };
const fr: UssdTexts = { ...en, draft: true };

export const USSD_TEXTS: Record<UssdLanguage, UssdTexts> = { en, rw, fr };

export const ussdText = (lang: UssdLanguage | null | undefined): UssdTexts => USSD_TEXTS[lang ?? 'en'] ?? en;

export const fillText = (text: string, data: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, key: string) => (data[key] === undefined ? '' : String(data[key])));
