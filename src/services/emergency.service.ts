import { and, asc, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { beat, registerWorker } from './worker-heartbeat';
import {
  emergencyCaseEvents,
  emergencyCases,
  emergencyNotifications,
  emergencyResponders,
  emergencySignals,
  patientAllergies,
  patientEmergencyContacts,
  patientMedicalHistory,
  patientPreferences,
  patients,
  userProfiles,
  users,
  OPEN_CASE_STATUSES,
  type CaseLevel,
  type CaseLocation,
  type EmergencyCase,
  type SignalSource,
  type TriageLevel,
} from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError, isUniqueViolation } from '../utils/errors';
import { emailService } from './email.service';
import { notifyAddress } from './notify.service';
import { publishEvent } from './events.service';
import { getSettings } from './settings.service';
import { ageBandFor } from './clinical-content.service';
import { evaluate, higher, type Evaluation, type Facts } from './rules-engine.service';
import { assertDispatchConfirmed, caseDispatches, patientDispatchView } from './dispatch.service';

// Section 7: emergency cases.
//
// A signal is one thing that happened (SOS pressed, a warning sign ticked, a dangerous reading).
// Signals at watch level or above join the patient's one open case, or open one. A case's level
// only goes up while it is open: nothing, including the AI, can lower it (section 7.3).
//
// IsanoMed is not an ambulance or monitoring service (section 7.3). Responders are staff an admin
// has put on the roster; the patient is always told to call the emergency number themselves.

export const FALLBACK_EMERGENCY_ADVICE =
  'These can be signs of an emergency. Call 912 (SAMU ambulance) or go to the nearest hospital now. Do not wait for an online appointment.';

export const CLOSE_OUTCOMES = [
  'ambulance_dispatched',
  'advised_to_go_to_hospital',
  'reached_patient_safe',
  'could_not_reach',
  'false_alarm',
  'referred_to_doctor',
  'other',
] as const;
export type CloseOutcome = (typeof CLOSE_OUTCOMES)[number];

export const CANCEL_REASONS = ['pressed_by_mistake', 'feeling_better', 'got_help_elsewhere', 'other'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

const kigaliToday = () => new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);

export interface PatientProfile {
  ageBand: string;
  sex: string;
}

export const patientProfile = async (patientUserId: string): Promise<PatientProfile> => {
  const [row] = await db
    .select({ dateOfBirth: userProfiles.dateOfBirth, gender: userProfiles.gender })
    .from(userProfiles)
    .where(eq(userProfiles.userId, patientUserId))
    .limit(1);
  const gender = row?.gender;
  return {
    ageBand: ageBandFor(row?.dateOfBirth, kigaliToday()),
    sex: gender === 'female' || gender === 'male' || gender === 'other' ? gender : 'unknown',
  };
};

/** Replaces '912' in advice written for the default number with the configured one. */
const withNumber = (advice: string, emergencyNumber: string) => advice.replace(/\b912\b/g, emergencyNumber);

/** Advice for the highest matched rule, or the fallback emergency advice. */
export const adviceFor = (evaluation: Evaluation, level: TriageLevel, emergencyNumber: string): string | null => {
  const top = evaluation.matched.find((m) => m.level === level) ?? evaluation.matched[0];
  if (top) return withNumber(top.advice, emergencyNumber);
  if (level === 'emergency') return withNumber(FALLBACK_EMERGENCY_ADVICE, emergencyNumber);
  return null;
};

// ---------------------------------------------------------------------------
// Raising signals
// ---------------------------------------------------------------------------

export interface RaiseSignalInput {
  patientUserId: string;
  source: SignalSource;
  sourceRef?: string;
  idempotencyKey?: string;
  facts: Facts;
  evaluation: Evaluation;
  /** The lowest level this signal can have, whatever the rules say (SOS; rules unavailable). */
  floor?: TriageLevel;
  location?: CaseLocation | null;
}

export interface RaiseSignalResult {
  level: TriageLevel;
  caseId: string | null;
  duplicate: boolean;
}

const addEvent = (
  tx: Pick<typeof db, 'insert'>,
  caseId: string,
  type: string,
  actorUserId: string | null,
  data: Record<string, unknown> = {},
) => tx.insert(emergencyCaseEvents).values({ caseId, type, actorUserId, data });

/**
 * Records a signal and opens or joins the patient's open case. Repeating a call with the same
 * idempotency key returns the first result and changes nothing (EM07: retries after a lost
 * connection; section 7.3: duplicate submissions never create conflicting cases).
 */
