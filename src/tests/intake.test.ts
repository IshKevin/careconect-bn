import fs from 'fs';
import path from 'path';
import {
  ageBandFor,
  applies,
  clearGraphCache,
  emergencyOptionsChosen,
  IntakeUnavailableError,
  loadGraph,
  normalizeAnswer,
  questionById,
  remainingRequired,
  AnswerError,
} from '../services/clinical-content.service';
import { checkExtraction, checkSummary } from '../services/intake.service';
import type { IntakeProfile } from '../db/schemas/intake';

// The shared test cases live in isanomed-clinical next to the graph. Every client that runs a
// graph must produce the same results, so they are run here against the backend's rules.
const clinicalDir = path.resolve(process.cwd(), process.env.CLINICAL_CONTENT_DIR || '../isanomed-clinical');
const haveContent = fs.existsSync(path.join(clinicalDir, 'question-graphs'));
const describeContent = haveContent ? describe : describe.skip;

describeContent('question graph and shared test cases (isanomed-clinical)', () => {
  beforeEach(() => clearGraphCache());

  const suites = haveContent
    ? fs.readdirSync(path.join(clinicalDir, 'test-cases')).flatMap((graphId) =>
        fs
          .readdirSync(path.join(clinicalDir, 'test-cases', graphId))
          .map((file) => JSON.parse(fs.readFileSync(path.join(clinicalDir, 'test-cases', graphId, file), 'utf8'))),
      )
      // Rule-set test cases (with "ruleSet" instead of "graph") run in emergency.test.ts.
      .filter((suite) => typeof suite.graph === 'string')
    : [];

  it('has at least one test suite', () => {
    expect(suites.length).toBeGreaterThan(0);
  });

  for (const suite of suites) {
    for (const c of suite.cases as Array<{ name: string; profile: IntakeProfile; answers: Record<string, string | string[]>; expect: Record<string, unknown> }>) {
      it(`${suite.graph}@${suite.version}: ${c.name}`, () => {
        const graph = loadGraph(suite.graph, suite.version, { allowDraft: true });
        const hit = emergencyOptionsChosen(graph, c.answers);
        expect(hit.length > 0).toBe(c.expect.emergency);
        if (c.expect.emergencyOptions) expect(hit).toEqual([...(c.expect.emergencyOptions as string[])].sort());
        for (const id of (c.expect.applicable as string[]) ?? []) expect(applies(questionById(graph, id)!, c.answers, c.profile)).toBe(true);
        for (const id of (c.expect.notApplicable as string[]) ?? []) expect(applies(questionById(graph, id)!, c.answers, c.profile)).toBe(false);
        if (c.expect.nextRequired) expect(remainingRequired(graph, c.answers, c.profile).map((q) => q.id)).toEqual(c.expect.nextRequired);
      });
    }
  }

  it('refuses draft content when drafts are not allowed', () => {
    expect(() => loadGraph('general-intake', '0.1.0', { allowDraft: false })).toThrow(IntakeUnavailableError);
  });

  it('refuses unknown or malformed graph references', () => {
    expect(() => loadGraph('general-intake', '9.9.9', { allowDraft: true })).toThrow(IntakeUnavailableError);
    expect(() => loadGraph('../etc', '0.1.0', { allowDraft: true })).toThrow(IntakeUnavailableError);
  });

  describe('answers', () => {
    const graph = () => loadGraph('general-intake', '0.1.0', { allowDraft: true });

    it('checks each question type', () => {
      const g = graph();
      expect(normalizeAnswer(questionById(g, 'main_area')!, 'abdomen', 'en')).toEqual({ answer: 'abdomen', answerText: 'Stomach or digestion' });
      expect(() => normalizeAnswer(questionById(g, 'main_area')!, 'elbow', 'en')).toThrow(AnswerError);
      expect(normalizeAnswer(questionById(g, 'severity')!, 7, 'en')).toEqual({ answer: 7, answerText: '7 out of 10' });
      expect(() => normalizeAnswer(questionById(g, 'severity')!, 11, 'en')).toThrow(AnswerError);
      expect(() => normalizeAnswer(questionById(g, 'severity')!, 2.5, 'en')).toThrow(AnswerError);
      expect(normalizeAnswer(questionById(g, 'anything_else')!, '  more  ', 'en')).toEqual({ answer: 'more', answerText: 'more' });
      expect(() => normalizeAnswer(questionById(g, 'anything_else')!, 'x'.repeat(1001), 'en')).toThrow(AnswerError);
    });

    it('requires answers to required questions and allows skipping optional ones', () => {
      const g = graph();
      expect(() => normalizeAnswer(questionById(g, 'onset')!, undefined, 'en')).toThrow(AnswerError);
      expect(normalizeAnswer(questionById(g, 'fever')!, undefined, 'en')).toBeNull();
      expect(normalizeAnswer(questionById(g, 'medicines_tried')!, '   ', 'en')).toBeNull();
    });

    it('does not combine "None of these" with a warning sign', () => {
      const q = questionById(graph(), 'warning_signs')!;
      expect(() => normalizeAnswer(q, ['none', 'chest_pain'], 'en')).toThrow(/cannot be combined/);
      expect(normalizeAnswer(q, ['chest_pain', 'chest_pain'], 'en')!.answer).toEqual(['chest_pain']);
    });

    it('falls back to English when a Kinyarwanda text is missing', () => {
      expect(normalizeAnswer(questionById(graph(), 'fever')!, 'yes', 'rw')!.answerText).toBe('Yes');
    });
  });
});

