/* Generated from isanomed-triage/src/protocols.ts by scripts/generate.mjs. Do not edit this copy:
 * change the engine in isanomed-triage, run `npm run build` there, then copy
 * generated/typescript/protocols.ts here again. A drift test fails when the copy differs. */
// IsanoMed treatment-protocol matcher and screening-programme scorer: the deterministic "engine" that
// the patient and doctor see labelled as AI. It runs the same way on the server (careconect-bn) and in
// the app (isanomed-mobile), and must agree with the reference in isanomed-clinical/scripts/validate.py:
// every shared test case in isanomed-clinical/test-cases/treatment-protocols/ and
// test-cases/screening-programmes/ runs against this file.
//
// - The engine PROPOSES; a doctor reviews, can change anything and signs. Nothing here decides alone.
// - Protocols and templates (criteria, exclusions, doses, cut-offs, advice) come from approved content
//   in isanomed-clinical (clinical-content/treatment-protocols, clinical-content/screening-programmes).
//   They are never written here. Checking that the content is approved is the app's job.
// - No I/O, no network, no AI, no clock. Conditions are evaluated with `holds` from engine.ts.
// - Urgency only goes up: an emergency exclusion wins over every match; a programme result is the
//   highest result of the rules that hold.

import { holds, type Condition, type Facts } from './engine';

export type Language = 'en' | 'rw' | 'fr';
export interface Localized {
  en: string;
  rw?: string | null;
  fr?: string | null;
}
export interface Source {
  title: string;
  publisher: string;
  year: number;
  url?: string;
}

/** The text in the language asked for, English when it is missing. */
export const localize = (text: Localized | undefined | null, language: Language = 'en'): string => (text ? (language !== 'en' && text[language]) || text.en : '');

// ---------------------------------------------------------------------------------------------
// Treatment protocols
// ---------------------------------------------------------------------------------------------

export interface ProtocolItem {
  medicineCode: string;
  dose: string;
  frequency: string;
  durationDays: number;
  quantity: string;
  instructions?: string | null;
}

export type Route = 'visit' | 'emergency';

export interface ProtocolExclusion {
  id: string;
  when: Condition;
  route: Route;
  reason: Localized;
}

export interface ProtocolCaution {
  id: string;
  when: Condition;
  text: Localized;
}

export interface TreatmentProtocol {
  id: string;
  title: Localized;
  outcome: 'treat' | 'self_care';
  sources: Source[];
  appliesWhen: Condition;
  exclusions: ProtocolExclusion[];
  cautions?: ProtocolCaution[];
  items: ProtocolItem[];
  /** A repeat: the patient's own previous items for these medicines, with this duration. */
  repeatCurrent?: { medicines: string[]; durationDays: number };
  selfCare: Localized[];
}

export interface ProtocolContent {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  globalExclusions: ProtocolExclusion[];
  globalCautions?: ProtocolCaution[];
  protocols: TreatmentProtocol[];
}

export interface ProtocolInput {
  /** See the `facts` section of the protocol content (symptoms, durationDays, ageYears, ...). */
  facts: Facts;
  /** Items of the patient's signed prescriptions (newest first), for repeat protocols. */
  previousItems?: ProtocolItem[];
  /** Medicines with a serious allergy or interaction finding for this patient (medication safety rules). */
  blockedMedicines?: Array<{ medicineCode: string; reason: string }>;
  /** Non-serious medication findings, shown to the doctor as cautions. */
  medicineCautions?: Array<{ medicineCode: string; reason: string }>;
  language?: Language;
}

export type ProposalOutcome = 'treat' | 'self_care' | 'visit' | 'emergency';

export interface ExclusionCheck {
  id: string;
  /** 'global', a protocol id, or 'medicine-safety'. */
  scope: string;
  route: Route;
  reason: string;
  hit: boolean;
}

export interface ProtocolProposal {
  /** 'treatment-protocols@0.1.0' */
  content: string;
  outcome: ProposalOutcome;
  protocol: { id: string; title: string; sources: Source[] } | null;
  /** Why the protocol applies (the criteria that held), for the doctor. */
  reasons: string[];
  exclusionsChecked: ExclusionCheck[];
  cautions: string[];
  items: ProtocolItem[];
  selfCare: string[];
  explanation: string;
  considered: Array<{ id: string; applies: boolean; excludedBy: string[] }>;
}

const ROUTE_RANK: Record<Route, number> = { visit: 1, emergency: 2 };

