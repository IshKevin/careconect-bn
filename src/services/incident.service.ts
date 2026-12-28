import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  safetyIncidentEvents,
  safetyIncidents,
  userProfiles,
  users,
  INCIDENT_CATEGORIES,
  INCIDENT_SEVERITIES,
  type IncidentStatus,
  type SafetyIncident,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { emailService } from './email.service';
import { webLink } from './site-url';

// AD11: safety incidents. Clinicians, facility staff and admins report them; a platform admin
// triages each one to an accountable owner (an active platform admin). The incident then moves
// investigating → actions pending → resolved (root cause and resolution required) → closed, and
// every step, note and owner change is kept. Major and critical incidents alert all platform admins.

type Actor = { userId: string; userType: string };
const isAdmin = (a: Actor) => a.userType === 'admin' || a.userType === 'super_admin';
const REPORTERS = ['doctor', 'nurse', 'staff', 'admin', 'super_admin'];

const FLOW: Record<IncidentStatus, IncidentStatus[]> = {
  reported: ['investigating'],
  investigating: ['actions_pending', 'resolved'],
  actions_pending: ['investigating', 'resolved'],
  resolved: ['investigating', 'closed'],
  closed: [],
};

export interface IncidentInput {
  title: string;
  description: string;
  category: (typeof INCIDENT_CATEGORIES)[number];
  severity: (typeof INCIDENT_SEVERITIES)[number];
  patientUserId?: string;
  sourceKind?: string;
  sourceRef?: string;
  occurredAt?: string;
  ownerUserId?: string;
}

const assertOwner = async (ownerUserId: string) => {
  const [owner] = await db.select({ userType: users.userType, status: users.accountStatus }).from(users).where(eq(users.userId, ownerUserId)).limit(1);
  if (!owner || !['admin', 'super_admin'].includes(owner.userType) || owner.status !== 'active') {
    throw new ValidationError('The owner must be an active platform administrator');
  }
};

const alertAdmins = async (incident: SafetyIncident) => {
  try {
    const admins = await db
      .select({ email: users.email })
      .from(users)
      .where(and(inArray(users.userType, ['admin', 'super_admin']), eq(users.accountStatus, 'active')));
    const link = webLink(`/admin/incidents/${incident.incidentId}`);
    await Promise.all(admins.map((a) =>
      emailService.sendTemplate({ to: a.email, template: 'incident-alert', data: { number: String(incident.number), severity: incident.severity, link } })));
  } catch (error) {
    logger.error('Incident alert failed', { incidentId: incident.incidentId, error: error instanceof Error ? error.message : String(error) });
  }
};

const record = (tx: Pick<typeof db, 'insert'>, incidentId: string, kind: string, actorUserId: string, extra: Partial<typeof safetyIncidentEvents.$inferInsert> = {}) =>
  tx.insert(safetyIncidentEvents).values({ incidentId, kind, actorUserId, ...extra });

export const reportIncident = async (actor: Actor, input: IncidentInput) => {
  if (!REPORTERS.includes(actor.userType)) throw new AuthorizationError('Only clinicians, facility staff and administrators report safety incidents');
  if (input.ownerUserId && !isAdmin(actor)) throw new AuthorizationError('Only administrators assign an owner');
  if (input.ownerUserId) await assertOwner(input.ownerUserId);
  if (input.occurredAt && new Date(input.occurredAt) > new Date()) throw new ValidationError('The incident cannot have happened in the future');
  if (input.patientUserId) {
    const [p] = await db.select({ t: users.userType }).from(users).where(eq(users.userId, input.patientUserId)).limit(1);
    if (p?.t !== 'patient') throw new ValidationError('The linked person is not a patient');
  }
  const status: IncidentStatus = input.ownerUserId ? 'investigating' : 'reported';
  const incident = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(safetyIncidents)
      .values({
        title: input.title.trim(),
        description: input.description.trim(),
        category: input.category,
        severity: input.severity,
        status,
        ownerUserId: input.ownerUserId ?? null,
        reportedBy: actor.userId,
        patientUserId: input.patientUserId ?? null,
        sourceKind: input.sourceKind ?? null,
        sourceRef: input.sourceRef ?? null,
        occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
      })
      .returning();
    await record(tx, row.incidentId, 'reported', actor.userId, { toStatus: 'reported' });
    if (input.ownerUserId) await record(tx, row.incidentId, 'owner_assigned', actor.userId, { fromStatus: 'reported', toStatus: 'investigating', note: `Owner: ${input.ownerUserId}` });
    return row;
  });
  if (incident.severity === 'major' || incident.severity === 'critical') void alertAdmins(incident);
  return incident;
};

