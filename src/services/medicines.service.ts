import { and, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import {
  careTeam,
  clinicalTasks,
  historyItems,
  medicationDoseLogs,
  OPEN_REFILL_STATUSES,
  patientMedications,
  patients,
  prescriptions,
  refillRequests,
  sideEffectReports,
  users,
  type DoseStatus,
  type MedicationDoseLog,
  type MedicineSource,
  type Prescription,
  type RefillRequest,
  type SideEffectOutcome,
  type SideEffectReport,
  type SideEffectSeverity,
} from '../db/schemas';
import { AuthorizationError, ConflictError, NotFoundError, ValidationError } from '../utils/errors';
import { canReadMedicalRecord } from './access.service';
import type { Actor } from './clinical-case.service';
import { createPrescription, itemsAsInput } from './clinical-orders.service';
import { currentHistory } from './emr/current-history';
import { checkForPatient } from './medication-safety.service';
import { notify } from './notify.service';
import { addToCareTeam, assertVerified, nameOf, professionalStatus } from './professional.service';
import { getSettings } from './settings.service';
import { addCheckin, WARNING_SIGNS } from './symptom.service';

// PD02-PD05: medicines in daily use.
//  - The schedule (PD02) lists what reminders and dose logs may refer to: the items of the
//    patient's signed prescriptions, the active medicines a doctor recorded in the consultation
//    history (current-history, source 'history') and the old own-medicines list, in the
//    prescriber's (or the patient's) own words. A doctor-recorded medicine is free text: it is shown
//    as "recorded by your doctor" with no dose, frequency or time of its own (the doctor's words are
//    the name); the patient may still set their own reminder times on the phone. Old rows a doctor
//    brought into the history are not listed again (the doctor's item replaces them), and resolved or
//    entered-in-error items are not listed at all. Reminders are set and kept on the phone so they work offline; the
//    server never works out a dose or a time.
//  - Dose logs (PD03) carry a client record ID made on the phone, so a repeat is never saved twice.
//  - Side-effect reports (PD04) become a review task for the prescriber or a verified doctor on the
//    care team. Ticked warning signs go through the existing warning-sign rules (a symptom check-in).
//  - Refill requests (PD05) are approved only by signing a new prescription; nothing is renewed
//    automatically.

const DAY = 86_400_000;
const KIGALI_MS = 2 * 3600_000;
const kigaliDate = (d: Date) => new Date(d.getTime() + KIGALI_MS).toISOString().slice(0, 10);
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

const requireAccess = async (actor: Actor, patientUserId: string) => {
  if (!(await canReadMedicalRecord(actor, patientUserId))) throw new AuthorizationError('You do not care for this patient');
};

// ---------------------------------------------------------------------------------------------
// PD02: the medicine schedule
// ---------------------------------------------------------------------------------------------

export const rxKey = (prescriptionId: string, itemIndex: number) => `rx:${prescriptionId}:${itemIndex}`;
export const ownKey = (medicationId: string) => `own:${medicationId}`;
export const historyKey = (itemId: string) => `history:${itemId}`;

export const parseMedicineKey = (
  key: string,
): { source: 'prescription'; prescriptionId: string; itemIndex: number } | { source: 'own'; medicationId: string } | { source: 'history'; itemId: string } | null => {
  const rx = /^rx:([0-9a-f-]{36}):(\d{1,2})$/.exec(key);
  if (rx) return { source: 'prescription', prescriptionId: rx[1], itemIndex: Number(rx[2]) };
  const own = /^own:([0-9a-f-]{36})$/.exec(key);
  if (own) return { source: 'own', medicationId: own[1] };
  const history = /^history:([0-9a-f-]{36})$/.exec(key);
  if (history) return { source: 'history', itemId: history[1] };
  return null;
};

/** Doctor-recorded medicines are free text; the name column holds at most 300 characters. */
const historyName = (detail: string) => (detail.trim().length > 300 ? `${detail.trim().slice(0, 299)}…` : detail.trim());

export interface ScheduleSource {
  key: string;
  source: MedicineSource;
  prescriptionId: string | null;
  itemIndex: number | null;
  medicationId: string | null;
  medicineCode: string | null;
  name: string;
  strength: string | null;
  form: string | null;
  dose: string | null;
  frequency: string | null;
  durationDays: number | null;
  instructions: string | null;
  prescriberName: string | null;
  startsOn: string | null;
  endsOn: string | null;
  active: boolean;
  endedReason: 'cancelled' | 'finished' | 'stopped' | null;
}

/** The schedule rows of one prescription (pure, for tests). The last day is signing day + duration - 1. */
export const prescriptionSources = (p: Pick<Prescription, 'prescriptionId' | 'status' | 'signedAt' | 'items'>, prescriberName: string | null, now = new Date()): ScheduleSource[] => {
  if (!p.signedAt || p.status === 'draft') return [];
  const startsOn = kigaliDate(p.signedAt);
  const today = kigaliDate(now);
  return p.items.map((item, itemIndex) => {
    const endsOn = addDays(startsOn, Math.max(1, item.durationDays) - 1);
    const endedReason = p.status === 'cancelled' ? 'cancelled' : endsOn < today ? 'finished' : null;
    return {
      key: rxKey(p.prescriptionId, itemIndex),
      source: 'prescription',
      prescriptionId: p.prescriptionId,
      itemIndex,
      medicationId: null,
      medicineCode: item.medicineCode,
      name: item.name,
      strength: item.strength,
      form: item.form,
      dose: item.dose,
      frequency: item.frequency,
      durationDays: item.durationDays,
      instructions: item.instructions,
      prescriberName,
      startsOn,
      endsOn,
      active: endedReason === null,
      endedReason,
    };
  });
};

const patientIdOf = async (patientUserId: string) =>
  (await db.select({ patientId: patients.patientId }).from(patients).where(eq(patients.userId, patientUserId)).limit(1))[0]?.patientId ?? null;

/** One doctor-recorded medicine as a schedule row (pure, for tests). No dose or time is made up. */
export const historySource = (i: { itemId: string; detail: string; createdAt: Date }, recordedByName: string | null): ScheduleSource => ({
  key: historyKey(i.itemId),
  source: 'history',
  prescriptionId: null,
  itemIndex: null,
  medicationId: null,
  medicineCode: null,
  name: historyName(i.detail),
  strength: null,
  form: null,
  dose: null,
  frequency: null,
  durationDays: null,
  instructions: null,
  prescriberName: recordedByName,
  startsOn: kigaliDate(i.createdAt),
  endsOn: null,
  active: true,
  endedReason: null,
});

/**
 * Signed prescriptions from the last 400 days, the active medicines a doctor recorded in the
 * consultation history, and the old own-medicines list minus the rows a doctor brought in or replaced.
 */
export const medicineSchedule = async (patientUserId: string): Promise<ScheduleSource[]> => {
  const since = new Date(Date.now() - 400 * DAY);
  const [rxRows, history] = await Promise.all([
    db
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.patientUserId, patientUserId), ne(prescriptions.status, 'draft'), gte(prescriptions.signedAt, since)))
      .orderBy(desc(prescriptions.signedAt)),
    currentHistory(patientUserId),
  ]);
  const names = new Map<string, string | null>();
  for (const id of new Set(rxRows.map((p) => p.prescriberUserId))) names.set(id, await nameOf(id));
  const fromRx = rxRows.flatMap((p) => prescriptionSources(p, names.get(p.prescriberUserId) ?? null));

  // current-history keeps only active doctor items (never resolved or entered in error).
  const activeIds = new Set(history.medications.map((m) => m.itemId).filter((x): x is string => Boolean(x)));
  const doctorMeds = history.doctorItems.filter((i) => i.type === 'medication' && activeIds.has(i.itemId)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  for (const id of new Set(doctorMeds.map((i) => i.recordedBy).filter((x): x is string => Boolean(x)))) if (!names.has(id)) names.set(id, await nameOf(id));
  const fromHistory = doctorMeds.map((i) => historySource(i, i.recordedBy ? (names.get(i.recordedBy) ?? null) : null));

  const own = history.patientId
    ? await db.select().from(patientMedications).where(eq(patientMedications.patientId, history.patientId)).orderBy(desc(patientMedications.createdAt))
    : [];
  const today = kigaliDate(new Date());
  const fromOwn: ScheduleSource[] = own
    // A row the doctor brought into the history is listed once, as the doctor's item (or not at all
    // when the doctor marked it resolved or entered in error).
    .filter((m) => !history.superseded.has(`patient_medications:${m.medicationId}`))
    .map((m) => {
      const endsOn = m.endDate ? kigaliDate(m.endDate) : null;
      const stopped = !m.isActive || (endsOn !== null && endsOn < today);
      return {
        key: ownKey(m.medicationId),
        source: 'own',
        prescriptionId: null,
        itemIndex: null,
        medicationId: m.medicationId,
        medicineCode: null,
        name: m.medicationName,
        strength: null,
        form: null,
        dose: m.dosage ?? null,
        frequency: m.frequency ?? null,
        durationDays: null,
        instructions: null,
        prescriberName: null,
        startsOn: m.startDate ? kigaliDate(m.startDate) : null,
        endsOn,
        active: !stopped,
        endedReason: stopped ? 'stopped' : null,
      };
    });
  return [...fromRx, ...fromHistory, ...fromOwn];
};

