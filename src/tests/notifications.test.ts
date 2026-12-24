jest.mock('../config/database', () => ({ db: {} }));

import { templates as emailTemplates, type EmailTemplateName } from '../services/email.service';
import {
  CATEGORIES,
  CATEGORY_POLICY,
  PUBLIC_FIELD_ALLOWLIST,
  RELEASED_LANGUAGES,
  TEMPLATES,
  fill,
  placeholders,
  textsFor,
} from '../services/notification-templates';
import { parseSmsReport, maskPhone } from '../services/channels/sms';
import { isExpoToken, maskToken } from '../services/channels/push';
import { maskEmail } from '../services/delivery-ledger';

// NT08: what shows without signing in (lock screens, text messages, email subjects and inbox
// lists) must never carry health details. These tests render every public surface with marker
// values and fail if any field not explicitly allowed appears.

const marker = (field: string) => `«${field}»`;
const markerData = (fields: string[]) => Object.fromEntries(fields.map((f) => [f, marker(f)]));
const ALL_FIELDS = [
  'doctorName', 'date', 'time', 'senderName', 'link', 'title', 'body', 'patientName', 'emergencyNumber', 'level', 'code', 'minutes',
  'channel', 'detail', 'number', 'check', 'state', 'facilityName', 'invoiceNumber', 'amount', 'currency', 'paidAt', 'tier', 'locationLink',
  'severity', 'diagnosis', 'medicine', 'testName', 'result', 'specialty', 'reason',
];
const leaked = (text: string, allowed: string[]) => ALL_FIELDS.filter((f) => !allowed.includes(f) && text.includes(marker(f)));

describe('notification templates: privacy on public surfaces (NT08)', () => {
  for (const t of Object.values(TEMPLATES)) {
    describe(t.name, () => {
      it('only allowed or justified fields are declared public', () => {
        for (const f of t.publicFields) {
          const ok = (PUBLIC_FIELD_ALLOWLIST as readonly string[]).includes(f) || Boolean(t.publicFieldReasons?.[f]?.trim());
          expect({ field: f, ok }).toEqual({ field: f, ok: true });
        }
      });

      for (const [lang, texts] of Object.entries(t.text)) {
        it(`push and SMS (${lang}) use only the public fields`, () => {
          const publicTexts = [texts!.push?.title, texts!.push?.body, texts!.sms].filter(Boolean) as string[];
          for (const text of publicTexts) {
            const used = placeholders(text);
            expect(used.filter((f) => !t.publicFields.includes(f))).toEqual([]);
            expect(leaked(fill(text, markerData(ALL_FIELDS)), t.publicFields)).toEqual([]);
          }
        });
      }

      it('each channel it uses has text for that channel', () => {
        if (t.channels.includes('push')) expect(t.text.en.push).toBeDefined();
        if (t.channels.includes('sms')) expect(t.text.en.sms).toBeDefined();
        if (t.channels.includes('email')) expect(t.emailTemplate).toBeDefined();
      });

      it('the SMS fits in two messages with realistic values', () => {
        if (!t.text.en.sms) return;
        const realistic = { date: 'Wednesday, 30 December 2026', time: '14:30', code: '123456', minutes: '10', number: '3', emergencyNumber: '912', level: 'emergency', patientName: 'Marie-Claire Uwimana', link: 'https://app.isanomed.org/emergency-contact?token=' + 'a'.repeat(64) };
        expect(fill(t.text.en.sms, realistic).length).toBeLessThanOrEqual(306);
      });
    });
  }

  // Email subjects show in inbox lists and lock-screen previews.
  const SUBJECT_ALLOWED: Partial<Record<EmailTemplateName, string[]>> = {
    'emergency-contact-verify': ['patientName'], // the contact must know who is asking; no health detail
    'emergency-contact-alert': ['patientName'],
    'emergency-responder-alert': ['level', 'tier'],
    'support-update': ['number'],
    'service-alert': ['check', 'state'],
    'incident-alert': ['number', 'severity'],
    'payment-receipt': ['invoiceNumber'],
  };
  for (const name of Object.keys(emailTemplates) as EmailTemplateName[]) {
    it(`email subject of ${name} carries no other data`, () => {
      const subject = emailTemplates[name](markerData(ALL_FIELDS)).subject;
      expect(leaked(subject, SUBJECT_ALLOWED[name] ?? [])).toEqual([]);
    });
  }

  it('facility notices and support updates no longer put titles or facility names in the subject', () => {
    expect(emailTemplates['facility-update']({ facilityName: 'Kigali HIV Clinic', title: 'Your lab result is ready', link: 'x' }).subject).toBe('You have a new update on IsanoMed');
    expect(emailTemplates['support-update']({ number: '12', title: 'My HIV medicine', link: 'x' }).subject).not.toMatch(/HIV/);
  });
});

