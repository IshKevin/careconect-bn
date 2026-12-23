import { sql } from 'drizzle-orm';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { rows } from './partner-client.service';
import { coverageForClaim, type Actor } from './insurance.service';

// CC10: insurance claims.
//
// A claim is for one invoice and one coverage that was verified for the invoice date. Claims are
// sent to the insurer outside IsanoMed (there is no claims integration yet); staff record what was
// sent and what came back, and every change is kept as an event. Amounts must reconcile:
// approved <= claimed <= invoice total, paid <= approved, and the reconciliation report lists any
// claim or invoice where the records disagree.
//
// Who: platform admins, and the facility admin of the facility the invoice belongs to. The patient
// sees their own claims.

const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const money = (v: unknown) => (v === null || v === undefined ? null : Number(v).toFixed(2));
const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);

export type ClaimStatus = 'draft' | 'submitted' | 'acknowledged' | 'approved' | 'partially_approved' | 'rejected' | 'paid' | 'cancelled';

// The facility an invoice belongs to: its appointment's facility, else the doctor's (as in FA11).
const invoiceFacility = sql`coalesce(a.facility_id, d.facility_id)`;
const invoiceJoin = sql`
  FROM invoices inv
  JOIN doctors d ON d.doctor_id = inv.doctor_id
  LEFT JOIN consultations co ON co.consultation_id = inv.consultation_id
  LEFT JOIN appointments a ON a.appointment_id = co.appointment_id`;

const loadInvoice = async (invoiceId: string) => {
  const [r] = await rows(sql`SELECT inv.*, ${invoiceFacility} AS facility_id ${invoiceJoin} WHERE inv.invoice_id = ${invoiceId}`);
  if (!r) throw new NotFoundError('Invoice');
  return r;
};

const canManageFacilityBilling = async (actor: Actor, facilityId: string | null) => {
  if (isAdmin(actor)) return true;
  if (!facilityId) return false;
  const [m] = await rows(sql`
    SELECT 1 FROM facility_memberships m JOIN facilities f ON f.facility_id = m.facility_id AND f.verification_status = 'verified'
    WHERE m.user_id = ${actor.userId} AND m.facility_id = ${facilityId} AND m.status = 'active' AND m.role = 'facility_admin' LIMIT 1`);
  return Boolean(m);
};

const claimSelect = sql`
  SELECT cl.*, inv.invoice_number, inv.total_amount AS invoice_total, inv.invoice_status, inv.invoice_date, ${invoiceFacility} AS facility_id,
    coalesce(i.name, cv.insurer_name_text) AS insurer_name, cv.member_number,
    coalesce(trim(pp.first_name || ' ' || pp.last_name), '') AS patient_name
  FROM insurance_claims cl
  JOIN invoices inv ON inv.invoice_id = cl.invoice_id
  JOIN doctors d ON d.doctor_id = inv.doctor_id
  LEFT JOIN consultations co ON co.consultation_id = inv.consultation_id
  LEFT JOIN appointments a ON a.appointment_id = co.appointment_id
  JOIN insurance_coverages cv ON cv.coverage_id = cl.coverage_id
  LEFT JOIN insurers i ON i.insurer_id = cv.insurer_id
  LEFT JOIN user_profiles pp ON pp.user_id = cl.patient_user_id`;

const present = (r: Record<string, unknown>) => ({
  claimId: String(r.claim_id),
  claimNumber: r.claim_number as string,
  invoiceId: String(r.invoice_id),
  invoiceNumber: r.invoice_number as string,
  invoiceTotal: money(r.invoice_total),
  invoiceStatus: r.invoice_status as string,
  invoiceDate: r.invoice_date ? new Date(r.invoice_date as string).toISOString().slice(0, 10) : null,
  facilityId: (r.facility_id as string) ?? null,
  coverageId: String(r.coverage_id),
  insurerName: (r.insurer_name as string) ?? null,
  memberNumber: r.member_number as string,
  patientUserId: String(r.patient_user_id),
  patientName: (r.patient_name as string) || null,
  amountClaimed: money(r.amount_claimed),
  amountApproved: money(r.amount_approved),
  amountPaid: money(r.amount_paid),
  status: r.status as ClaimStatus,
  insurerReference: (r.insurer_reference as string) ?? null,
  decisionNote: (r.decision_note as string) ?? null,
  submittedAt: iso(r.submitted_at),
  decidedAt: iso(r.decided_at),
  paidAt: iso(r.paid_at),
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});
export type Claim = ReturnType<typeof present>;

