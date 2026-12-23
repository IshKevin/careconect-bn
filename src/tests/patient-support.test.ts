import fs from 'fs';
import path from 'path';
import { config } from '../config/env';
import { evaluateRuleSet, loadRuleSet, type Facts } from '../services/rules-engine.service';
import {
  articleVisible,
  assessCheckinAnswers,
  checkinForClient,
  clearPatientSupportCache,
  crisisSupport,
  libraryOverview,
  loadCheckin,
  readLibrary,
  visibleArticles,
} from '../services/patient-support-content.service';
import { checkExplanation, unsupportedIn } from '../services/education-explain.service';
import { checkAmendment } from '../services/record-correction.service';
import { checkLifestyleValue, LIFESTYLE_SPEC } from '../services/patient-wellbeing.service';
import { LIFESTYLE_KINDS } from '../db/schemas';

// PA10, PB06, PD08, AI08, PD09, EM04: the rules that do not need a database.

const contentDir = path.resolve(process.cwd(), config.clinicalContent.dir);

const withDrafts = <T>(allow: boolean, fn: () => T): T => {
  const before = config.clinicalContent.allowDraft;
  (config.clinicalContent as { allowDraft: boolean }).allowDraft = allow;
  try {
    return fn();
  } finally {
    (config.clinicalContent as { allowDraft: boolean }).allowDraft = before;
  }
};

describe('shared rule test cases: crisis/crisis-pathway@0.1.0 (EM04)', () => {
  const ruleSet = loadRuleSet('crisis/crisis-pathway@0.1.0', { allowDraft: true });
  const file = JSON.parse(fs.readFileSync(path.join(contentDir, 'test-cases/crisis-pathway/0.1.0.json'), 'utf8')) as {
    cases: { name: string; facts: Facts; expect: { level: string; rules: string[] } }[];
  };
  it('loads', () => expect(ruleSet).not.toBeNull());
  it.each(file.cases.map((c) => [c.name, c] as const))('%s', (_n, c) => {
    const result = evaluateRuleSet(ruleSet!, c.facts, {});
    expect(result.level).toBe(c.expect.level);
    expect(result.matched.map((m) => m.id).sort()).toEqual([...c.expect.rules].sort());
  });
  it('is refused where drafts are not allowed (production), so the service falls back to its emergency floor', () => {
    expect(loadRuleSet('crisis/crisis-pathway@0.1.0', { allowDraft: false })).toBeNull();
  });
});

