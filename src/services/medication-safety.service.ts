import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { medicationSafetyChecks, patientAllergies, patientMedications, patients, prescriptions, type StoredSafetyFinding } from '../db/schemas';
import { BaseError } from '../utils/errors';
import { releaseCheck } from './clinical-release.service';

// EM16: medication safety checks. A versioned rule set in
// isanomed-clinical/rules/medication-safety/<id>/<version>.json says which medicines belong to which
// class, which words in a recorded allergy or in the patient's own medicines list name that class,
// and which checks run. The evaluation below must give the same findings as the reference
// implementation in isanomed-clinical/scripts/validate.py; the shared test cases in
// isanomed-clinical/test-cases/<rule set id>/ run against it in medication-safety.test.ts.
//
// The checks run when a doctor signs a prescription and when a pharmacist dispenses. A serious
// finding needs a recorded reason to go ahead. When no rule set can be used (missing, malformed, or
// a draft where drafts are refused, the production default), the result is 'unavailable', and every
// screen says the checks are not available: it never reads as "no conflicts".

const localized = z.object({ en: z.string().min(1), rw: z.string().nullable().optional() });
const ruleSetSchema = z.object({
  id: z.string(),
  version: z.string(),
  kind: z.literal('medication-safety'),
  status: z.enum(['draft', 'approved', 'retired']),
  medicineList: z.string().regex(/^[a-z0-9-]+@\d+\.\d+\.\d+$/),
  classes: z.array(z.object({ id: z.string().min(1), label: localized, medicines: z.array(z.string()), terms: z.array(z.string().min(1)).min(1) })),
  checks: z
    .array(
      z.object({
        id: z.string().min(1),
        type: z.enum(['allergy_class', 'allergy_medicine', 'duplicate_medicine', 'duplicate_class']),
        severity: z.enum(['serious', 'caution']),
        message: localized,
      }),
    )
    .min(1),
  interactions: z
    .array(
      z.object({
        id: z.string().min(1),
        between: z.tuple([z.string().regex(/^(class|medicine):.+$/), z.string().regex(/^(class|medicine):.+$/)]),
        severity: z.enum(['serious', 'caution']),
        message: localized,
      }),
    )
    .default([]),
});
const medicineListSchema = z.object({
  id: z.string(),
  version: z.string(),
  medicines: z.array(z.object({ code: z.string(), name: z.string(), form: z.string(), strength: z.string(), route: z.string() })),
});

export type MedicationRuleSet = z.infer<typeof ruleSetSchema>;
export type CatalogMedicine = z.infer<typeof medicineListSchema>['medicines'][number];
export type Severity = 'serious' | 'caution';

/** A rule set with the medicines list it refers to, ready to evaluate. */
export interface LoadedRules {
  ref: string;
  ruleSet: MedicationRuleSet;
  medicines: Map<string, CatalogMedicine>;
}

export interface CurrentMedicine {
  /** Medicines list code, for prescribed medicines. */
  code?: string | null;
  /** Name as shown (the patient's own words for their own list). */
  name: string;
}

export interface Finding extends StoredSafetyFinding {
  /** The class matched, when a class rule matched (not sent to apps). */
  classId?: string | null;
}

export interface SafetyCheckResult {
  status: 'checked' | 'unavailable';
  ruleSet: string | null;
  ruleSetStatus: 'draft' | 'approved' | null;
  unavailableReason: string | null;
  checkedMedicines: string[];
  findings: StoredSafetyFinding[];
  highestSeverity: Severity | null;
  overrideRequired: boolean;
  checkedAt: string;
}

// ---------------------------------------------------------------------------------------------
// Matching free text (same as validate.py)
// ---------------------------------------------------------------------------------------------