export const raiseSignal = async (input: RaiseSignalInput): Promise<RaiseSignalResult> => {
  const level = higher(input.evaluation.level, input.floor ?? 'information');
  const signalRow = {
    patientUserId: input.patientUserId,
    source: input.source,
    sourceRef: input.sourceRef ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
    level,
    ruleSet: input.evaluation.ruleSet,
    matchedRules: input.evaluation.matched.map((m) => m.id),
    facts: input.facts,
  };

  const existing = async () => {
    if (!input.idempotencyKey) return null;
    const [row] = await db
      .select({ level: emergencySignals.level, caseId: emergencySignals.caseId })
      .from(emergencySignals)
      .where(and(eq(emergencySignals.patientUserId, input.patientUserId), eq(emergencySignals.idempotencyKey, input.idempotencyKey)))
      .limit(1);
    return row ? { level: row.level, caseId: row.caseId, duplicate: true } : null;
  };

  const first = await existing();
  if (first) return first;

  if (level === 'information') {
    // Nothing to act on. Kept only when an idempotency key makes the result worth remembering.
    if (input.idempotencyKey) await db.insert(emergencySignals).values(signalRow).onConflictDoNothing();
    return { level, caseId: null, duplicate: false };
  }
  const caseLevel = level as CaseLevel;

  // Two attempts: the second covers losing the race to open the patient's only open case.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const outcome = await db.transaction(async (tx) => {
        const [signal] = await tx.insert(emergencySignals).values(signalRow).onConflictDoNothing().returning({ signalId: emergencySignals.signalId });
        if (!signal) return null; // same idempotency key committed meanwhile

        const [open] = await tx
          .select()
          .from(emergencyCases)
          .where(and(eq(emergencyCases.patientUserId, input.patientUserId), inArray(emergencyCases.status, OPEN_CASE_STATUSES)))
          .for('update')
          .limit(1);

        if (open) {
          const raised = higher(open.level, caseLevel) !== open.level;
          await tx
            .update(emergencyCases)
            .set({
              ...(raised ? { level: caseLevel } : {}),
              ...(input.location ? { location: input.location } : {}),
              updatedAt: new Date(),
            })
            .where(eq(emergencyCases.caseId, open.caseId));
          await tx.update(emergencySignals).set({ caseId: open.caseId }).where(eq(emergencySignals.signalId, signal.signalId));
          await addEvent(tx, open.caseId, 'signal_added', null, { source: input.source, level, rules: signalRow.matchedRules });
          if (raised) await addEvent(tx, open.caseId, 'level_raised', null, { from: open.level, to: caseLevel });
          if (input.location) await addEvent(tx, open.caseId, 'location_added', input.patientUserId, { accuracyM: input.location.accuracyM });
          return { caseId: open.caseId, opened: false, raisedTo: raised ? caseLevel : null, previous: open };
        }

        const [created] = await tx
          .insert(emergencyCases)
          .values({ patientUserId: input.patientUserId, level: caseLevel, source: input.source, location: input.location ?? null })
          .returning();
        await tx.update(emergencySignals).set({ caseId: created.caseId }).where(eq(emergencySignals.signalId, signal.signalId));
        await addEvent(tx, created.caseId, 'opened', input.source === 'sos' ? input.patientUserId : null, {
          source: input.source,
          level: caseLevel,
          rules: signalRow.matchedRules,
          ruleSet: input.evaluation.ruleSet,
          location: Boolean(input.location),
        });
        await publishEvent(
          { type: 'alert.raised', subjectId: created.caseId, data: { patientId: input.patientUserId, level: caseLevel, source: input.source } },
          tx,
        );
        return { caseId: created.caseId, opened: true, raisedTo: caseLevel, previous: null as EmergencyCase | null };
      });

      if (!outcome) return (await existing()) ?? { level, caseId: null, duplicate: true };

      // Notify after commit, so a slow email provider never holds the case row locked.
      if (outcome.raisedTo) {
        await alertForLevel(outcome.caseId, input.patientUserId, outcome.raisedTo, outcome.previous).catch((error: unknown) => {
          logger.error('Emergency alerting failed', { caseId: outcome.caseId, error: error instanceof Error ? error.message : String(error) });
          return markAttention(outcome.caseId, 'alerting_failed');
        });
      }
      return { level, caseId: outcome.caseId, duplicate: false };
    } catch (error) {
      if (attempt === 1 && isUniqueViolation(error)) continue;
      throw error;
    }
  }
  throw new ConflictError('Could not record the emergency. Please try again.');
};

// ---------------------------------------------------------------------------
// Notifications and escalation (EM09, EM13)
// ---------------------------------------------------------------------------

const markAttention = (caseId: string, reason: string) =>
  db.update(emergencyCases).set({ needsAttention: reason, updatedAt: new Date() }).where(eq(emergencyCases.caseId, caseId));

const kigaliTime = (date: Date) =>
  `${date.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', dateStyle: 'medium', timeStyle: 'short' })} (Kigali time)`;

const mapLink = (location: CaseLocation | null | undefined) =>
  location ? `https://www.openstreetmap.org/?mlat=${location.latitude}&mlon=${location.longitude}#map=17/${location.latitude}/${location.longitude}` : '';

