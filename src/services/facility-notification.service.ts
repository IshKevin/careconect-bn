import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { facilities, facilityMemberships, facilityNotifications, users } from '../db/schemas';
import type { MembershipRole } from '../db/schemas/organizations';
import { emailService } from './email.service';
import { notify } from './notify.service';
import { assertCanManageFacility, FacilityActor } from './facility-access.service';
import { NotFoundError } from '../utils/errors';

// FA12: operational notices to facility staff. Each notice is stored first (so it shows in the app
// even if email fails), then emailed; the email's state is tracked until the provider confirms it.
// Notices never carry patient or clinical details: only what changed operationally.

export interface FacilityNotice {
  kind: string;
  title: string;
  body: string;
  /** Path in the web app, e.g. /facility/<id>/services. */
  path?: string;
}

const send = async (notificationId: string, to: string, facilityName: string, title: string, link: string) => {
  const result = await emailService.sendTemplateTracked({
    to,
    template: 'facility-update',
    data: { facilityName, title, link },
    idempotencyKey: `facility-notice-${notificationId}`,
  });
  await db
    .update(facilityNotifications)
    .set({
      emailStatus: result.status,
      emailDetail: result.reason ?? null,
      providerMessageId: result.providerMessageId ?? null,
      updatedAt: new Date(),
    })
    .where(eq(facilityNotifications.notificationId, notificationId));
};

/** Stores a notice for each recipient and emails it. Never throws: a notice must not fail the action that caused it. */
export const notifyUsers = async (facilityId: string, userIds: string[], notice: FacilityNotice) => {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (unique.length === 0) return [];
  try {
    const [facility] = await db.select({ name: facilities.name }).from(facilities).where(eq(facilities.facilityId, facilityId)).limit(1);
    const link = `${config.frontendUrl}${notice.path ?? `/facility/${facilityId}`}`;
    const rows = await db
      .insert(facilityNotifications)
      .values(unique.map((recipientUserId) => ({
        facilityId,
        recipientUserId,
        kind: notice.kind,
        title: notice.title.slice(0, 200),
        body: notice.body.slice(0, 1000),
        link,
      })))
      .returning({ notificationId: facilityNotifications.notificationId, recipientUserId: facilityNotifications.recipientUserId });
    const emails = await db.select({ userId: users.userId, email: users.email, userType: users.userType }).from(users).where(inArray(users.userId, unique));
    const emailOf = new Map(emails.map((u) => [u.userId, u.email]));
    const typeOf = new Map(emails.map((u) => [u.userId, u.userType]));
    for (const row of rows) {
      // NT01: a phone alert as well, generic on the lock screen; the notice itself is the in-app copy.
      void notify({
        userId: row.recipientUserId,
        template: typeOf.get(row.recipientUserId) === 'patient' ? 'facility-update' : 'work-update',
        data: {},
        link: notice.path ?? `/facility/${facilityId}`,
        dedupeKey: `facility-notice:${row.notificationId}`,
        inbox: false,
      });
      const to = emailOf.get(row.recipientUserId);
      if (!to) continue;
      void send(row.notificationId, to, facility?.name ?? 'Your facility', notice.title, link).catch((error: unknown) => {
        logger.error('Facility notice email failed', { notificationId: row.notificationId, error: error instanceof Error ? error.message : String(error) });
        void db
          .update(facilityNotifications)
          .set({ emailStatus: 'failed', emailDetail: 'send_error', updatedAt: new Date() })
          .where(eq(facilityNotifications.notificationId, row.notificationId));
      });
    }
    return rows;
  } catch (error) {
    logger.error('Facility notice could not be stored', { facilityId, kind: notice.kind, error: error instanceof Error ? error.message : String(error) });
    return [];
  }
};

/** Notifies the facility's active members holding any of these roles (all active members when roles is omitted). */
export const notifyFacilityRoles = async (facilityId: string, notice: FacilityNotice, roles?: MembershipRole[]) => {
  const members = await db
    .select({ userId: facilityMemberships.userId })
    .from(facilityMemberships)
    .where(and(
      eq(facilityMemberships.facilityId, facilityId),
      eq(facilityMemberships.status, 'active'),
      ...(roles ? [inArray(facilityMemberships.role, roles)] : []),
    ));
  return notifyUsers(facilityId, members.map((m) => m.userId), notice);
};

