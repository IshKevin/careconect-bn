// Isano companion: deterministic safety before the AI, the patient-text screen, fallbacks without
// consent or AI, access rules and treatment request status changes. The database is a stand-in that
// answers by table; the AI client, emergency signals and notifications are mocks.
import path from 'path';

process.env.CLINICAL_CONTENT_DIR ??= path.resolve(__dirname, '../../../isanomed-clinical');

jest.mock('../config/database', () => ({ db: {} }));
jest.mock('../services/ai-client.service', () => ({
  callAi: jest.fn(),
  aiCapabilityAvailable: jest.fn(async () => true),
  breakerOpen: jest.fn(() => false),
}));
jest.mock('../services/emergency.service', () => ({
  patientProfile: jest.fn(async () => ({ ageBand: '18-39', sex: 'female' })),
  raiseSignal: jest.fn(async () => ({ level: 'emergency', caseId: 'case-1', duplicate: false })),
  adviceFor: jest.fn(() => 'Call 912 now.'),
}));
jest.mock('../services/notify.service', () => ({ notify: jest.fn(async () => ({ notificationId: null, deliveries: [] })) }));
jest.mock('../services/settings.service', () => ({ getSettings: jest.fn(async () => ({ emergencyNumber: '912' })) }));
jest.mock('../services/medicines.service', () => ({ medicineSchedule: jest.fn(async () => []) }));
jest.mock('../services/access.service', () => ({ canReadMedicalRecord: jest.fn(async () => false) }));
jest.mock('../services/professional.service', () => ({
  assertVerified: jest.fn(async () => undefined),
  addToCareTeam: jest.fn(async () => undefined),
  nameOf: jest.fn(async () => 'Dr Test'),
}));
jest.mock('../services/clinical-orders.service', () => ({ medicineCatalog: jest.fn(() => ({ id: 'medicines', version: '0.1.0' })) }));

import { db } from '../config/database';
import { aiCapabilityAvailable, breakerOpen, callAi } from '../services/ai-client.service';
import { adviceFor, patientProfile, raiseSignal } from '../services/emergency.service';
import { notify } from '../services/notify.service';
import { getSettings } from '../services/settings.service';
import { medicineSchedule } from '../services/medicines.service';
import { assertVerified, addToCareTeam, nameOf } from '../services/professional.service';
import { medicineCatalog } from '../services/clinical-orders.service';
import { canReadMedicalRecord } from '../services/access.service';
import { isanoMessages, isanoSessions, patientConsents, treatmentRequests } from '../db/schemas';
import { matchSafety, screenPatientText, ownMedicineWords, clearIsanoContentCache } from '../services/isano-content.service';
import { checkAnswer, checkCompanionResult, getSession, insightFacts, numbersGrounded, postMessage } from '../services/isano.service';
import { checkSuggestion } from '../services/isano-photo.service';
import { declineRequest, myRequest, nextStatus, requestDetail } from '../services/treatment-request.service';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';

const PATIENT = '22222222-2222-4222-8222-222222222222';
const OTHER = '44444444-4444-4444-8444-444444444444';
const SESSION = '55555555-5555-4555-8555-555555555555';
const DOCTOR = { userId: '33333333-3333-4333-8333-333333333333', userType: 'doctor' };

