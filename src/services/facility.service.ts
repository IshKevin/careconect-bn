import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { doctors, facilities, invoices, organizations, refunds } from '../db/schemas';
import type { FacilityType } from '../db/schemas/facilities';
import { ensureDoctorMembership } from './membership.service';
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';

export interface FacilityInput {
  organizationId: string;
  name: string;
  facilityType: FacilityType;
  registrationNumber: string;
  district?: string;
  contactEmail?: string;
  contactPhone?: string;
  settlementAccountRef?: string;
}

export const listFacilities = async () => {
  const rows = await db
    .select({ facility: facilities, organizationName: organizations.name, organizationStatus: organizations.status })
    .from(facilities)
    .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
    .orderBy(facilities.name)
    .then((list) => list.map((r) => ({ ...r.facility, organizationName: r.organizationName, organizationStatus: r.organizationStatus })));
  const counts = await db
    .select({ facilityId: doctors.facilityId, doctorCount: sql<number>`count(*)::int` })
    .from(doctors)
    .groupBy(doctors.facilityId);
  const byFacility = new Map(counts.map((c) => [c.facilityId, c.doctorCount]));
  return rows.map((row) => ({ ...row, doctorCount: byFacility.get(row.facilityId) ?? 0 }));
};

// PF08: a facility can only be registered under an organization that is open for business.
const assertOrganizationAcceptsFacilities = async (organizationId: string) => {
  const [organization] = await db
    .select({ status: organizations.status })
    .from(organizations)
    .where(eq(organizations.organizationId, organizationId))
    .limit(1);
  if (!organization) throw new NotFoundError('Organization');
  if (organization.status === 'suspended' || organization.status === 'closed') {
    throw new ValidationError(`Facilities cannot be added to a ${organization.status} organization`);
  }
};

export const createFacility = async (input: FacilityInput) => {
  await assertOrganizationAcceptsFacilities(input.organizationId);
  try {
    const [created] = await db.insert(facilities).values(input).returning();
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('A facility with this registration number already exists');
    throw error;
  }
};

export const updateFacility = async (
  facilityId: string,
  input: Partial<FacilityInput> & { verificationStatus?: 'pending' | 'verified' | 'rejected' | 'suspended' },
) => {
  if (input.organizationId) await assertOrganizationAcceptsFacilities(input.organizationId);
  const [updated] = await db
    .update(facilities)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(facilities.facilityId, facilityId))
    .returning();
  if (!updated) throw new NotFoundError('Facility');
  return updated;
};

// Only verified facilities of active organizations can receive doctors, so settlement always goes to an
// approved provider. The doctor also becomes an active member of the facility (PF10).
export const assignDoctorToFacility = async (doctorId: string, facilityId: string | null, actorUserId: string) => {
  if (facilityId) {
    const [row] = await db
      .select({ verificationStatus: facilities.verificationStatus, organizationStatus: organizations.status })
      .from(facilities)
      .innerJoin(organizations, eq(organizations.organizationId, facilities.organizationId))
      .where(eq(facilities.facilityId, facilityId))
      .limit(1);
    if (!row) throw new NotFoundError('Facility');
    if (row.verificationStatus !== 'verified' || row.organizationStatus !== 'active') {
      throw new ValidationError('Only a verified facility of an active organization can be assigned doctors');
    }
  }
  const [doctor] = await db
    .update(doctors)
    .set({ facilityId, updatedAt: new Date() })
    .where(eq(doctors.doctorId, doctorId))
    .returning({ doctorId: doctors.doctorId, facilityId: doctors.facilityId, userId: doctors.userId });
  if (!doctor) throw new NotFoundError('Doctor');
  if (facilityId) await ensureDoctorMembership(doctor.userId, facilityId, actorUserId);
  return { doctorId: doctor.doctorId, facilityId: doctor.facilityId };
};

// Gross paid invoices for the facility's doctors, minus processed refunds. Money in, money out.
export const facilitySettlement = async (facilityId: string) => {
  const [facility] = await db.select().from(facilities).where(eq(facilities.facilityId, facilityId)).limit(1);
  if (!facility) throw new NotFoundError('Facility');

  const doctorRows = await db
    .select({ doctorId: doctors.doctorId })
    .from(doctors)
    .where(eq(doctors.facilityId, facilityId));
  const doctorIds = doctorRows.map((d) => d.doctorId);

  const empty = { facility, invoicedCount: 0, paidGross: '0.00', refunded: '0.00', netSettlable: '0.00', pendingInvoices: '0.00', byDoctor: [] as unknown[] };
  if (doctorIds.length === 0) return empty;

  const invoiceRows = await db
    .select({
      doctorId: invoices.doctorId,
      invoiceId: invoices.invoiceId,
      status: invoices.invoiceStatus,
      total: invoices.totalAmount,
    })
    .from(invoices)
    .where(inArray(invoices.doctorId, doctorIds));

  const refundRows = await db
    .select({ invoiceId: refunds.invoiceId, amount: refunds.amount })
    .from(refunds)
    .where(eq(refunds.status, 'processed'));
  const refundedByInvoice = new Map<string, number>();
  for (const r of refundRows) {
    refundedByInvoice.set(r.invoiceId, (refundedByInvoice.get(r.invoiceId) ?? 0) + Number(r.amount));
  }

  const toCents = (n: number) => Math.round(n * 100);
  let paidGross = 0;
  let refunded = 0;
  let pending = 0;
  const perDoctor = new Map<string, { doctorId: string; paidGross: number; refunded: number }>();
  for (const inv of invoiceRows) {
    const total = Number(inv.total);
    const entry = perDoctor.get(inv.doctorId) ?? { doctorId: inv.doctorId, paidGross: 0, refunded: 0 };
    if (inv.status === 'paid' || inv.status === 'refunded') {
      paidGross += total;
      entry.paidGross += total;
      const r = refundedByInvoice.get(inv.invoiceId) ?? 0;
      refunded += r;
      entry.refunded += r;
    }
    if (inv.status === 'pending') pending += total;
    perDoctor.set(inv.doctorId, entry);
  }

  const money = (cents: number) => (cents / 100).toFixed(2);
  return {
    facility,
    invoicedCount: invoiceRows.length,
    paidGross: money(toCents(paidGross)),
    refunded: money(toCents(refunded)),
    netSettlable: money(toCents(paidGross) - toCents(refunded)),
    pendingInvoices: money(toCents(pending)),
    byDoctor: [...perDoctor.values()].map((d) => ({
      doctorId: d.doctorId,
      paidGross: money(toCents(d.paidGross)),
      refunded: money(toCents(d.refunded)),
      net: money(toCents(d.paidGross) - toCents(d.refunded)),
    })),
  };
};
