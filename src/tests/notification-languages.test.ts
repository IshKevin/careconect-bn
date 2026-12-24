jest.mock('../config/database', () => ({ db: {} }));

import {
  DRAFT_LANGUAGES,
  LANGUAGES,
  TEMPLATES,
  draftTranslationsAllowed,
  fill,
  formatDay,
  isGsm7,
  localizeData,
  placeholders,
  textsFor,
  toSmsText,
} from '../services/notification-templates';

// Messages in Kinyarwanda, French and English (NT05): every template has all three, with the same fields,
// the person's language is chosen when allowed, and SMS stay short and in plain GSM characters.

const surfacesOf = (t: (typeof TEMPLATES)[string], lang: 'en' | 'rw' | 'fr') => {
  const x = t.text[lang]!;
  return [x.inApp.title, x.inApp.body, x.push?.title, x.push?.body, x.sms];
};

describe('template languages', () => {
  it('every template has text in every language, for every surface English has', () => {
    for (const t of Object.values(TEMPLATES)) {
      for (const lang of LANGUAGES) {
        expect({ t: t.name, lang, has: Boolean(t.text[lang]) }).toEqual({ t: t.name, lang, has: true });
        const shape = surfacesOf(t, lang).map((s) => (s ? 'text' : '-'));
        expect({ t: t.name, lang, shape }).toEqual({ t: t.name, lang, shape: surfacesOf(t, 'en').map((s) => (s ? 'text' : '-')) });
      }
    }
  });

  it('translations use exactly the same fields as English and are not left in English', () => {
    for (const t of Object.values(TEMPLATES)) {
      const en = surfacesOf(t, 'en');
      for (const lang of DRAFT_LANGUAGES) {
        const tr = surfacesOf(t, lang);
        tr.forEach((s, i) => {
          expect({ t: t.name, lang, i, fields: s ? placeholders(s).sort() : [] }).toEqual({ t: t.name, lang, i, fields: en[i] ? placeholders(en[i]!).sort() : [] });
        });
        // A sentence copied unchanged from English is a missed translation (titles like "IsanoMed" or "{title}" excepted).
        tr.forEach((s, i) => {
          if (s && en[i] && /[a-z]{4,}\s+[a-z]{3,}/i.test(s.replace(/\{\w+\}/g, ''))) expect({ t: t.name, lang, i, same: s === en[i] }).toEqual({ t: t.name, lang, i, same: false });
        });
      }
    }
  });

  it('picks the person’s language when drafts are allowed, English otherwise', () => {
    const t = TEMPLATES['appointment-reminder'];
    expect(textsFor(t, 'rw', true)).toMatchObject({ language: 'rw', fallback: false, draft: true });
    expect(textsFor(t, 'fr', true)).toMatchObject({ language: 'fr', fallback: false, draft: true });
    expect(textsFor(t, 'en', true)).toMatchObject({ language: 'en', fallback: false, draft: false });
    expect(textsFor(t, 'rw', false)).toMatchObject({ language: 'en', fallback: true });
    expect(textsFor(t, 'de', true)).toMatchObject({ language: 'en', fallback: true });
    expect(textsFor(t, 'rw', true).texts.sms).toBe(t.text.rw!.sms);
  });

  it('drafts are off in production unless ALLOW_DRAFT_TRANSLATIONS=true', () => {
    expect(draftTranslationsAllowed({ NODE_ENV: 'production' })).toBe(false);
    expect(draftTranslationsAllowed({ NODE_ENV: 'production', ALLOW_DRAFT_TRANSLATIONS: 'true' })).toBe(true);
    expect(draftTranslationsAllowed({ NODE_ENV: 'development' })).toBe(true);
    expect(draftTranslationsAllowed({ NODE_ENV: 'development', ALLOW_DRAFT_TRANSLATIONS: 'false' })).toBe(false);
  });

  it('writes dates and decision words in the message language', () => {
    expect(formatDay('2026-12-30', 'en')).toBe('Wednesday, 30 December 2026');
    expect(formatDay('2026-12-30', 'rw')).toBe('Kuwa gatatu, 30 Ukuboza 2026');
    expect(formatDay('2027-08-02', 'fr')).toBe('lundi 2 août 2027');
    expect(formatDay('not a date', 'fr')).toBeNull();
    expect(localizeData({ date: 'Wednesday, 30 December 2026', day: '2026-12-30', time: '14:30' }, 'rw')).toMatchObject({ date: 'Kuwa gatatu, 30 Ukuboza 2026', time: '14:30' });
    expect(localizeData({ date: 'kept as given' }, 'fr').date).toBe('kept as given');
    expect(localizeData({ outcome: 'accepted' }, 'fr').outcome).toBe('acceptée');
  });

  it('every SMS fits in two messages in plain GSM characters, in every language, with realistic values', () => {
    const realistic = {
      day: '2026-09-30', date: 'Wednesday, 30 September 2026', time: '14:30', code: '123456', minutes: '10', number: '3', emergencyNumber: '912',
      level: 'emergency', patientName: 'Marie-Claire Uwimana', link: 'https://app.isanomed.org/emergency-contact?token=' + 'a'.repeat(64),
    };
    for (const t of Object.values(TEMPLATES)) {
      for (const lang of LANGUAGES) {
        const sms = t.text[lang]?.sms;
        if (!sms) continue;
        const text = toSmsText(fill(sms, localizeData(realistic, lang)));
        expect({ t: t.name, lang, gsm: isGsm7(text) }).toEqual({ t: t.name, lang, gsm: true });
        expect({ t: t.name, lang, fits: text.length <= 306 }).toEqual({ t: t.name, lang, fits: true });
      }
    }
  });

  it('replaces characters a basic phone would send as UCS-2', () => {
    expect(toSmsText('l’application août')).toBe("l'application aout");
    expect(toSmsText('déjà à 14:30')).toBe('déjà à 14:30');
  });
});
