import fs from 'fs';
import path from 'path';
import { config } from '../config/env';
import { evaluateRuleSet, holds, higher, loadRuleSet, type Facts } from '../services/rules-engine.service';

// EM01 / section 7.3 ("clinical rules are tested consistently across server and supported clients"):
// the same test-case files isanomed-clinical/scripts/validate.py runs are run here against the
// server's evaluator.

const contentDir = path.resolve(process.cwd(), config.clinicalContent.dir);

interface RuleCase {
  name: string;
  profile?: { ageBand?: string; sex?: string };
  facts: Facts;
  expect: { level?: string; rules?: string[]; applies?: boolean };
}

const RULE_SETS = [
  { ref: 'emergency/red-flags@0.1.0', cases: 'test-cases/red-flags/0.1.0.json' },
  { ref: 'measurements/vital-signs@0.1.0', cases: 'test-cases/vital-signs/0.1.0.json' },
];

describe.each(RULE_SETS)('shared rule test cases: $ref', ({ ref, cases }) => {
  const ruleSet = loadRuleSet(ref, { allowDraft: true });
  const file = JSON.parse(fs.readFileSync(path.join(contentDir, cases), 'utf8')) as { ruleSet: string; version: string; cases: RuleCase[] };

  it('loads and matches the test file', () => {
    expect(ruleSet).not.toBeNull();
    expect(`${ruleSet!.id}@${ruleSet!.version}`).toBe(`${file.ruleSet}@${file.version}`);
  });

  it.each(file.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const result = evaluateRuleSet(ruleSet!, c.facts, c.profile ?? {});
    if (c.expect.applies !== undefined) expect(result.applies).toBe(c.expect.applies);
    if (c.expect.level !== undefined) expect(result.level).toBe(c.expect.level);
    if (c.expect.rules !== undefined) expect(result.matched.map((m) => m.id).sort()).toEqual([...c.expect.rules].sort());
  });
});

describe('rules engine', () => {
  it('never matches a missing fact', () => {
    expect(holds({ fact: 'x', op: '!=', value: 1 }, {})).toBe(false);
    expect(holds({ fact: 'x', op: '<', value: 1 }, { x: null })).toBe(false);
  });

  it('only compares numbers with numeric operators', () => {
    expect(holds({ fact: 'x', op: '<', value: 5 }, { x: '3' })).toBe(false);
    expect(holds({ fact: 'x', op: '<', value: 5 }, { x: 3 })).toBe(true);
  });

  it('levels only go up', () => {
    expect(higher('emergency', 'urgent')).toBe('emergency');
    expect(higher('watch', 'urgent')).toBe('urgent');
    expect(higher('information', 'information')).toBe('information');
  });

  it('refuses draft rule sets unless drafts are allowed', () => {
    expect(loadRuleSet('emergency/red-flags@0.1.0', { allowDraft: false })).toBeNull();
    expect(loadRuleSet('emergency/red-flags@9.9.9', { allowDraft: true })).toBeNull();
    expect(loadRuleSet('../../etc/passwd', { allowDraft: true })).toBeNull();
  });
});