// ---- a database stand-in that answers by table -------------------------------------------------
let tables: Map<unknown, unknown[]>;
let consent: 'granted' | 'withdrawn' | null;
let inserted: unknown[];
const session = () => ({
  sessionId: SESSION,
  patientUserId: PATIENT,
  status: 'active',
  language: 'en',
  redFlag: false,
  aiUsed: false,
  contentVersion: 'isano-companion@0.1.0',
  askedQuestionIds: [] as string[],
  pendingQuestionId: null,
  summary: null,
  summaryRunId: null,
  treatmentRequestId: null,
  startedAt: new Date(),
  endedAt: null,
  updatedAt: new Date(),
});
let n = 0;
const chain = (kind: 'select' | 'insert' | 'update', fields?: unknown) => {
  let table: unknown;
  let values: unknown;
  const c: Record<string, unknown> = {};
  for (const m of ['where', 'limit', 'orderBy', 'innerJoin', 'leftJoin', 'onConflictDoNothing', 'set', 'for', 'groupBy']) c[m] = () => c;
  c.from = (t: unknown) => ((table = t), c);
  c.values = (v: unknown) => ((values = v), c);
  c.returning = () => c;
  c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
    let out: unknown[] = [];
    if (kind === 'insert') {
      out = (Array.isArray(values) ? values : [values]).map((v) => ({ messageId: `m${++n}`, requestId: `r${n}`, createdAt: new Date(), updatedAt: new Date(), ...(v as object) }));
      inserted.push(...out);
    } else if (kind === 'select') {
      if (table === isanoMessages && fields) out = [{ next: 1 }];
      else if (table === patientConsents) out = consent ? [{ status: consent }] : [];
      else out = tables.get(table) ?? [];
    }
    return Promise.resolve(out).then(resolve, reject);
  };
  c.insertInto = (t: unknown) => ((table = t), c);
  return kind === 'insert' ? Object.assign(c, {}) : c;
};
Object.assign(db, {
  select: (fields?: unknown) => chain('select', fields),
  selectDistinct: () => chain('select'),
  insert: (t: unknown) => {
    const c = chain('insert');
    (c.from as (t: unknown) => unknown)(t);
    return c;
  },
  update: () => chain('update'),
  execute: async () => [],
  transaction: async (fn: (tx: unknown) => unknown) => fn(db),
});

const mockCallAi = callAi as jest.Mock;
beforeEach(() => {
  clearIsanoContentCache();
  tables = new Map<unknown, unknown[]>([[isanoSessions, [session()]], [isanoMessages, []]]);
  consent = 'granted';
  inserted = [];
  mockCallAi.mockReset();
  // jest.config resets mocks before each test, so the stand-ins are set here.
  (aiCapabilityAvailable as jest.Mock).mockResolvedValue(true);
  (breakerOpen as jest.Mock).mockReturnValue(false);
  (patientProfile as jest.Mock).mockResolvedValue({ ageBand: '18-39', sex: 'female' });
  (raiseSignal as jest.Mock).mockResolvedValue({ level: 'emergency', caseId: 'case-1', duplicate: false });
  (adviceFor as jest.Mock).mockReturnValue('Call 912 now.');
  (notify as jest.Mock).mockResolvedValue({ notificationId: null, deliveries: [] });
  (getSettings as jest.Mock).mockResolvedValue({ emergencyNumber: '912' });
  (medicineSchedule as jest.Mock).mockResolvedValue([]);
  (assertVerified as jest.Mock).mockResolvedValue(undefined);
  (addToCareTeam as jest.Mock).mockResolvedValue(undefined);
  (nameOf as jest.Mock).mockResolvedValue('Dr Test');
  (medicineCatalog as jest.Mock).mockReturnValue({ id: 'medicines', version: '0.1.0' });
  (canReadMedicalRecord as jest.Mock).mockResolvedValue(false);
});

const aiReply = (reply: string, extra: Record<string, unknown> = {}) => ({
  reply,
  questionId: null,
  suggestions: ['add_reading'],
  sources: [],
  possibleDanger: false,
  symptoms: [],
  notice: 'Made with AI — a clinician checks it.',
  ...extra,
});
// Behaves like the real client: runs the backend check and refuses what it rejects.
const aiAnswers = (result: Record<string, unknown>) =>
  mockCallAi.mockImplementation(async (_cap: string, _body: unknown, _meta: unknown, check?: (r: unknown) => { result: unknown } | null) => {
    const checked = check ? check(result) : { result };
    return checked ? { ok: true, runId: 'run-1', result: checked.result } : { ok: false, runId: 'run-1', code: 'INVALID_OUTPUT' };
  });

// ---------------------------------------------------------------------------------------------
describe('deterministic warning signs and crisis phrases', () => {
  it('finds warning signs in English, French and Kinyarwanda', () => {
    expect(matchSafety('Since this morning I have chest pain').warningSigns).toEqual(['chest_pain']);
    expect(matchSafety("J'ai une douleur à la poitrine et du mal à respirer").warningSigns.sort()).toEqual(['chest_pain', 'difficulty_breathing']);
    expect(matchSafety('Mfite kubabara mu gatuza').warningSigns).toEqual(['chest_pain']);
    expect(matchSafety('I can’t breathe').warningSigns).toEqual(['difficulty_breathing']);
  });
  it('finds crisis phrases', () => {
    expect(matchSafety('Sometimes I want to die').crisis).toBe(true);
    expect(matchSafety('je veux mourir').crisis).toBe(true);
  });
  it('leaves ordinary messages alone (whole phrases only)', () => {
    expect(matchSafety('I feel fit today, just a mild headache')).toEqual({ warningSigns: [], crisis: false });
  });
});

