import { and, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { logger } from '../config/logger';
import { beat, registerWorker } from './worker-heartbeat';
import { appointments, doctors, patientPreferences, patients, userProfiles, users } from '../db/schemas';
import type { EmailTemplateName } from './email.service';
import { notify } from './notify.service';

// PC03/PC04, NT07: appointment notices (in the app, and by email, SMS or push as the patient chose).
// They say who and when, never why. On lock screens and in SMS only the date and time appear
// (notification-templates.ts). A failure to send never fails the booking itself.

export const KIGALI_OFFSET = '+02:00';
export const appointmentStart = (date: string, time: string) => new Date(`${date}T${time}${KIGALI_OFFSET}`);

const formatDate = (date: string) =>
  new Date(`${date}T12:00:00${KIGALI_OFFSET}`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Kigali' });
const formatTime = (time: string) => time.slice(0, 5);

const loadForEmail = async (appointmentId: string) => {
  const [row] = await db
    .select({
      appointmentId: appointments.appointmentId,
      scheduledDate: appointments.scheduledDate,
      scheduledTime: appointments.scheduledTime,
      patientEmail: users.email,
      patientUserId: appointments.patientId,
      doctorUserId: doctors.userId,
    })
    .from(appointments)
    .innerJoin(users, eq(users.userId, appointments.patientId))
    .innerJoin(doctors, eq(doctors.doctorId, appointments.doctorId))
    .where(eq(appointments.appointmentId, appointmentId))
    .limit(1);
  if (!row) return null;
  const [doctor] = await db
    .select({ firstName: userProfiles.firstName, lastName: userProfiles.lastName })
    .from(userProfiles)
    .where(eq(userProfiles.userId, row.doctorUserId))
    .limit(1);
  return { ...row, doctorName: doctor ? `Dr. ${doctor.firstName} ${doctor.lastName}` : 'your doctor' };
};

export const notifyAppointmentChange = async (
  appointmentId: string,
  template: Extract<EmailTemplateName, 'appointment-confirmed' | 'appointment-rescheduled' | 'appointment-cancelled'>,
) => {
  try {
    const row = await loadForEmail(appointmentId);
    if (!row) return;
    await notify({
      userId: row.patientUserId,
      template,
      data: { doctorName: row.doctorName, date: formatDate(row.scheduledDate), time: formatTime(row.scheduledTime) },
      link: '/patient/appointments',
      // The same change is never sent twice (for example after a retried request).
      dedupeKey: `${template}:${appointmentId}:${row.scheduledDate}:${row.scheduledTime}`,
    });
  } catch (error) {
    logger.error('Appointment email failed', { appointmentId, template, error: error instanceof Error ? error.message : String(error) });
  }
};

/**
 * PC04: sends each due reminder once. An appointment is due when it starts within the patient's
 * chosen lead time (default 24 hours) and has not had a reminder since it was last moved.
 * The row is claimed with a conditional update before the email goes out, so two workers (or two
 * API instances) never send the same reminder.
 */
export const sendDueReminders = async (now = new Date()) => {
  const horizon = new Date(now.getTime() + 7 * 24 * 3_600_000);
  const candidates = await db
    .select({
      appointmentId: appointments.appointmentId,
      scheduledDate: appointments.scheduledDate,
      scheduledTime: appointments.scheduledTime,
      patientUserId: appointments.patientId,
      remindersOn: patientPreferences.appointmentReminders,
      leadHours: patientPreferences.appointmentReminderTiming,
    })
    .from(appointments)
    .innerJoin(users, eq(users.userId, appointments.patientId))
    .leftJoin(patients, eq(patients.userId, appointments.patientId))
    .leftJoin(patientPreferences, eq(patientPreferences.patientId, patients.patientId))
    .where(
      and(
        isNull(appointments.reminderSentAt),
        sql`${appointments.appointmentStatus} IN ('scheduled', 'confirmed', 'rescheduled')`,
        gte(appointments.scheduledDate, now.toISOString().slice(0, 10)),
        lte(appointments.scheduledDate, horizon.toISOString().slice(0, 10)),
        eq(users.accountStatus, 'active'),
      ),
    )
    .limit(500);

  let sent = 0;
  for (const row of candidates) {
    if (row.remindersOn === false) continue;
    const start = appointmentStart(row.scheduledDate, row.scheduledTime);
    const lead = Number(row.leadHours ?? 24) * 3_600_000;
    if (start.getTime() <= now.getTime() || start.getTime() - now.getTime() > lead) continue;

    const [claimed] = await db
      .update(appointments)
      .set({ reminderSentAt: now })
      .where(
        and(
          eq(appointments.appointmentId, row.appointmentId),
          isNull(appointments.reminderSentAt),
          eq(appointments.scheduledDate, row.scheduledDate),
          eq(appointments.scheduledTime, row.scheduledTime),
        ),
      )
      .returning({ id: appointments.appointmentId });
    if (!claimed) continue;

    try {
      await notify({
        userId: row.patientUserId,
        template: 'appointment-reminder',
        data: { date: formatDate(row.scheduledDate), time: formatTime(row.scheduledTime) },
        link: '/patient/appointments',
        dedupeKey: `appointment-reminder:${row.appointmentId}:${row.scheduledDate}:${row.scheduledTime}`,
      });
      sent++;
    } catch (error) {
      logger.error('Reminder email failed', { appointmentId: row.appointmentId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { checked: candidates.length, sent };
};

let timer: NodeJS.Timeout | null = null;

/** Started from index.ts. REMINDER_INTERVAL_MINUTES=0 turns the worker off. */
export const startReminderWorker = (intervalMinutes: number) => {
  if (timer || intervalMinutes <= 0) return;
  registerWorker('appointment-reminders', intervalMinutes * 60_000);
  const run = () =>
    sendDueReminders()
      .then((result) => {
        beat('appointment-reminders', true);
        if (result.sent) logger.info(`Appointment reminders sent: ${result.sent}`);
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        beat('appointment-reminders', false, message);
        logger.error('Reminder run failed', { error: message });
      });
  timer = setInterval(run, intervalMinutes * 60_000);
  timer.unref();
  setTimeout(run, 30_000).unref();
};