const leafText = (c: { fact: string; op: string; value: unknown }, facts: Facts): string => {
  const actual = facts[c.fact];
  const shown = Array.isArray(actual) ? actual.join(', ') : String(actual);
  const wanted = Array.isArray(c.value) ? (c.value as unknown[]).join(', ') : String(c.value);
  if (c.op === 'includesAny') {
    const hit = Array.isArray(actual) && Array.isArray(c.value) ? (c.value as unknown[]).filter((v) => (actual as unknown[]).includes(v)) : [];
    return `${c.fact}: ${hit.join(', ')}`;
  }
  if (c.op === 'in') return `${c.fact} is ${shown} (one of ${wanted})`;
  return `${c.fact} ${c.op} ${wanted} (is ${shown})`;
};

/** The leaf tests that hold and made the condition hold, described for a doctor. */
export const explainCondition = (cond: Condition, facts: Facts): string[] => {
  if ('all' in cond) return cond.all.flatMap((c) => explainCondition(c, facts));
  if ('any' in cond) {
    const first = cond.any.find((c) => holds(c, facts));
    return first ? explainCondition(first, facts) : [];
  }
  if ('trend' in cond) return holds(cond, facts) ? [`trend in ${cond.trend.series}`] : [];
  return holds(cond, facts) ? [leafText(cond, facts)] : [];
};

const itemsFor = (p: TreatmentProtocol, input: ProtocolInput): ProtocolItem[] => {
  if (!p.repeatCurrent) return p.items.map((i) => ({ ...i }));
  const seen = new Set<string>();
  const out: ProtocolItem[] = [];
  for (const prev of input.previousItems ?? []) {
    if (!p.repeatCurrent.medicines.includes(prev.medicineCode) || seen.has(prev.medicineCode)) continue;
    seen.add(prev.medicineCode);
    out.push({ ...prev, durationDays: p.repeatCurrent.durationDays });
  }
  return out;
};

/**
 * Matches the patient's facts against the protocols, in file order. Returns one proposal:
 *  - any emergency exclusion that holds (global, or of a protocol whose criteria hold) -> 'emergency';
 *  - else the first protocol whose criteria hold and that no exclusion (and no blocked medicine) stops
 *    -> its outcome ('treat' or 'self_care'), items, self-care advice and cautions;
 *  - else, when some protocol's criteria held, the first of them with the highest exclusion route -> 'visit';
 *  - else -> 'visit' ("no approved protocol fits").
 */