/** Sends one tier's alerts. Returns how many went to the provider. Never claims delivery. */
const notifyResponders = async (c: EmergencyCase, tier: 1 | 2): Promise<number> => {
  const responders = await db
    .select({ userId: users.userId, email: users.email, phone: users.phoneNumber, phoneVerified: users.phoneVerified, firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(emergencyResponders)
    .innerJoin(users, eq(users.userId, emergencyResponders.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(and(eq(emergencyResponders.tier, tier), eq(emergencyResponders.active, true), eq(users.accountStatus, 'active')));

  if (!responders.length) {
    await markAttention(c.caseId, tier === 1 ? 'no_responders' : 'no_escalation_responders');
    await addEvent(db, c.caseId, 'no_responders', null, { tier });
    return 0;
  }

  let accepted = 0;
  for (const r of responders) {
    const result = await emailService.sendTemplateTracked({
      to: r.email,
      template: 'emergency-responder-alert',
      data: { level: c.level, time: kigaliTime(c.createdAt), link: `${config.frontendUrl}/emergency/cases/${c.caseId}`, tier: String(tier) },
      idempotencyKey: `em-${c.caseId}-r-${r.userId}-t${tier}-${c.level}`,
    });
    if (result.status === 'accepted') accepted++;
    await db.insert(emergencyNotifications).values({
      caseId: c.caseId,
      recipientKind: 'responder',
      recipientRef: r.userId,
      recipientName: [r.firstName, r.lastName].filter(Boolean).join(' ') || r.email,
      address: r.email,
      escalationTier: tier,
      status: result.status,
      detail: result.reason ?? null,
      providerMessageId: result.providerMessageId ?? null,
    });
    // NT02: responders with a confirmed phone also get a text message.
    if (r.phone && r.phoneVerified) {
      const sms = await notifyAddress({
        channel: 'sms',
        to: r.phone,
        userId: r.userId,
        label: [r.firstName, r.lastName].filter(Boolean).join(' ') || r.email,
        template: 'emergency-responder-alert',
        data: { level: c.level, time: kigaliTime(c.createdAt), link: `${config.frontendUrl}/emergency/cases/${c.caseId}` },
        dedupeKey: `em-${c.caseId}-r-${r.userId}-t${tier}-${c.level}-sms`,
        sendNow: true,
      });
      if (sms.status === 'accepted') accepted++;
      if (sms.status !== 'skipped') {
        await db.insert(emergencyNotifications).values({
          caseId: c.caseId,
          recipientKind: 'responder',
          recipientRef: r.userId,
          recipientName: [r.firstName, r.lastName].filter(Boolean).join(' ') || r.email,
          channel: 'sms',
          address: r.phone,
          escalationTier: tier,
          status: sms.status === 'accepted' ? 'accepted' : 'failed',
          detail: sms.detail,
          providerMessageId: sms.providerMessageId,
        });
      }
    }
  }
  if (!accepted) await markAttention(c.caseId, 'delivery_failed');
  await addEvent(db, c.caseId, 'responders_notified', null, { tier, recipients: responders.length, accepted });
  return accepted;
};

/** EM09: only verified contacts, only if the patient allowed it, and never health details. */
const notifyContacts = async (c: EmergencyCase, emergencyNumber: string) => {
  const [prefs] = await db
    .select({ allowed: patientPreferences.notifyContactsInEmergency })
    .from(patientPreferences)
    .innerJoin(patients, eq(patients.patientId, patientPreferences.patientId))
    .where(eq(patients.userId, c.patientUserId))
    .limit(1);
  if (!prefs?.allowed) {
    await addEvent(db, c.caseId, 'contacts_not_notified', null, { reason: 'patient_has_not_allowed' });
    return;
  }

  const [profile] = await db
    .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, c.patientUserId))
    .limit(1);
  const patientName = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || 'An IsanoMed patient';

  const contacts = await db.select().from(patientEmergencyContacts).where(eq(patientEmergencyContacts.patientUserId, c.patientUserId));
  let failed = 0;
  for (const contact of contacts) {
    const base = { caseId: c.caseId, recipientKind: 'contact' as const, recipientRef: contact.contactId, recipientName: contact.name };
    if (contact.verificationStatus !== 'verified') {
      await db.insert(emergencyNotifications).values({ ...base, status: 'skipped', detail: 'contact_not_verified' });
      continue;
    }
    let reached = false;
    // NT02: a text message as well as (or instead of) email, so a contact with only a phone is alerted too.
    if (contact.phone) {
      const sms = await notifyAddress({
        channel: 'sms',
        to: contact.phone,
        label: contact.name,
        template: 'emergency-contact-alert',
        data: { patientName, time: kigaliTime(c.createdAt), emergencyNumber, link: mapLink(c.location) },
        dedupeKey: `em-${c.caseId}-c-${contact.contactId}-sms`,
        sendNow: true,
      });
      if (sms.status === 'accepted') reached = true;
      // With SMS switched off, a skipped text is worth showing only when email can't reach them either.
      if (sms.status !== 'skipped' || !contact.email) await db.insert(emergencyNotifications).values({
        ...base,
        channel: 'sms',
        address: contact.phone,
        status: sms.status === 'accepted' ? 'accepted' : sms.status === 'skipped' ? 'skipped' : 'failed',
        detail: sms.detail,
        providerMessageId: sms.providerMessageId,
      });
    }
    if (contact.email) {
      const result = await emailService.sendTemplateTracked({
        to: contact.email,
        template: 'emergency-contact-alert',
        data: { patientName, time: kigaliTime(c.createdAt), locationLink: mapLink(c.location), emergencyNumber },
        idempotencyKey: `em-${c.caseId}-c-${contact.contactId}`,
      });
      if (result.status === 'accepted') reached = true;
      await db.insert(emergencyNotifications).values({
        ...base,
        address: contact.email,
        status: result.status,
        detail: result.reason ?? null,
        providerMessageId: result.providerMessageId ?? null,
      });
    }
    if (!reached) failed++;
  }
  await addEvent(db, c.caseId, 'contacts_notified', null, { contacts: contacts.length, failed });
};

/**
 * Urgent and emergency cases alert tier-1 responders and start the escalation clock. Emergency
 * cases also alert the patient's contacts. Watch cases wait in the console.
 */
const alertForLevel = async (caseId: string, patientUserId: string, level: CaseLevel, previous: EmergencyCase | null) => {
  if (level === 'watch') return;
  const settings = await getSettings();
  const [c] = await db.select().from(emergencyCases).where(eq(emergencyCases.caseId, caseId)).limit(1);
  if (!c) return;

  const alreadyAlerted = previous && previous.escalationTier > 0;
  if (!alreadyAlerted && !c.acknowledgedAt) {
    await db
      .update(emergencyCases)
      .set({ escalationTier: 1, nextEscalationAt: new Date(Date.now() + settings.emergencyEscalationMinutes * 60_000), updatedAt: new Date() })
      .where(and(eq(emergencyCases.caseId, caseId), eq(emergencyCases.escalationTier, 0)));
    await notifyResponders(c, 1);
  } else if (previous && previous.level !== level && c.ownerUserId === null) {
    // Raised to a higher level while unowned: tell the tier already notified about the change.
    await notifyResponders(c, Math.min(Math.max(c.escalationTier, 1), 2) as 1 | 2);
  }
  if (level === 'emergency' && previous?.level !== 'emergency') await notifyContacts(c, settings.emergencyNumber);
  logger.warn(`Emergency case ${caseId} at level ${level}`, { patientUserId });
};

/**
 * EM13: an unacknowledged case moves to tier 2 when its time is up, and is flagged for attention
 * when tier 2 has not acknowledged either. Each case is claimed with a conditional update, so two
 * server instances never escalate the same case twice.
 */
export const escalateDueCases = async (): Promise<{ escalated: number; flagged: number }> => {
  const settings = await getSettings();
  const due = await db
    .select()
    .from(emergencyCases)
    .where(
      and(
        inArray(emergencyCases.status, ['open', 'escalated']),
        isNull(emergencyCases.acknowledgedAt),
        lte(emergencyCases.nextEscalationAt, new Date()),
      ),
    )
    .orderBy(asc(emergencyCases.nextEscalationAt))
    .limit(50);

  let escalated = 0;
  let flagged = 0;
  for (const c of due) {
    if (c.escalationTier >= 2) {
      const [claimed] = await db
        .update(emergencyCases)
        .set({ needsAttention: 'unacknowledged', nextEscalationAt: null, updatedAt: new Date() })
        .where(and(eq(emergencyCases.caseId, c.caseId), eq(emergencyCases.escalationTier, c.escalationTier), isNull(emergencyCases.acknowledgedAt)))
        .returning({ caseId: emergencyCases.caseId });
      if (claimed) {
        await addEvent(db, c.caseId, 'unacknowledged', null, { tier: c.escalationTier });
        flagged++;
      }
      continue;
    }
    const [claimed] = await db
      .update(emergencyCases)
      .set({
        escalationTier: 2,
        status: 'escalated',
        nextEscalationAt: new Date(Date.now() + settings.emergencyEscalationMinutes * 60_000),
        updatedAt: new Date(),
      })
      .where(and(eq(emergencyCases.caseId, c.caseId), eq(emergencyCases.escalationTier, c.escalationTier), isNull(emergencyCases.acknowledgedAt)))
      .returning();
    if (!claimed) continue;
    await addEvent(db, c.caseId, 'escalated', null, { from: c.escalationTier, to: 2, reason: 'not_acknowledged_in_time' });
    await publishEvent({
      type: 'alert.escalated',
      subjectId: c.caseId,
      dedupeKey: `alert.escalated:${c.caseId}:auto:2`,
      actor: { kind: 'system' },
      data: { patientId: c.patientUserId, tier: 2, automatic: true },
    });
    await notifyResponders(claimed, 2);
    escalated++;
  }
  return { escalated, flagged };
};

let timer: NodeJS.Timeout | null = null;

/** Started from index.ts. ESCALATION_INTERVAL_SECONDS=0 turns the worker off. */
export const startEscalationWorker = (intervalSeconds: number) => {
  if (timer || intervalSeconds <= 0) return;
  registerWorker('emergency-escalation', intervalSeconds * 1000);
  const run = () =>
    escalateDueCases()
      .then((r) => {
        beat('emergency-escalation', true);
        if (r.escalated || r.flagged) logger.warn('Emergency escalation run', r);
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        beat('emergency-escalation', false, message);
        logger.error('Emergency escalation run failed', { error: message });
      });
  timer = setInterval(run, intervalSeconds * 1000);
  timer.unref();
};

// ---------------------------------------------------------------------------
// Patient actions (EM07, EM10, EM14)
// ---------------------------------------------------------------------------

export interface LocationInput {
  latitude: number;
  longitude: number;
  accuracyM?: number;
  capturedAt?: string;
}

const toLocation = (input: LocationInput | undefined | null): CaseLocation | null => {
  if (!input) return null;
  const captured = input.capturedAt ? new Date(input.capturedAt) : new Date();
  return {
    latitude: input.latitude,
    longitude: input.longitude,
    accuracyM: input.accuracyM ?? null,
    capturedAt: Number.isNaN(captured.getTime()) ? new Date().toISOString() : captured.toISOString(),
    receivedAt: new Date().toISOString(),
  };
};

/** EM07: pressing SOS. Always an emergency, whether or not the rule set can be loaded. */
export const pressSos = async (patientUserId: string, input: { idempotencyKey: string; location?: LocationInput }) => {
  const facts: Facts = { 'sos.pressed': true };
  const evaluation = evaluate('redFlags', facts, await patientProfile(patientUserId));
  const result = await raiseSignal({
    patientUserId,
    source: 'sos',
    idempotencyKey: `sos-${input.idempotencyKey}`,
    facts,
    evaluation,
    floor: 'emergency',
    location: toLocation(input.location),
  });
  const settings = await getSettings();
  return {
    caseId: result.caseId,
    level: result.level,
    duplicate: result.duplicate,
    emergencyNumber: settings.emergencyNumber,
    advice: adviceFor(evaluation, 'emergency', settings.emergencyNumber),
  };
};

const ownCase = async (patientUserId: string, caseId: string) => {
  const [c] = await db
    .select()
    .from(emergencyCases)
    .where(and(eq(emergencyCases.caseId, caseId), eq(emergencyCases.patientUserId, patientUserId)))
    .limit(1);
  if (!c) throw new NotFoundError('Emergency');
  return c;
};

/** What the patient sees: never "delivered" unless the provider confirmed it. */
const patientView = async (c: EmergencyCase) => {
  const notes = await db
    .select({ kind: emergencyNotifications.recipientKind, name: emergencyNotifications.recipientName, status: emergencyNotifications.status, detail: emergencyNotifications.detail })
    .from(emergencyNotifications)
    .where(and(eq(emergencyNotifications.caseId, c.caseId), eq(emergencyNotifications.recipientKind, 'contact')))
    .orderBy(asc(emergencyNotifications.createdAt));
  return {
    caseId: c.caseId,
    level: c.level,
    status: c.status,
    source: c.source,
    createdAt: c.createdAt,
    acknowledged: c.acknowledgedAt !== null,
    acknowledgedAt: c.acknowledgedAt,
    closedAt: c.closedAt,
    outcome: c.outcome,
    cancelReason: c.cancelReason,
    locationShared: c.location !== null,
    // CC13: outside responders asked for help; "confirmed" only when the responder confirmed it.
    dispatches: await patientDispatchView(c.caseId),
    contacts: notes.map((n) => ({
      name: n.name,
      status: n.status === 'accepted' ? 'sent' : n.status, // sent = handed to the provider, delivery not yet confirmed
      detail: n.detail,
    })),
  };
};

export const listOwnCases = async (patientUserId: string) => {
  const rows = await db
    .select()
    .from(emergencyCases)
    .where(eq(emergencyCases.patientUserId, patientUserId))
    .orderBy(desc(emergencyCases.createdAt))
    .limit(50);
  return Promise.all(rows.map(patientView));
};

export const getOwnCase = async (patientUserId: string, caseId: string) => patientView(await ownCase(patientUserId, caseId));

/** EM10: location is optional; refusing it never blocks anything. */
export const addLocation = async (patientUserId: string, caseId: string, input: LocationInput) => {
  const c = await ownCase(patientUserId, caseId);
  if (!OPEN_CASE_STATUSES.includes(c.status)) throw new ConflictError('This emergency is closed');
  const location = toLocation(input)!;
  await db.update(emergencyCases).set({ location, updatedAt: new Date() }).where(eq(emergencyCases.caseId, caseId));
  await addEvent(db, caseId, 'location_added', patientUserId, { accuracyM: location.accuracyM });
  return getOwnCase(patientUserId, caseId);
};

/**
 * EM14: the patient can cancel until a responder takes the case. After that, the request is
 * recorded for the responder, who closes the case with an outcome.
 */
export const cancelOwnCase = async (patientUserId: string, caseId: string, input: { reason: CancelReason; notes?: string }) => {
  const c = await ownCase(patientUserId, caseId);
  if (!OPEN_CASE_STATUSES.includes(c.status)) throw new ConflictError('This emergency is already closed');

  if (c.acknowledgedAt) {
    await addEvent(db, caseId, 'patient_reported_safe', patientUserId, { reason: input.reason, notes: input.notes ?? null });
    return { ...(await getOwnCase(patientUserId, caseId)), cancelRequested: true };
  }
  const [updated] = await db
    .update(emergencyCases)
    .set({
      status: 'cancelled',
      cancelReason: input.reason,
      cancelNotes: input.notes ?? null,
      nextEscalationAt: null,
      closedAt: new Date(),
      closedBy: patientUserId,
      updatedAt: new Date(),
    })
    .where(and(eq(emergencyCases.caseId, caseId), isNull(emergencyCases.acknowledgedAt), inArray(emergencyCases.status, OPEN_CASE_STATUSES)))
    .returning();
  if (!updated) return cancelOwnCase(patientUserId, caseId, input); // acknowledged meanwhile
  await addEvent(db, caseId, 'cancelled', patientUserId, { reason: input.reason, notes: input.notes ?? null });
  await publishEvent({ type: 'alert.closed', subjectId: caseId, data: { patientId: patientUserId, status: 'cancelled', outcome: null } });
  return { ...(await patientView(updated)), cancelRequested: false };
};

// ---------------------------------------------------------------------------
// Responder console (EM12, EM13, EM15)
// ---------------------------------------------------------------------------

export const isResponder = async (userId: string, userType: string) => {
  if (userType === 'admin' || userType === 'super_admin') return true;
  const [row] = await db
    .select({ active: emergencyResponders.active })
    .from(emergencyResponders)
    .where(eq(emergencyResponders.userId, userId))
    .limit(1);
  return Boolean(row?.active);
};

const LEVEL_ORDER = sql`case ${emergencyCases.level} when 'emergency' then 0 when 'urgent' then 1 else 2 end`;

export const listCases = async (filters: { scope?: 'open' | 'closed' | 'all'; limit?: number }) => {
  const scope = filters.scope ?? 'open';
  const where =
    scope === 'open'
      ? inArray(emergencyCases.status, OPEN_CASE_STATUSES)
      : scope === 'closed'
        ? inArray(emergencyCases.status, ['resolved', 'cancelled'])
        : undefined;
  const rows = await db
    .select({
      c: emergencyCases,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
    })
    .from(emergencyCases)
    .leftJoin(userProfiles, eq(userProfiles.userId, emergencyCases.patientUserId))
    .where(where)
    .orderBy(...(scope === 'open' ? [LEVEL_ORDER, asc(emergencyCases.createdAt)] : [desc(emergencyCases.createdAt)]))
    .limit(Math.min(filters.limit ?? 100, 200));
  return rows.map(({ c, firstName, lastName }) => ({
    caseId: c.caseId,
    patientName: [firstName, lastName].filter(Boolean).join(' ') || 'Unknown patient',
    level: c.level,
    status: c.status,
    source: c.source,
    ownerUserId: c.ownerUserId,
    escalationTier: c.escalationTier,
    needsAttention: c.needsAttention,
    locationShared: c.location !== null,
    createdAt: c.createdAt,
    acknowledgedAt: c.acknowledgedAt,
    closedAt: c.closedAt,
  }));
};

const caseOr404 = async (caseId: string) => {
  const [c] = await db.select().from(emergencyCases).where(eq(emergencyCases.caseId, caseId)).limit(1);
  if (!c) throw new NotFoundError('Emergency');
  return c;
};

const nameOf = async (userId: string | null) => {
  if (!userId) return null;
  const [p] = await db
    .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, userId))
    .limit(1);
  return p ? `${p.firstName} ${p.lastName}`.trim() : null;
};

