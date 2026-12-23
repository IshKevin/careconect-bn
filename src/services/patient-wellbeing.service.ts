import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../config/database';
import {
  emergencyCards,
  lifestyleEntries,
  patientAllergies,
  patientEmergencyContacts,
  patientMedicalHistory,
  patientMedications,
  patientPreferences,
  patients,
  patientWellbeingSettings,
  userProfiles,
  wellbeingCheckins,
  EMERGENCY_CARD_ITEMS,
  LIFESTYLE_KINDS,
  type EmergencyCardItem,
  type LifestyleKind,
  type WellbeingCheckin,
} from '../db/schemas';
import { ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { patientProfile, raiseSignal, toLocation, type LocationInput } from './emergency.service';
import { getSettings } from './settings.service';
import {
  assessCheckinAnswers,
  checkinForClient,
  crisisSupport,
  describeAnswers,
  evaluateCrisis,
  kigaliToday,
  loadCheckin,
  readCheckinVersion,
} from './patient-support-content.service';

// PB06 lifestyle tracking, PD09 wellbeing check-ins, EM04 the crisis pathway and EM11 the emergency card.
//
// Everything here is the patient's choice and off by default: which lifestyle records to keep,
// whether the care team may see them or the check-ins, and what the emergency card shows. Turning
// tracking off never touches anything else the patient uses.

// ------------------------------------------------------------------ PB06 lifestyle

/** Units and plain ranges only. No targets and no advice (those would be clinical). */
export const LIFESTYLE_SPEC: Record<LifestyleKind, { label: string; unit: string; unitLabel: string; min: number; max: number; integer: boolean }> = {
  sleep: { label: 'Sleep', unit: 'hours', unitLabel: 'hours', min: 0, max: 24, integer: false },
  activity: { label: 'Activity', unit: 'minutes', unitLabel: 'minutes of activity', min: 0, max: 1440, integer: true },
  hydration: { label: 'Water', unit: 'glasses', unitLabel: 'glasses of water', min: 0, max: 40, integer: true },
  mood: { label: 'Mood', unit: 'mood_1_5', unitLabel: 'from 1 (very low) to 5 (very good)', min: 1, max: 5, integer: true },
};

export const lifestyleKindsForClient = () =>
  LIFESTYLE_KINDS.map((kind) => ({ kind, ...LIFESTYLE_SPEC[kind] }));

const defaultSettings = (patientUserId: string) => ({
  patientUserId,
  lifestyleKinds: [] as LifestyleKind[],
  shareLifestyle: false,
  shareCheckins: false,
  updatedAt: null as Date | null,
});

export const getWellbeingSettings = async (patientUserId: string) => {
  const [row] = await db.select().from(patientWellbeingSettings).where(eq(patientWellbeingSettings.patientUserId, patientUserId)).limit(1);
  const s = row ?? defaultSettings(patientUserId);
  return {
    lifestyleKinds: (s.lifestyleKinds ?? []).filter((k): k is LifestyleKind => (LIFESTYLE_KINDS as readonly string[]).includes(k)),
    shareLifestyle: s.shareLifestyle,
    shareCheckins: s.shareCheckins,
    updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : null,
  };
};

export interface SettingsInput {
  lifestyleKinds?: LifestyleKind[];
  shareLifestyle?: boolean;
  shareCheckins?: boolean;
  /** Kinds being turned off whose records the patient wants deleted (otherwise they are kept, hidden). */
  deleteDataFor?: LifestyleKind[];
}

export const updateWellbeingSettings = async (patientUserId: string, input: SettingsInput) => {
  const current = await getWellbeingSettings(patientUserId);
  const kinds = input.lifestyleKinds ? [...new Set(input.lifestyleKinds)].sort() : current.lifestyleKinds;
  const toDelete = [...new Set(input.deleteDataFor ?? [])];
  const stillOn = toDelete.filter((k) => kinds.includes(k));
  if (stillOn.length) throw new ValidationError(`Turn off ${stillOn.join(', ')} before deleting its records`);
  let deleted = 0;
  await db.transaction(async (tx) => {
    await tx
      .insert(patientWellbeingSettings)
      .values({
        patientUserId,
        lifestyleKinds: kinds,
        shareLifestyle: input.shareLifestyle ?? current.shareLifestyle,
        shareCheckins: input.shareCheckins ?? current.shareCheckins,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: patientWellbeingSettings.patientUserId,
        set: {
          lifestyleKinds: kinds,
          shareLifestyle: input.shareLifestyle ?? current.shareLifestyle,
          shareCheckins: input.shareCheckins ?? current.shareCheckins,
          updatedAt: new Date(),
        },
      });
    if (toDelete.length) {
      const rows = await tx
        .delete(lifestyleEntries)
        .where(and(eq(lifestyleEntries.patientUserId, patientUserId), inArray(lifestyleEntries.kind, toDelete)))
        .returning({ id: lifestyleEntries.entryId });
      deleted = rows.length;
    }
  });
  return { ...(await getWellbeingSettings(patientUserId)), deletedEntries: deleted };
};

export const checkLifestyleValue = (kind: LifestyleKind, value: number) => {
  const spec = LIFESTYLE_SPEC[kind];
  if (!spec) throw new ValidationError('Unknown kind of record');
  if (!Number.isFinite(value) || value < spec.min || value > spec.max) throw new ValidationError(`${spec.label} must be between ${spec.min} and ${spec.max} ${spec.unit === 'mood_1_5' ? '' : spec.unit}`.trim());
  if (spec.integer && !Number.isInteger(value)) throw new ValidationError(`${spec.label} must be a whole number`);
  if (!spec.integer && Math.round(value * 4) !== value * 4) throw new ValidationError(`${spec.label} can be given in quarter hours at most`);
};

const entryView = (e: typeof lifestyleEntries.$inferSelect) => ({
  entryId: e.entryId,
  kind: e.kind,
  value: Number(e.value),
  unit: e.unit,
  recordedOn: String(e.recordedOn),
  note: e.note,
  createdAt: new Date(e.createdAt).toISOString(),
});

export interface LifestyleInput {
  kind: LifestyleKind;
  value: number;
  recordedOn: string;
  note?: string;
  clientRecordId?: string;
}

export const addLifestyleEntry = async (patientUserId: string, input: LifestyleInput) => {
  const settings = await getWellbeingSettings(patientUserId);
  if (!settings.lifestyleKinds.includes(input.kind)) {
    throw new ValidationError(`${LIFESTYLE_SPEC[input.kind]?.label ?? 'This'} tracking is turned off. Turn it on in your wellbeing settings first.`);
  }
  checkLifestyleValue(input.kind, input.value);
  if (input.recordedOn > kigaliToday()) throw new ValidationError('The day cannot be in the future');
  const values = {
    patientUserId,
    kind: input.kind,
    value: String(input.value),
    unit: LIFESTYLE_SPEC[input.kind].unit,
    recordedOn: input.recordedOn,
    note: input.note?.trim() || null,
    clientRecordId: input.clientRecordId ?? null,
  };
  const [row] = await db.insert(lifestyleEntries).values(values).onConflictDoNothing().returning();
  if (row) return entryView(row);
  // Sent again after a lost connection: return what was saved the first time.
  const [again] = await db
    .select()
    .from(lifestyleEntries)
    .where(and(eq(lifestyleEntries.patientUserId, patientUserId), eq(lifestyleEntries.clientRecordId, input.clientRecordId ?? '00000000-0000-0000-0000-000000000000')))
    .limit(1);
  if (!again) throw new ConflictError('The record could not be saved. Please try again.');
  return entryView(again);
};

/** Only kinds that are turned on: turning tracking off hides its records. */
const listEntriesOf = async (patientUserId: string, kinds: LifestyleKind[], options: { kind?: LifestyleKind; before?: string; limit?: number }) => {
  const wanted = options.kind ? kinds.filter((k) => k === options.kind) : kinds;
  if (!wanted.length) return [];
  const rows = await db
    .select()
    .from(lifestyleEntries)
    .where(
      and(
        eq(lifestyleEntries.patientUserId, patientUserId),
        inArray(lifestyleEntries.kind, wanted),
        options.before ? lt(lifestyleEntries.recordedOn, options.before) : undefined,
      ),
    )
    .orderBy(desc(lifestyleEntries.recordedOn), desc(lifestyleEntries.createdAt))
    .limit(Math.min(Math.max(options.limit ?? 100, 1), 366));
  return rows.map(entryView);
};

export const listLifestyleEntries = async (patientUserId: string, options: { kind?: LifestyleKind; before?: string; limit?: number } = {}) => {
  const settings = await getWellbeingSettings(patientUserId);
  return listEntriesOf(patientUserId, settings.lifestyleKinds, options);
};

export const deleteLifestyleEntry = async (patientUserId: string, entryId: string) => {
  const rows = await db
    .delete(lifestyleEntries)
    .where(and(eq(lifestyleEntries.entryId, entryId), eq(lifestyleEntries.patientUserId, patientUserId)))
    .returning({ id: lifestyleEntries.entryId });
  if (!rows.length) throw new NotFoundError('Record');
  return { entryId, deleted: true };
};

/** PB02: lifestyle records for the timeline. Only kinds turned on; for clinicians only when shared. */
export const lifestyleForTimeline = async (patientUserId: string, audience: 'patient' | 'clinician', before: Date, limit: number) => {
  const settings = await getWellbeingSettings(patientUserId);
  if (!settings.lifestyleKinds.length || (audience === 'clinician' && !settings.shareLifestyle)) return [];
  const rows = await db
    .select()
    .from(lifestyleEntries)
    .where(and(eq(lifestyleEntries.patientUserId, patientUserId), inArray(lifestyleEntries.kind, settings.lifestyleKinds), lt(lifestyleEntries.createdAt, before)))
    .orderBy(desc(lifestyleEntries.createdAt))
    .limit(limit);
  return rows;
};

// ------------------------------------------------------------------ PD09 wellbeing check-ins

const checkinView = (c: WellbeingCheckin, language = 'en') => ({
  checkinId: c.checkinId,
  contentRef: c.contentRef,
  answers: describeAnswers(readCheckinVersion(c.contentRef), c.answers, language),
  wantsContact: c.wantsContact,
  // The patient's own view says help was asked for; the flag names stay on the server and with responders.
  crisisPathway: c.caseId !== null,
  createdAt: new Date(c.createdAt).toISOString(),
});

export const getCheckinForm = (language = 'en') => checkinForClient(loadCheckin(), language);

export interface CheckinInput {
  contentRef: string;
  answers: Record<string, unknown>;
  clientRecordId?: string;
  location?: LocationInput;
}

const crisisContacts = async (patientUserId: string) =>
  db
    .select({
      contactId: patientEmergencyContacts.contactId,
      name: patientEmergencyContacts.name,
      phone: patientEmergencyContacts.phone,
      relationship: patientEmergencyContacts.relationship,
      verified: sql<boolean>`${patientEmergencyContacts.verificationStatus} = 'verified'`,
    })
    .from(patientEmergencyContacts)
    .where(eq(patientEmergencyContacts.patientUserId, patientUserId))
    .orderBy(desc(patientEmergencyContacts.isPrimary), asc(patientEmergencyContacts.createdAt));

/** EM04: what the patient sees once a crisis case is open: calm words, the emergency number and their contacts. */
export const crisisScreen = async (patientUserId: string, language = 'en') => {
  const { emergencyNumber } = await getSettings();
  return { emergencyNumber, ...crisisSupport(language, emergencyNumber), contacts: await crisisContacts(patientUserId) };
};

/**
 * EM04: opens or joins the patient's emergency case for human review. Never asks the AI. When the
 * crisis rules cannot be used (drafts refused in production) the case is still opened at emergency
 * level: the "I need help now" route and flagged answers always reach people.
 */
const raiseCrisis = async (patientUserId: string, facts: Record<string, unknown>, opts: { idempotencyKey: string; sourceRef?: string; location?: LocationInput }) => {
  const evaluation = evaluateCrisis(facts as never, await patientProfile(patientUserId));
  return raiseSignal({
    patientUserId,
    source: 'crisis',
    sourceRef: opts.sourceRef,
    idempotencyKey: opts.idempotencyKey,
    facts: facts as never,
    evaluation,
    floor: 'emergency',
    location: toLocation(opts.location),
  });
};

export const submitCheckin = async (patientUserId: string, input: CheckinInput, language = 'en') => {
  if (input.clientRecordId) {
    const [again] = await db
      .select()
      .from(wellbeingCheckins)
      .where(and(eq(wellbeingCheckins.patientUserId, patientUserId), eq(wellbeingCheckins.clientRecordId, input.clientRecordId)))
      .limit(1);
    if (again) return checkinResult(patientUserId, again, language);
  }
  const doc = loadCheckin();
  const ref = `${doc.id}@${doc.version}`;
  if (input.contentRef !== ref) throw new ConflictError('The check-in questions have changed. Please open the check-in again.');
  const assessed = assessCheckinAnswers(doc, input.answers ?? {});
  if (assessed.errors.length) throw new ValidationError('Some answers need attention', assessed.errors);

  const [row] = await db
    .insert(wellbeingCheckins)
    .values({
      patientUserId,
      contentRef: ref,
      answers: assessed.stored,
      crisisFlags: assessed.crisisFlags,
      wantsContact: assessed.wantsContact,
      clientRecordId: input.clientRecordId ?? null,
    })
    .returning();

  if (assessed.crisisFlags.length) {
    const result = await raiseCrisis(patientUserId, { 'wellbeing.flags': assessed.crisisFlags }, {
      idempotencyKey: `crisis-checkin-${row.checkinId}`,
      sourceRef: row.checkinId,
      location: input.location,
    });
    if (result.caseId) {
      await db.update(wellbeingCheckins).set({ caseId: result.caseId }).where(eq(wellbeingCheckins.checkinId, row.checkinId));
      row.caseId = result.caseId;
    }
  }
  return checkinResult(patientUserId, row, language);
};

const checkinResult = async (patientUserId: string, row: WellbeingCheckin, language: string) => ({
  checkin: checkinView(row, language),
  crisis: row.caseId ? { caseId: row.caseId, ...(await crisisScreen(patientUserId, language)) } : null,
  // PD09 referral pathway: talking to a clinician goes through the existing messages and booking.
  referral: row.wantsContact
    ? { message: 'You can send a message to your care team or book an appointment. Someone will not contact you automatically from this check-in.', actions: ['message', 'book'] as const }
    : null,
});

export const listOwnCheckins = async (patientUserId: string, language = 'en') => {
  const rows = await db
    .select()
    .from(wellbeingCheckins)
    .where(eq(wellbeingCheckins.patientUserId, patientUserId))
    .orderBy(desc(wellbeingCheckins.createdAt))
    .limit(100);
  return rows.map((r) => checkinView(r, language));
};

/** EM04: "I need help now". Always opens (or joins) a human-reviewed case at emergency level. */
export const requestCrisisHelp = async (patientUserId: string, input: { idempotencyKey: string; location?: LocationInput }, language = 'en') => {
  const result = await raiseCrisis(patientUserId, { 'crisis.helpRequested': true }, { idempotencyKey: `crisis-${input.idempotencyKey}`, location: input.location });
  return { caseId: result.caseId, level: result.level, duplicate: result.duplicate, ...(await crisisScreen(patientUserId, language)) };
};

// ------------------------------------------------------------------ clinicians: only what the patient shared

export const sharedWellbeing = async (patientUserId: string) => {
  const settings = await getWellbeingSettings(patientUserId);
  const [lifestyle, checkins] = await Promise.all([
    settings.shareLifestyle ? listEntriesOf(patientUserId, settings.lifestyleKinds, { limit: 120 }) : Promise.resolve(null),
    settings.shareCheckins
      ? db
          .select()
          .from(wellbeingCheckins)
          .where(eq(wellbeingCheckins.patientUserId, patientUserId))
          .orderBy(desc(wellbeingCheckins.createdAt))
          .limit(50)
          .then((rows) => rows.map((r) => checkinView(r)))
      : Promise.resolve(null),
  ]);
  return {
    lifestyleShared: settings.shareLifestyle,
    checkinsShared: settings.shareCheckins,
    lifestyleKinds: settings.shareLifestyle ? settings.lifestyleKinds : [],
    lifestyle,
    checkins,
  };
};

// ------------------------------------------------------------------ EM11 emergency card

export const CARD_ITEM_LABELS: Record<EmergencyCardItem, string> = {
  name: 'Name',
  blood_type: 'Blood type (if recorded)',
  allergies: 'Allergies',
  conditions: 'Ongoing conditions',
  medicines: 'Current medicines',
  emergency_contacts: 'Emergency contacts',
  language: 'Language',
};

const LANGUAGE_NAMES: Record<string, string> = { en: 'English', rw: 'Kinyarwanda', fr: 'French' };

export const getCardChoices = async (patientUserId: string) => {
  const [row] = await db.select().from(emergencyCards).where(eq(emergencyCards.patientUserId, patientUserId)).limit(1);
  return {
    items: (row?.items ?? []).filter((i): i is EmergencyCardItem => (EMERGENCY_CARD_ITEMS as readonly string[]).includes(i)),
    contactIds: row?.contactIds ?? [],
    updatedAt: row?.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
};

/** The card: only the items the patient chose. Nothing else is read or returned. */
export const composeCard = async (patientUserId: string, choices: { items: EmergencyCardItem[]; contactIds: string[] }) => {
  const want = new Set(choices.items);
  const card: Record<string, unknown> = {};
  const needsPatientRow = want.has('blood_type') || want.has('allergies') || want.has('conditions') || want.has('medicines') || want.has('language');
  const [patient] = needsPatientRow
    ? await db.select({ patientId: patients.patientId, bloodType: patients.bloodType }).from(patients).where(eq(patients.userId, patientUserId)).limit(1)
    : [];
  if (want.has('name')) {
    const [p] = await db.select({ f: userProfiles.firstName, l: userProfiles.lastName }).from(userProfiles).where(eq(userProfiles.userId, patientUserId)).limit(1);
    card.name = p ? [p.f, p.l].filter(Boolean).join(' ') || null : null;
  }
  if (want.has('blood_type')) card.bloodType = patient?.bloodType ?? null;
  if (want.has('allergies')) {
    card.allergies = patient
      ? (
          await db
            .select({ name: patientAllergies.allergenName, severity: patientAllergies.reactionSeverity, status: patientAllergies.verificationStatus })
            .from(patientAllergies)
            .where(eq(patientAllergies.patientId, patient.patientId))
            .orderBy(asc(patientAllergies.allergenName))
        ).map((a) => ({ name: a.name, severity: a.severity ?? null, verified: a.status === 'verified' }))
      : [];
  }
  if (want.has('conditions')) {
    card.conditions = patient
      ? (
          await db
            .select({ name: patientMedicalHistory.conditionName, status: patientMedicalHistory.verificationStatus })
            .from(patientMedicalHistory)
            .where(and(eq(patientMedicalHistory.patientId, patient.patientId), eq(patientMedicalHistory.conditionType, 'chronic_condition'), isNull(patientMedicalHistory.resolvedDate)))
            .orderBy(asc(patientMedicalHistory.conditionName))
        ).map((c) => ({ name: c.name, verified: c.status === 'verified' }))
      : [];
  }
  if (want.has('medicines')) {
    card.medicines = patient
      ? (
          await db
            .select({ name: patientMedications.medicationName, dosage: patientMedications.dosage, frequency: patientMedications.frequency, status: patientMedications.verificationStatus })
            .from(patientMedications)
            .where(and(eq(patientMedications.patientId, patient.patientId), eq(patientMedications.isActive, true)))
            .orderBy(asc(patientMedications.medicationName))
        ).map((m) => ({ name: m.name, dosage: m.dosage ?? null, frequency: m.frequency ?? null, verified: m.status === 'verified' }))
      : [];
  }
  if (want.has('emergency_contacts')) {
    card.emergencyContacts = choices.contactIds.length
      ? (
          await db
            .select({ id: patientEmergencyContacts.contactId, name: patientEmergencyContacts.name, phone: patientEmergencyContacts.phone, relationship: patientEmergencyContacts.relationship })
            .from(patientEmergencyContacts)
            .where(and(eq(patientEmergencyContacts.patientUserId, patientUserId), inArray(patientEmergencyContacts.contactId, choices.contactIds)))
            .orderBy(desc(patientEmergencyContacts.isPrimary), asc(patientEmergencyContacts.createdAt))
        ).map((c) => ({ name: c.name, phone: c.phone, relationship: c.relationship ?? null }))
      : [];
  }
  if (want.has('language')) {
    const [pref] = patient
      ? await db.select({ language: patientPreferences.language }).from(patientPreferences).where(eq(patientPreferences.patientId, patient.patientId)).limit(1)
      : [];
    const code = pref?.language ?? 'en';
    card.language = LANGUAGE_NAMES[code] ?? code;
  }
  const { emergencyNumber } = await getSettings();
  return { items: choices.items, card, emergencyNumber, generatedAt: new Date().toISOString() };
};

export const getEmergencyCard = async (patientUserId: string) => {
  const choices = await getCardChoices(patientUserId);
  return {
    choices: { items: choices.items, contactIds: choices.contactIds, updatedAt: choices.updatedAt },
    available: EMERGENCY_CARD_ITEMS.map((item) => ({ item, label: CARD_ITEM_LABELS[item] })),
    ...(await composeCard(patientUserId, choices)),
  };
};

export const setEmergencyCard = async (patientUserId: string, input: { items: EmergencyCardItem[]; contactIds?: string[] }) => {
  const items = EMERGENCY_CARD_ITEMS.filter((i) => input.items.includes(i));
  const contactIds = [...new Set(input.contactIds ?? [])];
  if (contactIds.length && !items.includes('emergency_contacts')) throw new ValidationError('Choose "Emergency contacts" to show contacts on the card');
  if (contactIds.length) {
    const owned = await db
      .select({ id: patientEmergencyContacts.contactId })
      .from(patientEmergencyContacts)
      .where(and(eq(patientEmergencyContacts.patientUserId, patientUserId), inArray(patientEmergencyContacts.contactId, contactIds)));
    if (owned.length !== contactIds.length) throw new ValidationError('Choose contacts from your own list');
  }
  await db
    .insert(emergencyCards)
    .values({ patientUserId, items, contactIds, updatedAt: new Date() })
    .onConflictDoUpdate({ target: emergencyCards.patientUserId, set: { items, contactIds, updatedAt: new Date() } });
  return getEmergencyCard(patientUserId);
};