const norm = (text: string) => ` ${String(text).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** Whole-word, case-insensitive; a term also matches its plural with a trailing "s". */
export const mentions = (text: string, term: string) => {
  const t = norm(term).trim();
  if (!t) return false;
  const n = norm(text);
  return n.includes(` ${t} `) || n.includes(` ${t}s `);
};

const nameParts = (m: CatalogMedicine) => m.name.split('+').map((p) => p.trim()).filter(Boolean);

const fill = (text: string, data: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => data[key] ?? '');

// ---------------------------------------------------------------------------------------------
// Evaluation (pure)
// ---------------------------------------------------------------------------------------------

/**
 * Findings for the medicines being prescribed or dispensed, against recorded allergies and the
 * patient's current medicines. Deterministic; the AI service is never involved.
 */
export const evaluateMedications = (rules: LoadedRules, medicines: string[], allergies: string[], current: CurrentMedicine[]): Finding[] => {
  const { ruleSet, medicines: catalog } = rules;
  const classes = ruleSet.classes;
  const byType = new Map<string, MedicationRuleSet['checks'][number]>();
  for (const c of ruleSet.checks) if (!byType.has(c.type)) byType.set(c.type, c);
  const classesOfCode = (code: string | null | undefined) => (code ? classes.filter((c) => c.medicines.includes(code)) : []);
  const classesOfText = (text: string) => classes.filter((c) => c.terms.some((t) => mentions(text, t)));
  const findings: Finding[] = [];
  const seen = new Set<string>();

  const add = (
    // Loose type: with strictNullChecks off, zod infers every key as optional.
    check: { id?: string; severity?: Severity; message?: { en?: string } } | undefined,
    med: CatalogMedicine,
    extra: { allergen?: string; other?: string; classId?: string },
  ) => {
    if (!check) return;
    const key = `${check.id}|${med.code}|${extra.allergen ?? ''}|${extra.other ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const cls = extra.classId ? classes.find((c) => c.id === extra.classId) : undefined;
    findings.push({
      check: check.id,
      severity: check.severity,
      medicineCode: med.code,
      medicineName: med.name,
      message: fill(check.message.en, { medicine: med.name, allergen: extra.allergen ?? '', other: extra.other ?? '', class: cls?.label.en ?? '' }),
      allergen: extra.allergen ?? null,
      other: extra.other ?? null,
      classId: extra.classId ?? null,
    });
  };

  const refMatches = (ref: string, code: string | null | undefined, text: string | null) => {
    const [kind, value] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
    if (kind === 'medicine') return code === value;
    const cls = classes.find((c) => c.id === value);
    if (!cls) return false;
    return (code != null && cls.medicines.includes(code)) || (text != null && cls.terms.some((t) => mentions(text, t)));
  };

  for (const code of medicines) {
    const m = catalog.get(code);
    if (!m) continue;
    const own = classesOfCode(code);
    for (const allergen of allergies) {
      const hit = own.find((c) => c.terms.some((t) => mentions(allergen, t)));
      if (hit) add(byType.get('allergy_class'), m, { allergen, classId: hit.id });
      else if (nameParts(m).some((part) => mentions(allergen, part))) add(byType.get('allergy_medicine'), m, { allergen });
    }
    for (const cur of current) {
      const curCode = cur.code ?? null;
      const name = cur.name ?? '';
      const other = curCode ? catalog.get(curCode) : undefined;
      const same =
        curCode === code ||
        (!curCode && nameParts(m).some((part) => mentions(name, part))) ||
        (Boolean(curCode) && curCode !== code && Boolean(other) && norm(other!.name) === norm(m.name));
      if (same) {
        add(byType.get('duplicate_medicine'), m, { other: name });
        continue;
      }
      const curIds = new Set([...classesOfCode(curCode), ...classesOfText(name)].map((c) => c.id));
      const shared = own.find((c) => curIds.has(c.id));
      if (shared) add(byType.get('duplicate_class'), m, { other: name, classId: shared.id });
    }
    const others: CurrentMedicine[] = [
      ...medicines.filter((o) => o !== code && catalog.has(o)).map((o) => ({ code: o, name: catalog.get(o)!.name })),
      ...current,
    ];
    for (const rule of ruleSet.interactions) {
      const [a, b] = rule.between;
      const other = others.find(
        (o) => (refMatches(a, code, null) && refMatches(b, o.code, o.name)) || (refMatches(b, code, null) && refMatches(a, o.code, o.name)),
      );
      if (other) add(rule, m, { other: other.name });
    }
  }
  return findings;
};