export const matchProtocols = (content: ProtocolContent, input: ProtocolInput): ProtocolProposal => {
  const language = input.language ?? 'en';
  const facts = input.facts;
  const ref = `${content.id}@${content.version}`;
  const checks: ExclusionCheck[] = [];
  const evalExclusions = (list: ProtocolExclusion[], scope: string) =>
    list.map((e) => {
      const check: ExclusionCheck = { id: e.id, scope, route: e.route, reason: localize(e.reason, language), hit: holds(e.when, facts) };
      checks.push(check);
      return check;
    });
  const globalHits = evalExclusions(content.globalExclusions ?? [], 'global').filter((c) => c.hit);
  const cautionsFrom = (list: ProtocolCaution[] | undefined) => (list ?? []).filter((c) => holds(c.when, facts)).map((c) => localize(c.text, language));

  const blocked = new Map((input.blockedMedicines ?? []).map((b) => [b.medicineCode, b.reason]));
  const considered: ProtocolProposal['considered'] = [];
  const candidates: Array<{ p: TreatmentProtocol; hits: ExclusionCheck[]; items: ProtocolItem[] }> = [];
  for (const p of content.protocols) {
    let applies = holds(p.appliesWhen, facts);
    const items = applies ? itemsFor(p, input) : [];
    if (applies && p.repeatCurrent && items.length === 0) applies = false;
    if (!applies) {
      considered.push({ id: p.id, applies: false, excludedBy: [] });
      continue;
    }
    const hits = [...globalHits, ...evalExclusions(p.exclusions ?? [], p.id).filter((c) => c.hit)];
    for (const item of items) {
      const reason = blocked.get(item.medicineCode);
      if (reason === undefined) continue;
      const check: ExclusionCheck = { id: `medicine-safety:${item.medicineCode}`, scope: 'medicine-safety', route: 'visit', reason, hit: true };
      checks.push(check);
      hits.push(check);
    }
    considered.push({ id: p.id, applies: true, excludedBy: hits.map((h) => h.id) });
    candidates.push({ p, hits, items });
  }

  const base = { content: ref, exclusionsChecked: checks, considered };
  const describe = (p: TreatmentProtocol) => ({ id: p.id, title: localize(p.title, language), sources: p.sources });
  const allHits = [...globalHits, ...candidates.flatMap((c) => c.hits)];
  const emergency = allHits.find((h) => h.route === 'emergency');
  if (emergency) {
    const c = candidates.find((x) => x.hits.some((h) => h.route === 'emergency')) ?? candidates[0];
    return {
      ...base,
      outcome: 'emergency',
      protocol: c ? describe(c.p) : null,
      reasons: c ? explainCondition(c.p.appliesWhen, facts) : [],
      cautions: [],
      items: [],
      selfCare: [],
      explanation: `Emergency path: ${emergency.reason}`,
    };
  }
  const winner = candidates.find((c) => c.hits.length === 0);
  if (winner) {
    const p = winner.p;
    const medicineCautions = (input.medicineCautions ?? []).filter((m) => winner.items.some((i) => i.medicineCode === m.medicineCode)).map((m) => m.reason);
    return {
      ...base,
      outcome: p.outcome,
      protocol: describe(p),
      reasons: explainCondition(p.appliesWhen, facts),
      cautions: [...cautionsFrom(content.globalCautions), ...cautionsFrom(p.cautions), ...medicineCautions],
      items: winner.items,
      selfCare: p.selfCare.map((s) => localize(s, language)),
      explanation:
        p.outcome === 'self_care'
          ? `Protocol ${p.id} fits: self-care advice, no medicine needed.`
          : `Protocol ${p.id} fits: a draft prescription is prepared for the doctor to check, change and sign.`,
    };
  }
  if (candidates.length) {
    const c = candidates.reduce((best, x) => (Math.max(...x.hits.map((h) => ROUTE_RANK[h.route])) > Math.max(...best.hits.map((h) => ROUTE_RANK[h.route])) ? x : best));
    return {
      ...base,
      outcome: 'visit',
      protocol: describe(c.p),
      reasons: explainCondition(c.p.appliesWhen, facts),
      cautions: cautionsFrom(content.globalCautions),
      items: [],
      selfCare: [],
      explanation: `Protocol ${c.p.id} fits but is excluded: ${c.hits.map((h) => h.reason).join(' ')} Recommend a visit.`,
    };
  }
  return {
    ...base,
    outcome: 'visit',
    protocol: null,
    reasons: [],
    cautions: cautionsFrom(content.globalCautions),
    items: [],
    selfCare: [],
    explanation: globalHits.length
      ? `No protocol can be used: ${globalHits.map((h) => h.reason).join(' ')} Recommend a visit.`
      : 'No approved protocol fits these symptoms. Recommend a visit.',
  };
};

// ---------------------------------------------------------------------------------------------
// Facts from words (deterministic keyword matching; the language model may only add known codes)
// ---------------------------------------------------------------------------------------------