/** Full case for a responder, with the essentials needed to help the patient. */
export const getCase = async (caseId: string) => {
  const c = await caseOr404(caseId);
  const [person] = await db
    .select({
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      dateOfBirth: userProfiles.dateOfBirth,
      gender: userProfiles.gender,
      phone: users.phoneNumber,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .where(eq(users.userId, c.patientUserId))
    .limit(1);
  const [patient] = await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, c.patientUserId)).limit(1);
  const allergies = patient
    ? await db
        .select({ name: patientAllergies.allergenName, severity: patientAllergies.reactionSeverity, verification: patientAllergies.verificationStatus })
        .from(patientAllergies)
        .where(eq(patientAllergies.patientId, patient.patientId))
    : [];
  const conditions = patient
    ? await db
        .select({ name: patientMedicalHistory.conditionName, verification: patientMedicalHistory.verificationStatus })
        .from(patientMedicalHistory)
        .where(eq(patientMedicalHistory.patientId, patient.patientId))
    : [];
  const contacts = await db
    .select({
      name: patientEmergencyContacts.name,
      phone: patientEmergencyContacts.phone,
      relationship: patientEmergencyContacts.relationship,
      verified: sql<boolean>`${patientEmergencyContacts.verificationStatus} = 'verified'`,
    })
    .from(patientEmergencyContacts)
    .where(eq(patientEmergencyContacts.patientUserId, c.patientUserId));
  const signals = await db
    .select({
      source: emergencySignals.source,
      level: emergencySignals.level,
      ruleSet: emergencySignals.ruleSet,
      matchedRules: emergencySignals.matchedRules,
      facts: emergencySignals.facts,
      createdAt: emergencySignals.createdAt,
    })
    .from(emergencySignals)
    .where(eq(emergencySignals.caseId, caseId))
    .orderBy(asc(emergencySignals.createdAt));
  const events = await db
    .select({ type: emergencyCaseEvents.type, actorUserId: emergencyCaseEvents.actorUserId, data: emergencyCaseEvents.data, createdAt: emergencyCaseEvents.createdAt })
    .from(emergencyCaseEvents)
    .where(eq(emergencyCaseEvents.caseId, caseId))
    .orderBy(asc(emergencyCaseEvents.createdAt));
  const notifications = await db
    .select({
      recipientKind: emergencyNotifications.recipientKind,
      recipientName: emergencyNotifications.recipientName,
      channel: emergencyNotifications.channel,
      escalationTier: emergencyNotifications.escalationTier,
      status: emergencyNotifications.status,
      detail: emergencyNotifications.detail,
      createdAt: emergencyNotifications.createdAt,
      updatedAt: emergencyNotifications.updatedAt,
    })
    .from(emergencyNotifications)
    .where(eq(emergencyNotifications.caseId, caseId))
    .orderBy(asc(emergencyNotifications.createdAt));

  const actorIds = [...new Set(events.map((e) => e.actorUserId).filter((id): id is string => Boolean(id)))];
  const actorNames = new Map<string, string | null>();
  for (const id of actorIds) actorNames.set(id, id === c.patientUserId ? 'Patient' : await nameOf(id));

  return {
    caseId: c.caseId,
    patientUserId: c.patientUserId,
    level: c.level,
    status: c.status,
    source: c.source,
    owner: c.ownerUserId ? { userId: c.ownerUserId, name: await nameOf(c.ownerUserId) } : null,
    escalationTier: c.escalationTier,
    nextEscalationAt: c.nextEscalationAt,
    needsAttention: c.needsAttention,
    location: c.location,
    outcome: c.outcome,
    outcomeNotes: c.outcomeNotes,
    followUp: c.followUp,
    cancelReason: c.cancelReason,
    cancelNotes: c.cancelNotes,
    createdAt: c.createdAt,
    acknowledgedAt: c.acknowledgedAt,
    closedAt: c.closedAt,
    patient: {
      name: [person?.firstName, person?.lastName].filter(Boolean).join(' ') || 'Unknown patient',
      dateOfBirth: person?.dateOfBirth ?? null,
      gender: person?.gender ?? null,
      phone: person?.phone ?? null,
      allergies,
      conditions,
      contacts,
    },
    signals,
    events: events.map((e) => ({ ...e, actorName: e.actorUserId ? actorNames.get(e.actorUserId) ?? null : null })),
    // CC13: requests to outside responders, with their confirmation state.
    dispatches: await caseDispatches(caseId),
    notifications: notifications.map((n) => ({ ...n, status: n.status })),
  };
};

