import { and, eq, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { departments, facilityMemberships } from '../db/schemas';
import { assertCanManageFacility, assertCanViewFacility, FacilityActor } from './facility-access.service';
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';

// PF09: departments within a facility. The facility link is required by the database; this
// service also refuses departments in a rejected facility.

export interface DepartmentInput {
  name: string;
  code?: string;
}

export const listDepartments = async (actor: FacilityActor, facilityId: string) => {
  await assertCanViewFacility(actor, facilityId);
  const rows = await db
    .select({
      department: departments,
      memberCount: sql<number>`(select count(*)::int from ${facilityMemberships}
        where ${facilityMemberships.departmentId} = ${departments.departmentId}
        and ${facilityMemberships.status} in ('active', 'suspended'))`,
    })
    .from(departments)
    .where(eq(departments.facilityId, facilityId))
    .orderBy(departments.name);
  return rows.map((r) => ({ ...r.department, memberCount: r.memberCount }));
};

export const createDepartment = async (actor: FacilityActor, facilityId: string, input: DepartmentInput) => {
  const { facility } = await assertCanManageFacility(actor, facilityId);
  if (facility.verificationStatus === 'rejected') {
    throw new ValidationError('Departments cannot be added to a rejected facility');
  }
  try {
    const [created] = await db
      .insert(departments)
      .values({ facilityId, name: input.name.trim(), code: input.code?.trim() || null })
      .returning();
    return created;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This facility already has a department with that name');
    throw error;
  }
};

export const updateDepartment = async (
  actor: FacilityActor,
  facilityId: string,
  departmentId: string,
  input: Partial<DepartmentInput> & { status?: 'active' | 'inactive' },
) => {
  await assertCanManageFacility(actor, facilityId);

  if (input.status === 'inactive') {
    // Closing a department must not strand its staff in it silently.
    const [assigned] = await db
      .select({ id: facilityMemberships.membershipId })
      .from(facilityMemberships)
      .where(and(eq(facilityMemberships.departmentId, departmentId), ne(facilityMemberships.status, 'removed')))
      .limit(1);
    if (assigned) throw new ConflictError('Move or remove this department’s members before closing it');
  }

  try {
    const [updated] = await db
      .update(departments)
      .set({
        ...(input.name !== undefined && { name: input.name.trim() }),
        ...(input.code !== undefined && { code: input.code.trim() || null }),
        ...(input.status !== undefined && { status: input.status }),
        updatedAt: new Date(),
      })
      // Scoped to the facility, so a department id from another facility is simply not found.
      .where(and(eq(departments.departmentId, departmentId), eq(departments.facilityId, facilityId)))
      .returning();
    if (!updated) throw new NotFoundError('Department');
    return updated;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError('This facility already has a department with that name');
    throw error;
  }
};

/** The department must exist in this facility and be open. */
export const assertDepartmentInFacility = async (departmentId: string, facilityId: string) => {
  const [department] = await db
    .select({ status: departments.status })
    .from(departments)
    .where(and(eq(departments.departmentId, departmentId), eq(departments.facilityId, facilityId)))
    .limit(1);
  if (!department) throw new ValidationError('The department does not belong to this facility');
  if (department.status !== 'active') throw new ValidationError('The department is closed');
};