interface ResolvedMedicine {
  key: string;
  source: MedicineSource;
  prescriptionId: string | null;
  itemIndex: number | null;
  medicationId: string | null;
  name: string;
  prescription: Prescription | null;
  /** For 'history': the doctor who recorded it (reviews a side-effect report like a prescriber). */
  recordedBy?: string | null;
  /** False for a doctor-recorded medicine that is no longer active (resolved). */
  active?: boolean;
}

/** A medicine key of this patient's, or a validation error. */
export const resolveMedicine = async (patientUserId: string, key: string): Promise<ResolvedMedicine> => {
  const parsed = parseMedicineKey(key);
  if (!parsed) throw new ValidationError('Unknown medicine');
  if (parsed.source === 'prescription') {
    const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, parsed.prescriptionId)).limit(1);
    const item = p?.items[parsed.itemIndex];
    if (!p || p.patientUserId !== patientUserId || p.status === 'draft' || !item) throw new ValidationError('Unknown medicine');
    return { key, source: 'prescription', prescriptionId: p.prescriptionId, itemIndex: parsed.itemIndex, medicationId: null, name: `${item.name} ${item.strength}`.trim(), prescription: p };
  }
  if (parsed.source === 'history') {
    const [i] = await db.select().from(historyItems).where(eq(historyItems.itemId, parsed.itemId)).limit(1);
    // Entered in error never existed as far as the patient is concerned; resolved can still be named in
    // a side-effect report, but no new dose is logged against it (see logDose).
    if (!i || i.patientUserId !== patientUserId || i.type !== 'medication' || i.status === 'entered_in_error') throw new ValidationError('Unknown medicine');
    return { key, source: 'history', prescriptionId: null, itemIndex: null, medicationId: null, name: historyName(i.detail), prescription: null, recordedBy: i.recordedBy, active: i.status === 'active' };
  }
  const patientId = await patientIdOf(patientUserId);
  const [m] = patientId
    ? await db.select().from(patientMedications).where(and(eq(patientMedications.medicationId, parsed.medicationId), eq(patientMedications.patientId, patientId))).limit(1)
    : [];
  if (!m) throw new ValidationError('Unknown medicine');
  return { key, source: 'own', prescriptionId: null, itemIndex: null, medicationId: m.medicationId, name: m.medicationName, prescription: null };
};