const requireOpen = (c: EmergencyCase) => {
  if (!OPEN_CASE_STATUSES.includes(c.status)) throw new ConflictError('This emergency is already closed');
};

/** Takes ownership. Someone else's case needs takeOver, so two responders never act unknowingly. */
export const acknowledgeCase = async (caseId: string, actorUserId: string, input: { takeOver?: boolean }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  if (c.ownerUserId === actorUserId) return getCase(caseId);
  if (c.ownerUserId && !input.takeOver) {
    throw new ConflictError(`${(await nameOf(c.ownerUserId)) ?? 'Another responder'} is already handling this. Choose take over to handle it yourself.`);
  }
  const [updated] = await db
    .update(emergencyCases)
    .set({
      ownerUserId: actorUserId,
      status: 'acknowledged',
      acknowledgedAt: c.acknowledgedAt ?? new Date(),
      nextEscalationAt: null,
      needsAttention: null,
      updatedAt: new Date(),
    })
    .where(and(eq(emergencyCases.caseId, caseId), inArray(emergencyCases.status, OPEN_CASE_STATUSES), c.ownerUserId ? eq(emergencyCases.ownerUserId, c.ownerUserId) : isNull(emergencyCases.ownerUserId)))
    .returning({ caseId: emergencyCases.caseId });
  if (!updated) throw new ConflictError('Someone else changed this emergency. Refresh and try again.');
  await addEvent(db, caseId, c.ownerUserId ? 'taken_over' : 'acknowledged', actorUserId, c.ownerUserId ? { from: c.ownerUserId } : {});
  await publishEvent({
    type: 'alert.acknowledged',
    subjectId: caseId,
    dedupeKey: `alert.acknowledged:${caseId}:${actorUserId}:${randomUUID()}`,
    data: { patientId: c.patientUserId, responderUserId: actorUserId },
  });
  return getCase(caseId);
};

