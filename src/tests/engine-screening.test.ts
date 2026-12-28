// The protocol engine glue and online screening helpers: facts from the patient's words, ages,
// reading keys, the doctor-facing assessment, the pre-filled draft prescription (only for "treat"),
// accepted/changed after signing, what the patient may see of a plan, video rooms for screening
// visits, review links and the vocabulary labels. The database is a stand-in (never reached here).
import fs from 'fs';
import path from 'path';

process.env.CLINICAL_CONTENT_DIR ??= path.resolve(__dirname, '../../../isanomed-clinical');

jest.mock('../config/database', () => ({ db: {} }));
jest.mock('../services/notify.service', () => ({ notify: jest.fn(async () => ({ notificationId: null, deliveries: [] })) }));

import { ageOf, assessmentOf, factsFromWords, readingKeys } from '../services/engine.service';
import { planForPatient, prefillItems, proposalOutcomeOf, wordsOf } from '../services/treatment-request.service';
import { videoRoomOf } from '../services/video.service';
import { patientLinkOf } from '../services/screening-review.service';
import { visitPagePath } from '../services/screening-visit.service';
import { matchProtocols, scoreProgramme, type ProgrammeContent, type ProtocolContent, type VocabularyEntry } from '../triage/protocols';
import type { StoredProposal } from '../db/schemas';

const clinical = process.env.CLINICAL_CONTENT_DIR as string;
const read = <T>(rel: string): T => JSON.parse(fs.readFileSync(path.join(clinical, rel), 'utf8')) as T;
const protocols = read<ProtocolContent>('clinical-content/treatment-protocols/0.1.0.json');
const programmes = read<ProgrammeContent>('clinical-content/screening-programmes/0.1.0.json');
const vocab = read<{ symptoms: VocabularyEntry[] }>('clinical-content/symptom-vocabulary/0.1.0.json').symptoms;
const medicines = read<{ medicines: { code: string; name: string; form: string; strength: string; route: string }[] }>('clinical-content/medicines/0.1.0.json').medicines;

const stored = (facts: Record<string, unknown>): StoredProposal => {
  const p = matchProtocols(protocols, { facts: facts as never });
  return {
    ...p,
    draft: true,
    at: '2026-12-26T10:00:00.000Z',
    facts: { symptoms: (facts.symptoms as string[]) ?? [], durationDays: null, ageYears: (facts.ageYears as number) ?? null, sex: 'female', pregnant: false, redFlag: false, abnormalReadings: [] },
    medicineChecks: [],
  };
};

describe('facts from the patient\'s words', () => {
  it('finds symptoms in words and answers, duration from the onset answer, pregnancy from words', () => {
    const f = factsFromWords({ texts: ['I keep sneezing and have a runny nose. I am pregnant'], answers: { onset: '1_3_days', fever: 'yes', severity: 4 }, redFlag: false }, vocab);
    expect(f.symptoms).toEqual(expect.arrayContaining(['sneezing', 'runny_nose', 'fever']));
    expect(f.durationDays).toBe(3);
    expect(f.durationUnknown).toBe(false);
    expect(f.pregnant).toBe(true);
    expect(f['answer.severity']).toBe(4);
  });

  it('leaves pregnancy and duration unknown when nothing says so', () => {
    const f = factsFromWords({ texts: ['heartburn after meals'], answers: {}, redFlag: true }, vocab);
    expect(f.symptoms).toContain('heartburn');
    expect(f.pregnant).toBeNull();
    expect(f.redFlag).toBe(true);
  });

  it('takes only the patient\'s messages and answers from a session', () => {
    const w = wordsOf(
      [
        { role: 'isano', text: 'Do you have a fever?', answer: null },
        { role: 'patient', text: 'yes', answer: { questionId: 'fever', value: 'yes' } },
      ] as never,
      ['my note'],
      false,
    );
    expect(w.texts).toEqual(['yes', 'my note']);
    expect(w.answers).toEqual({ fever: 'yes' });
  });
});

describe('ages and reading keys', () => {
  it('counts whole years and months (Kigali day)', () => {
    expect(ageOf('1990-06-15', '2026-12-26')).toEqual({ years: 36, months: 438 });
    expect(ageOf('2025-12-27', '2026-12-26')).toEqual({ years: 0, months: 11 });
    expect(ageOf(null, '2026-12-26')).toEqual({ years: null, months: null });
    expect(ageOf('2030-01-01', '2026-12-26')).toEqual({ years: null, months: null });
  });

  it('splits blood pressure into systolic and diastolic', () => {
    expect(readingKeys('blood_pressure', 150, 92)).toEqual({ bp_systolic: 150, bp_diastolic: 92 });
    expect(readingKeys('weight', 70, null)).toEqual({ weight: 70 });
  });
});