// ---------------------------------------------------------------------------------------------
// PD03: dose logging
// ---------------------------------------------------------------------------------------------

export interface DoseInput {
  clientRecordId: string;
  medicineKey: string;
  status: DoseStatus;
  scheduledFor?: string;
  takenAt?: string;
  note?: string;
}

const presentDose = (d: MedicationDoseLog) => ({
  doseId: d.doseId,
  clientRecordId: d.clientRecordId,
  medicineKey: d.medicineKey,
  source: d.source,
  prescriptionId: d.prescriptionId,
  medicationId: d.medicationId,
  medicineName: d.medicineName,
  status: d.status,
  scheduledFor: d.scheduledFor,
  takenAt: d.takenAt,
  note: d.note,
  recordedAt: d.recordedAt,
});

const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** Is a stored entry the same as a resent one? Used to tell a replay from a different entry. */
export const sameDose = (row: Pick<MedicationDoseLog, 'medicineKey' | 'status' | 'scheduledFor' | 'takenAt'>, input: { medicineKey: string; status: DoseStatus; scheduledFor: Date | null; takenAt: Date | null }) =>
  row.medicineKey === input.medicineKey && row.status === input.status && sameTime(row.scheduledFor, input.scheduledFor) && sameTime(row.takenAt, input.takenAt);

const parseTime = (value: string | undefined, label: string) => {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ValidationError(`${label} is not a valid time`);
  return d;
};