describe('health education (PD08)', () => {
  it('every item has an owner and a review date', () => {
    const items = readLibrary();
    expect(items.length).toBeGreaterThanOrEqual(2);
    for (const { doc } of items) {
      expect(doc.owner.name.trim()).not.toBe('');
      expect(doc.reviewDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('serves drafts only where drafts are allowed, and never past their review date', () => {
    const draft = { id: 'x', version: '0.1.0', status: 'draft', reviewDate: '2027-06-30' };
    expect(articleVisible(draft, '2027-01-01', true)).toBe(true);
    expect(articleVisible(draft, '2027-01-01', false)).toBe(false);
    expect(articleVisible(draft, '2027-07-01', true)).toBe(false);
    // "approved" without an approval record is refused (AD08)
    expect(articleVisible({ ...draft, status: 'approved' }, '2027-01-01', true)).toBe(false);
    expect(visibleArticles('2027-01-01', false)).toEqual([]);
    expect(visibleArticles('2027-01-01', true).map((a) => a.id).sort()).toEqual(['preparing-for-an-appointment', 'using-health-articles']);
  });

  it('the admin view marks overdue items', () => {
    const view = withDrafts(true, () => libraryOverview('2027-07-01'));
    expect(view.summary.overdue).toBe(view.items.length);
    expect(view.items.every((i) => !i.shownToPatients)).toBe(true);
  });
});

describe('wellbeing check-in (PD09)', () => {
  beforeEach(() => clearPatientSupportCache());

  it('is unavailable where drafts are refused', () => {
    expect(() => loadCheckin({ allowDraft: false })).toThrow(/not available yet/);
  });

  it('never sends crisis flags to the app', () => {
    const form = checkinForClient(loadCheckin({ allowDraft: true }));
    expect(JSON.stringify(form)).not.toMatch(/crisisFlag|self_harm_thoughts/);
    expect(form.questions.find((q) => q.id === 'talk_to_someone')!.options.find((o) => o.id === 'yes')!.referral).toBe(true);
  });

  it('finds crisis flags and referral requests, and refuses bad answers', () => {
    const doc = loadCheckin({ allowDraft: true });
    const ok = assessCheckinAnswers(doc, { feeling: 'low', coping: 'struggling', self_harm: 'yes', talk_to_someone: 'yes' });
    expect(ok.errors).toEqual([]);
    expect(ok.crisisFlags).toEqual(['self_harm_thoughts']);
    expect(ok.wantsContact).toBe(true);
    const calm = assessCheckinAnswers(doc, { feeling: 'good', coping: 'managing_well', self_harm: 'prefer_not_to_say', talk_to_someone: 'no' });
    expect(calm.crisisFlags).toEqual([]);
    const bad = assessCheckinAnswers(doc, { feeling: 'great', extra: 'x' });
    expect(bad.errors.map((e) => e.field).sort()).toEqual(['coping', 'extra', 'feeling', 'self_harm', 'talk_to_someone']);
  });
});

describe('crisis screen (EM04)', () => {
  it('uses the draft wording only where drafts are allowed; otherwise a fixed fallback with the emergency number and no helplines', () => {
    const dev = withDrafts(true, () => crisisSupport('en', '112'));
    expect(dev.draft).toBe(true);
    expect(dev.body).toContain('112');
    expect(dev.body).not.toContain('912');
    const prod = withDrafts(false, () => crisisSupport('en', '912'));
    expect(prod.contentRef).toBeNull();
    expect(prod.helplines).toEqual([]);
    expect(prod.body).toContain('912');
  });
});

describe('approved explanations: backend check (AI08)', () => {
  const source = ['Getting ready for an appointment', 'Write down the questions you want to ask, so you do not forget them.', 'Bring a list of the medicines you use.'];
  const ok = { notice: 'AI-generated', sentences: [{ text: 'Write your questions down first.', sourceQuote: 'write down the questions you want to ask' }] };

  it('accepts sentences that quote the item', () => {
    expect(checkExplanation(ok, source)).not.toBeNull();
  });
  it('refuses a quote that is not in the item', () => {
    expect(checkExplanation({ ...ok, sentences: [{ text: 'Rest a lot.', sourceQuote: 'rest for three days' }] }, source)).toBeNull();
  });
  it('refuses numbers that are not in the item', () => {
    expect(checkExplanation({ ...ok, sentences: [{ text: 'Write 5 questions down.', sourceQuote: 'write down the questions' }] }, source)).toBeNull();
  });
  it('refuses diagnosis or treatment the item does not contain', () => {
    expect(checkExplanation({ ...ok, sentences: [{ text: 'You have malaria, so take 500 mg tablets.', sourceQuote: 'bring a list of the medicines you use' }] }, source)).toBeNull();
    expect(unsupportedIn('This is consistent with an infection')).toContain('consistent-with');
  });
  it('allows wording the approved item itself uses', () => {
    const withTake = [...source, 'Take your medicines list with you.'];
    expect(checkExplanation({ ...ok, sentences: [{ text: 'Take the list with you.', sourceQuote: 'take your medicines list with you' }] }, withTake)).not.toBeNull();
  });
});

describe('record corrections (PA10)', () => {
  it('never changes measurements or consultation notes, only annotates them', () => {
    expect(() => checkAmendment('measurement', { value: '120' }, {})).toThrow(/not changed/);
    expect(() => checkAmendment('consultation', { notes: 'x' }, {})).toThrow(/not changed/);
    expect(checkAmendment('measurement', undefined, {})).toEqual({});
  });
  it('allows only listed fields and returns only real changes', () => {
    expect(() => checkAmendment('allergy', { verificationStatus: 'verified' }, {})).toThrow(/cannot be changed/);
    expect(() => checkAmendment('medication', { isActive: 'no' }, {})).toThrow(/true or false/);
    expect(() => checkAmendment('history', { severity: 'deadly' }, {})).toThrow(/must be one of/);
    expect(() => checkAmendment('allergy', { allergenName: '  ' }, {})).toThrow(/cannot be empty/);
    expect(checkAmendment('allergy', { allergenName: 'Penicillin', reactionSeverity: 'severe' }, { allergenName: 'Penicilin', reactionSeverity: 'severe' })).toEqual({
      allergenName: 'Penicillin',
    });
  });
});

describe('lifestyle tracking (PB06)', () => {
  it('has a unit and range for every kind, and no targets', () => {
    for (const kind of LIFESTYLE_KINDS) {
      expect(LIFESTYLE_SPEC[kind].unit).toBeTruthy();
      expect(JSON.stringify(LIFESTYLE_SPEC[kind])).not.toMatch(/target|goal|recommend/i);
    }
  });
  it('checks values', () => {
    expect(() => checkLifestyleValue('sleep', 7.5)).not.toThrow();
    expect(() => checkLifestyleValue('sleep', 25)).toThrow(/between/);
    expect(() => checkLifestyleValue('sleep', 7.1)).toThrow(/quarter/);
    expect(() => checkLifestyleValue('mood', 2.5)).toThrow(/whole/);
    expect(() => checkLifestyleValue('hydration', -1)).toThrow(/between/);
  });
});