describe('templates and languages (NT05)', () => {
  it('every template has approved text in every released language', () => {
    for (const t of Object.values(TEMPLATES)) for (const lang of RELEASED_LANGUAGES) expect({ t: t.name, lang, has: Boolean(t.text[lang]) }).toEqual({ t: t.name, lang, has: true });
  });

  it('a translation uses exactly the same fields as the English text', () => {
    for (const t of Object.values(TEMPLATES)) {
      for (const [lang, texts] of Object.entries(t.text)) {
        if (lang === 'en' || !texts) continue;
        const sig = (x: typeof texts) => [x.inApp.title, x.inApp.body, x.push?.title, x.push?.body, x.sms].map((s) => (s ? placeholders(s).sort().join() : '-'));
        expect(sig(texts)).toEqual(sig(t.text.en));
      }
    }
  });

  it('falls back to English for a language that is not released while drafts are not allowed, and says so', () => {
    const t = TEMPLATES['appointment-reminder'];
    expect(textsFor(t, 'en', false)).toMatchObject({ language: 'en', fallback: false });
    expect(textsFor(t, 'rw', false)).toMatchObject({ language: 'en', fallback: true });
    expect(textsFor(t, 'fr', false)).toMatchObject({ language: 'en', fallback: true });
  });
});

describe('channel policy (NT04)', () => {
  it('covers every category; security and emergency cannot be switched off', () => {
    expect(Object.keys(CATEGORY_POLICY).sort()).toEqual([...CATEGORIES].sort());
    expect(CATEGORY_POLICY.security.mandatory).toBe(true);
    expect(CATEGORY_POLICY.emergency.mandatory).toBe(true);
    expect(CATEGORIES.filter((c) => CATEGORY_POLICY[c].mandatory).sort()).toEqual(['emergency', 'security']);
  });

  it('every template belongs to a known category', () => {
    for (const t of Object.values(TEMPLATES)) expect(CATEGORIES).toContain(t.category);
  });
});

describe('providers', () => {
  it('reads SMS delivery reports', () => {
    expect(parseSmsReport({ id: 'ATXid_1', status: 'Success' })).toEqual({ providerMessageId: 'ATXid_1', outcome: 'delivered' });
    expect(parseSmsReport({ id: 'ATXid_2', status: 'Failed', failureReason: 'AbsentSubscriber' })).toEqual({ providerMessageId: 'ATXid_2', outcome: 'failed', detail: 'Failed: AbsentSubscriber' });
    expect(parseSmsReport({ id: 'ATXid_3', status: 'Rejected' })?.outcome).toBe('failed');
    expect(parseSmsReport({ id: 'ATXid_4', status: 'Sent' })).toBeNull();
    expect(parseSmsReport({ status: 'Success' })).toBeNull();
  });

  it('accepts only Expo push tokens', () => {
    expect(isExpoToken('ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]')).toBe(true);
    expect(isExpoToken('ExpoPushToken[abcdefghij1234]')).toBe(true);
    expect(isExpoToken('not-a-token')).toBe(false);
    expect(isExpoToken('ExponentPushToken[<script>]')).toBe(false);
  });

  it('masks addresses kept after sending', () => {
    expect(maskPhone('+250788123456')).toBe('+250•••456');
    expect(maskEmail('grace@example.org')).toBe('g•••@example.org');
    expect(maskToken('ExponentPushToken[abcdefghijklmnopqrstuv]')).not.toContain('klmnop');
  });
});
