// USSD menu text, one table per language. Every screen must fit in 182 characters with the
// "CON " / "END " prefix (tested in src/tests/ussd.test.ts). Placeholders are {name}.
//
// English is the source. 'rw' and 'fr' are DRAFT translations written by developers (AI-assisted),
// marked draft until a native speaker has reviewed them. Never put diagnoses, values or
// medicine names in any of these texts: a basic phone is often shared.

export type UssdLanguage = 'en' | 'rw' | 'fr';
export const USSD_LANGUAGES: UssdLanguage[] = ['en', 'rw', 'fr'];

export interface UssdTexts {
  /** DRAFT marker: true until a native speaker has reviewed the translation. */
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

// DRAFT translation written by developers (AI-assisted). Must be reviewed by a native speaker before release.
// `draft: true` stays until that review is done. Same placeholders as English; numbers such as 912 come
// from the settings, never from these texts.
const rw: UssdTexts = {
  draft: true,
  months: ['Mut', 'Gas', 'Wer', 'Mat', 'Gic', 'Kam', 'Nya', 'Kan', 'Nze', 'Ukw', 'Ugu', 'Uku'],
  chooseLanguage: en.chooseLanguage,
  main: 'IsanoMed\n1 Ubutabazi bwihuse\n2 Gahunda zanjye\n3 Ibisubizo n’imiti\n4 Kwibutswa kuri SMS\n5 Hindura ururimi',
  emergency: 'Ubutabazi: hamagara {number} ubu.\n1 Ohereza SOS kuri IsanoMed\n0 Subira inyuma',
  emergencyNoAccount: 'Ubutabazi: hamagara {number} ubu.',
  sosSent: 'SOS yoherejwe. Itsinda ry’ubutabazi rya IsanoMed ryamenyeshejwe. Niba ubishoboye, hamagara {number} ubu.',
  sosAlreadySent: 'SOS yoherejwe mu minota mike ishize. Itsinda ryamenyeshejwe. Hamagara {number} ubu.',
  sosFailed: 'SOS ntiyashoboye koherezwa. Hamagara {number} ubu.',
  noAccount: 'Nta konti ya IsanoMed yemejwe ikoresha iyi nimero. Iyandikishe muri porogaramu ya IsanoMed cyangwa ubaze ku ivuriro.',
  noPin: 'Banza ushyireho PIN ya USSD muri porogaramu cyangwa ku rubuga rwa IsanoMed, mu Igenamiterere.',
  enterPin: 'Andika PIN yawe ya IsanoMed y’imibare 4',
  wrongPin: 'PIN si yo. Ibisigaye: {left}\nAndika PIN y’imibare 4',
  locked: 'Wibeshye PIN kenshi. Ongera ugerageze mu minota {minutes}.',
  appointmentsNone: 'Nta gahunda ufite iri imbere.\n0 Subira inyuma',
  appointmentsList: 'Gahunda zawe zikurikira:\n{list}\nHitamo iyo guhagarika\n0 Subira inyuma',
  cancelConfirm: 'Uhagarike iyi gahunda?\n{item}\n1 Yego, hagarika\n0 Oya',
  cancelled: 'Gahunda yawe yahagaritswe.',
  cancelRefused: 'Iyi gahunda ntigishobora guhagarikirwa hano. Vugana n’ivuriro ryawe.',
  results: 'Mu minsi 30 ishize ufite ibisubizo bishya {results} n’imiti mishya wandikiwe {prescriptions}. Bireba muri porogaramu ya IsanoMed cyangwa ku ivuriro.\n0 Subira',
  remindersOn: 'Kwibutswa kuri SMS: BIRAKORA.\n1 Bihagarike\n0 Subira inyuma',
  remindersOff: 'Kwibutswa kuri SMS: BYAHAGAZE.\n1 Bitangize\n0 Subira inyuma',
  remindersSaved: 'Byabitswe. Kwibutswa kuri SMS ubu: {state}.',
  stateOn: 'BIRAKORA',
  stateOff: 'BYAHAGAZE',
  invalid: 'Ibyo wahisemo ntibikora.',
  languageSaved: 'Ururimi rwabitswe.',
  error: 'Mutwihanganire, habaye ikibazo. Ongera ugerageze nyuma. Mu byihutirwa hamagara {number}.',
  unavailable: 'Iyi serivisi ntiboneka ubu. Mu byihutirwa hamagara {number}.',
};

const fr: UssdTexts = {
  draft: true,
  months: ['janv', 'févr', 'mars', 'avr', 'mai', 'juin', 'juil', 'août', 'sept', 'oct', 'nov', 'déc'],
  chooseLanguage: en.chooseLanguage,
  main: 'IsanoMed\n1 Urgence\n2 Mes rendez-vous\n3 Résultats et ordonnances\n4 Rappels par SMS\n5 Changer de langue',
  emergency: 'Urgence : appelez le {number} maintenant.\n1 Envoyer un SOS à IsanoMed\n0 Retour',
  emergencyNoAccount: 'Urgence : appelez le {number} maintenant.',
  sosSent: 'SOS envoyé. L’équipe d’urgence IsanoMed est prévenue. Appelez le {number} maintenant si vous le pouvez.',
  sosAlreadySent: 'Un SOS a été envoyé il y a quelques minutes. L’équipe est prévenue. Appelez le {number}.',
  sosFailed: 'Le SOS n’a pas pu être envoyé. Appelez le {number} maintenant.',
  noAccount: 'Aucun compte IsanoMed confirmé n’utilise ce numéro. Inscrivez-vous dans l’application IsanoMed ou demandez à votre centre de santé.',
  noPin: 'Créez d’abord un code PIN USSD dans l’application ou sur le site IsanoMed, dans Paramètres.',
  enterPin: 'Entrez votre code PIN IsanoMed à 4 chiffres',
  wrongPin: 'PIN incorrect. Essais restants : {left}\nEntrez votre PIN à 4 chiffres',
  locked: 'Trop de PIN incorrects. Réessayez dans {minutes} minutes.',
  appointmentsNone: 'Vous n’avez aucun rendez-vous à venir.\n0 Retour',
  appointmentsList: 'Vos prochains rendez-vous :\n{list}\nChoisissez-en un pour l’annuler\n0 Retour',
  cancelConfirm: 'Annuler ce rendez-vous ?\n{item}\n1 Oui, annuler\n0 Non',
  cancelled: 'Votre rendez-vous est annulé.',
  cancelRefused: 'Ce rendez-vous ne peut plus être annulé ici. Contactez votre centre de santé.',
  results: 'Ces 30 derniers jours : {results} nouveaux résultats et {prescriptions} nouvelles ordonnances. Consultez-les dans l’application IsanoMed ou au centre.\n0 Retour',
  remindersOn: 'Rappels SMS : ACTIVÉS.\n1 Désactiver\n0 Retour',
  remindersOff: 'Rappels SMS : DÉSACTIVÉS.\n1 Activer\n0 Retour',
  remindersSaved: 'Enregistré. Rappels SMS : {state}.',
  stateOn: 'ACTIVÉS',
  stateOff: 'DÉSACTIVÉS',
  invalid: 'Choix non valide.',
  languageSaved: 'Langue enregistrée.',
  error: 'Désolé, un problème est survenu. Réessayez plus tard. En cas d’urgence, appelez le {number}.',
  unavailable: 'Ce service n’est pas disponible pour le moment. En cas d’urgence, appelez le {number}.',
};

export const USSD_TEXTS: Record<UssdLanguage, UssdTexts> = { en, rw, fr };

export const ussdText = (lang: UssdLanguage | null | undefined): UssdTexts => USSD_TEXTS[lang ?? 'en'] ?? en;

export const fillText = (text: string, data: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (_, key: string) => (data[key] === undefined ? '' : String(data[key])));
