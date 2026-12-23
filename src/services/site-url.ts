import { config } from '../config/env';

/**
 * Section 2.2: each audience has its own web address.
 *   app.isanomed.org       patients and sponsors (patients mainly use the mobile app)
 *   clinical.isanomed.org  doctors, nurses and emergency responders
 *   facility.isanomed.org  facility, pharmacy and laboratory staff
 *   admin.isanomed.org     platform administration
 * Links in emails and notices must open on the right one. Each address falls back to FRONTEND_URL,
 * so a single-address deployment (and local development) keeps working.
 */
export type Site = 'app' | 'clinical' | 'facility' | 'admin';

const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`);

/** The site a page belongs to, or null for pages every site has (support, notifications, sign-in, password reset). */
export const siteOfPath = (path: string): Site | null => {
  if (under(path, '/admin')) return 'admin';
  if (under(path, '/doctor') || under(path, '/clinical') || under(path, '/emergency')) return 'clinical';
  if (under(path, '/facility')) return 'facility';
  if (under(path, '/patient') || under(path, '/sponsor') || under(path, '/emergency-contact')) return 'app';
  return null;
};

/** Where an account of this type works. Unknown types go to the patient application. */
export const siteOfUser = (userType?: string | null): Site => {
  switch (userType) {
    case 'admin':
    case 'super_admin':
      return 'admin';
    case 'doctor':
    case 'nurse':
      return 'clinical';
    case 'staff':
      return 'facility';
    default:
      return 'app';
  }
};

export const siteBaseUrl = (site: Site): string => config.sites[site];

/** A full web link. The page decides the site; shared pages go to the recipient's own site. */
export const webLink = (path: string, recipientUserType?: string | null): string =>
  `${siteBaseUrl(siteOfPath(path) ?? siteOfUser(recipientUserType))}${path.startsWith('/') ? path : `/${path}`}`;
