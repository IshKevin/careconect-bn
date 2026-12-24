jest.mock('../config/database', () => ({ db: {} }));

import express from 'express';
import request from 'supertest';
import { config } from '../config/env';
import { handleUssd, USSD_MAX_CHARS, appointmentLabel, type UssdAppointment, type UssdDeps } from '../services/ussd/menu';
import { createMemoryStore } from '../services/ussd/session-store';
import { USSD_LANGUAGES, USSD_TEXTS, fillText } from '../services/ussd/texts';
import { createUssdRouter } from '../routes/ussd.router';
import { isWeakPin, type PinCheck } from '../services/ussd/pin.service';

// Rwanda access: USSD menus for basic phones. The engine runs against fake services here.

const PHONE = '+250781234567';
const PIN = '4821';
// Words that would be medical content if they ever reached a screen.
const SECRETS = ['Amoxicillin', 'Malaria', 'HbA1c', '7.9 mmol/L', 'Cardiology', 'chest pain'];

const appts: UssdAppointment[] = [
  { appointmentId: 'a1', date: '2026-12-28', time: '09:30:00', facilityName: 'Centre Hospitalier Universitaire de Kigali (CHUK)', doctorName: 'Jean-Baptiste Nshimiyimana' },
  { appointmentId: 'a2', date: '2027-01-04', time: '14:00:00', facilityName: 'Kibagabaga District Hospital', doctorName: 'Aline Uwase' },
  { appointmentId: 'a3', date: '2027-01-15', time: '08:00:00', facilityName: null, doctorName: 'Eric Habimana' },
];

const world = (opts: { account?: boolean; hasPin?: boolean; language?: 'en' | 'rw' | 'fr' | null } = {}) => {
  const state = {
    failed: 0,
    lockedMinutes: null as number | null,
    sos: [] as string[],
    cancelled: [] as string[],
    reminders: true,
    language: opts.language === undefined ? 'en' : opts.language,
    audits: [] as string[],
    refuseCancel: false,
  };
  const deps: UssdDeps = {
    store: createMemoryStore(),
    keyPrefix: 'test',
    sessionSeconds: 180,
    emergencyNumber: async () => '912',
    accountByPhone: async (phone) => (opts.account === false || phone !== PHONE ? null : { userId: 'u1', hasPin: opts.hasPin !== false, language: state.language }),
    pinLockMinutes: async () => state.lockedMinutes,
    checkPin: async (_userId, pin): Promise<PinCheck> => {
      if (state.lockedMinutes) return { ok: false, locked: true, minutes: state.lockedMinutes };
      if (pin === PIN) {
        state.failed = 0;
        return { ok: true };
      }
      state.failed++;
      if (state.failed >= 5) {
        state.lockedMinutes = 30;
        return { ok: false, locked: true, minutes: 30 };
      }
      return { ok: false, locked: false, triesLeft: 5 - state.failed };
    },
    saveLanguage: async (_u, lang) => {
      state.language = lang;
    },
    raiseSos: async (userId) => {
      state.sos.push(userId);
      return 'sent';
    },
    upcomingAppointments: async () => appts,
    cancelAppointment: async (_u, id) => {
      if (state.refuseCancel) throw new Error('Appointments can only be changed up to 24 hour(s) before they start');
      state.cancelled.push(id);
    },
    newCounts: async () => ({ results: 2, prescriptions: 1 }),
    smsReminders: async () => state.reminders,
    setSmsReminders: async (_u, on) => {
      state.reminders = on;
    },
    audit: async (_u, action) => {
      state.audits.push(action);
    },
  };
  let n = 0;
  const session = () => {
    const sessionId = `s-${Math.random()}-${n++}`;
    const inputs: string[] = [];
    const screens: string[] = [];
    const send = async (input?: string, phone = PHONE) => {
      if (input !== undefined) inputs.push(input);
      const reply = await handleUssd({ sessionId, phoneNumber: phone, text: inputs.join('*') }, deps);
      screens.push(reply);
      return reply;
    };
    return { send, screens };
  };
  return { deps, state, session };
};

const checkScreen = (reply: string) => {
  expect(reply).toMatch(/^(CON|END) /);
  expect(reply.length).toBeLessThanOrEqual(USSD_MAX_CHARS);
  expect(reply.endsWith('…')).toBe(false); // written to fit, never cut
  for (const secret of SECRETS) expect(reply).not.toContain(secret);
};

