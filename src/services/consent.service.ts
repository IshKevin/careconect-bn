import { publishEvent } from './events.service';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../config/database';
import { patientConsents, users } from '../db/schemas';
import { AuthorizationError, BaseError, NotFoundError, ValidationError } from '../utils/errors';
import { guardianScope } from './permission.service';

// PA06 / PF15 / PF16: consent per purpose. Each decision is stored as a new row, so the full
// history is kept; the newest row for a purpose is the patient's current choice.
// Services that do something only with consent call assertConsent() before they do it.

export const CONSENT_PURPOSES = {
  privacy_notice: {
    title: 'Privacy notice',
    description:
      'You have read how IsanoMed stores and uses your information, who can see it, and how to ask for a copy or a correction.',
    version: '2026-12',
    // Using the platform needs this acknowledgement. To stop, a patient deletes their account.
    withdrawable: false,
    enforced: 'Asked for during onboarding.',
  },
  telemedicine: {
    title: 'Video consultations',
    description:
      'You agree to see doctors by video call. A video consultation has limits: the doctor cannot examine you in person and may ask you to visit a facility.',
    version: '2026-12',
    withdrawable: true,
    enforced: 'Without it, neither you nor the doctor can start a video call.',
  },
  ai_assistance: {
    title: 'AI assistance',
    description:
      'Automated tools may help summarise what you enter (such as symptoms) for your doctor. A clinician always makes the decisions.',
    version: '2026-12',
    withdrawable: true,
    enforced: 'No AI feature uses your information without it.',
  },
  research_analytics: {
    title: 'Research and service improvement',
    description:
      'Your information may be used, with names and contact details removed, in approved research and to improve health services.',
    version: '2026-12',
    withdrawable: true,
    enforced: 'Your records are not included in research or analytics without it.',
  },
  marketing: {
    title: 'News and offers',
    description: 'IsanoMed may send you news about services. Appointment and security messages are sent either way.',
    version: '2026-12',
    withdrawable: true,
    enforced: 'No promotional messages are sent without it.',
  },
} as const;

export type ConsentPurpose = keyof typeof CONSENT_PURPOSES;
export const CONSENT_PURPOSE_KEYS = Object.keys(CONSENT_PURPOSES) as ConsentPurpose[];
export type ConsentDecision = 'granted' | 'withdrawn';

export class ConsentRequiredError extends BaseError {
  constructor(purpose: ConsentPurpose, message: string) {
    super(message, 403, 'CONSENT_REQUIRED', true, { purpose });
  }
}

interface Actor {
  userId: string;
  userType: string;
}

const latest = async (patientUserId: string, purpose: ConsentPurpose) => {
  const [row] = await db
    .select()
    .from(patientConsents)
    .where(and(eq(patientConsents.patientUserId, patientUserId), eq(patientConsents.purpose, purpose)))
    .orderBy(desc(patientConsents.recordedAt))
    .limit(1);
  return row ?? null;
};

export const hasConsent = async (patientUserId: string, purpose: ConsentPurpose): Promise<boolean> =>
  (await latest(patientUserId, purpose))?.status === 'granted';

export const assertConsent = async (patientUserId: string, purpose: ConsentPurpose, message?: string) => {
  if (!(await hasConsent(patientUserId, purpose))) {
    throw new ConsentRequiredError(purpose, message ?? `The patient has not agreed to: ${CONSENT_PURPOSES[purpose].title}`);
  }
};

/** Current choice for every purpose. needsReview: the patient agreed to an older wording. */
export const getConsentState = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(patientConsents)
    .where(eq(patientConsents.patientUserId, patientUserId))
    .orderBy(desc(patientConsents.recordedAt));

  return CONSENT_PURPOSE_KEYS.map((purpose) => {
    const definition = CONSENT_PURPOSES[purpose];
    const current = rows.find((row) => row.purpose === purpose);
    return {
      purpose,
      title: definition.title,
      description: definition.description,
      enforced: definition.enforced,
      withdrawable: definition.withdrawable,
      currentVersion: definition.version,
      status: current?.status ?? 'not_set',
      agreedVersion: current?.policyVersion ?? null,
      recordedAt: current?.recordedAt ?? null,
      needsReview: current?.status === 'granted' && current.policyVersion !== definition.version,
    };
  });
};

export const getConsentHistory = async (patientUserId: string) =>
  db
    .select({
      consentId: patientConsents.consentId,
      purpose: patientConsents.purpose,
      status: patientConsents.status,
      policyVersion: patientConsents.policyVersion,
      recordedAt: patientConsents.recordedAt,
    })
    .from(patientConsents)
    .where(eq(patientConsents.patientUserId, patientUserId))
    .orderBy(desc(patientConsents.recordedAt))
    .limit(200);

/** Only the patient records their own choices. */
export const recordConsent = async (
  actor: Actor,
  purpose: ConsentPurpose,
  decision: ConsentDecision,
  context: { ipAddress?: string; patientUserId?: string } = {},
) => {
  if (actor.userType !== 'patient') {
    throw new AuthorizationError('Only patients can record their own consent');
  }
  // PD10: a parent or guardian (full delegation) decides for the child they act for.
  const patientUserId = context.patientUserId ?? actor.userId;
  if (patientUserId !== actor.userId && (await guardianScope(actor.userId, patientUserId)) !== 'full') {
    throw new AuthorizationError('Only the patient or their guardian can record this consent');
  }
  const definition = CONSENT_PURPOSES[purpose];
  if (!definition) throw new NotFoundError('Consent purpose');
  if (decision === 'withdrawn' && !definition.withdrawable) {
    throw new ValidationError(`${definition.title} cannot be withdrawn. To stop using IsanoMed, delete your account from your profile.`);
  }

  const [user] = await db.select({ userType: users.userType }).from(users).where(eq(users.userId, patientUserId)).limit(1);
  if (!user || user.userType !== 'patient') throw new AuthorizationError('Only patients can record consent');

  const current = await latest(patientUserId, purpose);
  // Repeating the same decision on the same wording adds nothing to the history.
  if (current && current.status === decision && current.policyVersion === definition.version) {
    return (await getConsentState(patientUserId)).find((item) => item.purpose === purpose)!;
  }

  await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(patientConsents)
      .values({
        patientUserId,
        purpose,
        status: decision,
        policyVersion: definition.version,
        recordedBy: actor.userId,
        ipAddress: context.ipAddress,
      })
      .returning({ consentId: patientConsents.consentId });
    await publishEvent(
      {
        type: decision === 'granted' ? 'consent.granted' : 'consent.withdrawn',
        subjectId: row.consentId,
        data: { patientId: patientUserId, purpose, policyVersion: definition.version },
      },
      tx,
    );
  });

  return (await getConsentState(patientUserId)).find((item) => item.purpose === purpose)!;
};

/** Used by the demo seed: agree to every purpose on the current wording. */
export const grantAllForDemo = async (patientUserId: string) => {
  for (const purpose of CONSENT_PURPOSE_KEYS) {
    if (!(await hasConsent(patientUserId, purpose))) {
      await db.insert(patientConsents).values({
        patientUserId,
        purpose,
        status: 'granted',
        policyVersion: CONSENT_PURPOSES[purpose].version,
        recordedBy: patientUserId,
      });
    }
  }
};
