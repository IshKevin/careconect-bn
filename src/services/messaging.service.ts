import { and, asc, count, desc, eq, isNull, ne } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { appointments, careTeam, doctors, messageThreads, messages, users } from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import { notify } from './notify.service';
import { assertVerified, nameOf } from './professional.service';
import type { Actor } from './clinical-case.service';

// CL16 / PC06: messages between a patient and a clinician who cares for them. Every thread belongs
// to exactly one patient and one clinician. Email notifications say only that a message is waiting.

type Thread = typeof messageThreads.$inferSelect;

/** Clinicians the patient may write to: doctors they have seen or booked, and their care team. */
export const myClinicians = async (patientUserId: string) => {
  const fromAppointments = await db
    .selectDistinct({ userId: doctors.userId })
    .from(appointments)
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .where(eq(appointments.patientId, patientUserId));
  const fromTeam = await db
    .selectDistinct({ userId: careTeam.clinicianUserId })
    .from(careTeam)
    .where(and(eq(careTeam.patientUserId, patientUserId), isNull(careTeam.endedAt)));
  const ids = [...new Set([...fromAppointments, ...fromTeam].map((r) => r.userId))];
  const out = [];
  for (const id of ids) {
    const [u] = await db.select({ userType: users.userType, status: users.accountStatus }).from(users).where(eq(users.userId, id)).limit(1);
    if (u?.status === 'active') out.push({ userId: id, name: await nameOf(id), profession: u.userType });
  }
  return out;
};

const participant = (t: Thread, userId: string) => t.patientUserId === userId || t.clinicianUserId === userId;

const threadOr404 = async (threadId: string, actor: Actor) => {
  const [t] = await db.select().from(messageThreads).where(eq(messageThreads.threadId, threadId)).limit(1);
  if (!t || !participant(t, actor.userId)) throw new NotFoundError('Conversation');
  return t;
};

export const startThread = async (actor: Actor, input: { patientUserId?: string; clinicianUserId?: string; subject: string; body: string; caseId?: string }) => {
  let patientUserId: string;
  let clinicianUserId: string;
  if (actor.userType === 'patient') {
    patientUserId = actor.userId;
    clinicianUserId = input.clinicianUserId ?? '';
    if (!(await myClinicians(patientUserId)).some((c) => c.userId === clinicianUserId)) {
      throw new AuthorizationError('You can only write to clinicians who care for you');
    }
  } else {
    await assertVerified(actor, ['doctor', 'nurse']);
    patientUserId = input.patientUserId ?? '';
    clinicianUserId = actor.userId;
    if (!(await canReadMedicalRecord(actor, patientUserId))) throw new AuthorizationError('You do not care for this patient');
  }
  const [t] = await db
    .insert(messageThreads)
    .values({ patientUserId, clinicianUserId, subject: input.subject, caseId: input.caseId ?? null })
    .returning();
  await send(actor, t, input.body);
  return getThread(actor, t.threadId);
};

const send = async (actor: Actor, t: Thread, body: string) => {
  const [m] = await db.insert(messages).values({ threadId: t.threadId, senderUserId: actor.userId, body }).returning({ messageId: messages.messageId });
  await db.update(messageThreads).set({ lastMessageAt: new Date() }).where(eq(messageThreads.threadId, t.threadId));
  const recipient = actor.userId === t.patientUserId ? t.clinicianUserId : t.patientUserId;
  const path = `/${recipient === t.patientUserId ? 'patient' : 'clinical'}/messages/${t.threadId}`;
  // The notice says only that a message is waiting; the text stays in the app.
  void notify({
    userId: recipient,
    template: 'new-message',
    data: { senderName: (await nameOf(actor.userId)) ?? 'Someone', link: `${config.frontendUrl}${path}` },
    link: path,
    dedupeKey: `new-message:${m.messageId}`,
  }).catch((error: unknown) => logger.error('New-message notice failed', { error: error instanceof Error ? error.message : String(error) }));
};

export const reply = async (actor: Actor, threadId: string, input: { body: string }) => {
  const t = await threadOr404(threadId, actor);
  if (t.closedAt) throw new ConflictError('This conversation is closed. Start a new one');
  // A clinician who has left the patient's care cannot keep writing.
  if (actor.userId === t.clinicianUserId && !(await canReadMedicalRecord(actor, t.patientUserId))) {
    throw new AuthorizationError('You no longer care for this patient');
  }
  await send(actor, t, input.body);
  return getThread(actor, threadId);
};

export const closeThread = async (actor: Actor, threadId: string) => {
  const t = await threadOr404(threadId, actor);
  if (actor.userId !== t.clinicianUserId) throw new AuthorizationError('Only the clinician closes a conversation');
  await db.update(messageThreads).set({ closedAt: new Date() }).where(and(eq(messageThreads.threadId, threadId), isNull(messageThreads.closedAt)));
  return getThread(actor, threadId);
};

/** Opening a conversation marks the other person's messages as read. */
export const getThread = async (actor: Actor, threadId: string) => {
  const t = await threadOr404(threadId, actor);
  await db
    .update(messages)
    .set({ readAt: new Date() })
    .where(and(eq(messages.threadId, threadId), ne(messages.senderUserId, actor.userId), isNull(messages.readAt)));
  const rows = await db.select().from(messages).where(eq(messages.threadId, threadId)).orderBy(asc(messages.createdAt));
  return {
    threadId: t.threadId,
    subject: t.subject,
    caseId: t.caseId,
    patient: { userId: t.patientUserId, name: await nameOf(t.patientUserId) },
    clinician: { userId: t.clinicianUserId, name: await nameOf(t.clinicianUserId) },
    closedAt: t.closedAt,
    messages: rows.map((m) => ({ messageId: m.messageId, fromMe: m.senderUserId === actor.userId, body: m.body, createdAt: m.createdAt, readAt: m.readAt })),
  };
};

export const listThreads = async (actor: Actor) => {
  const mine = actor.userType === 'patient' ? eq(messageThreads.patientUserId, actor.userId) : eq(messageThreads.clinicianUserId, actor.userId);
  const rows = await db.select().from(messageThreads).where(mine).orderBy(desc(messageThreads.lastMessageAt)).limit(200);
  return Promise.all(
    rows.map(async (t) => {
      const [unread] = await db
        .select({ n: count() })
        .from(messages)
        .where(and(eq(messages.threadId, t.threadId), ne(messages.senderUserId, actor.userId), isNull(messages.readAt)));
      return {
        threadId: t.threadId,
        subject: t.subject,
        with: actor.userType === 'patient' ? await nameOf(t.clinicianUserId) : await nameOf(t.patientUserId),
        patientUserId: t.patientUserId,
        lastMessageAt: t.lastMessageAt,
        closed: t.closedAt !== null,
        unread: unread.n,
      };
    }),
  );
};
