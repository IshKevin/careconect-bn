import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { callPartner, digest, getPartner, PartnerCallError, partnerUsable, rows } from './partner-client.service';
import type { CoPaymentRule } from './cost-split.service';

// CC08, CC09: insurance coverage.
//
// A patient records their coverage; it shows as "not verified" until someone confirms it. A
// confirmation is a check with a source and a time:
//   - manual: a platform admin, or the facility admin or receptionist of a facility where the
//     patient has an appointment, asked the insurer (phone, insurer portal, card seen, letter);
//   - integration: an approved partner (isanomed-contracts eligibility v1) answered.
// Only an "eligible" answer verifies the coverage. "unknown" and errors are recorded and change
// nothing; "not_eligible" marks it so. A verified coverage whose confirmed period has ended is
// shown as expired.

export interface Actor {
  userId: string;
  userType: string;
}

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : null);
const today = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10); // Kigali

// ------------------------------------------------------------------ insurers (admin)
const presentInsurer = (r: Record<string, unknown>) => ({
  insurerId: String(r.insurer_id),
  name: r.name as string,
  kind: r.kind as string,
  active: Boolean(r.active),
  eligibilityPartnerId: (r.eligibility_partner_id as string) ?? null,
  eligibilityPartnerName: (r.partner_name as string) ?? null,
  eligibilityIntegrationActive: r.partner_status === 'active',
  // 0030: 'cbhi' for Mutuelle de Santé. The co-payment rule is always a DRAFT (see cost-split.service.ts).
  scheme: (r.scheme as string) ?? null,
  copayRule: (r.copay_rule as CoPaymentRule | null) ?? null,
});

export const listInsurers = async (includeInactive = false) =>
  (
    await rows(sql`SELECT i.*, p.name AS partner_name, p.status AS partner_status FROM insurers i
      LEFT JOIN integration_partners p ON p.partner_id = i.eligibility_partner_id
      WHERE ${includeInactive ? sql`true` : sql`i.active`} ORDER BY i.name`)
  ).map(presentInsurer);

export const saveInsurer = async (input: {
  insurerId?: string;
  name: string;
  kind: string;
  active?: boolean;
  eligibilityPartnerId?: string | null;
  // Left out: kept. null: removed. Stored as a DRAFT whatever is sent.
  copayRule?: { kind: CoPaymentRule['kind']; value: number; note?: string | null } | null;
}) => {
  if (input.eligibilityPartnerId) await getPartner(input.eligibilityPartnerId, 'insurance_eligibility');
  if (input.copayRule && input.copayRule.kind === 'patient_percent' && input.copayRule.value > 100) throw new ValidationError('A percentage is at most 100');
  const rule = input.copayRule === undefined ? undefined : input.copayRule === null ? null : JSON.stringify({ kind: input.copayRule.kind, value: input.copayRule.value, status: 'draft', note: input.copayRule.note?.trim() || null });
  try {
    const [r] = input.insurerId
      ? await rows(sql`UPDATE insurers SET name = ${input.name.trim()}, kind = ${input.kind}, active = ${input.active ?? true},
          eligibility_partner_id = ${input.eligibilityPartnerId ?? null}, ${rule === undefined ? sql`` : sql`copay_rule = ${rule}::jsonb,`} updated_at = now() WHERE insurer_id = ${input.insurerId} RETURNING *`)
      : await rows(sql`INSERT INTO insurers (name, kind, active, eligibility_partner_id, copay_rule) VALUES (${input.name.trim()}, ${input.kind}, ${input.active ?? true}, ${input.eligibilityPartnerId ?? null}, ${rule ?? null}::jsonb) RETURNING *`);
    if (!r) throw new NotFoundError('Insurer');
    return (await listInsurers(true)).find((i) => i.insurerId === r.insurer_id)!;
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('An insurer with this name already exists');
    throw error;
  }
};

// ------------------------------------------------------------------ coverages
export type CoverageStatus = 'unverified' | 'verified' | 'not_eligible' | 'expired' | 'removed';

