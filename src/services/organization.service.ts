import { eq, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { facilities, organizations } from '../db/schemas';
import type { OrganizationStatus } from '../db/schemas/organizations';
import { ORGANIZATION_TYPES } from '../db/schemas/organizations';
import { ConflictError, NotFoundError, isUniqueViolation } from '../utils/errors';

// PF07: organizations own facilities. Platform admins manage them; the status decides whether the
// organization's facilities can give their staff any access (see facility-access.service).

export interface OrganizationInput {
  name: string;
  registrationNumber: string;
  organizationType?: (typeof ORGANIZATION_TYPES)[number];
  district?: string;
  contactEmail?: string;
  contactPhone?: string;
}

export const listOrganizations = async () => {
  const rows = await db.select().from(organizations).orderBy(organizations.name);
  const counts = await db
    .select({ organizationId: facilities.organizationId, facilityCount: sql<number>`count(*)::int` })
    .from(facilities)
    .groupBy(facilities.organizationId);
  const byOrganization = new Map(counts.map((c) => [c.organizationId, c.facilityCount]));
  return rows.map((row) => ({ ...row, facilityCount: byOrganization.get(row.organizationId) ?? 0 }));
};

export const getOrganization = async (organizationId: string) => {
  const [organization] = await db.select().from(organizations).where(eq(organizations.organizationId, organizationId)).limit(1);
  if (!organization) throw new NotFoundError('Organization');
  const facilityRows = await db
    .select()
    .from(facilities)
    .where(eq(facilities.organizationId, organizationId))
    .orderBy(facilities.name);
  return { ...organization, facilities: facilityRows };
};

export const createOrganization = async (input: OrganizationInput) => {
  try {
    const [created] = await db
      .insert(organizations)
      .values({ ...input, registrationNumber: input.registrationNumber.trim() })
      .returning();
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('An organization with this registration number already exists');
    throw error;
  }
};

export const updateOrganization = async (
  organizationId: string,
  input: Partial<OrganizationInput> & { status?: OrganizationStatus },
) => {
  try {
    const [updated] = await db
      .update(organizations)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(organizations.organizationId, organizationId))
      .returning();
    if (!updated) throw new NotFoundError('Organization');
    return updated;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('An organization with this registration number already exists');
    throw error;
  }
};