describe('proposal -> draft prescription', () => {
  const rhinitis = { symptoms: ['sneezing', 'runny_nose'], ageYears: 30, sex: 'male', pregnant: false, durationDays: 3, durationUnknown: false, redFlag: false, abnormalReadingCount: 0 };

  it('pre-fills the items of a "treat" proposal with names from the medicines list', () => {
    const p = stored(rhinitis);
    expect(p.outcome).toBe('treat');
    const items = prefillItems(p, medicines);
    expect(items.length).toBe(p.items.length);
    expect(items[0]).toEqual(expect.objectContaining({ medicineCode: p.items[0].medicineCode, name: expect.any(String), durationDays: p.items[0].durationDays }));
  });

  it('pre-fills nothing for visit or emergency, or without a proposal', () => {
    expect(prefillItems(stored({ ...rhinitis, abnormalReadingCount: 1 }), medicines)).toEqual([]);
    expect(prefillItems(stored({ ...rhinitis, redFlag: true }), medicines)).toEqual([]);
    expect(prefillItems(null, medicines)).toEqual([]);
  });

  it('drops medicines the list does not know', () => {
    expect(prefillItems(stored(rhinitis), [])).toEqual([]);
  });

  it('says accepted when the signed items are the proposed ones, changed otherwise', () => {
    const p = stored(rhinitis);
    const items = prefillItems(p, medicines);
    expect(proposalOutcomeOf(p, items)).toBe('accepted');
    expect(proposalOutcomeOf(p, items.map((i) => ({ ...i, durationDays: i.durationDays + 1 })))).toBe('changed');
    expect(proposalOutcomeOf(p, [])).toBe('changed');
    expect(proposalOutcomeOf(stored({ ...rhinitis, redFlag: true }), items)).toBeNull();
  });

  it('gives the doctor a short assessment', () => {
    expect(assessmentOf(stored(rhinitis)).level).toBe('normal');
    const visit = assessmentOf(stored({ ...rhinitis, abnormalReadingCount: 2 }));
    expect(visit.level).toBe('see_doctor');
    expect(visit.reasons.join(' ')).toMatch(/reading/i);
    expect(assessmentOf(stored({ ...rhinitis, redFlag: true })).level).toBe('urgent');
    expect(assessmentOf(null, ['cough'])).toEqual(expect.objectContaining({ level: 'see_doctor', symptoms: ['cough'], content: null }));
  });
});

describe('what the patient sees of a plan', () => {
  const p = stored({ symptoms: ['sneezing', 'runny_nose'], ageYears: 30, durationDays: 3, durationUnknown: false, pregnant: false, redFlag: false, abnormalReadingCount: 0 });

  it('only that a doctor is checking it, never a medicine', () => {
    const plan = planForPatient({ proposal: p, status: 'in_review' });
    expect(plan).toEqual({ prepared: true, noticeKey: 'doctor_checking_plan', notice: 'A doctor is checking the plan Isano prepared.' });
    const names = medicines.map((m) => m.name.toLowerCase());
    expect(names.some((n) => JSON.stringify(plan).toLowerCase().includes(n))).toBe(false);
  });

  it('no notice once decided or without a plan', () => {
    expect(planForPatient({ proposal: p, status: 'prescribed' }).notice).toBeNull();
    expect(planForPatient({ proposal: null, status: 'pending' })).toEqual({ prepared: false, noticeKey: null, notice: null });
  });
});

describe('online screening helpers', () => {
  it('puts screening visits in their own video room', () => {
    expect(videoRoomOf({ appointmentId: 'a1', screeningVisitId: undefined })).toBe('video:a1');
    expect(videoRoomOf({ appointmentId: null, screeningVisitId: 'v1' })).toBe('video:screening:v1');
    expect(videoRoomOf({ appointmentId: null, screeningVisitId: undefined })).toBeNull();
  });

  it('links the patient to the programme or to the review page', () => {
    expect(patientLinkOf({ source: 'programme', programmeId: 'p1', reviewId: 'r1' })).toBe('/patient/screening/programmes/p1');
    expect(patientLinkOf({ source: 'isano', programmeId: null, reviewId: 'r1' })).toBe('/patient/screening/reviews/r1');
    expect(visitPagePath('v1')).toBe('/patient/screening/visits/v1');
  });

  it('scores a programme answer at once (raised blood pressure is flagged for a doctor)', () => {
    const t = programmes.templates.find((x) => x.id === 'blood-pressure')!;
    const r = scoreProgramme(t, {
      answers: { known_high_bp: 'no', takes_bp_medicine: 'no', symptoms_now: ['none'] },
      readings: { bp_systolic: 152, bp_diastolic: 96 },
      profile: { ageYears: 40, sex: 'female' },
    });
    expect(r.result).toBe('see_doctor');
    expect(r.flagged).toBe(true);
  });
});
