import { sql } from 'drizzle-orm';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { rows } from './partner-client.service';
import { coverageForClaim, type Actor } from './insurance.service';

// 0030: a bill split between an insurer (Mutuelle de Santé, RSSB, a private insurer) and the patient.
//
// Facility staff record the split after they have confirmed the patient's coverage (there is no
// Mutuelle API; staff check the card or call, and record that as a manual verification). The
// patient then pays only their share through IsanoMed, and the facility claims the insurer share.
//
// Co-payment rules are owner decisions that are not made yet. An admin may store a rule on an
// insurer, but it is always a DRAFT: the server only suggests amounts from it, and staff confirm the
// actual amounts. With no rule (the default), staff enter both amounts.

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const money = (c: number) => (c / 100).toFixed(2);
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export interface CoPaymentRule {
  kind: 'patient_percent' | 'patient_fixed';
  value: number;
  status: 'draft';
  note?: string | null;
}

const loadInvoice = async (invoiceId: string) => {
  const [r] = await rows(sql`
    SELECT inv.invoice_id, inv.invoice_number, inv.patient_id, inv.total_amount, inv.invoice_status, inv.insurer_share,
      inv.patient_share, inv.cost_split_coverage_id, inv.cost_split_at, coalesce(a.facility_id, d.facility_id) AS facility_id,
      EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.invoice_id = inv.invoice_id AND pt.status IN ('pending', 'completed')) AS has_payment
    FROM invoices inv
    JOIN doctors d ON d.doctor_id = inv.doctor_id
    LEFT JOIN consultations co ON co.consultation_id = inv.consultation_id
    LEFT JOIN appointments a ON a.appointment_id = co.appointment_id
    WHERE inv.invoice_id = ${invoiceId}`);
  if (!r) throw new NotFoundError('Invoice');
  return r;
};

/** Platform admins, and the facility admin or receptionist of the facility the invoice belongs to. */
export const canManageBillSplit = async (actor: Actor, facilityId: string | null) => {
  if (isAdmin(actor)) return true;
  if (!facilityId) return false;
  const [m] = await rows(sql`
    SELECT 1 FROM facility_memberships m JOIN facilities f ON f.facility_id = m.facility_id AND f.verification_status = 'verified'
    WHERE m.user_id = ${actor.userId} AND m.facility_id = ${facilityId} AND m.status = 'active'
      AND m.role IN ('facility_admin', 'receptionist') LIMIT 1`);
  return Boolean(m);
};

/** The shares a DRAFT rule would give, in whole francs. */
export const suggestShares = (totalCents: number, rule: CoPaymentRule) => {
  let patient = rule.kind === 'patient_percent' ? Math.round((totalCents * rule.value) / 100 / 100) * 100 : Math.round(rule.value) * 100;
  patient = Math.min(Math.max(patient, 0), totalCents);
  return { insurerShare: money(totalCents - patient), patientShare: money(patient) };
};

const insurerRule = async (insurerId: string | null): Promise<CoPaymentRule | null> => {
  if (!insurerId) return null;
  const [i] = await rows(sql`SELECT copay_rule FROM insurers WHERE insurer_id = ${insurerId}`);
  const rule = i?.copay_rule as CoPaymentRule | null | undefined;
  return rule && rule.status === 'draft' ? rule : null;
};

const present = async (inv: Record<string, unknown>, editable: boolean, previewCoverageId?: string) => {
  const coverageId = (inv.cost_split_coverage_id as string | null) ?? previewCoverageId ?? null;
  const coverage = coverageId ? await coverageForClaim(coverageId) : null;
  const totalCents = cents(inv.total_amount);
  const rule = coverage ? await insurerRule(coverage.insurerId) : null;
  return {
    invoiceId: String(inv.invoice_id),
    invoiceNumber: inv.invoice_number as string,
    total: money(totalCents),
    insurerShare: inv.insurer_share === null || inv.insurer_share === undefined ? null : money(cents(inv.insurer_share)),
    patientShare: inv.patient_share === null || inv.patient_share === undefined ? null : money(cents(inv.patient_share)),
    amountDue: money(inv.patient_share === null || inv.patient_share === undefined ? totalCents : cents(inv.patient_share)),
    coverage: coverage
      ? { coverageId: coverage.coverageId, insurerName: coverage.insurerName, scheme: coverage.scheme, memberNumber: coverage.memberNumber, status: coverage.status }
      : null,
    suggestion: rule ? { rule, ...suggestShares(totalCents, rule) } : null,
    setAt: iso(inv.cost_split_at),
    editable,
  };
};