/** Saves a dose, or returns the one already saved under the same client record ID. */
export const logDose = async (patientUserId: string, input: DoseInput): Promise<{ dose: ReturnType<typeof presentDose>; created: boolean }> => {
  const scheduledFor = parseTime(input.scheduledFor, 'The planned time');
  const takenAt = parseTime(input.takenAt, 'The time taken');
  const tomorrow = Date.now() + DAY;
  if ((takenAt && takenAt.getTime() > Date.now() + 5 * 60_000) || (scheduledFor && scheduledFor.getTime() > tomorrow)) {
    throw new ValidationError('A dose cannot be recorded for the future');
  }
  if (input.status === 'missed' && takenAt) throw new ValidationError('A missed dose has no time taken');
  const medicine = await resolveMedicine(patientUserId, input.medicineKey);
  if (medicine.source === 'history' && medicine.active === false) {
    // A phone sending again what it saved before the doctor resolved the medicine gets its entry back.
    const [earlier] = await db
      .select()
      .from(medicationDoseLogs)
      .where(and(eq(medicationDoseLogs.patientUserId, patientUserId), eq(medicationDoseLogs.clientRecordId, input.clientRecordId)))
      .limit(1);
    if (earlier && earlier.medicineKey === medicine.key) return { dose: presentDose(earlier), created: false };
    throw new ValidationError('Your doctor recorded that you no longer take this medicine');
  }
  const [inserted] = await db
    .insert(medicationDoseLogs)
    .values({
      patientUserId,
      clientRecordId: input.clientRecordId,
      medicineKey: medicine.key,
      source: medicine.source,
      prescriptionId: medicine.prescriptionId,
      itemIndex: medicine.itemIndex,
      medicationId: medicine.medicationId,
      medicineName: medicine.name,
      status: input.status,
      scheduledFor,
      takenAt: takenAt ?? (input.status === 'taken' ? new Date() : null),
      note: input.note?.trim() || null,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted) return { dose: presentDose(inserted), created: true };
  const [earlier] = await db
    .select()
    .from(medicationDoseLogs)
    .where(and(eq(medicationDoseLogs.patientUserId, patientUserId), eq(medicationDoseLogs.clientRecordId, input.clientRecordId)))
    .limit(1);
  // takenAt defaults to the time of the first save, so only compare it when the phone sent one.
  if (!earlier || !sameDose(earlier, { medicineKey: medicine.key, status: input.status, scheduledFor, takenAt: takenAt ?? earlier.takenAt })) {
    throw new ConflictError('A different dose was already saved with this record ID.');
  }
  return { dose: presentDose(earlier), created: false };
};

export const listDoses = async (patientUserId: string, days = 30) =>
  (
    await db
      .select()
      .from(medicationDoseLogs)
      .where(and(eq(medicationDoseLogs.patientUserId, patientUserId), gte(medicationDoseLogs.recordedAt, new Date(Date.now() - days * DAY))))
      .orderBy(desc(medicationDoseLogs.recordedAt))
      .limit(500)
  ).map(presentDose);

/** Counts per medicine (pure). Days with no entry are not counted as missed: the patient may not log every dose. */
export const adherenceCounts = (rows: Pick<MedicationDoseLog, 'medicineKey' | 'medicineName' | 'status' | 'recordedAt'>[]) => {
  const out = new Map<string, { medicineKey: string; medicineName: string; taken: number; missed: number; delayed: number; lastLoggedAt: Date | null }>();
  for (const r of rows) {
    const m = out.get(r.medicineKey) ?? { medicineKey: r.medicineKey, medicineName: r.medicineName, taken: 0, missed: 0, delayed: 0, lastLoggedAt: null };
    m[r.status] += 1;
    if (!m.lastLoggedAt || r.recordedAt > m.lastLoggedAt) m.lastLoggedAt = r.recordedAt;
    out.set(r.medicineKey, m);
  }
  return [...out.values()].sort((a, b) => a.medicineName.localeCompare(b.medicineName));
};

/** For clinicians with access to the record. */
export const adherenceSummary = async (actor: Actor, patientUserId: string, days = 30) => {
  await requireAccess(actor, patientUserId);
  const to = new Date();
  const from = new Date(to.getTime() - days * DAY);
  const rows = await db
    .select()
    .from(medicationDoseLogs)
    .where(and(eq(medicationDoseLogs.patientUserId, patientUserId), gte(medicationDoseLogs.recordedAt, from)))
    .orderBy(desc(medicationDoseLogs.recordedAt))
    .limit(2000);
  return { patientUserId, days, from, to, medicines: adherenceCounts(rows), recent: rows.slice(0, 50).map(presentDose) };
};

// ---------------------------------------------------------------------------------------------
// Who reviews: the prescriber, else a verified doctor on the patient's care team
// ---------------------------------------------------------------------------------------------

const isVerifiedDoctor = async (userId: string) => {
  const [u] = await db.select({ userType: users.userType, status: users.accountStatus }).from(users).where(eq(users.userId, userId)).limit(1);
  if (!u || u.userType !== 'doctor' || u.status !== 'active') return false;
  return (await professionalStatus({ userId, userType: 'doctor' })).verified;
};

/** The prescriber when they can still act, otherwise the first verified doctor on the care team. */
export const reviewerFor = async (patientUserId: string, prescriberUserId: string | null): Promise<{ userId: string; routedTo: 'prescriber' | 'care_team' } | null> => {
  if (prescriberUserId && (await isVerifiedDoctor(prescriberUserId))) return { userId: prescriberUserId, routedTo: 'prescriber' };
  const team = await db
    .selectDistinct({ userId: careTeam.clinicianUserId })
    .from(careTeam)
    .where(and(eq(careTeam.patientUserId, patientUserId), isNull(careTeam.endedAt)));
  for (const t of team) if (await isVerifiedDoctor(t.userId)) return { userId: t.userId, routedTo: 'care_team' };
  return null;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const reviewTask = async (tx: Tx, input: { patientUserId: string; ownerUserId: string; title: string; details: string; dueInHours: number }) => {
  const [task] = await tx
    .insert(clinicalTasks)
    .values({
      patientUserId: input.patientUserId,
      kind: 'review',
      title: input.title,
      details: input.details,
      ownerUserId: input.ownerUserId,
      dueAt: new Date(Date.now() + input.dueInHours * 3600_000),
      // The system raised it on the patient's behalf; the patient is the creator of record.
      createdBy: input.patientUserId,
    })
    .returning();
  await addToCareTeam(tx, input.patientUserId, input.ownerUserId, 'task', task.taskId);
  return task;
};

const closeTask = async (exec: Pick<typeof db, 'update'>, taskId: string | null, actorUserId: string, outcome: 'done' | 'cancelled', note: string) => {
  if (!taskId) return;
  await exec
    .update(clinicalTasks)
    .set({ status: outcome, completedBy: actorUserId, completedAt: new Date(), details: sql`left(concat_ws(E'\n', ${clinicalTasks.details}, ${note}::text), 2000)`, updatedAt: new Date() })
    .where(and(eq(clinicalTasks.taskId, taskId), eq(clinicalTasks.status, 'open')));
};

/** In-app notice plus a generic phone alert. No medicine names leave the app. */
const tellPatient = (patientUserId: string, title: string, body: string, dedupeKey: string) =>
  notify({ userId: patientUserId, template: 'facility-update', data: { title, body }, link: '/patient/medicines', dedupeKey });
const tellClinician = (userId: string, title: string, body: string, link: string, dedupeKey: string) =>
  notify({ userId, template: 'work-update', data: { title, body }, link, dedupeKey });

// ---------------------------------------------------------------------------------------------
// PD04: side-effect reports
// ---------------------------------------------------------------------------------------------

export interface SideEffectInput {
  clientRecordId?: string;
  medicineKey: string;
  description: string;
  severity: SideEffectSeverity;
  startedOn: string;
  stillHappening?: boolean;
  stoppedTaking?: boolean;
  warningSigns?: string[];
}

/** The patient's own 0-10 check-in scale is only used to keep a record next to the warning signs. */
const CHECKIN_SEVERITY: Record<SideEffectSeverity, number> = { mild: 3, moderate: 6, severe: 9 };

const presentReport = async (r: SideEffectReport) => ({
  reportId: r.reportId,
  patientUserId: r.patientUserId,
  medicineKey: r.medicineKey,
  medicineName: r.medicineName,
  prescriptionId: r.prescriptionId,
  description: r.description,
  severity: r.severity,
  startedOn: r.startedOn,
  stillHappening: r.stillHappening,
  stoppedTaking: r.stoppedTaking,
  warningSigns: r.warningSigns,
  urgent: r.urgent,
  status: r.status,
  assignedTo: r.assignedTo ? { userId: r.assignedTo, name: await nameOf(r.assignedTo) } : null,
  taskId: r.taskId,
  outcome: r.outcome,
  outcomeNote: r.outcomeNote,
  patientMessage: r.patientMessage,
  reviewedBy: r.reviewedBy ? { userId: r.reviewedBy, name: await nameOf(r.reviewedBy) } : null,
  reviewedAt: r.reviewedAt,
  createdAt: r.createdAt,
});

/** The patient does not see the clinician's own note. */
const forPatient = (r: Awaited<ReturnType<typeof presentReport>>) => ({ ...r, outcomeNote: null });

export const reportSideEffect = async (patientUserId: string, input: SideEffectInput) => {
  const warningSigns = [...new Set(input.warningSigns ?? [])];
  const unknown = warningSigns.filter((s) => !(s in WARNING_SIGNS));
  if (unknown.length) throw new ValidationError(`Unknown warning sign: ${unknown.join(', ')}`);
  if (input.startedOn > kigaliDate(new Date())) throw new ValidationError('The start date cannot be in the future');
  const { emergencyNumber } = await getSettings();

  if (input.clientRecordId) {
    const [earlier] = await db
      .select()
      .from(sideEffectReports)
      .where(and(eq(sideEffectReports.patientUserId, patientUserId), eq(sideEffectReports.clientRecordId, input.clientRecordId)))
      .limit(1);
    if (earlier) {
      if (earlier.medicineKey !== input.medicineKey || earlier.description !== input.description.trim()) throw new ConflictError('A different report was already saved with this record ID.');
      return { report: forPatient(await presentReport(earlier)), routedTo: earlier.assignedTo ? 'prescriber' : 'unassigned', urgent: earlier.urgent, advice: adviceText(earlier.urgent, null, emergencyNumber), emergencyNumber, created: false };
    }
  }

  const medicine = await resolveMedicine(patientUserId, input.medicineKey);

  // Section 7: ticked warning signs are judged by the existing warning-sign rules, through a
  // symptom check-in (which raises the emergency signal and gives the advice).
  let urgent = false;
  let urgentAdvice: string | null = null;
  let checkinId: string | null = null;
  if (warningSigns.length) {
    const checkin = await addCheckin(patientUserId, {
      symptoms: [`Suspected side effect of ${medicine.name}`.slice(0, 100)],
      severity: CHECKIN_SEVERITY[input.severity],
      startedOn: input.startedOn,
      trend: 'new',
      warningSigns,
      notes: input.description.slice(0, 1000),
      clientRecordId: input.clientRecordId,
    });
    urgent = checkin.urgent;
    urgentAdvice = checkin.urgent ? checkin.advice : null;
    checkinId = checkin.checkinId;
  }

  const reviewer = await reviewerFor(patientUserId, medicine.prescription?.prescriberUserId ?? medicine.recordedBy ?? null);
  const row = await db.transaction(async (tx) => {
    const task = reviewer
      ? await reviewTask(tx, {
          patientUserId,
          ownerUserId: reviewer.userId,
          title: `Review suspected side effect (${input.severity})`,
          details: `Medicine: ${medicine.name}. Started ${input.startedOn}. ${input.description}`.slice(0, 2000),
          dueInHours: urgent || input.severity === 'severe' ? 4 : 48,
        })
      : null;
    const [created] = await tx
      .insert(sideEffectReports)
      .values({
        patientUserId,
        clientRecordId: input.clientRecordId ?? null,
        medicineKey: medicine.key,
        medicineName: medicine.name,
        prescriptionId: medicine.prescriptionId,
        medicationId: medicine.medicationId,
        description: input.description.trim(),
        severity: input.severity,
        startedOn: input.startedOn,
        stillHappening: input.stillHappening ?? true,
        stoppedTaking: input.stoppedTaking ?? false,
        warningSigns,
        urgent,
        checkinId,
        assignedTo: reviewer?.userId ?? null,
        taskId: task?.taskId ?? null,
      })
      .returning();
    return created;
  });
  if (reviewer) {
    void tellClinician(
      reviewer.userId,
      urgent ? 'Urgent: suspected side effect reported' : 'Suspected side effect reported',
      'A patient reported a suspected side effect. Open their record to review it and record an outcome.',
      `/doctor/patients/${patientUserId}`,
      `side-effect:${row.reportId}`,
    );
  } else {
    logger.warn('Side-effect report has no verified doctor to review it', { reportId: row.reportId });
  }
  return {
    report: forPatient(await presentReport(row)),
    routedTo: reviewer?.routedTo ?? 'unassigned',
    urgent,
    advice: adviceText(urgent, urgentAdvice, emergencyNumber, Boolean(reviewer)),
    emergencyNumber,
    created: true,
  };
};

const adviceText = (urgent: boolean, urgentAdvice: string | null, emergencyNumber: string, routed = true) =>
  urgent && urgentAdvice
    ? urgentAdvice
    : `${routed ? 'Your doctor has been asked to look at this.' : 'No doctor is linked to this medicine yet, so please contact your doctor or book an appointment.'} Do not stop or change a prescribed medicine unless a health worker tells you to. If you feel very unwell, call ${emergencyNumber}.`;

export const mySideEffectReports = async (patientUserId: string) =>
  Promise.all(
    (await db.select().from(sideEffectReports).where(eq(sideEffectReports.patientUserId, patientUserId)).orderBy(desc(sideEffectReports.createdAt)).limit(200)).map(
      async (r) => forPatient(await presentReport(r)),
    ),
  );

export const patientSideEffectReports = async (actor: Actor, patientUserId: string) => {
  await requireAccess(actor, patientUserId);
  return Promise.all(
    (await db.select().from(sideEffectReports).where(eq(sideEffectReports.patientUserId, patientUserId)).orderBy(desc(sideEffectReports.createdAt)).limit(200)).map(presentReport),
  );
};

/** A verified doctor with access records what was decided; the review task closes with it. */
export const recordSideEffectOutcome = async (actor: Actor, reportId: string, input: { outcome: SideEffectOutcome; note: string; patientMessage?: string }) => {
  await assertVerified(actor, ['doctor']);
  const [r] = await db.select().from(sideEffectReports).where(eq(sideEffectReports.reportId, reportId)).limit(1);
  if (!r) throw new NotFoundError('Side-effect report');
  await requireAccess(actor, r.patientUserId);
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(sideEffectReports)
      .set({
        status: 'reviewed',
        outcome: input.outcome,
        outcomeNote: input.note,
        patientMessage: input.patientMessage?.trim() || null,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(sideEffectReports.reportId, reportId), eq(sideEffectReports.status, 'open')))
      .returning();
    if (updated) await closeTask(tx, updated.taskId, actor.userId, 'done', `Side effect reviewed: ${input.outcome.replace(/_/g, ' ')}. ${input.note}`);
    return updated;
  });
  if (!row) throw new ConflictError('This report has already been reviewed');
  void tellPatient(row.patientUserId, 'Your side-effect report was reviewed', row.patientMessage ?? 'A doctor has reviewed your report. Open Medicines to see it.', `side-effect-reviewed:${row.reportId}`);
  return presentReport(row);
};

