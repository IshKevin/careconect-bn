import fs from 'fs';
import path from 'path';
import { config } from '../config/env';
import {
  checkWith,
  clearMedicationRuleCache,
  evaluateMedications,
  mentions,
  readRules,
  requireOverrideIfSerious,
  type LoadedRules,
} from '../services/medication-safety.service';

// EM16: the shared medication test cases (isanomed-clinical/test-cases/medication-checks) must give
// the same findings here as in the reference implementation (scripts/validate.py).

const REF = config.clinicalContent.medicationSafetyRules;
const [, id, version] = /^medication-safety\/([a-z0-9-]+)@(.+)$/.exec(REF)!;
const casesFile = path.join(path.resolve(process.cwd(), config.clinicalContent.dir), 'test-cases', id, `${version}.json`);

interface Case {
  name: string;
  input: { medicines: string[]; allergies?: string[]; current?: { code?: string; name?: string }[] };
  expect: { findings: { check: string; medicine: string }[] };
}

describe('medication safety rules (EM16): shared test cases', () => {
  const suite = JSON.parse(fs.readFileSync(casesFile, 'utf8')) as { ruleSet: string; version: string; cases: Case[] };
  const rules = readRules(REF);

  it('the test cases are for the configured rule set', () => {
    expect(`${suite.ruleSet}@${suite.version}`).toBe(`${id}@${version}`);
    expect(suite.cases.length).toBeGreaterThan(5);
  });

  it.each(suite.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const got = evaluateMedications(rules, c.input.medicines, c.input.allergies ?? [], (c.input.current ?? []).map((x) => ({ code: x.code ?? null, name: x.name ?? '' })));
    const pairs = (list: { check: string; medicine?: string; medicineCode?: string }[]) =>
      [...new Set(list.map((f) => `${f.check}|${f.medicine ?? f.medicineCode}`))].sort();
    expect(pairs(got)).toEqual(pairs(c.expect.findings));
  });

  it('known test conflicts are detected and need an override', () => {
    const result = checkWith(['amoxicillin-500mg-cap'], ['Penicillin'], [], { allowDraft: true });
    expect(result.status).toBe('checked');
    expect(result.ruleSetStatus).toBe('draft');
    expect(result.findings.map((f) => f.check)).toEqual(['allergy-class']);
    expect(result.findings[0].message).toContain('Penicillin');
    expect(result.overrideRequired).toBe(true);
    expect(() => requireOverrideIfSerious(result, undefined)).toThrow(expect.objectContaining({ statusCode: 409, code: 'MEDICATION_SAFETY_OVERRIDE_REQUIRED' }));
    expect(() => requireOverrideIfSerious(result, '  ')).toThrow();
    expect(() => requireOverrideIfSerious(result, 'Tolerated amoxicillin last year; allergy record is old')).not.toThrow();
  });

  it('a caution alone does not need an override', () => {
    const result = checkWith(['metformin-500mg-tab'], [], [{ code: 'metformin-500mg-tab', name: 'Metformin' }], { allowDraft: true });
    expect(result.highestSeverity).toBe('caution');
    expect(result.overrideRequired).toBe(false);
  });
});

describe('medication safety rules (EM16): release', () => {
  it('draft rules are refused where drafts are not allowed, and the result says unavailable (never "no conflicts")', () => {
    const result = checkWith(['amoxicillin-500mg-cap'], ['Penicillin'], [], { allowDraft: false });
    expect(result.status).toBe('unavailable');
    expect(result.findings).toEqual([]);
    expect(result.overrideRequired).toBe(false);
    expect(result.unavailableReason).toMatch(/not available yet/);
  });

  it('a missing rule set is unavailable', () => {
    clearMedicationRuleCache();
    const result = checkWith(['amoxicillin-500mg-cap'], [], [], { ref: 'medication-safety/does-not-exist@9.9.9', allowDraft: true });
    expect(result.status).toBe('unavailable');
    expect(result.unavailableReason).toMatch(/could not be loaded/);
  });
});

describe('medication safety rules (EM16): matching and interactions', () => {
  it('matches whole words, case-insensitive, with plurals', () => {
    expect(mentions('PENICILLINS (rash)', 'penicillin')).toBe(true);
    expect(mentions('Co-trimoxazole', 'co trimoxazole')).toBe(true);
    expect(mentions('nsaidxyz', 'nsaid')).toBe(false);
    expect(mentions('anything', '')).toBe(false);
  });

  it('runs interaction rules between a new medicine and a current one (format test with a fixture, not clinical content)', () => {
    const base = readRules(config.clinicalContent.medicationSafetyRules);
    const fixture: LoadedRules = {
      ...base,
      ruleSet: {
        ...base.ruleSet,
        interactions: [{ id: 'fixture-pair', between: ['class:nsaids', 'medicine:amlodipine-5mg-tab'], severity: 'caution', message: { en: '{medicine} with {other} (test fixture)' } }],
      },
    };
    const found = evaluateMedications(fixture, ['ibuprofen-400mg-tab'], [], [{ code: 'amlodipine-5mg-tab', name: 'Amlodipine' }]);
    expect(found.map((f) => f.check)).toEqual(['fixture-pair']);
    expect(found[0].message).toBe('Ibuprofen with Amlodipine (test fixture)');
    // Either order.
    expect(evaluateMedications(fixture, ['amlodipine-5mg-tab'], [], [{ name: 'Diclofenac' }]).map((f) => f.check)).toEqual(['fixture-pair']);
  });
});