const isEditable = (inv: Record<string, unknown>) => inv.invoice_status === 'pending' && !inv.has_payment;
const CLOSED = 'This bill can no longer be split: a payment was started or the bill is settled';
// Checked again in the UPDATE itself, so a payment started a moment earlier still wins.
const stillOpen = sql`AND invoice_status = 'pending' AND NOT EXISTS (SELECT 1 FROM payment_transactions pt WHERE pt.invoice_id = invoices.invoice_id AND pt.status IN ('pending', 'completed'))`;

export const getCostSplit = async (actor: Actor, invoiceId: string, previewCoverageId?: string) => {
  const inv = await loadInvoice(invoiceId);
  const own = actor.userType === 'patient' && actor.userId === inv.patient_id;
  const staff = !own && (await canManageBillSplit(actor, (inv.facility_id as string) ?? null));
  if (!own && !staff) throw new NotFoundError('Invoice');
  if (previewCoverageId) {
    const c = await coverageForClaim(previewCoverageId);
    if (c.patientUserId !== inv.patient_id) throw new ValidationError('That coverage belongs to someone else');
  }
  return present(inv, staff && isEditable(inv), staff ? previewCoverageId : undefined);
};

export const setCostSplit = async (
  actor: Actor,
  invoiceId: string,
  input: { coverageId: string | null; insurerShare: number | null; patientShare: number | null; note?: string },
) => {
  const inv = await loadInvoice(invoiceId);
  if (!(await canManageBillSplit(actor, (inv.facility_id as string) ?? null))) throw new AuthorizationError('Only the facility’s admin or reception can split this bill');
  if (!isEditable(inv)) throw new ConflictError(CLOSED);

  if (input.coverageId === null) {
    if (input.insurerShare !== null || input.patientShare !== null) throw new ValidationError('To remove the split, leave both amounts empty');
    const cleared = await rows(sql`UPDATE invoices SET insurer_share = NULL, patient_share = NULL, cost_split_coverage_id = NULL, cost_split_by = ${actor.userId},
      cost_split_at = now(), cost_split_note = ${input.note?.trim() || null}, updated_at = now() WHERE invoice_id = ${invoiceId} ${stillOpen} RETURNING invoice_id`);
    if (!cleared.length) throw new ConflictError(CLOSED);
    return present(await loadInvoice(invoiceId), true);
  }

  const coverage = await coverageForClaim(input.coverageId);
  if (coverage.patientUserId !== inv.patient_id) throw new ValidationError('That coverage belongs to someone else');
  if (coverage.status !== 'verified') {
    throw new ConflictError('Confirm the coverage first (for Mutuelle: check the card or the member list and record it), then split the bill');
  }
  if (input.insurerShare === null || input.patientShare === null) throw new ValidationError('Enter both the insurer share and the patient share');
  const insurer = cents(input.insurerShare);
  const patient = cents(input.patientShare);
  if (insurer < 0 || patient < 0) throw new ValidationError('Amounts cannot be negative');
  if (insurer + patient !== cents(inv.total_amount)) {
    throw new ValidationError(`The two shares must add up to the bill total of ${money(cents(inv.total_amount))} RWF`);
  }
  const saved = await rows(sql`UPDATE invoices SET insurer_share = ${money(insurer)}, patient_share = ${money(patient)}, cost_split_coverage_id = ${coverage.coverageId},
    cost_split_by = ${actor.userId}, cost_split_at = now(), cost_split_note = ${input.note?.trim() || null}, updated_at = now()
    WHERE invoice_id = ${invoiceId} ${stillOpen} RETURNING invoice_id`);
  if (!saved.length) throw new ConflictError(CLOSED);
  return present(await loadInvoice(invoiceId), true);
};