// ---------------------------------------------------------------------------------------------
// PD05: refill requests
// ---------------------------------------------------------------------------------------------

const presentRefill = async (r: RefillRequest, opts: { withPatientName?: boolean } = {}) => {
  const [p] = await db.select({ items: prescriptions.items }).from(prescriptions).where(eq(prescriptions.prescriptionId, r.prescriptionId)).limit(1);
  return {
    refillId: r.refillId,
    patientUserId: r.patientUserId,
    patientName: opts.withPatientName ? await nameOf(r.patientUserId) : null,
    prescriptionId: r.prescriptionId,
    medicines: (p?.items ?? []).map((i) => ({ name: i.name, strength: i.strength, form: i.form })),
    assignedTo: { userId: r.assignedTo, name: await nameOf(r.assignedTo) },
    note: r.note,
    status: r.status,
    draftPrescriptionId: r.draftPrescriptionId,
    newPrescriptionId: r.newPrescriptionId,
    decisionReason: r.decisionReason,
    decidedAt: r.decidedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
};

export const requestRefill = async (patientUserId: string, input: { prescriptionId: string; note?: string }) => {
  const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, input.prescriptionId)).limit(1);
  if (!p || p.patientUserId !== patientUserId || p.status === 'draft') throw new NotFoundError('Prescription');
  if (p.status !== 'signed') throw new ConflictError('A cancelled prescription cannot be refilled. Ask your doctor');
  const reviewer = await reviewerFor(patientUserId, p.prescriberUserId);
  if (!reviewer) throw new ConflictError('No doctor can review this refill right now. Please book an appointment');
  try {
    const row = await db.transaction(async (tx) => {
      const task = await reviewTask(tx, {
        patientUserId,
        ownerUserId: reviewer.userId,
        title: 'Review refill request',
        details: `Refill requested for the prescription signed ${p.signedAt ? kigaliDate(p.signedAt) : ''}.${input.note ? ` Patient's note: ${input.note}` : ''}`.slice(0, 2000),
        dueInHours: 72,
      });
      const [created] = await tx
        .insert(refillRequests)
        .values({ patientUserId, prescriptionId: p.prescriptionId, assignedTo: reviewer.userId, note: input.note?.trim() || null, taskId: task.taskId })
        .returning();
      return created;
    });
    void tellClinician(reviewer.userId, 'Refill request', 'A patient asked for a refill. Review it, then write and sign a new prescription or decline with a reason.', `/doctor/patients/${patientUserId}`, `refill:${row.refillId}`);
    return presentRefill(row);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new ConflictError('A refill of this prescription is already waiting for review');
    throw error;
  }
};