const presentCoverage = (r: Record<string, unknown>) => {
  const coveredTo = day(r.v_covered_to);
  let status = r.status as CoverageStatus;
  if (status === 'verified' && coveredTo && coveredTo < today()) status = 'expired';
  return {
    coverageId: String(r.coverage_id),
    patientUserId: String(r.patient_user_id),
    patientName: (r.patient_name as string) ?? null,
    insurerId: (r.insurer_id as string) ?? null,
    insurerName: (r.insurer_name as string) ?? (r.insurer_name_text as string) ?? null,
    insurerListed: Boolean(r.insurer_id),
    memberNumber: r.member_number as string,
    policyNumber: (r.policy_number as string) ?? null,
    groupNumber: (r.group_number as string) ?? null,
    holder: r.holder as string,
    // 0030: 'cbhi' when the insurer is Mutuelle de Santé, with its household head and coverage year.
    scheme: (r.insurer_scheme as string) ?? null,
    householdHeadName: (r.household_head_name as string) ?? null,
    coverageYear: (r.coverage_year as string) ?? null,
    validFrom: day(r.valid_from),
    validTo: day(r.valid_to),
    status,
    // Never "verified" without the check that confirmed it.
    verification:
      r.verification_id && r.v_result
        ? {
            verificationId: String(r.verification_id),
            source: r.v_source as string,
            method: r.v_method as string,
            partnerName: (r.v_partner_name as string) ?? null,
            checkedAt: iso(r.v_checked_at),
            coveredFrom: day(r.v_covered_from),
            coveredTo,
            reference: (r.v_reference as string) ?? null,
          }
        : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
};
export type Coverage = ReturnType<typeof presentCoverage>;

const coverageSelect = sql`
  SELECT c.*, i.name AS insurer_name, i.scheme AS insurer_scheme, v.result AS v_result, v.source AS v_source, v.method AS v_method, v.checked_at AS v_checked_at,
    v.covered_from AS v_covered_from, v.covered_to AS v_covered_to, v.reference AS v_reference, vp.name AS v_partner_name,
    nullif(trim(concat_ws(' ', up.first_name, up.last_name)), '') AS patient_name
  FROM insurance_coverages c
  LEFT JOIN user_profiles up ON up.user_id = c.patient_user_id
  LEFT JOIN insurers i ON i.insurer_id = c.insurer_id
  LEFT JOIN coverage_verifications v ON v.verification_id = c.verification_id
  LEFT JOIN integration_partners vp ON vp.partner_id = v.partner_id`;

const loadCoverage = async (coverageId: string) => {
  const [r] = await rows(sql`${coverageSelect} WHERE c.coverage_id = ${coverageId}`);
  if (!r) throw new NotFoundError('Coverage');
  return presentCoverage(r);
};

/** Platform admins, and facility admins or receptionists where the patient has an appointment. */
export const canHandleInsurance = async (actor: Actor, patientUserId: string) => {
  if (isAdmin(actor)) return true;
  const [r] = await rows(sql`
    SELECT 1 FROM facility_memberships m
    JOIN facilities f ON f.facility_id = m.facility_id AND f.verification_status = 'verified'
    JOIN appointments a ON a.facility_id = m.facility_id AND a.patient_id = ${patientUserId}
    WHERE m.user_id = ${actor.userId} AND m.status = 'active' AND m.role IN ('facility_admin', 'receptionist') LIMIT 1`);
  return Boolean(r);
};

const assertCanSee = async (actor: Actor, coverage: Coverage) => {
  if (actor.userType === 'patient' && actor.userId === coverage.patientUserId) return;
  if (await canHandleInsurance(actor, coverage.patientUserId)) return;
  throw new NotFoundError('Coverage');
};

export const patientCoverages = async (actor: Actor, patientUserId: string, includeRemoved = false) => {
  if (!(actor.userType === 'patient' && actor.userId === patientUserId) && !(await canHandleInsurance(actor, patientUserId))) {
    throw new AuthorizationError('You cannot see this patient’s insurance');
  }
  return (
    await rows(sql`${coverageSelect} WHERE c.patient_user_id = ${patientUserId} ${includeRemoved ? sql`` : sql`AND c.status <> 'removed'`} ORDER BY c.created_at DESC`)
  ).map(presentCoverage);
};

export interface CoverageInput {
  insurerId: string;
  memberNumber: string;
  policyNumber?: string;
  groupNumber?: string;
  holder?: 'self' | 'family_member' | 'employer';
  validFrom?: string;
  validTo?: string;
  /** Mutuelle de Santé (scheme cbhi): the head of the household the membership is under. */
  householdHeadName?: string | null;
  /** Mutuelle de Santé: the contribution year, "2026" or "2026/2027". */
  coverageYear?: string | null;
}

const COVERAGE_YEAR = /^\d{4}(\/\d{4})?$/;

/** Mutuelle needs the household head and the coverage year; other insurers ignore them. */
const schemeFields = (scheme: string | null, householdHeadName: string | null | undefined, coverageYear: string | null | undefined) => {
  if (scheme !== 'cbhi') return { householdHeadName: null, coverageYear: null };
  const head = householdHeadName?.trim() ?? '';
  const year = coverageYear?.trim() ?? '';
  if (head.length < 2 || head.length > 200) throw new ValidationError('Enter the name of the household head on the Mutuelle card');
  if (!COVERAGE_YEAR.test(year)) throw new ValidationError('Enter the Mutuelle coverage year, for example 2026 or 2026/2027');
  if (year.length === 9 && Number(year.slice(5)) !== Number(year.slice(0, 4)) + 1) throw new ValidationError('A coverage year like 2026/2027 runs over two years in a row');
  return { householdHeadName: head, coverageYear: year };
};

export const addCoverage = async (patientUserId: string, input: CoverageInput) => {
  const [insurer] = await rows(sql`SELECT insurer_id, scheme FROM insurers WHERE insurer_id = ${input.insurerId} AND active`);
  if (!insurer) throw new ValidationError('Choose an insurer from the list');
  if (input.validFrom && input.validTo && input.validTo < input.validFrom) throw new ValidationError('The end date is before the start date');
  const extra = schemeFields((insurer.scheme as string) ?? null, input.householdHeadName, input.coverageYear);
  try {
    const [r] = await rows(sql`
      INSERT INTO insurance_coverages (patient_user_id, insurer_id, member_number, policy_number, group_number, holder, valid_from, valid_to, household_head_name, coverage_year)
      VALUES (${patientUserId}, ${input.insurerId}, ${input.memberNumber.trim()}, ${input.policyNumber?.trim() || null}, ${input.groupNumber?.trim() || null},
        ${input.holder ?? 'self'}, ${input.validFrom ?? null}, ${input.validTo ?? null}, ${extra.householdHeadName}, ${extra.coverageYear})
      RETURNING coverage_id`);
    return loadCoverage(String(r.coverage_id));
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('This coverage is already recorded');
    throw error;
  }
};

/** The patient corrects their coverage. A change to who or what is covered needs a new check. */
export const updateCoverage = async (patientUserId: string, coverageId: string, input: Partial<Omit<CoverageInput, 'validFrom' | 'validTo'>> & { validFrom?: string | null; validTo?: string | null }) => {
  const current = await loadCoverage(coverageId);
  if (current.patientUserId !== patientUserId || current.status === 'removed') throw new NotFoundError('Coverage');
  const next = {
    insurerId: input.insurerId ?? current.insurerId,
    memberNumber: input.memberNumber?.trim() ?? current.memberNumber,
    policyNumber: input.policyNumber !== undefined ? input.policyNumber.trim() || null : current.policyNumber,
    groupNumber: input.groupNumber !== undefined ? input.groupNumber.trim() || null : current.groupNumber,
    holder: input.holder ?? current.holder,
    // null clears a date; leaving it out keeps it.
    validFrom: input.validFrom !== undefined ? input.validFrom : current.validFrom,
    validTo: input.validTo !== undefined ? input.validTo : current.validTo,
  };
  if (next.validFrom && next.validTo && next.validTo < next.validFrom) throw new ValidationError('The end date is before the start date');
  let scheme = current.scheme;
  if (input.insurerId) {
    const [insurer] = await rows(sql`SELECT scheme FROM insurers WHERE insurer_id = ${input.insurerId} AND active`);
    if (!insurer) throw new ValidationError('Choose an insurer from the list');
    scheme = (insurer.scheme as string) ?? null;
  }
  const extra = schemeFields(
    scheme,
    input.householdHeadName !== undefined ? input.householdHeadName : current.householdHeadName,
    input.coverageYear !== undefined ? input.coverageYear : current.coverageYear,
  );
  // For Mutuelle, a new household head or year is a different membership: it needs a new check too.
  const identityChanged = next.insurerId !== current.insurerId || next.memberNumber !== current.memberNumber || next.policyNumber !== current.policyNumber
    || extra.householdHeadName !== current.householdHeadName || extra.coverageYear !== current.coverageYear;
  await rows(sql`
    UPDATE insurance_coverages SET insurer_id = ${next.insurerId}, member_number = ${next.memberNumber}, policy_number = ${next.policyNumber},
      group_number = ${next.groupNumber}, holder = ${next.holder}, valid_from = ${next.validFrom}, valid_to = ${next.validTo},
      household_head_name = ${extra.householdHeadName}, coverage_year = ${extra.coverageYear},
      ${identityChanged ? sql`status = 'unverified', verification_id = NULL, verified_at = NULL,` : sql``} updated_at = now()
    WHERE coverage_id = ${coverageId}`);
  return loadCoverage(coverageId);
};

export const removeCoverage = async (patientUserId: string, coverageId: string) => {
  const current = await loadCoverage(coverageId);
  if (current.patientUserId !== patientUserId || current.status === 'removed') throw new NotFoundError('Coverage');
  const [open] = await rows(sql`SELECT 1 FROM insurance_claims WHERE coverage_id = ${coverageId} AND status NOT IN ('rejected', 'cancelled', 'paid') LIMIT 1`);
  if (open) throw new ConflictError('A claim on this coverage is still open');
  await rows(sql`UPDATE insurance_coverages SET status = 'removed', updated_at = now() WHERE coverage_id = ${coverageId}`);
  return { coverageId, removed: true };
};

// ------------------------------------------------------------------ verification
export const coverageChecks = async (actor: Actor, coverageId: string) => {
  const coverage = await loadCoverage(coverageId);
  await assertCanSee(actor, coverage);
  return (
    await rows(sql`SELECT v.*, p.name AS partner_name FROM coverage_verifications v LEFT JOIN integration_partners p ON p.partner_id = v.partner_id
      WHERE v.coverage_id = ${coverageId} ORDER BY v.checked_at DESC`)
  ).map((v) => ({
    verificationId: String(v.verification_id),
    source: v.source,
    method: v.method,
    partnerName: v.partner_name ?? null,
    result: v.result,
    coveredFrom: day(v.covered_from),
    coveredTo: day(v.covered_to),
    reference: v.reference ?? null,
    note: v.note ?? null,
    checkedBy: v.checked_by ?? null,
    checkedAt: iso(v.checked_at),
  }));
};

const applyCheck = async (
  coverageId: string,
  check: {
    source: 'manual' | 'integration';
    method: string;
    partnerId?: string | null;
    result: 'eligible' | 'not_eligible' | 'unknown' | 'error';
    coveredFrom?: string | null;
    coveredTo?: string | null;
    reference?: string | null;
    note?: string | null;
    responseDigest?: string | null;
    checkedBy?: string | null;
  },
) => {
  const [v] = await rows(sql`
    INSERT INTO coverage_verifications (coverage_id, source, method, partner_id, result, covered_from, covered_to, reference, note, response_digest, checked_by)
    VALUES (${coverageId}, ${check.source}, ${check.method}, ${check.partnerId ?? null}, ${check.result}, ${check.coveredFrom ?? null}, ${check.coveredTo ?? null},
      ${check.reference ?? null}, ${check.note ?? null}, ${check.responseDigest ?? null}, ${check.checkedBy ?? null})
    RETURNING verification_id, checked_at`);
  if (check.result === 'eligible') {
    await rows(sql`UPDATE insurance_coverages SET status = 'verified', verification_id = ${v.verification_id}, verified_at = ${v.checked_at}, updated_at = now() WHERE coverage_id = ${coverageId}`);
  } else if (check.result === 'not_eligible') {
    await rows(sql`UPDATE insurance_coverages SET status = 'not_eligible', verification_id = NULL, verified_at = NULL, updated_at = now() WHERE coverage_id = ${coverageId}`);
  }
  // "unknown" and "error" are kept as a record and change nothing.
  return { verificationId: String(v.verification_id), result: check.result, coverage: await loadCoverage(coverageId) };
};

export const recordManualCheck = async (
  actor: Actor,
  coverageId: string,
  input: { method: 'phone' | 'insurer_portal' | 'card_seen' | 'letter'; result: 'eligible' | 'not_eligible' | 'unknown'; coveredFrom?: string; coveredTo?: string; reference?: string; note?: string },
) => {
  const coverage = await loadCoverage(coverageId);
  if (coverage.status === 'removed') throw new NotFoundError('Coverage');
  if (!(await canHandleInsurance(actor, coverage.patientUserId))) throw new AuthorizationError('You cannot verify this patient’s insurance');
  if (actor.userId === coverage.patientUserId) throw new AuthorizationError('Nobody verifies their own coverage');
  if (input.result === 'eligible' && !input.reference?.trim()) throw new ValidationError('Give the insurer’s reference for this confirmation');
  if (input.coveredFrom && input.coveredTo && input.coveredTo < input.coveredFrom) throw new ValidationError('The end date is before the start date');
  return applyCheck(coverageId, { source: 'manual', method: input.method, result: input.result, coveredFrom: input.coveredFrom, coveredTo: input.coveredTo, reference: input.reference?.trim(), note: input.note?.trim(), checkedBy: actor.userId });
};

const RESULTS = ['eligible', 'not_eligible', 'unknown'] as const;
const isDate = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v));