/** Manual escalation to tier 2, with a reason. */
export const escalateCase = async (caseId: string, actorUserId: string, input: { reason: string }) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  const [updated] = await db
    .update(emergencyCases)
    .set({ status: 'escalated', escalationTier: 2, updatedAt: new Date() })
    .where(and(eq(emergencyCases.caseId, caseId), inArray(emergencyCases.status, OPEN_CASE_STATUSES)))
    .returning();
  if (!updated) throw new ConflictError('This emergency is already closed');
  await addEvent(db, caseId, 'escalated', actorUserId, { from: c.escalationTier, to: 2, reason: input.reason });
  await publishEvent({
    type: 'alert.escalated',
    subjectId: caseId,
    dedupeKey: `alert.escalated:${caseId}:manual:${randomUUID()}`,
    data: { patientId: c.patientUserId, tier: 2, automatic: false },
  });
  await notifyResponders(updated, 2);
  return getCase(caseId);
};

export const addNote = async (caseId: string, actorUserId: string, input: { text: string }) => {
  await caseOr404(caseId);
  await addEvent(db, caseId, 'note', actorUserId, { text: input.text });
  return getCase(caseId);
};

/** EM15: closing needs an outcome. Only the owner (or an admin) closes, after acknowledging. */
export const closeCase = async (
  caseId: string,
  actor: { userId: string; isAdmin: boolean },
  input: { outcome: CloseOutcome; notes?: string; followUp?: string; confirmationReference?: string },
) => {
  const c = await caseOr404(caseId);
  requireOpen(c);
  if (!c.ownerUserId) throw new ValidationError('Acknowledge the emergency before closing it');
  if (c.ownerUserId !== actor.userId && !actor.isAdmin) throw new ConflictError('Only the responder handling this emergency can close it');
  if (input.outcome === 'other' && !input.notes) throw new ValidationError('Describe the outcome');
  // CC13: "ambulance sent" only with a confirmed dispatch or the reference the ambulance service gave.
  const dispatch = input.outcome === 'ambulance_dispatched' ? await assertDispatchConfirmed(caseId, input.confirmationReference) : null;
  const [updated] = await db
    .update(emergencyCases)
    .set({
      status: 'resolved',
      outcome: input.outcome,
      outcomeNotes: input.notes ?? null,
      followUp: input.followUp ?? null,
      nextEscalationAt: null,
      needsAttention: null,
      closedAt: new Date(),
      closedBy: actor.userId,
      updatedAt: new Date(),
    })
    .where(and(eq(emergencyCases.caseId, caseId), inArray(emergencyCases.status, OPEN_CASE_STATUSES)))
    .returning({ caseId: emergencyCases.caseId });
  if (!updated) throw new ConflictError('This emergency is already closed');
  await publishEvent({ type: 'alert.closed', subjectId: caseId, data: { patientId: c.patientUserId, status: 'resolved', outcome: input.outcome } });
  await addEvent(db, caseId, 'closed', actor.userId, { outcome: input.outcome, followUp: input.followUp ?? null, ...(dispatch && { dispatchConfirmedVia: dispatch }) });
  return getCase(caseId);
};