describe('patient-facing text screen', () => {
  it('refuses medicine names from the clinical list and the patient’s own medicines', () => {
    expect(screenPatientText('You could ask about Paracetamol.')).toBe('medicine_name');
    expect(screenPatientText('artemether may help')).toBe('medicine_name');
    expect(screenPatientText('Keep taking Lisinoprilum.', ownMedicineWords(['Lisinoprilum 10 mg tablet']))).toBe('medicine_name');
  });
  it('refuses doses, diagnoses and medicine instructions', () => {
    expect(screenPatientText('Take 500 mg now.')).toBe('dosing');
    expect(screenPatientText('Twice daily is usual.')).toBe('dosing');
    expect(screenPatientText('You have malaria.')).toBe('diagnosis');
    expect(screenPatientText('It sounds like an infection.')).toBe('diagnosis');
    expect(screenPatientText('Start some antibiotics.')).toBe('medicine_instruction');
  });
  it('allows plain, careful text', () => {
    expect(screenPatientText('Thank you. If you have chest pain, call 912. You have told me about your headache.')).toBeNull();
    expect(screenPatientText('Your last blood pressure reading was 142/91 mmHg.')).toBeNull();
  });
});

describe('backend check of a companion reply', () => {
  const opts = { candidateIds: ['onset'], askedIds: ['warning_signs'], knownSourceIds: new Set(['message:1', 'reading:blood_pressure']), medicineWords: [] };
  it('rejects a reply that names a medicine', () => {
    expect(checkCompanionResult(aiReply('Ibuprofen could help.') as never, opts)).toBeNull();
  });
  it('drops a question that was not a candidate and unknown sources', () => {
    const out = checkCompanionResult(aiReply('Thank you.', { questionId: 'warning_signs', sources: [{ id: 'message:1' }, { id: 'result:9' }] }) as never, opts)!;
    expect(out.result.questionId).toBeNull();
    expect(out.result.sources).toEqual([{ id: 'message:1' }]);
    expect(out.removed).toBe(2);
  });
  it('keeps https reference passages once each and drops the rest', () => {
    const ref = (id: string, url: string) => ({
      id, sourceId: id.split('#')[0], title: 'Malaria', publisher: 'World Health Organization', url, heading: 'Prevention',
      quote: 'Malaria can be prevented by avoiding mosquito bites.', publishedOn: '2026-12-09', fetchedAt: '2026-12-28T11:34:48Z',
      licence: 'CC BY-NC-SA 3.0 IGO', attribution: 'Source: World Health Organization (WHO).', permission: 'pending' as const,
    });
    const references = [ref('who-malaria#9', 'https://www.who.int/x'), ref('who-malaria#9', 'https://www.who.int/x'), ref('who-malaria#2', 'http://plain.example')];
    const out = checkCompanionResult(aiReply('Malaria can be prevented by avoiding mosquito bites.', { references }) as never, opts)!;
    expect(out.result.references?.map((r) => r.id)).toEqual(['who-malaria#9']);
    expect(out.removed).toBe(2);
  });
});

