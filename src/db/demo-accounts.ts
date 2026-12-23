// Demo accounts shown on the web app's login page while NEXT_PUBLIC_SHOW_DEMO_ACCOUNTS is true.
// They use the reserved domain below, which has no mailbox, so the email service never sends to it.

export const DEMO_EMAIL_DOMAIN = 'demo.isanomed.org';

// Accounts made with a phone number only have no email (null), and are never demo accounts.
export const isDemoEmail = (email: string | null | undefined): boolean => Boolean(email && email.trim().toLowerCase().endsWith(`@${DEMO_EMAIL_DOMAIN}`));

export const DEMO_PASSWORD = 'IsanoDemo#2026';

export const DEMO_ACCOUNTS = {
  admin: { email: `admin@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900001', firstName: 'Demo', lastName: 'Admin' },
  doctor: { email: `doctor@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900002', firstName: 'Aline', lastName: 'Uwase' },
  doctorTwo: { email: `doctor2@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900003', firstName: 'Jean', lastName: 'Mugisha' },
  patient: { email: `patient@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900004', firstName: 'Grace', lastName: 'Mukamana' },
  sponsor: { email: `sponsor@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900005', firstName: 'Eric', lastName: 'Habimana' },
  nurse: { email: `nurse@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900006', firstName: 'Diane', lastName: 'Ingabire' },
  facilityAdmin: { email: `facility-admin@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900007', firstName: 'Claudine', lastName: 'Uwimana' },
  receptionist: { email: `reception@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900008', firstName: 'Patrick', lastName: 'Nshuti' },
  pharmacist: { email: `pharmacist@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900009', firstName: 'Olivier', lastName: 'Niyonzima' },
  labTech: { email: `lab@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900010', firstName: 'Josiane', lastName: 'Mukeshimana' },
  labTechTwo: { email: `lab2@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900011', firstName: 'Emmanuel', lastName: 'Hakizimana' },
} as const;