export const myRefills = async (patientUserId: string) =>
  Promise.all((await db.select().from(refillRequests).where(eq(refillRequests.patientUserId, patientUserId)).orderBy(desc(refillRequests.createdAt)).limit(200)).map((r) => presentRefill(r)));

export const withdrawRefill = async (patientUserId: string, refillId: string) => {
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(refillRequests)
      .set({ status: 'withdrawn', updatedAt: new Date() })
      .where(and(eq(refillRequests.refillId, refillId), eq(refillRequests.patientUserId, patientUserId), inArray(refillRequests.status, OPEN_REFILL_STATUSES)))
      .returning();
    if (updated) await closeTask(tx, updated.taskId, patientUserId, 'cancelled', 'The patient withdrew the refill request.');
    return updated;
  });
  if (!row) throw new NotFoundError('Open refill request');
  return presentRefill(row);
};

export const patientRefills = async (actor: Actor, patientUserId: string) => {
  await requireAccess(actor, patientUserId);
  return Promise.all(
    (await db.select().from(refillRequests).where(eq(refillRequests.patientUserId, patientUserId)).orderBy(desc(refillRequests.createdAt)).limit(200)).map((r) =>
      presentRefill(r, { withPatientName: true }),
    ),
  );
};

export const assignedRefills = async (actor: Actor, filter: { status?: 'open' | 'all' }) =>
  Promise.all(
    (
      await db
        .select()
        .from(refillRequests)
        .where(and(eq(refillRequests.assignedTo, actor.userId), filter.status === 'all' ? undefined : inArray(refillRequests.status, OPEN_REFILL_STATUSES)))
        .orderBy(desc(refillRequests.createdAt))
        .limit(300)
    ).map((r) => presentRefill(r, { withPatientName: true })),
  );