describe('age band', () => {
  it('uses the birthday, not just the year', () => {
    expect(ageBandFor('2008-12-23', '2026-12-22')).toBe('5-17');
    expect(ageBandFor('2008-12-22', '2026-12-22')).toBe('18-39');
    expect(ageBandFor('1961-06-01', '2026-12-22')).toBe('65+');
    expect(ageBandFor(null, '2026-12-22')).toBe('unknown');
    expect(ageBandFor('2030-01-01', '2026-12-22')).toBe('unknown');
  });
});

describe('backend checks on AI output (step 11)', () => {
  const sources = new Set(['concern', 'profile', 'answer:onset']);

  it('drops extracted items that cite unknown sources', () => {
    const checked = checkExtraction(sources)({
      symptoms: [
        { code: 'cough', label: 'Cough', status: 'reported', sourceIds: ['concern'], quote: 'cough' },
        { code: 'fever', label: 'Fever', status: 'reported', sourceIds: ['answer:fever'], quote: 'yes' },
      ],
      missingInformation: [],
      conflicts: [{ description: 'x', sourceIds: ['concern', 'answer:nope'] }],
    });
    expect(checked.result.symptoms.map((s) => s.code)).toEqual(['cough']);
    expect(checked.result.conflicts).toEqual([]);
    expect(checked.removed).toBe(2);
  });

  it('rejects a summary with no supported statement', () => {
    expect(
      checkSummary(sources)({ statements: [{ text: 'x', sourceIds: ['answer:other'], certainty: 'supported' }], uncertainties: [], notice: 'AI' }),
    ).toBeNull();
  });

  it('keeps sourced statements and counts removed ones', () => {
    const checked = checkSummary(sources)({
      statements: [
        { text: 'Cough for three days', sourceIds: ['concern', 'answer:onset'], certainty: 'supported' },
        { text: 'Unsupported', sourceIds: ['answer:other'], certainty: 'supported' },
      ],
      uncertainties: [{ text: 'Onset unclear', sourceIds: [] }],
      notice: 'AI',
    })!;
    expect(checked.result.statements).toHaveLength(1);
    expect(checked.result.uncertainties).toHaveLength(1);
    expect(checked.removed).toBe(1);
  });
});
