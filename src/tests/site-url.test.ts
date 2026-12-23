// Section 2.2: links open on the address for their audience.
jest.mock('../config/env', () => ({
  config: {
    sites: {
      app: 'https://app.isanomed.org',
      clinical: 'https://clinical.isanomed.org',
      facility: 'https://facility.isanomed.org',
      admin: 'https://admin.isanomed.org',
    },
  },
}));

import { siteOfPath, siteOfUser, webLink } from '../services/site-url';

describe('site addresses', () => {
  it('sends each area to its own address', () => {
    expect(webLink('/admin/security')).toBe('https://admin.isanomed.org/admin/security');
    expect(webLink('/emergency/cases/1')).toBe('https://clinical.isanomed.org/emergency/cases/1');
    expect(webLink('/clinical/messages/1')).toBe('https://clinical.isanomed.org/clinical/messages/1');
    expect(webLink('/doctor/facilities')).toBe('https://clinical.isanomed.org/doctor/facilities');
    expect(webLink('/facility/abc')).toBe('https://facility.isanomed.org/facility/abc');
    expect(webLink('/patient/invoices')).toBe('https://app.isanomed.org/patient/invoices');
    expect(webLink('/sponsor/invoices/return')).toBe('https://app.isanomed.org/sponsor/invoices/return');
  });

  it('keeps the public emergency-contact page apart from the responder console', () => {
    expect(siteOfPath('/emergency-contact?token=x')).toBe('app');
    expect(siteOfPath('/emergency')).toBe('clinical');
    expect(siteOfPath('/emergencyx')).toBeNull();
  });

  it('sends shared pages to the recipient’s own address', () => {
    expect(webLink('/reset-password?token=t', 'nurse')).toBe('https://clinical.isanomed.org/reset-password?token=t');
    expect(webLink('/support/9', 'staff')).toBe('https://facility.isanomed.org/support/9');
    expect(webLink('/support/9', 'super_admin')).toBe('https://admin.isanomed.org/support/9');
    expect(webLink('/verify-email?token=t', 'sponsor')).toBe('https://app.isanomed.org/verify-email?token=t');
    expect(webLink('/support/9')).toBe('https://app.isanomed.org/support/9');
    expect(siteOfUser(undefined)).toBe('app');
  });
});