/** Lower case, apostrophes unified, punctuation to spaces, padded with spaces. */
export const normaliseText = (text: string): string =>
  ` ${text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc`]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()} `;

export interface VocabularyEntry {
  code: string;
  label: Localized;
  terms?: { en?: string[]; fr?: string[]; rw?: string[] };
}

/** Symptom codes whose label or terms (any language) appear in the text as whole words. */
export const symptomCodesIn = (text: string, vocabulary: VocabularyEntry[]): string[] => {
  const t = normaliseText(text);
  const has = (phrase: string) => {
    const p = normaliseText(phrase).trim();
    return p.length >= 3 && t.includes(` ${p} `);
  };
  return vocabulary
    .filter((v) => [v.label.en, v.code.replace(/_/g, ' '), ...(v.terms?.en ?? []), ...(v.terms?.fr ?? []), ...(v.terms?.rw ?? [])].some((p) => typeof p === 'string' && has(p)))
    .map((v) => v.code);
};

const UNIT_DAYS: Array<[RegExp, number]> = [
  [/^(day|days|jour|jours|umunsi|iminsi)$/, 1],
  [/^(week|weeks|semaine|semaines|icyumweru|ibyumweru)$/, 7],
  [/^(month|months|mois|ukwezi|amezi)$/, 30],
];
const WORD_NUMBERS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5 };

/**
 * Days the patient says it has lasted ("for 3 days", "since yesterday", "two weeks", "depuis 2 jours"),
 * or null. The longest duration mentioned wins (the cautious direction).
 */
export const durationDaysIn = (text: string): number | null => {
  const t = normaliseText(text);
  let best: number | null = null;
  const take = (d: number) => {
    best = best === null ? d : Math.max(best, d);
  };
  if (/ (since yesterday|depuis hier|kuva ejo) /.test(t)) take(1);
  if (/ (since this morning|today|aujourd'hui|ce matin|uyu munsi) /.test(t)) take(0);
  const words = t.trim().split(' ');
  for (let i = 0; i < words.length - 1; i++) {
    const n = /^\d{1,3}$/.test(words[i]) ? Number(words[i]) : WORD_NUMBERS[words[i]];
    if (n === undefined) continue;
    const unit = UNIT_DAYS.find(([re]) => re.test(words[i + 1]));
    if (unit) take(n * unit[1]);
  }
  // Kinyarwanda puts the number after the unit: "iminsi 3".
  for (let i = 0; i < words.length - 1; i++) {
    const unit = UNIT_DAYS.find(([re]) => re.test(words[i]));
    if (unit && /^\d{1,3}$/.test(words[i + 1])) take(Number(words[i + 1]) * unit[1]);
  }
  return best;
};

/** Upper bound of the approved intake "onset" answer, in days (the cautious direction). */
export const ONSET_DAYS: Record<string, number> = { today: 0, '1_3_days': 3, '4_7_days': 7, '1_4_weeks': 28, over_month: 60 };

// ---------------------------------------------------------------------------------------------
// Screening programmes
// ---------------------------------------------------------------------------------------------

export type ProgrammeResultLevel = 'normal' | 'see_doctor' | 'urgent';
export const PROGRAMME_RESULTS: readonly ProgrammeResultLevel[] = ['normal', 'see_doctor', 'urgent'];

export interface ProgrammeOption {
  id: string;
  text: Localized;
  points?: number;
  /** An emergency warning-sign option of the intake (judged by the red-flag rules). */
  warningSign?: string;
  exclusive?: boolean;
}

export interface ProgrammeQuestion {
  id: string;
  type: 'single' | 'multi' | 'number' | 'text';
  required: boolean;
  text: Localized;
  options?: ProgrammeOption[];
  min?: number;
  max?: number;
  unit?: string;
}

export interface ProgrammeReading {
  type: string;
  required: boolean;
  label: Localized;
}

export interface ProgrammeTemplate {
  id: string;
  title: Localized;
  description: Localized;
  sources: Source[];
  audience: { sex?: string[]; ageMin?: number; ageMax?: number };
  questions: ProgrammeQuestion[];
  readings: ProgrammeReading[];
  scoreRules?: Array<{ id: string; points: number; when: Condition; label: Localized }>;
  outcomes: Array<{ id: string; result: Exclude<ProgrammeResultLevel, 'normal'>; when: Condition; reason: Localized }>;
  flagForDoctor: ProgrammeResultLevel[];
  advice: Record<ProgrammeResultLevel, Localized>;
}

export interface ProgrammeContent {
  id: string;
  version: string;
  status: 'draft' | 'approved' | 'retired';
  templates: ProgrammeTemplate[];
}

export type AnswerValue = string | string[] | number;

export interface ProgrammeInput {
  answers: Record<string, AnswerValue>;
  /** bp_systolic, bp_diastolic, weight, height (cm), blood_glucose (mmol/L), ... */
  readings: Record<string, number>;
  profile: { ageYears?: number | null; sex?: string | null };
  /** Highest vital-sign rule level of the readings, worked out by the caller with evaluateRuleSet. */
  triageLevel?: string | null;
  language?: Language;
}

export interface ProgrammeResult {
  template: string;
  result: ProgrammeResultLevel;
  score: number | null;
  scoreParts: Array<{ id: string; label: string; points: number }>;
  matched: Array<{ id: string; result: ProgrammeResultLevel; reason: string }>;
  flagged: boolean;
  /** Warning-sign options chosen (intake warning option ids), for the red-flag rules. */
  warningSigns: string[];
  advice: string;
  bmi: number | null;
}

/** True unless the profile is known and outside the audience. */
export const inAudience = (audience: ProgrammeTemplate['audience'], profile: { ageYears?: number | null; sex?: string | null }): boolean => {
  const age = profile.ageYears;
  if (typeof age === 'number') {
    if (audience.ageMin !== undefined && age < audience.ageMin) return false;
    if (audience.ageMax !== undefined && age > audience.ageMax) return false;
  }
  if (audience.sex && profile.sex && profile.sex !== 'unknown' && !audience.sex.includes(profile.sex)) return false;
  return true;
};

/** Problems with the answers and readings, as {field, message}; empty when they can be scored. */
export const checkProgrammeAnswers = (template: ProgrammeTemplate, answers: Record<string, unknown>, readings: Record<string, number>): Array<{ field: string; message: string }> => {
  const problems: Array<{ field: string; message: string }> = [];
  const known = new Set(template.questions.map((q) => q.id));
  for (const key of Object.keys(answers)) if (!known.has(key)) problems.push({ field: `answers.${key}`, message: 'Not a question of this programme' });
  for (const q of template.questions) {
    const v = answers[q.id];
    const field = `answers.${q.id}`;
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0)) {
      if (q.required) problems.push({ field, message: 'Answer this question' });
      continue;
    }
    const ids = new Set((q.options ?? []).map((o) => o.id));
    if (q.type === 'single' && (typeof v !== 'string' || !ids.has(v))) problems.push({ field, message: 'Choose one of the options' });
    if (q.type === 'multi') {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !ids.has(x)) || new Set(v).size !== v.length) problems.push({ field, message: 'Choose from the options' });
      else {
        const exclusive = (q.options ?? []).filter((o) => o.exclusive).map((o) => o.id);
        if (v.length > 1 && v.some((x) => exclusive.includes(x as string))) problems.push({ field, message: '"None of these" cannot be chosen with other options' });
      }
    }
    if (q.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) problems.push({ field, message: 'Enter a number' });
      else if ((q.min !== undefined && v < q.min) || (q.max !== undefined && v > q.max)) problems.push({ field, message: `Enter a number from ${q.min} to ${q.max}` });
    }
    if (q.type === 'text' && (typeof v !== 'string' || v.length > 500)) problems.push({ field, message: 'Enter up to 500 characters' });
  }
  for (const r of template.readings) {
    const present = r.type === 'blood_pressure' ? readings.bp_systolic !== undefined && readings.bp_diastolic !== undefined : readings[r.type] !== undefined;
    if (r.required && !present) problems.push({ field: `readings.${r.type}`, message: 'Add this reading' });
  }
  return problems;
};

const RESULT_RANK: Record<ProgrammeResultLevel, number> = { normal: 0, see_doctor: 1, urgent: 2 };

/** Scores one set of answers and readings. Pure; call checkProgrammeAnswers first. */
export const scoreProgramme = (template: ProgrammeTemplate, input: ProgrammeInput): ProgrammeResult => {
  const language = input.language ?? 'en';
  const facts: Facts = {
    ageYears: input.profile.ageYears ?? null,
    sex: input.profile.sex ?? 'unknown',
    triageLevel: input.triageLevel ?? 'information',
  };
  for (const [k, v] of Object.entries(input.answers)) facts[`answer.${k}`] = v;
  for (const [k, v] of Object.entries(input.readings)) facts[`reading.${k}`] = v;
  const w = input.readings.weight;
  const h = input.readings.height;
  const bmi = typeof w === 'number' && typeof h === 'number' && h > 0 ? Math.round((w / (h / 100) ** 2) * 10) / 10 : null;
  facts.bmi = bmi;

  const parts: ProgrammeResult['scoreParts'] = [];
  const warningSigns: string[] = [];
  for (const q of template.questions) {
    const v = input.answers[q.id];
    const chosen = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
    for (const o of q.options ?? []) {
      if (!chosen.includes(o.id)) continue;
      if (typeof o.points === 'number' && o.points !== 0) parts.push({ id: `${q.id}:${o.id}`, label: localize(o.text, language), points: o.points });
      if (o.warningSign && !warningSigns.includes(o.warningSign)) warningSigns.push(o.warningSign);
    }
  }
  const scored = template.questions.some((q) => (q.options ?? []).some((o) => typeof o.points === 'number')) || (template.scoreRules ?? []).length > 0;
  for (const r of template.scoreRules ?? []) if (holds(r.when, facts)) parts.push({ id: r.id, label: localize(r.label, language), points: r.points });
  const score = scored ? parts.reduce((s, p) => s + p.points, 0) : null;
  facts.score = score;
  facts.warningSignCount = warningSigns.length;

  const matched = template.outcomes.filter((o) => holds(o.when, facts)).map((o) => ({ id: o.id, result: o.result as ProgrammeResultLevel, reason: localize(o.reason, language) }));
  const result = matched.reduce<ProgrammeResultLevel>((acc, m) => (RESULT_RANK[m.result] > RESULT_RANK[acc] ? m.result : acc), 'normal');
  return {
    template: template.id,
    result,
    score,
    scoreParts: parts,
    matched,
    flagged: template.flagForDoctor.includes(result),
    warningSigns,
    advice: localize(template.advice[result], language),
    bmi,
  };
};