const assignedOpenRefill = async (actor: Actor, refillId: string) => {
  await assertVerified(actor, ['doctor']);
  const [r] = await db.select().from(refillRequests).where(eq(refillRequests.refillId, refillId)).limit(1);
  if (!r) throw new NotFoundError('Refill request');
  if (r.assignedTo !== actor.userId) throw new AuthorizationError('This refill request is assigned to another doctor');
  await requireAccess(actor, r.patientUserId);
  if (!OPEN_REFILL_STATUSES.includes(r.status)) throw new ConflictError(`This refill request is ${r.status.replace(/_/g, ' ')}`);
  return r;
};

/**
 * The doctor starts a new draft prescription with the original medicines, which they check and
 * change as needed. Only signing it approves the refill (see approveRefillForSignedDraft).
 */
export const draftRefillPrescription = async (actor: Actor, refillId: string) => {
  const r = await assignedOpenRefill(actor, refillId);
  if (r.draftPrescriptionId) {
    const [draft] = await db.select({ status: prescriptions.status }).from(prescriptions).where(eq(prescriptions.prescriptionId, r.draftPrescriptionId)).limit(1);
    if (draft?.status === 'draft') return presentRefill(r, { withPatientName: true });
  }
  const [original] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, r.prescriptionId)).limit(1);
  const draft = await createPrescription(actor, { patientUserId: r.patientUserId, items: itemsAsInput(original.items), notes: `Refill of the prescription signed ${original.signedAt ? kigaliDate(original.signedAt) : ''}`.trim() });
  const [row] = await db
    .update(refillRequests)
    .set({ status: 'in_review', draftPrescriptionId: draft.prescriptionId, updatedAt: new Date() })
    .where(and(eq(refillRequests.refillId, refillId), inArray(refillRequests.status, OPEN_REFILL_STATUSES)))
    .returning();
  if (!row) throw new ConflictError('This refill request changed meanwhile');
  return presentRefill(row, { withPatientName: true });
};