export const summarize = (findings: StoredSafetyFinding[]) => {
  const highestSeverity: Severity | null = findings.some((f) => f.severity === 'serious') ? 'serious' : findings.length ? 'caution' : null;
  return { highestSeverity, overrideRequired: highestSeverity === 'serious' };
};

// ---------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------

const cache = new Map<string, LoadedRules>();
const contentRoot = () => path.resolve(process.cwd(), config.clinicalContent.dir);

/** Reads and checks a rule set and its medicines list. Throws with a reason; callers turn that into 'unavailable'. */
export const readRules = (ref: string): LoadedRules => {
  const cached = cache.get(ref);
  if (cached) return cached;
  const match = /^medication-safety\/([a-z0-9-]+)@(\d+\.\d+\.\d+)$/.exec(ref);
  if (!match) throw new Error(`malformed reference ${ref}`);
  const [, id, version] = match;
  const ruleSet = ruleSetSchema.parse(JSON.parse(fs.readFileSync(path.join(contentRoot(), 'rules', 'medication-safety', id, `${version}.json`), 'utf8')));
  if (ruleSet.id !== id || ruleSet.version !== version) throw new Error('id or version does not match the file name');
  const [listId, listVersion] = ruleSet.medicineList.split('@');
  const list = medicineListSchema.parse(JSON.parse(fs.readFileSync(path.join(contentRoot(), 'clinical-content', listId, `${listVersion}.json`), 'utf8')));
  const loaded: LoadedRules = { ref, ruleSet, medicines: new Map(list.medicines.map((m) => [m.code, m])) };
  cache.set(ref, loaded);
  return loaded;
};

export const clearMedicationRuleCache = () => cache.clear();

const NOT_LOADED = 'Medication safety checks are not available: the rules could not be loaded. Check allergies and current medicines yourself.';
const NOT_APPROVED = 'Medication safety checks are not available yet: the rules are waiting for clinical approval. Check allergies and current medicines yourself.';