/** CC09: ask the insurer's approved eligibility service. Errors are recorded as errors. */
export const checkWithInsurer = async (actor: Actor, coverageId: string, serviceDate?: string) => {
  const coverage = await loadCoverage(coverageId);
  if (coverage.status === 'removed') throw new NotFoundError('Coverage');
  const mayCheck = (actor.userType === 'patient' && actor.userId === coverage.patientUserId) || (await canHandleInsurance(actor, coverage.patientUserId));
  if (!mayCheck) throw new NotFoundError('Coverage');
  if (!coverage.insurerId) throw new ConflictError('Choose an insurer from the list before checking');
  const [ins] = await rows(sql`SELECT eligibility_partner_id FROM insurers WHERE insurer_id = ${coverage.insurerId}`);
  const partnerId = ins?.eligibility_partner_id as string | null;
  const partner = partnerId ? await getPartner(partnerId, 'insurance_eligibility') : null;
  if (!partner || !partnerUsable(partner)) {
    throw new ConflictError('There is no approved connection to this insurer yet. Staff can confirm coverage with the insurer and record it.');
  }
  const requestId = randomUUID();
  try {
    const answer = await callPartner(partner, 'eligibility', {
      requestId,
      memberNumber: coverage.memberNumber,
      policyNumber: coverage.policyNumber,
      serviceDate: serviceDate ?? today(),
    });
    const ok =
      RESULTS.includes(answer.result as (typeof RESULTS)[number]) &&
      typeof answer.reference === 'string' && answer.reference.length > 0 && answer.reference.length <= 200 &&
      isDate(answer.coveredFrom) && isDate(answer.coveredTo);
    if (!ok) throw new PartnerCallError(`${partner.name} answered outside the agreed format`, 'bad_response');
    return applyCheck(coverageId, {
      source: 'integration',
      method: 'integration',
      partnerId: partner.partnerId,
      result: answer.result as (typeof RESULTS)[number],
      coveredFrom: (answer.coveredFrom as string) ?? null,
      coveredTo: (answer.coveredTo as string) ?? null,
      reference: answer.reference as string,
      responseDigest: digest(answer),
      checkedBy: actor.userId,
    });
  } catch (error) {
    if (!(error instanceof PartnerCallError)) throw error;
    return applyCheck(coverageId, { source: 'integration', method: 'integration', partnerId: partner.partnerId, result: 'error', note: error.message, reference: requestId, checkedBy: actor.userId });
  }
};

/** Facility or admin view: coverages waiting for a check, for patients the actor may handle. */
export const verificationQueue = async (actor: Actor) => {
  const all = await rows(sql`${coverageSelect} WHERE c.status = 'unverified' ORDER BY c.created_at LIMIT 500`);
  const out: Coverage[] = [];
  for (const r of all) {
    const c = presentCoverage(r);
    if (await canHandleInsurance(actor, c.patientUserId)) out.push(c);
  }
  return out;
};

export const coverageForClaim = loadCoverage;