describe('USSD menus', () => {
  it('asks for the language first when none is saved, then shows the main menu and saves the choice', async () => {
    const w = world({ language: null });
    const s = w.session();
    expect(await s.send()).toContain('1 English');
    const main = await s.send('2');
    expect(main).toMatch(/^CON IsanoMed\n1 Ubutabazi bwihuse/);
    expect(w.state.language).toBe('rw');
  });

  it('goes straight to the main menu when a language is saved', async () => {
    const s = world().session();
    expect(await s.send()).toMatch(/^CON IsanoMed\n1 Emergency/);
  });

  it('emergency: shows the emergency number and raises an SOS without a PIN, at most once in a while', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    expect(await s.send('1')).toContain('call 912');
    const done = await s.send('1');
    expect(done).toMatch(/^END SOS sent/);
    expect(done).toContain('912');
    expect(w.state.sos).toEqual(['u1']);

    const again = w.session();
    await again.send();
    await again.send('1');
    expect(await again.send('1')).toMatch(/^END An SOS was sent/);
    expect(w.state.sos).toHaveLength(1);
  });

  it('emergency without an account still shows the emergency number', async () => {
    const s = world({ account: false }).session();
    await s.send();
    await s.send('1'); // language
    expect(await s.send('1')).toBe('END Emergency: call 912 now.');
  });

  it('every other menu needs an account and a PIN', async () => {
    const none = world({ account: false }).session();
    await none.send();
    await none.send('1');
    expect(await none.send('2')).toMatch(/^END No confirmed IsanoMed account/);

    const noPin = world({ hasPin: false }).session();
    await noPin.send();
    expect(await noPin.send('3')).toMatch(/^END First set a USSD PIN/);

    const s = world().session();
    await s.send();
    expect(await s.send('2')).toBe('CON Enter your 4-digit IsanoMed PIN');
  });

  it('locks after 5 wrong PINs, and stays locked in a new session', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    await s.send('2');
    for (let i = 1; i <= 4; i++) expect(await s.send('0000')).toContain(`Tries left: ${5 - i}`);
    expect(await s.send('0000')).toMatch(/^END Too many wrong PINs/);
    expect(w.state.audits.filter((a) => a === 'USSD PIN refused')).toHaveLength(5);

    const next = w.session();
    await next.send();
    expect(await next.send('3')).toMatch(/^END Too many wrong PINs/);
    // Emergency still works while locked.
    expect(await w.session().send()).toContain('1 Emergency');
  });

  it('lists the next appointments (date, time, place, doctor) and cancels one after confirming', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    await s.send('2');
    const list = await s.send(PIN);
    expect(list).toContain('1 28 Dec 09:30');
    expect(list).toContain('2 4 Jan 14:00 Kibagabaga');
    expect(list).toContain('Dr Eric Habimana');
    expect(await s.send('2')).toContain('1 Yes, cancel');
    expect(await s.send('1')).toBe('END Your appointment is cancelled.');
    expect(w.state.cancelled).toEqual(['a2']);
  });

  it('says plainly when the app rules refuse a cancellation', async () => {
    const w = world();
    w.state.refuseCancel = true;
    const s = w.session();
    await s.send();
    await s.send('2');
    await s.send(PIN);
    await s.send('1');
    expect(await s.send('1')).toMatch(/^END This appointment can no longer be cancelled here/);
  });

  it('results: counts only, never content', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    await s.send('3');
    const reply = await s.send(PIN);
    expect(reply).toContain('2 new results and 1 new prescriptions');
    expect(reply).toContain('IsanoMed app');
  });

  it('SMS reminders: turned off and on', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    await s.send('4');
    expect(await s.send(PIN)).toContain('SMS reminders are ON');
    expect(await s.send('1')).toBe('END Saved. SMS reminders are now OFF.');
    expect(w.state.reminders).toBe(false);
  });

  it('the PIN is asked once per session', async () => {
    const s = world().session();
    await s.send();
    await s.send('3');
    await s.send(PIN);
    await s.send('0'); // back to main
    expect(await s.send('4')).toContain('SMS reminders are');
  });

  it('change language saves it', async () => {
    const w = world();
    const s = w.session();
    await s.send();
    expect(await s.send('5')).toContain('3 Français');
    expect(await s.send('3')).toContain('Langue enregistrée.');
    expect(w.state.language).toBe('fr');
  });

  it('a wrong key repeats the screen with a short note', async () => {
    const s = world().session();
    await s.send();
    expect(await s.send('9')).toMatch(/^CON Not a valid choice.\nIsanoMed/);
  });

  it('every screen of every path fits in 182 characters and carries no medical content', async () => {
    const paths = [
      [], ['1'], ['1', '1'], ['1', '0'], ['2', PIN], ['2', PIN, '1'], ['2', PIN, '3', '1'], ['2', PIN, '9'], ['2', '1111'],
      ['3', PIN], ['3', PIN, '7'], ['4', PIN], ['4', PIN, '1'], ['5'], ['5', '2'], ['9'],
    ];
    for (const lang of USSD_LANGUAGES) {
      for (const path of paths) {
        const w = world({ language: lang });
        const s = w.session();
        checkScreen(await s.send());
        for (const input of path) checkScreen(await s.send(input));
      }
    }
    for (const t of Object.values(USSD_TEXTS)) {
      for (const [key, text] of Object.entries(t)) {
        if (typeof text !== 'string') continue;
        const filled = fillText(text, { number: '912', left: 4, minutes: 30, results: 99, prescriptions: 99, state: 'OFF', item: 'x'.repeat(40), list: '' });
        expect({ key, length: `CON ${filled}`.length <= USSD_MAX_CHARS }).toEqual({ key, length: true });
      }
    }
  });

  it('long names are shortened on the appointment line, not the screen', () => {
    const label = appointmentLabel(appts[0], USSD_TEXTS.en, 30);
    expect(label.length).toBeLessThanOrEqual(30);
    expect(label.startsWith('28 Dec 09:30')).toBe(true);
  });

  it('Kinyarwanda and French are DRAFT translations until a native speaker has reviewed them', () => {
    expect(USSD_TEXTS.en.draft).toBe(false);
    expect(USSD_TEXTS.rw.draft).toBe(true);
    expect(USSD_TEXTS.fr.draft).toBe(true);
  });
});