/** The configured rules when they may be used here, or why not. Never throws. */
export const usableRules = (opts: { ref?: string; allowDraft?: boolean } = {}): { rules: LoadedRules } | { rules: null; reason: string } => {
  const ref = opts.ref ?? config.clinicalContent.medicationSafetyRules;
  let rules: LoadedRules;
  try {
    rules = readRules(ref);
  } catch (error) {
    logger.error(`Medication safety rules ${ref} could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    return { rules: null, reason: NOT_LOADED };
  }
  if (!releaseCheck(rules.ruleSet, opts.allowDraft ?? config.clinicalContent.allowDraft).usable) {
    return { rules: null, reason: rules.ruleSet.status === 'draft' ? NOT_APPROVED : NOT_LOADED };
  }
  return { rules };
};

/** Runs the checks on given inputs (no database). */
export const checkWith = (medicines: string[], allergies: string[], current: CurrentMedicine[], opts: { ref?: string; allowDraft?: boolean } = {}): SafetyCheckResult => {
  const usable = usableRules(opts);
  const checkedAt = new Date().toISOString();
  const checkedMedicines = [...new Set(medicines)];
  if (!usable.rules) {
    return { status: 'unavailable', ruleSet: null, ruleSetStatus: null, unavailableReason: (usable as { reason: string }).reason, checkedMedicines, findings: [], highestSeverity: null, overrideRequired: false, checkedAt };
  }
  const findings = evaluateMedications(usable.rules, checkedMedicines, allergies, current).map(({ classId: _c, ...f }) => f);
  return {
    status: 'checked',
    ruleSet: usable.rules.ref,
    ruleSetStatus: usable.rules.ruleSet.status === 'approved' ? 'approved' : 'draft',
    unavailableReason: null,
    checkedMedicines,
    findings,
    ...summarize(findings),
    checkedAt,
  };
};

// ---------------------------------------------------------------------------------------------
// With the patient's record
// ---------------------------------------------------------------------------------------------

const DAY = 86_400_000;

/** Last moment a signed prescription item is meant to be taken: signing day + duration. */
export const itemEndsAt = (signedAt: Date, durationDays: number) => new Date(signedAt.getTime() + durationDays * DAY);

/** Recorded allergies and current medicines (own list and signed prescriptions still running). */
export const patientMedicationFacts = async (patientUserId: string, opts: { excludePrescriptionId?: string } = {}) => {
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1);
  const [allergyRows, ownRows, rxRows] = await Promise.all([
    patient ? db.select({ name: patientAllergies.allergenName }).from(patientAllergies).where(eq(patientAllergies.patientId, patient.patientId)) : Promise.resolve([]),
    patient
      ? db
          .select({ name: patientMedications.medicationName, generic: patientMedications.genericName })
          .from(patientMedications)
          .where(and(eq(patientMedications.patientId, patient.patientId), eq(patientMedications.isActive, true)))
      : Promise.resolve([]),
    db
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.patientUserId, patientUserId), eq(prescriptions.status, 'signed'), isNotNull(prescriptions.signedAt), opts.excludePrescriptionId ? ne(prescriptions.prescriptionId, opts.excludePrescriptionId) : undefined)),
  ]);
  const now = Date.now();
  const current: CurrentMedicine[] = [
    ...ownRows.map((r) => ({ code: null, name: [r.name, r.generic].filter(Boolean).join(' / ') })),
    ...rxRows.flatMap((p) => p.items.filter((i) => itemEndsAt(p.signedAt!, i.durationDays).getTime() > now).map((i) => ({ code: i.medicineCode, name: i.name }))),
  ];
  return { allergies: allergyRows.map((a) => a.name), current };
};

export const checkForPatient = async (patientUserId: string, medicineCodes: string[], opts: { excludePrescriptionId?: string } = {}) => {
  const facts = await patientMedicationFacts(patientUserId, opts);
  return checkWith(medicineCodes, facts.allergies, facts.current);
};

export class MedicationSafetyOverrideRequired extends BaseError {
  constructor(check: SafetyCheckResult) {
    super('The medication safety checks found a serious conflict. Give a reason to go ahead, or change the medicines.', 409, 'MEDICATION_SAFETY_OVERRIDE_REQUIRED', true, check);
  }
}

/** Refuses a serious finding without a reason. */
export const requireOverrideIfSerious = (check: SafetyCheckResult, overrideReason: string | null | undefined) => {
  if (check.overrideRequired && !overrideReason?.trim()) throw new MedicationSafetyOverrideRequired(check);
};

type Inserter = Pick<typeof db, 'insert'>;

/** Keeps the result with the prescription or order, with the reason when someone went ahead anyway. */
export const recordCheck = async (
  exec: Inserter,
  input: { patientUserId: string; context: 'prescribe' | 'dispense'; prescriptionId: string; orderId?: string | null; actorUserId: string; check: SafetyCheckResult; overrideReason?: string | null },
) => {
  await exec.insert(medicationSafetyChecks).values({
    patientUserId: input.patientUserId,
    context: input.context,
    prescriptionId: input.prescriptionId,
    orderId: input.orderId ?? null,
    actorUserId: input.actorUserId,
    ruleSet: input.check.ruleSet,
    status: input.check.status,
    findings: input.check.findings,
    highestSeverity: input.check.highestSeverity,
    // Only kept when it was needed or given alongside findings.
    overrideReason: input.check.findings.length && input.overrideReason?.trim() ? input.overrideReason.trim() : null,
  });
};
