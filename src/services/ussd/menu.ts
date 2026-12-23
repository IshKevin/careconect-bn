import { createHash } from 'crypto';
import { fillText, ussdText, USSD_LANGUAGES, type UssdLanguage, type UssdTexts } from './texts';
import type { UssdKeyValueStore } from './session-store';
import type { PinCheck } from './pin.service';

// The USSD menu engine (Africa's Talking USSD). Pure logic: every database or workflow call goes
// through UssdDeps, so the menus can be tested without a database (src/tests/ussd.test.ts).
//
// Africa's Talking sends the whole input of the session joined with '*' ("2*1234*1"); the state is
// kept on the server, so only the newest part is read. Replies start with "CON " (wait for input)
// or "END " (close the session) and must fit in 182 characters.
//
// What never appears on a screen: diagnoses, results, values, medicine names, reasons for a visit,
// the doctor's specialty. A basic phone is often shared.

export const USSD_MAX_CHARS = 182;

export interface UssdAccount {
  userId: string;
  hasPin: boolean;
  language: UssdLanguage | null;
}

export interface UssdAppointment {
  appointmentId: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:MM[:SS]
  facilityName: string | null;
  doctorName: string | null;
}

export type SosOutcome = 'sent' | 'already_sent' | 'failed';

export interface UssdDeps {
  store: UssdKeyValueStore;
  keyPrefix: string;
  sessionSeconds: number;
  emergencyNumber(): Promise<string>;
  /** A patient whose confirmed phone number is this one, or null. */
  accountByPhone(phone: string): Promise<UssdAccount | null>;
  pinLockMinutes(userId: string): Promise<number | null>;
  checkPin(userId: string, pin: string): Promise<PinCheck>;
  saveLanguage(userId: string, language: UssdLanguage): Promise<void>;
  raiseSos(userId: string, sessionId: string): Promise<'sent' | 'failed'>;
  upcomingAppointments(userId: string): Promise<UssdAppointment[]>;
  /** Same rules as the app; throws when the appointment may no longer be cancelled. */
  cancelAppointment(userId: string, appointmentId: string): Promise<void>;
  newCounts(userId: string): Promise<{ results: number; prescriptions: number }>;
  smsReminders(userId: string): Promise<boolean>;
  setSmsReminders(userId: string, on: boolean): Promise<void>;
  audit(userId: string | null, action: string, details?: Record<string, unknown>): Promise<void>;
}

type Screen = 'language' | 'main' | 'emergency' | 'pin' | 'appointments' | 'cancelConfirm' | 'results' | 'reminders';
type Protected = 'appointments' | 'results' | 'reminders';

interface Session {
  lang: UssdLanguage | null;
  screen: Screen;
  userId: string | null;
  hasPin: boolean;
  pinOk: boolean;
  next?: Protected;
  appointments?: { id: string; label: string }[];
  selected?: number;
  /** Language chosen at the start of a session with no saved language: then the main menu follows. */
  firstLanguage?: boolean;
}

export const SOS_REPEAT_MINUTES = 10;
const MAX_APPOINTMENTS = 3;