const loadClaim = async (claimId: string) => {
  const [r] = await rows(sql`${claimSelect} WHERE cl.claim_id = ${claimId}`);
  if (!r) throw new NotFoundError('Claim');
  return present(r);
};

const assertCanManage = async (actor: Actor, claim: Claim) => {
  if (!(await canManageFacilityBilling(actor, claim.facilityId))) throw new NotFoundError('Claim');
};

const event = (claimId: string, action: string, from: string | null, to: string | null, actorUserId: string, detail?: Record<string, unknown>) =>
  rows(sql`INSERT INTO insurance_claim_events (claim_id, action, from_status, to_status, detail, actor_user_id)
    VALUES (${claimId}, ${action}, ${from}, ${to}, ${detail ? JSON.stringify(detail) : null}::jsonb, ${actorUserId})`);

export const createClaim = async (actor: Actor, input: { invoiceId: string; coverageId: string; amountClaimed: number }) => {
  const invoice = await loadInvoice(input.invoiceId);
  if (!(await canManageFacilityBilling(actor, (invoice.facility_id as string) ?? null))) throw new NotFoundError('Invoice');
  if (['cancelled', 'refunded'].includes(invoice.invoice_status as string)) throw new ConflictError(`A ${invoice.invoice_status} invoice cannot be claimed`);
  const coverage = await coverageForClaim(input.coverageId);
  if (coverage.patientUserId !== String(invoice.patient_id)) throw new ValidationError('The coverage belongs to another patient');
  if (coverage.status !== 'verified' || !coverage.verification) throw new ConflictError('Verify the coverage before claiming on it');
  const serviceDate = new Date(invoice.invoice_date as string).toISOString().slice(0, 10);
  const from = coverage.verification.coveredFrom ?? coverage.validFrom;
  const to = coverage.verification.coveredTo ?? coverage.validTo;
  if ((from && serviceDate < from) || (to && serviceDate > to)) throw new ConflictError('The coverage was not confirmed for the date of this invoice');
  if (cents(input.amountClaimed) <= 0 || cents(input.amountClaimed) > cents(invoice.total_amount)) {
    throw new ValidationError('The amount claimed must be more than zero and no more than the invoice total');
  }
  try {
    const [r] = await rows(sql`
      INSERT INTO insurance_claims (invoice_id, coverage_id, patient_user_id, amount_claimed, created_by)
      VALUES (${input.invoiceId}, ${input.coverageId}, ${coverage.patientUserId}, ${(cents(input.amountClaimed) / 100).toFixed(2)}, ${actor.userId}) RETURNING claim_id`);
    await event(String(r.claim_id), 'created', null, 'draft', actor.userId, { amountClaimed: input.amountClaimed });
    return loadClaim(String(r.claim_id));
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('This invoice already has an open claim');
    throw error;
  }
};

export type ClaimAction =
  | { action: 'submit'; insurerReference: string }
  | { action: 'acknowledge'; note?: string }
  | { action: 'approve'; amountApproved: number; note?: string }
  | { action: 'reject'; note: string }
  | { action: 'record_payment'; amountPaid: number; note?: string }
  | { action: 'cancel'; note: string };

const FROM: Record<ClaimAction['action'], ClaimStatus[]> = {
  submit: ['draft'],
  acknowledge: ['submitted'],
  approve: ['submitted', 'acknowledged'],
  reject: ['submitted', 'acknowledged'],
  record_payment: ['approved', 'partially_approved', 'paid'],
  cancel: ['draft', 'submitted', 'acknowledged'],
};

