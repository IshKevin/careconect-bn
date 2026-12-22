import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { carePlans, carePlanVersions, doctors, userProfiles, CarePlanStatus } from '../db/schemas';
import { AuthorizationError, NotFoundError, ValidationError } from '../utils/errors';
import { getDoctorIdForUser, hasCareRelationship } from './access.service';

// PB08: care plans written by a doctor. A plan is never edited in place: every change is a new
// approved version, and patients see exactly the current version, with who approved it and when.

export interface CarePlanContent {
  goals: string[];
  instructions: string;
  reviewDate?: string | null;
}

const requireTreatingDoctor = async (userId: string, patientUserId: string) => {
  const doctorId = await getDoctorIdForUser(userId);
  if (!doctorId) throw new NotFoundError('Doctor profile');
  if (!(await hasCareRelationship(doctorId, patientUserId))) {
    throw new AuthorizationError('You can only write care plans for patients in your care');
  }
  return doctorId;
};

const checkReviewDate = (reviewDate?: string | null) => {
  if (reviewDate && reviewDate < new Date().toISOString().slice(0, 10)) {
    throw new ValidationError('The review date cannot be in the past');
  }
};

export const createCarePlan = async (doctorUserId: string, patientUserId: string, input: CarePlanContent & { title: string }) => {
  const doctorId = await requireTreatingDoctor(doctorUserId, patientUserId);
  checkReviewDate(input.reviewDate);

  const planId = await db.transaction(async (tx) => {
    const [plan] = await tx
      .insert(carePlans)
      .values({ patientUserId, doctorId, title: input.title, currentVersion: 1 })
      .returning({ planId: carePlans.planId });
    await tx.insert(carePlanVersions).values({
      planId: plan.planId,
      version: 1,
      goals: input.goals,
      instructions: input.instructions,
      reviewDate: input.reviewDate ?? null,
      approvedBy: doctorUserId,
    });
    return plan.planId;
  });
  return getCarePlan(patientUserId, planId);
};

const getOwnedPlan = async (doctorUserId: string, patientUserId: string, planId: string) => {
  const doctorId = await getDoctorIdForUser(doctorUserId);
  const [plan] = await db
    .select()
    .from(carePlans)
    .where(and(eq(carePlans.planId, planId), eq(carePlans.patientUserId, patientUserId)))
    .limit(1);
  if (!plan) throw new NotFoundError('Care plan');
  if (!doctorId || plan.doctorId !== doctorId) throw new AuthorizationError('Only the doctor who wrote this plan can change it');
  return plan;
};

/** A new version; the previous ones are kept. */
export const reviseCarePlan = async (
  doctorUserId: string,
  patientUserId: string,
  planId: string,
  input: CarePlanContent & { title?: string; changeNote: string },
) => {
  const plan = await getOwnedPlan(doctorUserId, patientUserId, planId);
  if (plan.status !== 'active') throw new ValidationError('Only an active plan can be changed');
  checkReviewDate(input.reviewDate);

  await db.transaction(async (tx) => {
    // The row lock makes two simultaneous revisions get consecutive version numbers.
    const [locked] = await tx.execute<{ current_version: number }>(
      sql`SELECT current_version FROM care_plans WHERE plan_id = ${planId} FOR UPDATE`,
    );
    const next = Number(locked.current_version) + 1;
    await tx.insert(carePlanVersions).values({
      planId,
      version: next,
      goals: input.goals,
      instructions: input.instructions,
      reviewDate: input.reviewDate ?? null,
      changeNote: input.changeNote,
      approvedBy: doctorUserId,
    });
    await tx
      .update(carePlans)
      .set({ currentVersion: next, title: input.title ?? plan.title, updatedAt: new Date() })
      .where(eq(carePlans.planId, planId));
  });
  return getCarePlan(plan.patientUserId, planId);
};

export const setCarePlanStatus = async (
  doctorUserId: string,
  patientUserId: string,
  planId: string,
  status: Exclude<CarePlanStatus, 'active'>,
) => {
  const plan = await getOwnedPlan(doctorUserId, patientUserId, planId);
  const [updated] = await db
    .update(carePlans)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(carePlans.planId, planId), eq(carePlans.status, 'active')))
    .returning({ planId: carePlans.planId });
  if (!updated) throw new ValidationError('This plan is already closed');
  return getCarePlan(plan.patientUserId, planId);
};

const planSelect = {
  planId: carePlans.planId,
  title: carePlans.title,
  status: carePlans.status,
  version: carePlans.currentVersion,
  createdAt: carePlans.createdAt,
  updatedAt: carePlans.updatedAt,
  goals: carePlanVersions.goals,
  instructions: carePlanVersions.instructions,
  reviewDate: carePlanVersions.reviewDate,
  changeNote: carePlanVersions.changeNote,
  approvedAt: carePlanVersions.approvedAt,
  doctorId: carePlans.doctorId,
  doctorSpecialty: doctors.specialty,
  doctorFirstName: userProfiles.firstName,
  doctorLastName: userProfiles.lastName,
};

// Joined on the plan's current version, so what is shown is always the approved version.
const planQuery = () =>
  db
    .select(planSelect)
    .from(carePlans)
    .innerJoin(carePlanVersions, and(eq(carePlanVersions.planId, carePlans.planId), eq(carePlanVersions.version, carePlans.currentVersion)))
    .innerJoin(doctors, eq(doctors.doctorId, carePlans.doctorId))
    .leftJoin(userProfiles, eq(userProfiles.userId, doctors.userId));

export const listCarePlans = (patientUserId: string) =>
  planQuery().where(eq(carePlans.patientUserId, patientUserId)).orderBy(desc(carePlans.updatedAt));

export const getCarePlan = async (patientUserId: string, planId: string) => {
  const [plan] = await planQuery().where(and(eq(carePlans.planId, planId), eq(carePlans.patientUserId, patientUserId))).limit(1);
  if (!plan) throw new NotFoundError('Care plan');
  return plan;
};

export const listCarePlanVersions = async (patientUserId: string, planId: string) => {
  await getCarePlan(patientUserId, planId);
  return db
    .select({
      version: carePlanVersions.version,
      goals: carePlanVersions.goals,
      instructions: carePlanVersions.instructions,
      reviewDate: carePlanVersions.reviewDate,
      changeNote: carePlanVersions.changeNote,
      approvedAt: carePlanVersions.approvedAt,
    })
    .from(carePlanVersions)
    .where(eq(carePlanVersions.planId, planId))
    .orderBy(desc(carePlanVersions.version));
};