/** Cuts a reply to the USSD limit (a last guard; screens are written to fit). */
export const fit = (reply: string): string => (reply.length <= USSD_MAX_CHARS ? reply : `${reply.slice(0, USSD_MAX_CHARS - 1)}…`);
const con = (text: string) => fit(`CON ${text}`);
const end = (text: string) => fit(`END ${text}`);

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1)).trimEnd()}.`);

/** "24 Dec 10:00 Kibagabaga Hospital, Dr Uwase" within the given width. Names only, nothing medical. */
export const appointmentLabel = (a: UssdAppointment, t: UssdTexts, width: number): string => {
  const [, month, day] = a.date.split('-').map(Number);
  const when = `${day} ${t.months[(month || 1) - 1] ?? ''} ${a.time.slice(0, 5)}`;
  const place = [a.facilityName, a.doctorName ? `Dr ${a.doctorName}` : null].filter(Boolean).join(', ');
  return clip(place ? `${when} ${place}` : when, width);
};

const sessionKey = (deps: UssdDeps, sessionId: string) => `${deps.keyPrefix}:ussd:session:${createHash('sha256').update(sessionId).digest('hex').slice(0, 40)}`;

export interface UssdRequest {
  sessionId: string;
  phoneNumber: string | null;
  text: string;
}

export const handleUssd = async (req: UssdRequest, deps: UssdDeps): Promise<string> => {
  const number = await deps.emergencyNumber();
  const key = sessionKey(deps, req.sessionId);
  const raw = await deps.store.get(key);
  let session: Session | null = raw ? (JSON.parse(raw) as Session) : null;
  const parts = req.text === '' ? [] : req.text.split('*');
  const input = parts.length ? parts[parts.length - 1].trim() : null;

  const save = async (s: Session) => deps.store.set(key, JSON.stringify(s), deps.sessionSeconds);
  const close = async (text: string) => {
    await deps.store.del(key);
    return end(text);
  };

  try {
    // A new session (or one that timed out on our side): start from the top, ignoring old input.
    if (!session || input === null) {
      const account = req.phoneNumber ? await deps.accountByPhone(req.phoneNumber) : null;
      session = {
        lang: account?.language ?? null,
        screen: account?.language ? 'main' : 'language',
        userId: account?.userId ?? null,
        hasPin: account?.hasPin ?? false,
        pinOk: false,
        firstLanguage: !account?.language,
      };
      await save(session);
      return con(session.screen === 'main' ? ussdText(session.lang).main : ussdText(null).chooseLanguage);
    }

    const s: Session = session;
    const t = ussdText(s.lang);
    const show = async (screen: Screen, text: string) => {
      s.screen = screen;
      await save(s);
      return con(text);
    };
    const invalid = async (text: string) => con(`${t.invalid}\n${text}`);

    const openProtected = async (target: Protected): Promise<string> => {
      if (!s.userId) return close(t.noAccount);
      if (!s.hasPin) return close(t.noPin);
      if (!s.pinOk) {
        const lockedFor = await deps.pinLockMinutes(s.userId);
        if (lockedFor !== null) return close(fillText(t.locked, { minutes: lockedFor }));
        s.next = target;
        return show('pin', t.enterPin);
      }
      return enter(target);
    };

    const appointmentsScreen = async (): Promise<string> => {
      const list = (await deps.upcomingAppointments(s.userId!)).slice(0, MAX_APPOINTMENTS);
      if (!list.length) {
        s.appointments = [];
        return show('appointments', t.appointmentsNone);
      }
      // Each line gets an equal share of what the frame leaves.
      // Room is kept for "Not a valid choice." above the list, so a wrong key never cuts it.
      const frame = fillText(t.appointmentsList, { list: '' }).length + 4 + t.invalid.length + 1;
      const width = Math.max(12, Math.floor((USSD_MAX_CHARS - frame - (list.length - 1)) / list.length) - 2);
      s.appointments = list.map((a) => ({ id: a.appointmentId, label: appointmentLabel(a, t, width) }));
      return show('appointments', fillText(t.appointmentsList, { list: s.appointments.map((a, i) => `${i + 1} ${a.label}`).join('\n') }));
    };

    const enter = async (target: Protected): Promise<string> => {
      if (target === 'appointments') return appointmentsScreen();
      if (target === 'results') {
        const counts = await deps.newCounts(s.userId!);
        await deps.audit(s.userId, 'USSD results summary');
        return show('results', fillText(t.results, counts));
      }
      const on = await deps.smsReminders(s.userId!);
      return show('reminders', on ? t.remindersOn : t.remindersOff);
    };

    switch (s.screen) {
      case 'language': {
        const index = Number(input) - 1;
        const lang = USSD_LANGUAGES[index];
        if (!/^[1-3]$/.test(input) || !lang) return invalid(t.chooseLanguage);
        s.lang = lang;
        if (s.userId) await deps.saveLanguage(s.userId, lang);
        const text = ussdText(lang);
        if (s.firstLanguage) {
          s.firstLanguage = false;
          return show('main', text.main);
        }
        return show('main', `${text.languageSaved}\n${text.main}`);
      }

      case 'main': {
        switch (input) {
          case '1':
            if (!s.userId) return close(fillText(t.emergencyNoAccount, { number }));
            return show('emergency', fillText(t.emergency, { number }));
          case '2':
            return openProtected('appointments');
          case '3':
            return openProtected('results');
          case '4':
            return openProtected('reminders');
          case '5':
            return show('language', ussdText(null).chooseLanguage);
          default:
            return invalid(t.main);
        }
      }

      case 'emergency': {
        if (input === '0') return show('main', t.main);
        if (input !== '1' || !s.userId) return invalid(fillText(t.emergency, { number }));
        // No PIN for an emergency, but at most one SOS per patient every few minutes from USSD.
        const first = await deps.store.setIfAbsent(`${deps.keyPrefix}:ussd:sos:${s.userId}`, '1', SOS_REPEAT_MINUTES * 60);
        if (!first) return close(fillText(t.sosAlreadySent, { number }));
        const outcome = await deps.raiseSos(s.userId, req.sessionId);
        return close(fillText(outcome === 'sent' ? t.sosSent : t.sosFailed, { number }));
      }

      case 'pin': {
        const check = await deps.checkPin(s.userId!, input);
        if (check.ok) {
          s.pinOk = true;
          await deps.audit(s.userId, 'USSD PIN accepted');
          return enter(s.next ?? 'appointments');
        }
        // (Cast: the project compiles without strictNullChecks, which this narrowing needs.)
        const refused = check as { ok: false; locked: boolean; minutes?: number; triesLeft?: number };
        await deps.audit(s.userId, 'USSD PIN refused', { locked: refused.locked, statusCode: 401 });
        if (refused.locked) return close(fillText(t.locked, { minutes: refused.minutes ?? 30 }));
        return show('pin', fillText(t.wrongPin, { left: refused.triesLeft ?? 0 }));
      }

      case 'appointments': {
        if (input === '0') return show('main', t.main);
        const index = Number(input) - 1;
        const chosen = /^\d$/.test(input) ? s.appointments?.[index] : undefined;
        if (!chosen) return appointmentsScreenInvalid();
        s.selected = index;
        return show('cancelConfirm', fillText(t.cancelConfirm, { item: chosen.label }));
      }

      case 'cancelConfirm': {
        const chosen = s.appointments?.[s.selected ?? -1];
        if (input === '0' || !chosen) return appointmentsScreen();
        if (input !== '1') return invalid(fillText(t.cancelConfirm, { item: chosen.label }));
        try {
          await deps.cancelAppointment(s.userId!, chosen.id);
        } catch {
          return close(t.cancelRefused);
        }
        await deps.audit(s.userId, 'USSD appointment cancelled', { appointmentId: chosen.id });
        return close(t.cancelled);
      }

      case 'results':
        return input === '0' ? show('main', t.main) : invalid(t.main).then(async (reply) => {
          await show('main', t.main);
          return reply;
        });

      case 'reminders': {
        if (input === '0') return show('main', t.main);
        if (input !== '1') return invalid(t.main).then(async (reply) => {
          await show('main', t.main);
          return reply;
        });
        const on = !(await deps.smsReminders(s.userId!));
        await deps.setSmsReminders(s.userId!, on);
        await deps.audit(s.userId, 'USSD SMS reminders changed', { on });
        return close(fillText(t.remindersSaved, { state: on ? t.stateOn : t.stateOff }));
      }

      default:
        return close(fillText(t.error, { number }));
    }

    async function appointmentsScreenInvalid() {
      const reply = await appointmentsScreen();
      return reply.startsWith('CON ') ? con(`${t.invalid}\n${reply.slice(4)}`) : reply;
    }
  } catch {
    await deps.store.del(key).catch(() => undefined);
    return end(fillText(ussdText(session?.lang).error, { number }));
  }
};