export const actOnClaim = async (actor: Actor, claimId: string, input: ClaimAction) => {
  const claim = await loadClaim(claimId);
  await assertCanManage(actor, claim);
  if (!FROM[input.action].includes(claim.status)) throw new ConflictError(`A ${claim.status} claim cannot be given "${input.action}"`);
  let update;
  let to: ClaimStatus = claim.status;
  const note = 'note' in input ? input.note?.trim() || null : null;
  switch (input.action) {
    case 'submit': {
      const ref = input.insurerReference?.trim();
      if (!ref) throw new ValidationError('Give the reference the insurer gave for this claim');
      to = 'submitted';
      update = sql`status = 'submitted', insurer_reference = ${ref}, submitted_at = now()`;
      break;
    }
    case 'acknowledge':
      to = 'acknowledged';
      update = sql`status = 'acknowledged'`;
      break;
    case 'approve': {
      const approved = cents(input.amountApproved);
      if (approved <= 0 || approved > cents(claim.amountClaimed)) throw new ValidationError('The approved amount must be more than zero and no more than the amount claimed');
      to = approved === cents(claim.amountClaimed) ? 'approved' : 'partially_approved';
      update = sql`status = ${to}, amount_approved = ${(approved / 100).toFixed(2)}, decision_note = ${note}, decided_at = now()`;
      break;
    }
    case 'reject':
      if (!note || note.length < 5) throw new ValidationError('Say why the insurer rejected the claim');
      to = 'rejected';
      update = sql`status = 'rejected', amount_approved = NULL, decision_note = ${note}, decided_at = now()`;
      break;
    case 'record_payment': {
      const paid = cents(claim.amountPaid) + cents(input.amountPaid);
      if (cents(input.amountPaid) <= 0) throw new ValidationError('The payment must be more than zero');
      if (paid > cents(claim.amountApproved)) throw new ValidationError('Payments cannot add up to more than the approved amount');
      to = paid === cents(claim.amountApproved) ? 'paid' : claim.status;
      update = sql`status = ${to}, amount_paid = ${(paid / 100).toFixed(2)}, paid_at = ${to === 'paid' ? sql`now()` : sql`paid_at`}`;
      break;
    }
    case 'cancel':
      if (!note || note.length < 5) throw new ValidationError('Say why the claim is cancelled');
      to = 'cancelled';
      update = sql`status = 'cancelled', decision_note = ${note}`;
      break;
  }
  const [r] = await rows(sql`UPDATE insurance_claims SET ${update}, updated_at = now() WHERE claim_id = ${claimId} AND status = ${claim.status} RETURNING claim_id`);
  if (!r) throw new ConflictError('The claim changed meanwhile; reload it');
  await event(claimId, input.action, claim.status, to, actor.userId, { ...input, action: undefined });
  return loadClaim(claimId);
};

export const claimDetail = async (actor: Actor, claimId: string) => {
  const claim = await loadClaim(claimId);
  if (!(actor.userType === 'patient' && actor.userId === claim.patientUserId)) await assertCanManage(actor, claim);
  const events = await rows(sql`SELECT * FROM insurance_claim_events WHERE claim_id = ${claimId} ORDER BY at`);
  return {
    ...claim,
    events: events.map((e) => ({ action: e.action, fromStatus: e.from_status, toStatus: e.to_status, detail: e.detail, actorUserId: e.actor_user_id, at: iso(e.at) })),
  };
};

export const listClaims = async (actor: Actor, filters: { status?: string; facilityId?: string; patientUserId?: string } = {}) => {
  if (actor.userType === 'patient') {
    return (await rows(sql`${claimSelect} WHERE cl.patient_user_id = ${actor.userId} ORDER BY cl.created_at DESC LIMIT 200`)).map(present);
  }
  if (!isAdmin(actor)) {
    if (!filters.facilityId || !(await canManageFacilityBilling(actor, filters.facilityId))) throw new AuthorizationError('Choose a facility you manage');
  }
  const where = [sql`true`];
  if (filters.status) where.push(sql`cl.status = ${filters.status}`);
  if (filters.facilityId) where.push(sql`${invoiceFacility} = ${filters.facilityId}`);
  if (filters.patientUserId) where.push(sql`cl.patient_user_id = ${filters.patientUserId}`);
  return (await rows(sql`${claimSelect} WHERE ${sql.join(where, sql` AND `)} ORDER BY cl.updated_at DESC LIMIT 500`)).map(present);
};