/** The signed-in user's notices across all facilities, newest first. */
export const listMyNotifications = async (userId: string, unreadOnly = false) => {
  const rows = await db
    .select({ notification: facilityNotifications, facilityName: facilities.name })
    .from(facilityNotifications)
    .innerJoin(facilities, eq(facilities.facilityId, facilityNotifications.facilityId))
    .where(and(eq(facilityNotifications.recipientUserId, userId), ...(unreadOnly ? [isNull(facilityNotifications.readAt)] : [])))
    .orderBy(desc(facilityNotifications.createdAt))
    .limit(100);
  const [{ unread }] = await db
    .select({ unread: sql<number>`count(*)::int` })
    .from(facilityNotifications)
    .where(and(eq(facilityNotifications.recipientUserId, userId), isNull(facilityNotifications.readAt)));
  return {
    unread,
    notifications: rows.map(({ notification: n, facilityName }) => ({
      notificationId: n.notificationId,
      facilityId: n.facilityId,
      facilityName,
      kind: n.kind,
      title: n.title,
      body: n.body,
      link: n.link,
      createdAt: n.createdAt,
      readAt: n.readAt,
    })),
  };
};

export const markNotificationRead = async (userId: string, notificationId: string) => {
  const [row] = await db
    .update(facilityNotifications)
    .set({ readAt: sql`coalesce(${facilityNotifications.readAt}, now())`, updatedAt: new Date() })
    .where(and(eq(facilityNotifications.notificationId, notificationId), eq(facilityNotifications.recipientUserId, userId)))
    .returning({ notificationId: facilityNotifications.notificationId, readAt: facilityNotifications.readAt });
  if (!row) throw new NotFoundError('Notification');
  return row;
};

/** FA12: the facility admin's view of what was sent and whether it arrived. */
export const listFacilityNotifications = async (actor: FacilityActor, facilityId: string) => {
  await assertCanManageFacility(actor, facilityId);
  const rows = await db
    .select({
      notificationId: facilityNotifications.notificationId,
      kind: facilityNotifications.kind,
      title: facilityNotifications.title,
      recipientUserId: facilityNotifications.recipientUserId,
      recipientEmail: users.email,
      emailStatus: facilityNotifications.emailStatus,
      emailDetail: facilityNotifications.emailDetail,
      readAt: facilityNotifications.readAt,
      createdAt: facilityNotifications.createdAt,
    })
    .from(facilityNotifications)
    .innerJoin(users, eq(users.userId, facilityNotifications.recipientUserId))
    .where(eq(facilityNotifications.facilityId, facilityId))
    .orderBy(desc(facilityNotifications.createdAt))
    .limit(200);
  const summary = { pending: 0, accepted: 0, delivered: 0, failed: 0, skipped: 0 } as Record<string, number>;
  for (const r of rows) summary[r.emailStatus] = (summary[r.emailStatus] ?? 0) + 1;
  return { summary, notifications: rows };
};

/** Called from the Resend webhook: delivered and bounced events update the notice's email state. */
export const recordFacilityNoticeDelivery = async (type: string, providerMessageId: string) => {
  if (type === 'email.delivered') {
    await db
      .update(facilityNotifications)
      .set({ emailStatus: 'delivered', updatedAt: new Date() })
      .where(and(eq(facilityNotifications.providerMessageId, providerMessageId), eq(facilityNotifications.emailStatus, 'accepted')));
  } else if (type === 'email.bounced' || type === 'email.complained') {
    await db
      .update(facilityNotifications)
      .set({ emailStatus: 'failed', emailDetail: type === 'email.bounced' ? 'bounced' : 'complained', updatedAt: new Date() })
      .where(and(eq(facilityNotifications.providerMessageId, providerMessageId), inArray(facilityNotifications.emailStatus, ['accepted', 'delivered'])));
  }
};