export const casePatientId = async (caseId: string) => (await caseOr404(caseId)).patientUserId;

// ---------------------------------------------------------------------------
// Responder roster (admin)
// ---------------------------------------------------------------------------

export const listResponders = async () =>
  db
    .select({
      userId: emergencyResponders.userId,
      tier: emergencyResponders.tier,
      active: emergencyResponders.active,
      email: users.email,
      userType: users.userType,
      firstName: userProfiles.firstName,
      lastName: userProfiles.lastName,
      updatedAt: emergencyResponders.updatedAt,
    })
    .from(emergencyResponders)
    .innerJoin(users, eq(users.userId, emergencyResponders.userId))
    .leftJoin(userProfiles, eq(userProfiles.userId, users.userId))
    .orderBy(asc(emergencyResponders.tier), asc(userProfiles.lastName));

export const upsertResponder = async (actorUserId: string, input: { userId?: string; email?: string; tier: 1 | 2; active?: boolean }) => {
  const [user] = await db
    .select({ userId: users.userId, userType: users.userType, accountStatus: users.accountStatus })
    .from(users)
    .where(input.userId ? eq(users.userId, input.userId) : eq(users.email, (input.email ?? '').toLowerCase()))
    .limit(1);
  if (!user) throw new NotFoundError('User');
  if (!['doctor', 'admin', 'super_admin'].includes(user.userType)) throw new ValidationError('Only clinical staff and admins can be responders');
  if (user.accountStatus !== 'active') throw new ValidationError('That account is not active');
  await db
    .insert(emergencyResponders)
    .values({ userId: user.userId, tier: input.tier, active: input.active ?? true, addedBy: actorUserId })
    .onConflictDoUpdate({
      target: emergencyResponders.userId,
      set: { tier: input.tier, active: input.active ?? true, updatedAt: new Date() },
    });
  return listResponders();
};

export const removeResponder = async (userId: string) => {
  const removed = await db.delete(emergencyResponders).where(eq(emergencyResponders.userId, userId)).returning({ userId: emergencyResponders.userId });
  if (!removed.length) throw new NotFoundError('Responder');
  return listResponders();
};