/** Invoices of a patient that can be claimed, with their verified coverages. */
export const claimableInvoices = async (actor: Actor, patientUserId: string) => {
  const list = await rows(sql`
    SELECT inv.invoice_id, inv.invoice_number, inv.total_amount, inv.invoice_status, inv.invoice_date, ${invoiceFacility} AS facility_id
    ${invoiceJoin}
    WHERE inv.patient_id = ${patientUserId} AND inv.invoice_status NOT IN ('cancelled', 'refunded')
      AND NOT EXISTS (SELECT 1 FROM insurance_claims c WHERE c.invoice_id = inv.invoice_id AND c.status NOT IN ('rejected', 'cancelled'))
    ORDER BY inv.invoice_date DESC LIMIT 100`);
  const out = [];
  for (const r of list) {
    if (await canManageFacilityBilling(actor, (r.facility_id as string) ?? null)) {
      out.push({ invoiceId: String(r.invoice_id), invoiceNumber: r.invoice_number, total: money(r.total_amount), status: r.invoice_status, invoiceDate: new Date(r.invoice_date as string).toISOString().slice(0, 10), facilityId: r.facility_id ?? null });
    }
  }
  return out;
};

/**
 * Claims and invoices whose records disagree. Each problem names the claim, the invoice and what
 * does not match, so finance can fix the source record.
 */
export const reconciliation = async (actor: Actor, facilityId?: string) => {
  if (!isAdmin(actor) && !(facilityId && (await canManageFacilityBilling(actor, facilityId)))) throw new AuthorizationError('Choose a facility you manage');
  const scope = facilityId ? sql`AND ${invoiceFacility} = ${facilityId}` : sql``;
  const claims = await rows(sql`
    SELECT cl.claim_id, cl.claim_number, cl.status, cl.amount_claimed, cl.amount_approved, cl.amount_paid, cl.coverage_id,
      inv.invoice_id, inv.invoice_number, inv.total_amount, inv.invoice_status, inv.invoice_date, inv.insurer_share,
      cv.status AS coverage_status,
      (SELECT coalesce(sum(pt.amount), 0) FROM payment_transactions pt WHERE pt.invoice_id = inv.invoice_id AND pt.status = 'completed') AS patient_paid
    FROM insurance_claims cl JOIN invoices inv ON inv.invoice_id = cl.invoice_id
    JOIN doctors d ON d.doctor_id = inv.doctor_id
    LEFT JOIN consultations co ON co.consultation_id = inv.consultation_id
    LEFT JOIN appointments a ON a.appointment_id = co.appointment_id
    JOIN insurance_coverages cv ON cv.coverage_id = cl.coverage_id
    WHERE cl.status NOT IN ('cancelled', 'rejected') ${scope}`);
  const problems: { claimNumber: string; claimId: string; invoiceNumber: string; problem: string }[] = [];
  let claimed = 0;
  let approved = 0;
  let paid = 0;
  for (const c of claims) {
    const add = (problem: string) => problems.push({ claimNumber: c.claim_number as string, claimId: String(c.claim_id), invoiceNumber: c.invoice_number as string, problem });
    claimed += cents(c.amount_claimed);
    approved += cents(c.amount_approved);
    paid += cents(c.amount_paid);
    if (cents(c.amount_claimed) > cents(c.total_amount)) add('The claim is for more than the invoice total');
    // 0030: when the bill is split, the insurer is asked for at most its share.
    if (c.insurer_share !== null && c.insurer_share !== undefined && cents(c.amount_claimed) > cents(c.insurer_share)) add('The claim is for more than the insurer share recorded on the bill');
    if (['cancelled', 'refunded'].includes(c.invoice_status as string)) add(`The invoice is ${c.invoice_status} but the claim is still ${c.status}`);
    if (cents(c.amount_paid) + cents(c.patient_paid) > cents(c.total_amount)) add('The insurer and the patient together paid more than the invoice total');
    if (c.status === 'paid' && c.invoice_status !== 'paid' && cents(c.amount_paid) + cents(c.patient_paid) >= cents(c.total_amount)) {
      add('The invoice is fully paid between insurer and patient but is not marked paid');
    }
    if (c.coverage_status === 'removed' && !['paid'].includes(c.status as string)) add('The coverage was removed while the claim is open');
  }
  return {
    claims: claims.length,
    totals: { claimed: (claimed / 100).toFixed(2), approved: (approved / 100).toFixed(2), paid: (paid / 100).toFixed(2) },
    problems,
  };
};