/** What a reporter who is not an admin sees of their own reports: progress, not the investigation. */
export const myReportedIncidents = async (actor: Actor) =>
  db
    .select({
      incidentId: safetyIncidents.incidentId,
      number: safetyIncidents.number,
      title: safetyIncidents.title,
      category: safetyIncidents.category,
      severity: safetyIncidents.severity,
      status: safetyIncidents.status,
      createdAt: safetyIncidents.createdAt,
      resolvedAt: safetyIncidents.resolvedAt,
    })
    .from(safetyIncidents)
    .where(eq(safetyIncidents.reportedBy, actor.userId))
    .orderBy(desc(safetyIncidents.createdAt))
    .limit(100);

const requireAdmin = (actor: Actor) => {
  if (!isAdmin(actor)) throw new AuthorizationError('Only platform administrators manage safety incidents');
};

export const listIncidents = async (actor: Actor, filter: { status?: IncidentStatus | 'open'; severity?: string; mine?: boolean }) => {
  requireAdmin(actor);
  const status = filter.status ?? 'open';
  const rows = await db
    .select()
    .from(safetyIncidents)
    .where(and(
      status === 'open' ? inArray(safetyIncidents.status, ['reported', 'investigating', 'actions_pending']) : eq(safetyIncidents.status, status),
      ...(filter.severity ? [eq(safetyIncidents.severity, filter.severity as SafetyIncident['severity'])] : []),
      ...(filter.mine ? [eq(safetyIncidents.ownerUserId, actor.userId)] : []),
    ))
    .orderBy(sql`case ${safetyIncidents.severity} when 'critical' then 0 when 'major' then 1 when 'moderate' then 2 else 3 end`, asc(safetyIncidents.createdAt))
    .limit(300);
  const ids = [...new Set(rows.flatMap((r) => [r.ownerUserId, r.reportedBy]).filter(Boolean))] as string[];
  const names = ids.length
    ? new Map((await db.select({ id: userProfiles.userId, f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(inArray(userProfiles.userId, ids))).map((p) => [p.id, `${p.f ?? ''} ${p.l ?? ''}`.trim()]))
    : new Map<string, string>();
  // The list carries no description or patient link; those are read (and audited) one incident at a time.
  return rows.map((r) => ({
    incidentId: r.incidentId,
    number: r.number,
    title: r.title,
    category: r.category,
    severity: r.severity,
    status: r.status,
    owner: r.ownerUserId ? { userId: r.ownerUserId, name: names.get(r.ownerUserId) ?? null } : null,
    reportedBy: r.reportedBy ? { userId: r.reportedBy, name: names.get(r.reportedBy) ?? null } : null,
    hasPatient: Boolean(r.patientUserId),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }));
};

export const getIncident = async (actor: Actor, incidentId: string) => {
  requireAdmin(actor);
  const [incident] = await db.select().from(safetyIncidents).where(eq(safetyIncidents.incidentId, incidentId)).limit(1);
  if (!incident) throw new NotFoundError('Incident');
  const events = await db.select().from(safetyIncidentEvents).where(eq(safetyIncidentEvents.incidentId, incidentId)).orderBy(asc(safetyIncidentEvents.createdAt));
  const ids = [...new Set([incident.ownerUserId, incident.reportedBy, incident.patientUserId, ...events.map((e) => e.actorUserId)].filter(Boolean))] as string[];
  const names = new Map((await db.select({ id: userProfiles.userId, f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(inArray(userProfiles.userId, ids))).map((p) => [p.id, `${p.f ?? ''} ${p.l ?? ''}`.trim()]));
  return {
    ...incident,
    ownerName: incident.ownerUserId ? names.get(incident.ownerUserId) ?? null : null,
    reportedByName: incident.reportedBy ? names.get(incident.reportedBy) ?? null : null,
    // Owner decision (29 Dec 2026): platform admins handle incidents in full. The route audits this read with
    // the patient as subject (auditRead + res.locals.auditSubjectUserId), so it shows in the owner feed.
    patientName: incident.patientUserId ? names.get(incident.patientUserId) ?? null : null,
    events: events.map((e) => ({ ...e, actorName: e.actorUserId ? names.get(e.actorUserId) ?? null : null })),
  };
};

const load = async (incidentId: string) => {
  const [incident] = await db.select().from(safetyIncidents).where(eq(safetyIncidents.incidentId, incidentId)).limit(1);
  if (!incident) throw new NotFoundError('Incident');
  return incident;
};

/** Assigning (or changing) the accountable owner. A reported incident starts its investigation. */
export const assignIncidentOwner = async (actor: Actor, incidentId: string, input: { ownerUserId: string; note?: string }) => {
  requireAdmin(actor);
  const incident = await load(incidentId);
  if (incident.status === 'closed') throw new ConflictError('This incident is closed');
  await assertOwner(input.ownerUserId);
  if (incident.ownerUserId && !input.note?.trim()) throw new ValidationError('Say why the owner changes');
  const status: IncidentStatus = incident.status === 'reported' ? 'investigating' : incident.status;
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(safetyIncidents)
      .set({ ownerUserId: input.ownerUserId, status, updatedAt: new Date() })
      .where(and(eq(safetyIncidents.incidentId, incidentId), eq(safetyIncidents.status, incident.status)))
      .returning({ id: safetyIncidents.incidentId });
    if (!row) throw new ConflictError('Someone else changed this incident. Refresh and try again');
    await record(tx, incidentId, 'owner_assigned', actor.userId, {
      fromStatus: status !== incident.status ? incident.status : null,
      toStatus: status !== incident.status ? status : null,
      note: [`Owner: ${input.ownerUserId}`, input.note?.trim()].filter(Boolean).join('. '),
    });
  });
  return getIncident(actor, incidentId);
};

export const addIncidentNote = async (actor: Actor, incidentId: string, note: string) => {
  requireAdmin(actor);
  const incident = await load(incidentId);
  if (incident.status === 'closed') throw new ConflictError('This incident is closed');
  await record(db, incidentId, 'note', actor.userId, { note: note.trim() });
  await db.update(safetyIncidents).set({ updatedAt: new Date() }).where(eq(safetyIncidents.incidentId, incidentId));
  return getIncident(actor, incidentId);
};

/**
 * Moves the incident along its flow. Only its owner (or a super admin) moves it. Resolving needs the
 * root cause and the resolution; reopening a resolved incident needs a reason. Closing is final.
 */
export const moveIncident = async (
  actor: Actor,
  incidentId: string,
  input: { to: IncidentStatus; note?: string; rootCause?: string; actions?: string; resolution?: string; severity?: SafetyIncident['severity'] },
) => {
  requireAdmin(actor);
  const incident = await load(incidentId);
  if (!FLOW[incident.status].includes(input.to)) throw new ConflictError(`An incident that is ${incident.status.replace(/_/g, ' ')} cannot move to ${input.to.replace(/_/g, ' ')}`);
  if (incident.ownerUserId !== actor.userId && actor.userType !== 'super_admin') {
    throw new AuthorizationError('Only the incident’s owner moves it on. Ask them, or reassign it');
  }
  const rootCause = input.rootCause?.trim() || incident.rootCause;
  const resolution = input.resolution?.trim() || incident.resolution;
  const actions = input.actions?.trim() || incident.actions;
  if (input.to === 'resolved' && (!rootCause || !resolution)) throw new ValidationError('Record the root cause and the resolution');
  if (input.to === 'actions_pending' && !actions) throw new ValidationError('Record the actions that are pending');
  if (incident.status === 'resolved' && input.to === 'investigating' && !input.note?.trim()) throw new ValidationError('Say why the incident is reopened');
  const now = new Date();
  const severityChanged = input.severity && input.severity !== incident.severity;
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(safetyIncidents)
      .set({
        status: input.to,
        rootCause,
        resolution,
        actions,
        severity: input.severity ?? incident.severity,
        resolvedAt: input.to === 'resolved' ? now : input.to === 'closed' ? incident.resolvedAt : null,
        updatedAt: now,
      })
      .where(and(eq(safetyIncidents.incidentId, incidentId), eq(safetyIncidents.status, incident.status)))
      .returning({ id: safetyIncidents.incidentId });
    if (!row) throw new ConflictError('Someone else changed this incident. Refresh and try again');
    await record(tx, incidentId, 'status', actor.userId, { fromStatus: incident.status, toStatus: input.to, note: input.note?.trim() || null });
    if (severityChanged) await record(tx, incidentId, 'severity', actor.userId, { note: `${incident.severity} → ${input.severity}` });
  });
  if (severityChanged && (input.severity === 'major' || input.severity === 'critical')) void alertAdmins({ ...incident, severity: input.severity });
  return getIncident(actor, incidentId);
};

export const incidentCounts = async () => {
  const rows = await db
    .select({ severity: safetyIncidents.severity, n: sql<number>`count(*)::int` })
    .from(safetyIncidents)
    .where(inArray(safetyIncidents.status, ['reported', 'investigating', 'actions_pending']))
    .groupBy(safetyIncidents.severity);
  const [{ untriaged }] = await db.select({ untriaged: sql<number>`count(*)::int` }).from(safetyIncidents).where(eq(safetyIncidents.status, 'reported'));
  return { open: Object.fromEntries(rows.map((r) => [r.severity, r.n])), untriaged };
};