/** Called inside the signing transaction. Returns the approved request, if the prescription was a refill draft. */
export const approveRefillForSignedDraft = async (tx: Tx, prescriptionId: string, actorUserId: string): Promise<RefillRequest | null> => {
  const [row] = await tx
    .update(refillRequests)
    .set({ status: 'approved', newPrescriptionId: prescriptionId, decidedBy: actorUserId, decidedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(refillRequests.draftPrescriptionId, prescriptionId), eq(refillRequests.status, 'in_review')))
    .returning();
  if (!row) return null;
  await closeTask(tx, row.taskId, actorUserId, 'done', 'Refill approved: a new prescription was signed.');
  return row;
};

export const afterRefillApproved = (r: RefillRequest) =>
  tellPatient(r.patientUserId, 'Your refill was approved', 'Your doctor signed a new prescription. Open Prescriptions to see it.', `refill-approved:${r.refillId}`).catch(() => undefined);

export const declineRefill = async (actor: Actor, refillId: string, input: { reason: string }) => {
  await assignedOpenRefill(actor, refillId);
  const row = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(refillRequests)
      .set({ status: 'declined', decisionReason: input.reason, decidedBy: actor.userId, decidedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(refillRequests.refillId, refillId), inArray(refillRequests.status, OPEN_REFILL_STATUSES)))
      .returning();
    if (updated) await closeTask(tx, updated.taskId, actor.userId, 'done', `Refill declined: ${input.reason}`);
    return updated;
  });
  if (!row) throw new ConflictError('This refill request changed meanwhile');
  void tellPatient(row.patientUserId, 'Your refill request was declined', `Your doctor said: ${input.reason}`, `refill-declined:${row.refillId}`);
  return presentRefill(row, { withPatientName: true });
};

// ---------------------------------------------------------------------------------------------
// EM16: checks a doctor sees while writing a prescription
// ---------------------------------------------------------------------------------------------

export const prescriptionSafetyCheck = async (actor: Actor, prescriptionId: string) => {
  const [p] = await db.select().from(prescriptions).where(eq(prescriptions.prescriptionId, prescriptionId)).limit(1);
  if (!p || (p.status === 'draft' && p.prescriberUserId !== actor.userId)) throw new NotFoundError('Prescription');
  await requireAccess(actor, p.patientUserId);
  return {
    patientUserId: p.patientUserId,
    check: await checkForPatient(p.patientUserId, p.items.map((i) => i.medicineCode), { excludePrescriptionId: p.prescriptionId }),
  };
};
