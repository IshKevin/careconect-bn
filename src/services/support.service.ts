import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  supportTicketEvents,
  supportTickets,
  userProfiles,
  users,
  type SupportTicket,
  type TicketStatus,
  TICKET_CATEGORIES,
  TICKET_PRIORITIES,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { emailService } from './email.service';
import { webLink } from './site-url';

// AD10: support tickets. Anyone signed in can open one; platform admins work the queue. A ticket is
// resolved only with an owner and an outcome (also enforced in the database). Requesters see public
// replies and status changes; internal notes stay with support. Emails name the ticket, never its text.

type Actor = { userId: string; userType: string };
const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const OPEN: TicketStatus[] = ['open', 'in_progress', 'waiting_on_requester'];

const nameOf = async (ids: (string | null)[]) => {
  const unique = [...new Set(ids.filter(Boolean))] as string[];
  if (!unique.length) return new Map<string, string>();
  const rows = await db.select({ userId: userProfiles.userId, f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(inArray(userProfiles.userId, unique));
  return new Map(rows.map((r) => [r.userId, `${r.f ?? ''} ${r.l ?? ''}`.trim()]));
};

const tell = async (ticket: SupportTicket, title: string) => {
  try {
    const [u] = await db.select({ email: users.email, userType: users.userType }).from(users).where(eq(users.userId, ticket.requesterUserId)).limit(1);
    // Requesters read their request on their own site (section 2.2).
    const link = webLink(`/support/${ticket.ticketId}`, u?.userType);
    if (u) await emailService.sendTemplate({ to: u.email, template: 'support-update', data: { number: String(ticket.number), title, link } });
  } catch (error) {
    logger.error('Support email failed', { ticketId: ticket.ticketId, error: error instanceof Error ? error.message : String(error) });
  }
};

const event = (tx: Pick<typeof db, 'insert'>, ticketId: string, kind: string, actorUserId: string, extra: Partial<typeof supportTicketEvents.$inferInsert> = {}) =>
  tx.insert(supportTicketEvents).values({ ticketId, kind, actorUserId, ...extra });

// ---------------------------------------------------------------- requesters

export const openTicket = async (actor: Actor, input: { subject: string; description: string; category: (typeof TICKET_CATEGORIES)[number] }) => {
  const [{ open }] = await db
    .select({ open: sql<number>`count(*)::int` })
    .from(supportTickets)
    .where(and(eq(supportTickets.requesterUserId, actor.userId), inArray(supportTickets.status, OPEN)));
  if (open >= 10) throw new ValidationError('You already have 10 open requests. Reply to one of them instead');
  return db.transaction(async (tx) => {
    const [ticket] = await tx
      .insert(supportTickets)
      .values({ requesterUserId: actor.userId, subject: input.subject.trim(), description: input.description.trim(), category: input.category })
      .returning();
    await event(tx, ticket.ticketId, 'opened', actor.userId, { toStatus: 'open' });
    return ticket;
  });
};

const presentForRequester = async (ticket: SupportTicket) => {
  const events = await db
    .select()
    .from(supportTicketEvents)
    .where(and(eq(supportTicketEvents.ticketId, ticket.ticketId), eq(supportTicketEvents.visibility, 'public')))
    .orderBy(asc(supportTicketEvents.createdAt));
  return {
    ticketId: ticket.ticketId,
    number: ticket.number,
    subject: ticket.subject,
    description: ticket.description,
    category: ticket.category,
    status: ticket.status,
    outcome: ticket.outcome,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    resolvedAt: ticket.resolvedAt,
    // Support replies are shown as "Support", not by name.
    events: events.map((e) => ({ kind: e.kind, fromStatus: e.fromStatus, toStatus: e.toStatus, message: e.message, fromSupport: e.actorUserId !== ticket.requesterUserId, at: e.createdAt })),
  };
};

export const myTickets = async (actor: Actor) => {
  const rows = await db.select().from(supportTickets).where(eq(supportTickets.requesterUserId, actor.userId)).orderBy(desc(supportTickets.updatedAt)).limit(100);
  return rows.map((t) => ({ ticketId: t.ticketId, number: t.number, subject: t.subject, category: t.category, status: t.status, updatedAt: t.updatedAt }));
};

const ownTicket = async (actor: Actor, ticketId: string) => {
  const [t] = await db.select().from(supportTickets).where(eq(supportTickets.ticketId, ticketId)).limit(1);
  if (!t || t.requesterUserId !== actor.userId) throw new NotFoundError('Support request');
  return t;
};

export const myTicket = async (actor: Actor, ticketId: string) => presentForRequester(await ownTicket(actor, ticketId));

/** The requester replies. A reply to a ticket waiting on them puts it back in progress; a resolved ticket reopens. */
export const replyToMyTicket = async (actor: Actor, ticketId: string, message: string) => {
  const t = await ownTicket(actor, ticketId);
  if (t.status === 'closed') throw new ConflictError('This request is closed. Open a new one');
  const nextStatus: TicketStatus = t.status === 'waiting_on_requester' || t.status === 'resolved' ? (t.ownerUserId ? 'in_progress' : 'open') : t.status;
  await db.transaction(async (tx) => {
    await event(tx, ticketId, 'reply', actor.userId, { message: message.trim(), fromStatus: t.status !== nextStatus ? t.status : null, toStatus: t.status !== nextStatus ? nextStatus : null });
    await tx
      .update(supportTickets)
      .set({ status: nextStatus, outcome: nextStatus === t.status ? t.outcome : null, resolvedAt: nextStatus === t.status ? t.resolvedAt : null, updatedAt: new Date() })
      .where(eq(supportTickets.ticketId, ticketId));
  });
  return myTicket(actor, ticketId);
};

// ---------------------------------------------------------------- support staff

const requireAdmin = (actor: Actor) => {
  if (!isAdmin(actor)) throw new AuthorizationError('Only platform administrators work on support requests');
};

export const ticketQueue = async (actor: Actor, filter: { status?: TicketStatus | 'open_all'; ownerUserId?: string; unassigned?: boolean; mine?: boolean }) => {
  requireAdmin(actor);
  const status = filter.status ?? 'open_all';
  const rows = await db
    .select({ t: supportTickets, email: users.email })
    .from(supportTickets)
    .innerJoin(users, eq(users.userId, supportTickets.requesterUserId))
    .where(and(
      status === 'open_all' ? inArray(supportTickets.status, OPEN) : eq(supportTickets.status, status),
      ...(filter.unassigned ? [isNull(supportTickets.ownerUserId)] : []),
      ...(filter.mine ? [eq(supportTickets.ownerUserId, actor.userId)] : []),
      ...(filter.ownerUserId ? [eq(supportTickets.ownerUserId, filter.ownerUserId)] : []),
    ))
    .orderBy(sql`case ${supportTickets.priority} when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end`, asc(supportTickets.createdAt))
    .limit(300);
  const names = await nameOf(rows.flatMap((r) => [r.t.requesterUserId, r.t.ownerUserId]));
  return rows.map(({ t, email }) => ({
    ticketId: t.ticketId,
    number: t.number,
    subject: t.subject,
    category: t.category,
    priority: t.priority,
    status: t.status,
    requester: { userId: t.requesterUserId, name: names.get(t.requesterUserId) ?? null, email },
    owner: t.ownerUserId ? { userId: t.ownerUserId, name: names.get(t.ownerUserId) ?? null } : null,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  }));
};

export const ticketDetail = async (actor: Actor, ticketId: string) => {
  requireAdmin(actor);
  const [t] = await db.select().from(supportTickets).where(eq(supportTickets.ticketId, ticketId)).limit(1);
  if (!t) throw new NotFoundError('Support request');
  const events = await db.select().from(supportTicketEvents).where(eq(supportTicketEvents.ticketId, ticketId)).orderBy(asc(supportTicketEvents.createdAt));
  const names = await nameOf([t.requesterUserId, t.ownerUserId, ...events.map((e) => e.actorUserId)]);
  const [requester] = await db.select({ email: users.email, userType: users.userType }).from(users).where(eq(users.userId, t.requesterUserId)).limit(1);
  return {
    ...t,
    requester: { userId: t.requesterUserId, name: names.get(t.requesterUserId) ?? null, email: requester?.email, userType: requester?.userType },
    owner: t.ownerUserId ? { userId: t.ownerUserId, name: names.get(t.ownerUserId) ?? null } : null,
    events: events.map((e) => ({ ...e, actorName: e.actorUserId ? names.get(e.actorUserId) ?? null : null })),
  };
};

const loadForUpdate = async (ticketId: string) => {
  const [t] = await db.select().from(supportTickets).where(eq(supportTickets.ticketId, ticketId)).limit(1);
  if (!t) throw new NotFoundError('Support request');
  return t;
};

/** Every ticket gets an accountable owner: an active platform administrator. */
export const assignTicket = async (actor: Actor, ticketId: string, ownerUserId: string) => {
  requireAdmin(actor);
  const t = await loadForUpdate(ticketId);
  if (t.status === 'closed') throw new ConflictError('This request is closed');
  const [owner] = await db.select({ userType: users.userType, status: users.accountStatus }).from(users).where(eq(users.userId, ownerUserId)).limit(1);
  if (!owner || !['admin', 'super_admin'].includes(owner.userType) || owner.status !== 'active') {
    throw new ValidationError('The owner must be an active platform administrator');
  }
  const status: TicketStatus = t.status === 'open' ? 'in_progress' : t.status;
  await db.transaction(async (tx) => {
    await tx.update(supportTickets).set({ ownerUserId, status, updatedAt: new Date() }).where(eq(supportTickets.ticketId, ticketId));
    await event(tx, ticketId, 'assigned', actor.userId, { visibility: 'internal', message: `Owner: ${ownerUserId}`, fromStatus: t.status !== status ? t.status : null, toStatus: t.status !== status ? status : null });
  });
  return ticketDetail(actor, ticketId);
};

export const setTicketPriority = async (actor: Actor, ticketId: string, priority: (typeof TICKET_PRIORITIES)[number]) => {
  requireAdmin(actor);
  const t = await loadForUpdate(ticketId);
  if (t.priority === priority) return ticketDetail(actor, ticketId);
  await db.transaction(async (tx) => {
    await tx.update(supportTickets).set({ priority, updatedAt: new Date() }).where(eq(supportTickets.ticketId, ticketId));
    await event(tx, ticketId, 'priority', actor.userId, { visibility: 'internal', message: `${t.priority} → ${priority}` });
  });
  return ticketDetail(actor, ticketId);
};

/** A reply to the requester (public) or a note for support staff (internal). */
export const supportMessage = async (actor: Actor, ticketId: string, input: { message: string; internal?: boolean; waitForRequester?: boolean }) => {
  requireAdmin(actor);
  const t = await loadForUpdate(ticketId);
  if (t.status === 'closed') throw new ConflictError('This request is closed');
  const internal = Boolean(input.internal);
  const status: TicketStatus = !internal && input.waitForRequester ? 'waiting_on_requester' : t.status;
  await db.transaction(async (tx) => {
    await event(tx, ticketId, internal ? 'note' : 'reply', actor.userId, {
      visibility: internal ? 'internal' : 'public',
      message: input.message.trim(),
      fromStatus: status !== t.status ? t.status : null,
      toStatus: status !== t.status ? status : null,
    });
    await tx.update(supportTickets).set({ status, updatedAt: new Date() }).where(eq(supportTickets.ticketId, ticketId));
  });
  if (!internal) void tell(t, 'Support replied');
  return ticketDetail(actor, ticketId);
};

/** Resolving needs an owner and an outcome the requester can read. Closing is final. */
export const resolveTicket = async (actor: Actor, ticketId: string, input: { outcome: string; close?: boolean }) => {
  requireAdmin(actor);
  const t = await loadForUpdate(ticketId);
  if (t.status === 'closed') throw new ConflictError('This request is already closed');
  if (!t.ownerUserId) throw new ValidationError('Assign an owner before resolving');
  if (!input.outcome?.trim()) throw new ValidationError('Write the outcome for the requester');
  const status: TicketStatus = input.close ? 'closed' : 'resolved';
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx.update(supportTickets).set({ status, outcome: input.outcome.trim(), resolvedAt: now, updatedAt: now }).where(eq(supportTickets.ticketId, ticketId));
    await event(tx, ticketId, status, actor.userId, { message: input.outcome.trim(), fromStatus: t.status, toStatus: status });
  });
  void tell(t, status === 'closed' ? 'Your request was closed' : 'Your request was resolved');
  return ticketDetail(actor, ticketId);
};

/** Counts for the admin overview. */
export const ticketCounts = async () => {
  const [row] = await db
    .select({
      open: sql<number>`count(*) filter (where ${supportTickets.status} in ('open', 'in_progress', 'waiting_on_requester'))::int`,
      unassigned: sql<number>`count(*) filter (where ${supportTickets.status} in ('open', 'in_progress', 'waiting_on_requester') and ${supportTickets.ownerUserId} is null)::int`,
      urgent: sql<number>`count(*) filter (where ${supportTickets.status} in ('open', 'in_progress', 'waiting_on_requester') and ${supportTickets.priority} = 'urgent')::int`,
    })
    .from(supportTickets);
  return row;
};
