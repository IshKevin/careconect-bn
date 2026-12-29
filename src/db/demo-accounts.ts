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
  nurse: { email: `nurse@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900006', firstName: 'Diane', lastName: 'Ingabire' },
  facilityAdmin: { email: `facility-admin@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900007', firstName: 'Claudine', lastName: 'Uwimana' },
  receptionist: { email: `reception@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900008', firstName: 'Patrick', lastName: 'Nshuti' },
  pharmacist: { email: `pharmacist@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900009', firstName: 'Olivier', lastName: 'Niyonzima' },
  labTech: { email: `lab@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900010', firstName: 'Josiane', lastName: 'Mukeshimana' },
  labTechTwo: { email: `lab2@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900011', firstName: 'Emmanuel', lastName: 'Hakizimana' },
  // Physician demo phase 1 tests (DOC-3/DOC-4): a doctor whose licence is waiting for the RMDC check, and
  // one whose licence expired on the 30 June cut-off. Neither is listed, bookable or able to open a file.
  doctorPending: { email: `doctor-pending@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900012', firstName: 'Paul', lastName: 'Kagame-Demo' },
  doctorExpired: { email: `doctor-expired@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900013', firstName: 'Alice', lastName: 'Umutoni' },
  // A licensed nurse at ANOTHER demo clinic: neither on the demo patient's care team nor at a facility where
  // the patient is booked, so the permission engine refuses her the patient's file (least-privilege checks).
  nurseOther: { email: `nurse2@${DEMO_EMAIL_DOMAIN}`, phone: '+250788900014', firstName: 'Esther', lastName: 'Uwera' },
} as const;

/** PD10 demo: a child under 16 registered by the demo patient (no sign-in of its own). Made-up data. */
export const DEMO_DEPENDENT = { firstName: 'Kevine', lastName: 'Mukamana', dateOfBirth: '2018-03-12', sex: 'female', idType: 'birth_certificate', idNumber: 'DEMO-BC-0001' } as const;
/** Made-up identification for the demo patient (REG-1). */
export const DEMO_PATIENT_IDENTITY = { dateOfBirth: '1992-05-14', sex: 'female', idType: 'national_id', idNumber: '1199270000000001' } as const;
