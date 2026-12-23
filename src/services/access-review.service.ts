import { and, desc, eq, inArray, isNull, like, notInArray, or, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { accessReviewItems, accessReviews, auditLogs, facilityMemberships, userProfiles, users } from '../db/schemas';
import { assertCanManageFacility, FacilityActor, isPlatformAdmin } from './facility-access.service';
import { changeMembershipStatus } from './membership.service';
import { notifyUsers } from './facility-notification.service';
import { maskEmail } from './delivery-ledger';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';

// FA13: a periodic, recorded review of everyone with access to a facility. FA14: the facility's own
// audit trail of administrative changes.

/** How often a facility should review its staff access. */
export const ACCESS_REVIEW_INTERVAL_DAYS = 90;

const fullName = (first?: string | null, last?: string | null) => [first, last].filter(Boolean).join(' ') || null;

/** The last completed review, whether one is open, and whether a review is due. */
export const accessReviewStatus = async (facilityId: string) => {
  const [last] = await db
    .select({ reviewId: accessReviews.reviewId, completedAt: accessReviews.completedAt })
    .from(accessReviews)
    .where(and(eq(accessReviews.facilityId, facilityId), sql`${accessReviews.completedAt} IS NOT NULL`))
    .orderBy(desc(accessReviews.completedAt))
    .limit(1);
  const [open] = await db
    .select({ reviewId: accessReviews.reviewId, startedAt: accessReviews.startedAt })
    .from(accessReviews)
    .where(and(eq(accessReviews.facilityId, facilityId), isNull(accessReviews.completedAt)))
    .limit(1);
  const dueAt = last?.completedAt ? new Date(last.completedAt.getTime() + ACCESS_REVIEW_INTERVAL_DAYS * 86_400_000) : null;
  return {
    intervalDays: ACCESS_REVIEW_INTERVAL_DAYS,
    lastCompletedAt: last?.completedAt ?? null,
    dueAt,
    overdue: !dueAt || dueAt.getTime() < Date.now(),
    openReviewId: open?.reviewId ?? null,
  };
};

/** Starts a review: a snapshot of every membership that gives or could give access. */
export const startAccessReview = async (actor: FacilityActor, facilityId: string) => {
  await assertCanManageFacility(actor, facilityId);
  return db.transaction(async (tx) => {
    const [review] = await tx
      .insert(accessReviews)
      .values({ facilityId, startedBy: actor.userId })
      .onConflictDoNothing()
      .returning();
    if (!review) throw new ConflictError('A review of this facility is already in progress');
    const members = await tx
      .select({ membershipId: facilityMemberships.membershipId, userId: facilityMemberships.userId, role: facilityMemberships.role, status: facilityMemberships.status })
      .from(facilityMemberships)
      .where(and(eq(facilityMemberships.facilityId, facilityId), notInArray(facilityMemberships.status, ['removed'])));
    if (members.length) {
      await tx.insert(accessReviewItems).values(members.map((m) => ({
        reviewId: review.reviewId,
        membershipId: m.membershipId,
        userId: m.userId,
        roleAtReview: m.role,
        statusAtReview: m.status,
      })));
    }
    return { ...review, items: members.length };
  });
};

const getReview = async (facilityId: string, reviewId: string) => {
  const [review] = await db
    .select()
    .from(accessReviews)
    .where(and(eq(accessReviews.reviewId, reviewId), eq(accessReviews.facilityId, facilityId)))
    .limit(1);
  if (!review) throw new NotFoundError('Access review');
  return review;
};

export const listAccessReviews = async (actor: FacilityActor, facilityId: string) => {
  await assertCanManageFacility(actor, facilityId);
  const reviews = await db
    .select()
    .from(accessReviews)
    .where(eq(accessReviews.facilityId, facilityId))
    .orderBy(desc(accessReviews.startedAt))
    .limit(50);
  return { status: await accessReviewStatus(facilityId), reviews };
};

export const getAccessReview = async (actor: FacilityActor, facilityId: string, reviewId: string) => {
  await assertCanManageFacility(actor, facilityId);
  const review = await getReview(facilityId, reviewId);
  const items = await db
    .select({
      item: accessReviewItems,
      email: users.email,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      currentRole: facilityMemberships.role,
      currentStatus: facilityMemberships.status,
      lastLoginAt: users.lastLogin,
    })
    .from(accessReviewItems)
    .innerJoin(users, eq(users.userId, accessReviewItems.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, accessReviewItems.userId))
    .innerJoin(facilityMemberships, eq(facilityMemberships.membershipId, accessReviewItems.membershipId))
    .where(eq(accessReviewItems.reviewId, reviewId))
    .orderBy(accessReviewItems.roleAtReview);
  return {
    ...review,
    items: items.map((r) => ({
      ...r.item,
      name: fullName(r.firstName, r.lastName),
      email: r.email,
      currentRole: r.currentRole,
      currentStatus: r.currentStatus,
      lastLoginAt: r.lastLoginAt,
      isYou: r.item.userId === actor.userId,
    })),
  };
};

/**
 * Records keep or remove for one person. Nobody decides on their own access, and only a platform
 * admin decides on a facility admin's access (facility admins cannot remove each other's admin role).
 */
export const decideAccessReviewItem = async (
  actor: FacilityActor,
  facilityId: string,
  reviewId: string,
  membershipId: string,
  decision: 'keep' | 'remove',
  note?: string,
) => {
  await assertCanManageFacility(actor, facilityId);
  const review = await getReview(facilityId, reviewId);
  if (review.completedAt) throw new ConflictError('This review is already completed');
  const [item] = await db
    .select()
    .from(accessReviewItems)
    .where(and(eq(accessReviewItems.reviewId, reviewId), eq(accessReviewItems.membershipId, membershipId)))
    .limit(1);
  if (!item) throw new NotFoundError('Review item');
  if (item.userId === actor.userId) throw new AuthorizationError('Another administrator must decide on your own access');
  if (item.roleAtReview === 'facility_admin' && !isPlatformAdmin(actor)) {
    throw new AuthorizationError('Only platform administrators decide on a facility administrator’s access');
  }
  if (decision === 'remove' && !note?.trim()) throw new ValidationError('Give a reason for removing this access');
  const [updated] = await db
    .update(accessReviewItems)
    .set({ decision, note: note?.trim() || null, decidedBy: actor.userId, decidedAt: new Date() })
    .where(and(eq(accessReviewItems.reviewId, reviewId), eq(accessReviewItems.membershipId, membershipId)))
    .returning();
  return updated;
};

/**
 * Completes the review once every person has a decision, and removes the access marked "remove".
 * The review records who completed it and when.
 */
export const completeAccessReview = async (actor: FacilityActor, facilityId: string, reviewId: string, notes?: string) => {
  await assertCanManageFacility(actor, facilityId);
  const review = await getReview(facilityId, reviewId);
  if (review.completedAt) throw new ConflictError('This review is already completed');
  const items = await db.select().from(accessReviewItems).where(eq(accessReviewItems.reviewId, reviewId));
  const undecided = items.filter((i) => !i.decision);
  if (undecided.length) throw new ValidationError(`${undecided.length} person(s) still need a decision`);

  // Removals go through the normal membership rules (a platform admin for facility admins).
  const removals = items.filter((i) => i.decision === 'remove');
  const current = removals.length
    ? await db
      .select({ membershipId: facilityMemberships.membershipId, status: facilityMemberships.status })
      .from(facilityMemberships)
      .where(inArray(facilityMemberships.membershipId, removals.map((r) => r.membershipId)))
    : [];
  const statusOf = new Map(current.map((c) => [c.membershipId, c.status]));
  let removed = 0;
  for (const item of removals) {
    if (statusOf.get(item.membershipId) === 'removed') continue;
    await changeMembershipStatus(actor, facilityId, item.membershipId, 'remove', `Access review: ${item.note ?? 'removed'}`);
    removed += 1;
    void notifyUsers(facilityId, [item.userId], {
      kind: 'access_removed',
      title: 'Your access to this facility was removed',
      body: `Your access was removed in a staff access review: ${item.note ?? ''}`.trim(),
      path: '/doctor/facilities',
    });
  }
  const [completed] = await db
    .update(accessReviews)
    .set({ completedAt: new Date(), completedBy: actor.userId, notes: notes?.trim() || null })
    .where(and(eq(accessReviews.reviewId, reviewId), isNull(accessReviews.completedAt)))
    .returning();
  if (!completed) throw new ConflictError('This review was completed meanwhile');
  return { ...completed, kept: items.length - removals.length, removed };
};

// ---------------------------------------------------------------- FA14: facility audit

/**
 * FA14: administrative changes made to this facility (its profile, staff, departments, services,
 * schedules, appointments and queue operations), by its staff or by platform admins. Only changes
 * (no reads), and only facility routes: clinical records are never part of this view.
 */
export const facilityAuditTrail = async (actor: FacilityActor, facilityId: string, page = 1, limit = 50) => {
  await assertCanManageFacility(actor, facilityId);
  const where = and(
    sql`${auditLogs.details}->'target'->>'facilityId' = ${facilityId}`,
    or(like(auditLogs.action, '% /api/v1/facilities/%'), like(auditLogs.action, '% /api/v1/admin/facilities/%'))!,
    sql`split_part(${auditLogs.action}, ' ', 1) <> 'GET'`,
  );
  const safeLimit = Math.min(Math.max(limit, 1), 100);
  const rows = await db
    .select({ log: auditLogs, email: users.email, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(auditLogs)
    .leftJoin(users, eq(users.userId, auditLogs.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, auditLogs.userId))
    .where(where)
    .orderBy(desc(auditLogs.timestamp))
    .limit(safeLimit)
    .offset((Math.max(page, 1) - 1) * safeLimit);
  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(auditLogs).where(where);
  return {
    events: rows.map(({ log, email, firstName, lastName }) => {
      const details = log.details as Record<string, unknown>;
      return {
        id: log.logId,
        timestamp: log.timestamp,
        action: log.action,
        actor: { userId: log.userId, name: fullName(firstName, lastName) ?? (email ? maskEmail(email) : null), role: details.actorRole ?? null },
        outcome: details.outcome ?? null,
        statusCode: details.statusCode ?? null,
        target: details.target ?? null,
        changes: details.changes ?? null,
      };
    }),
    pagination: { page, limit: safeLimit, count },
  };
};