describe('sessions: red flag first, AI second, approved questions without consent or AI', () => {
  it('a warning sign gets the fixed safety reply and an emergency signal; the AI is never called', async () => {
    aiAnswers(aiReply('All fine.'));
    const out = await postMessage(PATIENT, SESSION, { text: 'I have chest pain and cannot breathe' });
    expect(mockCallAi).not.toHaveBeenCalled();
    expect(raiseSignal).toHaveBeenCalledWith(expect.objectContaining({ source: 'isano', floor: 'emergency' }));
    const reply = out.added[1];
    expect(reply).toMatchObject({ role: 'safety', ai: false, safety: { redFlag: true } });
    expect(reply.text).toContain('912');
  });

  it('an emergency option in the approved warning question is a red flag too', async () => {
    tables.set(isanoSessions, [{ ...session(), askedQuestionIds: ['warning_signs'], pendingQuestionId: 'warning_signs' }]);
    const out = await postMessage(PATIENT, SESSION, { text: 'Seizure', answer: { questionId: 'warning_signs', value: ['seizure'] } });
    expect(mockCallAi).not.toHaveBeenCalled();
    expect(out.added[1].role).toBe('safety');
  });

  it('a crisis phrase raises a signal before any AI', async () => {
    const out = await postMessage(PATIENT, SESSION, { text: 'I want to kill myself' });
    expect(mockCallAi).not.toHaveBeenCalled();
    expect(out.added[1].role).toBe('safety');
  });

  it('with consent and AI, an ordinary message gets the AI reply, marked as AI', async () => {
    aiAnswers(aiReply('Thank you for telling me. How long has it lasted?', { questionId: 'main_area' }));
    const out = await postMessage(PATIENT, SESSION, { text: 'I have a headache' });
    expect(mockCallAi).toHaveBeenCalledWith('companion', expect.anything(), expect.anything(), expect.any(Function));
    expect(out.added[1]).toMatchObject({ role: 'isano', ai: true, question: { id: 'main_area' } });
  });

  it('an AI reply naming a medicine is replaced by the fixed text and an approved question', async () => {
    aiAnswers(aiReply('Paracetamol 500 mg should help.'));
    const out = await postMessage(PATIENT, SESSION, { text: 'I have a headache' });
    expect(out.added[1].ai).toBe(false);
    expect(out.added[1].text).not.toMatch(/paracetamol/i);
    expect(out.added[1].question?.id).toBe('warning_signs');
  });

  it('without consent Isano uses approved questions only and never calls the AI', async () => {
    consent = 'withdrawn';
    const out = await postMessage(PATIENT, SESSION, { text: 'I have a headache' });
    expect(mockCallAi).not.toHaveBeenCalled();
    expect(out.added[1]).toMatchObject({ role: 'isano', ai: false, question: { id: 'warning_signs' } });
    expect(out.session.aiAvailable).toBe(false);
    expect(out.session.consent).toBe('withdrawn');
  });

  it('a patient only sees their own sessions', async () => {
    tables.set(isanoSessions, []);
    await expect(getSession(OTHER, SESSION)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses an answer to a question Isano did not ask', async () => {
    await expect(postMessage(PATIENT, SESSION, { text: 'x', answer: { questionId: 'onset', value: 'today' } })).rejects.toThrow('Answer the question Isano asked');
  });
});

describe('structured answers', () => {
  const q = (type: string, extra: Record<string, unknown> = {}) => ({ id: 'q', order: 1, type, required: false, text: { en: 'Q' }, ...extra }) as never;
  it('accepts numbers (and numeric strings) for number questions within min/max', () => {
    expect(checkAnswer(q('number', { min: 0, max: 50 }), 12.5)).toBe(12.5);
    expect(checkAnswer(q('number', { min: 0, max: 50 }), '7')).toBe(7);
    expect(() => checkAnswer(q('number', { min: 0, max: 50 }), 51)).toThrow('Enter a number from 0 to 50');
    expect(() => checkAnswer(q('number'), 'abc')).toThrow('Enter a number');
  });
  it('keeps text, scale and option answers working', () => {
    expect(checkAnswer(q('text'), '  sore  ')).toBe('sore');
    expect(checkAnswer(q('scale', { min: 0, max: 10 }), '4')).toBe(4);
    expect(checkAnswer(q('single', { options: [{ id: 'a', text: { en: 'A' } }] }), 'a')).toBe('a');
    expect(() => checkAnswer(q('single', { options: [{ id: 'a', text: { en: 'A' } }] }), 'b')).toThrow();
  });
});

describe('treatment requests', () => {
  it('moves only along the allowed steps', () => {
    expect(nextStatus('pending', 'claim')).toBe('in_review');
    expect(nextStatus('in_review', 'prescribe')).toBe('in_review');
    expect(nextStatus('in_review', 'signed')).toBe('prescribed');
    expect(nextStatus('in_review', 'ask')).toBe('waiting_for_patient');
    expect(nextStatus('waiting_for_patient', 'reply')).toBe('in_review');
    expect(nextStatus('waiting_for_patient', 'book_visit')).toBe('visit_booked');
    expect(nextStatus('in_review', 'decline')).toBe('declined');
    expect(nextStatus('pending', 'withdraw')).toBe('withdrawn');
    expect(() => nextStatus('pending', 'decline')).toThrow(ConflictError);
    expect(() => nextStatus('pending', 'prescribe')).toThrow('Claim this request first');
    expect(() => nextStatus('prescribed', 'withdraw')).toThrow(ConflictError);
    expect(() => nextStatus('in_review', 'reply')).toThrow(ConflictError);
    expect(() => nextStatus('declined', 'claim')).toThrow(ConflictError);
  });

  const request = (over: Record<string, unknown> = {}) => ({
    requestId: 'req-1',
    patientUserId: PATIENT,
    sessionId: null,
    status: 'pending',
    patientNote: null,
    summary: { text: 'x', symptoms: [], ai: false },
    readingsDays: 7,
    urgent: false,
    assignedTo: null,
    taskId: null,
    draftPrescriptionId: null,
    decisionKind: null,
    decisionNote: null,
    prescriptionId: null,
    decidedBy: null,
    decidedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  it('a doctor without a care relationship cannot open an unclaimed request', async () => {
    tables.set(treatmentRequests, [request()]);
    await expect(requestDetail(DOCTOR, 'req-1')).rejects.toBeInstanceOf(AuthorizationError);
  });

  it('a doctor who cares for the patient can open it', async () => {
    tables.set(treatmentRequests, [request()]);
    (canReadMedicalRecord as jest.Mock).mockResolvedValue(true);
    await expect(requestDetail(DOCTOR, 'req-1')).resolves.toMatchObject({ requestId: 'req-1' });
  });

  it('only the doctor holding a request can decide it', async () => {
    tables.set(treatmentRequests, [request({ status: 'in_review', assignedTo: 'someone-else' })]);
    await expect(declineRequest(DOCTOR, 'req-1', 'no')).rejects.toThrow('held by another doctor');
  });

  it('a patient only sees their own requests', async () => {
    tables.set(treatmentRequests, [request({ patientUserId: OTHER })]);
    await expect(myRequest(PATIENT, 'req-1')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('insights and photo readings', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const r = (daysAgo: number, value: string, value2: string | null = null, flag = 'normal') => ({
    type: 'blood_pressure',
    value,
    value2,
    unit: 'mmHg',
    flag,
    measuredAt: new Date(now - daysAgo * 86_400_000),
  });
  it('states facts from the patient’s readings; only existing flags make a "watch" insight', () => {
    const facts = insightFacts([r(1, '140', '90', 'high'), r(2, '130', '80'), r(9, '120', '80'), r(10, '122', '82')], 'en', now);
    expect(facts.map((f) => f.id)).toEqual(['blood_pressure_latest', 'blood_pressure_change', 'blood_pressure_flagged']);
    expect(facts.find((f) => f.id === 'blood_pressure_flagged')!.level).toBe('watch');
    expect(insightFacts([], 'en', now)[0]).toMatchObject({ id: 'start', action: 'add_reading' });
  });
  it('AI wording may only use numbers from the fact', () => {
    expect(numbersGrounded('Your average was 135/85 mmHg', 'average 135/85 mmHg this week')).toBe(true);
    expect(numbersGrounded('Your average was 150', 'average 135/85 mmHg')).toBe(false);
  });
  it('a photo suggestion must be a listed device type, unit and physically possible values', () => {
    const ok = { type: 'blood_pressure', value: 128, value2: 82, unit: 'mmHg', takenAt: null, confidence: 'medium' as const };
    expect(checkSuggestion(ok, ['blood_pressure'])).toEqual({ type: 'blood_pressure', values: { value: 128, value2: 82 }, unit: 'mmHg', confidence: 'medium' });
    expect(checkSuggestion(ok, ['weight'])).toBeNull();
    expect(checkSuggestion({ ...ok, unit: 'kPa' }, ['blood_pressure'])).toBeNull();
    expect(checkSuggestion({ ...ok, value: 400 }, ['blood_pressure'])).toBeNull();
    expect(checkSuggestion({ ...ok, value2: null }, ['blood_pressure'])).toBeNull();
  });
});
