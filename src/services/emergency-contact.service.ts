import crypto from 'crypto';
import { and, asc, desc, eq, gt, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { patientEmergencyContacts, userProfiles, users } from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { emailService } from './email.service';
import { notifyAddress } from './notify.service';
import { smsConfigured } from './channels/sms';
import { webLink } from './site-url';

// PA05: a patient keeps up to MAX_CONTACTS emergency contacts. A contact is "verified" only after
// the contact person confirms through the emailed link; any change to the phone or email undoes that.
// Alerts (when they exist) must use only verified contacts: see listVerifiedContacts().

export const MAX_CONTACTS = 5;
const TOKEN_DAYS = 7;
const RESEND_MINUTES = 10;

const hashToken = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

const publicFields = {
  contactId: patientEmergencyContacts.contactId,
  name: patientEmergencyContacts.name,
  phone: patientEmergencyContacts.phone,
  email: patientEmergencyContacts.email,
  relationship: patientEmergencyContacts.relationship,
  isPrimary: patientEmergencyContacts.isPrimary,
  verificationStatus: patientEmergencyContacts.verificationStatus,
  verificationSentAt: patientEmergencyContacts.verificationSentAt,
  verifiedAt: patientEmergencyContacts.verifiedAt,
  createdAt: patientEmergencyContacts.createdAt,
  updatedAt: patientEmergencyContacts.updatedAt,
};

export interface ContactInput {
  name: string;
  phone: string;
  email?: string | null;
  relationship?: string | null;
  isPrimary?: boolean;
}

export const listContacts = (patientUserId: string) =>
  db
    .select(publicFields)
    .from(patientEmergencyContacts)
    .where(eq(patientEmergencyContacts.patientUserId, patientUserId))
    .orderBy(desc(patientEmergencyContacts.isPrimary), asc(patientEmergencyContacts.createdAt));

/** The only contacts an alert may use. */
export const listVerifiedContacts = (patientUserId: string) =>
  db
    .select(publicFields)
    .from(patientEmergencyContacts)
    .where(and(eq(patientEmergencyContacts.patientUserId, patientUserId), eq(patientEmergencyContacts.verificationStatus, 'verified')))
    .orderBy(desc(patientEmergencyContacts.isPrimary), asc(patientEmergencyContacts.createdAt));

const getOwned = async (patientUserId: string, contactId: string) => {
  const [contact] = await db
    .select()
    .from(patientEmergencyContacts)
    .where(and(eq(patientEmergencyContacts.contactId, contactId), eq(patientEmergencyContacts.patientUserId, patientUserId)))
    .limit(1);
  if (!contact) throw new NotFoundError('Emergency contact');
  return contact;
};

const assertNotSelf = async (patientUserId: string, input: { phone?: string; email?: string | null }) => {
  const [me] = await db.select({ email: users.email, phone: users.phoneNumber }).from(users).where(eq(users.userId, patientUserId)).limit(1);
  if (!me) throw new NotFoundError('User');
  if ((input.phone && input.phone === me.phone) || (input.email && input.email.toLowerCase() === me.email.toLowerCase())) {
    throw new ValidationError('An emergency contact must be someone else, not you');
  }
};

export const addContact = async (patientUserId: string, input: ContactInput) => {
  await assertNotSelf(patientUserId, input);

  return db.transaction(async (tx) => {
    // Lock the patient's row so two requests cannot both pass the limit check.
    await tx.execute(sql`SELECT 1 FROM users WHERE user_id = ${patientUserId} FOR UPDATE`);
    const existing = await tx
      .select({ contactId: patientEmergencyContacts.contactId, phone: patientEmergencyContacts.phone })
      .from(patientEmergencyContacts)
      .where(eq(patientEmergencyContacts.patientUserId, patientUserId));
    if (existing.length >= MAX_CONTACTS) {
      throw new ValidationError(`You can keep up to ${MAX_CONTACTS} emergency contacts. Remove one first.`);
    }
    if (existing.some((c) => c.phone === input.phone)) {
      throw new ConflictError('You already have an emergency contact with this phone number');
    }

    const makePrimary = input.isPrimary || existing.length === 0;
    if (makePrimary) {
      await tx.update(patientEmergencyContacts).set({ isPrimary: false }).where(eq(patientEmergencyContacts.patientUserId, patientUserId));
    }
    const [created] = await tx
      .insert(patientEmergencyContacts)
      .values({
        patientUserId,
        name: input.name,
        phone: input.phone,
        email: input.email?.toLowerCase() || null,
        relationship: input.relationship || null,
        isPrimary: makePrimary,
      })
      .returning(publicFields);
    return created;
  });
};

export const updateContact = async (patientUserId: string, contactId: string, input: Partial<ContactInput>) => {
  const current = await getOwned(patientUserId, contactId);
  await assertNotSelf(patientUserId, input);

  const email = input.email === undefined ? current.email : input.email?.toLowerCase() || null;
  const phone = input.phone ?? current.phone;
  const reachChanged = email !== current.email || phone !== current.phone;

  return db.transaction(async (tx) => {
    if (input.phone && input.phone !== current.phone) {
      const [clash] = await tx
        .select({ id: patientEmergencyContacts.contactId })
        .from(patientEmergencyContacts)
        .where(and(eq(patientEmergencyContacts.patientUserId, patientUserId), eq(patientEmergencyContacts.phone, input.phone), ne(patientEmergencyContacts.contactId, contactId)))
        .limit(1);
      if (clash) throw new ConflictError('You already have an emergency contact with this phone number');
    }
    if (input.isPrimary === true) {
      await tx.update(patientEmergencyContacts).set({ isPrimary: false }).where(eq(patientEmergencyContacts.patientUserId, patientUserId));
    }
    if (input.isPrimary === false && current.isPrimary) {
      throw new ValidationError('Choose another contact as primary instead');
    }

    const [updated] = await tx
      .update(patientEmergencyContacts)
      .set({
        name: input.name ?? current.name,
        phone,
        email,
        relationship: input.relationship === undefined ? current.relationship : input.relationship || null,
        isPrimary: input.isPrimary === true ? true : current.isPrimary,
        // A new number or address has not been confirmed by anyone yet.
        ...(reachChanged
          ? { verificationStatus: 'unverified' as const, verificationTokenHash: null, verificationSentAt: null, verifiedAt: null }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(patientEmergencyContacts.contactId, contactId))
      .returning(publicFields);
    return updated;
  });
};

export const removeContact = async (patientUserId: string, contactId: string) => {
  const current = await getOwned(patientUserId, contactId);
  await db.transaction(async (tx) => {
    await tx.delete(patientEmergencyContacts).where(eq(patientEmergencyContacts.contactId, contactId));
    if (current.isPrimary) {
      // The oldest remaining contact becomes primary.
      const [next] = await tx
        .select({ contactId: patientEmergencyContacts.contactId })
        .from(patientEmergencyContacts)
        .where(eq(patientEmergencyContacts.patientUserId, patientUserId))
        .orderBy(asc(patientEmergencyContacts.createdAt))
        .limit(1);
      if (next) await tx.update(patientEmergencyContacts).set({ isPrimary: true }).where(eq(patientEmergencyContacts.contactId, next.contactId));
    }
  });
  return { removed: true };
};

/** Emails the contact a link to confirm. Returns the link only outside production, for testing. */
export const sendVerification = async (patientUserId: string, contactId: string) => {
  const contact = await getOwned(patientUserId, contactId);
  if (!contact.email && !(contact.phone && smsConfigured())) {
    throw new ValidationError('Add an email address for this contact first. They confirm by email.');
  }
  if (contact.verificationStatus === 'verified') {
    throw new ValidationError('This contact has already confirmed');
  }
  if (contact.verificationSentAt && Date.now() - contact.verificationSentAt.getTime() < RESEND_MINUTES * 60_000) {
    throw new ValidationError(`A link was sent less than ${RESEND_MINUTES} minutes ago. Please wait before sending another.`);
  }

  const token = crypto.randomBytes(32).toString('hex');
  // A new link replaces any earlier one. Conditional, so a contact who confirmed meanwhile stays confirmed.
  const [updated] = await db
    .update(patientEmergencyContacts)
    .set({ verificationStatus: 'pending', verificationTokenHash: hashToken(token), verificationSentAt: new Date(), updatedAt: new Date() })
    .where(and(eq(patientEmergencyContacts.contactId, contactId), ne(patientEmergencyContacts.verificationStatus, 'verified')))
    .returning(publicFields);
  if (!updated) throw new ConflictError('This contact has already confirmed');

  const [profile] = await db
    .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, patientUserId))
    .limit(1);
  const patientName = profile ? `${profile.firstName} ${profile.lastName}`.trim() : 'An IsanoMed patient';
  const link = webLink(`/emergency-contact?token=${encodeURIComponent(token)}`);
  // By email when there is one; otherwise by text message (NT02).
  const sent = contact.email
    ? await emailService.sendTemplate({ to: contact.email, template: 'emergency-contact-verify', data: { patientName, link } })
    : ['accepted'].includes(
        (await notifyAddress({ channel: 'sms', to: contact.phone!, label: contact.name, template: 'emergency-contact-verify', data: { patientName, link }, dedupeKey: `contact-verify:${contactId}:${Date.now()}`, sendNow: true })).status,
      );

  return { contact: updated, emailSent: sent, ...(config.env === 'production' ? {} : { devLink: link }) };
};

const findByToken = async (token: string) => {
  const [contact] = await db
    .select({ ...publicFields, patientUserId: patientEmergencyContacts.patientUserId })
    .from(patientEmergencyContacts)
    .where(
      and(
        eq(patientEmergencyContacts.verificationTokenHash, hashToken(token)),
        eq(patientEmergencyContacts.verificationStatus, 'pending'),
        gt(patientEmergencyContacts.verificationSentAt, new Date(Date.now() - TOKEN_DAYS * 86_400_000)),
      ),
    )
    .limit(1);
  if (!contact) throw new ValidationError('This link is invalid, already used or expired. Ask the person to send a new one.');
  return contact;
};

/** What the contact sees before deciding: the patient's first name only. */
export const describeInvitation = async (token: string) => {
  const contact = await findByToken(token);
  const [profile] = await db
    .select({ firstName: userProfiles.firstName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, contact.patientUserId))
    .limit(1);
  return { contactName: contact.name, patientFirstName: profile?.firstName ?? 'An IsanoMed patient', relationship: contact.relationship };
};

export const respondToInvitation = async (token: string, decision: 'confirm' | 'decline') => {
  const contact = await findByToken(token);
  const [updated] = await db
    .update(patientEmergencyContacts)
    .set({
      verificationStatus: decision === 'confirm' ? 'verified' : 'declined',
      verifiedAt: decision === 'confirm' ? new Date() : null,
      verificationTokenHash: null,
      updatedAt: new Date(),
    })
    // Single use: only a row still pending with this token is changed.
    .where(and(eq(patientEmergencyContacts.contactId, contact.contactId), eq(patientEmergencyContacts.verificationStatus, 'pending')))
    .returning({ verificationStatus: patientEmergencyContacts.verificationStatus });
  if (!updated) throw new ValidationError('This link has already been used.');
  return { status: updated.verificationStatus };
};