describe('USSD PIN rules', () => {
  it('refuses PINs anyone would guess', () => {
    for (const pin of ['0000', '1111', '1234', '4321', '9876', '0123']) expect(isWeakPin(pin)).toBe(true);
    for (const pin of ['4821', '7305', '1590']) expect(isWeakPin(pin)).toBe(false);
  });
});

describe('USSD callback', () => {
  const TOKEN = 'ussd-test-token-0123456789abcdef';
  const original = { ...config.ussd };
  const w = world();
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use('/api/v1/ussd', createUssdRouter(() => w.deps));
  const form = { sessionId: 'ATUid_1', serviceCode: '*000#', phoneNumber: PHONE, text: '' };

  afterEach(() => Object.assign(config.ussd, original));

  it('is refused while USSD is not enabled', async () => {
    Object.assign(config.ussd, { enabled: false, webhookToken: TOKEN, allowedIps: [] });
    const res = await request(app).post(`/api/v1/ussd/africastalking/${TOKEN}`).type('form').send(form);
    expect(res.status).toBe(503);
  });

  it('needs the secret token, in the path or a header', async () => {
    Object.assign(config.ussd, { enabled: true, webhookToken: TOKEN, allowedIps: [] });
    expect((await request(app).post('/api/v1/ussd/africastalking').type('form').send(form)).status).toBe(403);
    expect((await request(app).post('/api/v1/ussd/africastalking/wrong-token-wrong-token-xx').type('form').send(form)).status).toBe(403);
    const byPath = await request(app).post(`/api/v1/ussd/africastalking/${TOKEN}`).type('form').send(form);
    expect(byPath.status).toBe(200);
    expect(byPath.headers['content-type']).toMatch(/text\/plain/);
    expect(byPath.text).toMatch(/^CON /);
    const byHeader = await request(app).post('/api/v1/ussd/africastalking').set('X-Ussd-Token', TOKEN).type('form').send({ ...form, sessionId: 'ATUid_2' });
    expect(byHeader.status).toBe(200);
  });

  it('applies the IP allowlist when set', async () => {
    Object.assign(config.ussd, { enabled: true, webhookToken: TOKEN, allowedIps: ['203.0.113.9'] });
    const res = await request(app).post(`/api/v1/ussd/africastalking/${TOKEN}`).type('form').send(form);
    expect(res.status).toBe(403);
  });

  it('refuses a request without a session id', async () => {
    Object.assign(config.ussd, { enabled: true, webhookToken: TOKEN, allowedIps: [] });
    const res = await request(app).post(`/api/v1/ussd/africastalking/${TOKEN}`).type('form').send({ phoneNumber: PHONE });
    expect(res.status).toBe(400);
  });
});

describe('USSD translations', () => {
  it('Kinyarwanda and French are written (not copies of English) with the same placeholders', () => {
    const fields = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const lang of ['rw', 'fr'] as const) {
      for (const [key, en] of Object.entries(USSD_TEXTS.en)) {
        const tr = (USSD_TEXTS[lang] as unknown as Record<string, unknown>)[key];
        if (typeof en !== 'string' || typeof tr !== 'string') continue;
        expect({ lang, key, fields: fields(tr) }).toEqual({ lang, key, fields: fields(en) });
        if (key !== 'chooseLanguage') expect({ lang, key, same: tr === en }).toEqual({ lang, key, same: false });
      }
      expect(USSD_TEXTS[lang].months).toHaveLength(12);
    }
  });
});
