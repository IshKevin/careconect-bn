import { createHash } from 'crypto';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { finishAuditEvent, recordAuditEvent } from '../audit.service';
import { AppointmentService } from '../appointment.service';
import { pressSos } from '../emergency.service';
import { getPreferences, setPreference } from '../notify.service';
import { getSettings } from '../settings.service';
import { normalizeRwandaPhone } from '../phone-auth.service';
import { checkPin, pinLockMinutes, saveUssdLanguage } from './pin.service';
import { ussdStore } from './session-store';
import type { UssdAppointment, UssdDeps } from './menu';
import type { UssdLanguage } from './texts';

// The USSD menus' link to the rest of IsanoMed: the same services the app uses (cancellation
// rules, the emergency workflow, notification preferences), and counts only for results.

const rows = async <T = Record<string, unknown>>(query: SQL): Promise<T[]> => (await db.execute(query)) as unknown as T[];

const appointments = new AppointmentService();

/** "Results" are lab results released to the patient; "prescriptions" are signed ones. Counts only. */
export const NEW_WITHIN_DAYS = 30;

export const ussdDeps = (): UssdDeps => ({
  store: ussdStore(),
  keyPrefix: config.jobs.prefix,
  sessionSeconds: config.ussd.sessionSeconds,

  async emergencyNumber() {
    return (await getSettings()).emergencyNumber;
  },

  async accountByPhone(phoneInput) {
    const phone = normalizeRwandaPhone(phoneInput);
    if (!phone) return null;
    // Only a patient whose number is confirmed: an unconfirmed number may belong to someone else.
    const [row] = await rows<{ user_id: string; pin_hash: string | null; language: string | null }>(sql`
      SELECT u.user_id, ua.pin_hash, ua.language
      FROM users u LEFT JOIN ussd_access ua ON ua.user_id = u.user_id
      WHERE u.phone_number = ${phone} AND u.user_type = 'patient' AND u.account_status = 'active' AND u.phone_verified IS NOT NULL
      LIMIT 1`);
    if (!row) return null;
    return { userId: row.user_id, hasPin: Boolean(row.pin_hash), language: (row.language as UssdLanguage | null) ?? null };
  },

  pinLockMinutes,
  checkPin,

  async saveLanguage(userId, language) {
    await saveUssdLanguage(userId, language);
  },

  async raiseSos(userId, sessionId) {
    try {
      const key = `ussd-${createHash('sha256').update(sessionId).digest('hex').slice(0, 40)}`;
      await pressSos(userId, { idempotencyKey: key, channel: 'ussd' });
      return 'sent';
    } catch (error) {
      logger.error('USSD SOS could not be raised', { error: (error as Error).message });
      return 'failed';
    }
  },

  async upcomingAppointments(userId) {
    const list = await rows<{ appointment_id: string; scheduled_date: string; scheduled_time: string; facility_name: string | null; first_name: string | null; last_name: string | null }>(sql`
      SELECT a.appointment_id, a.scheduled_date::text AS scheduled_date, a.scheduled_time::text AS scheduled_time,
             f.name AS facility_name, up.first_name, up.last_name
      FROM appointments a
      JOIN doctors d ON d.doctor_id = a.doctor_id
      LEFT JOIN user_profiles up ON up.user_id = d.user_id
      LEFT JOIN facilities f ON f.facility_id = a.facility_id
      WHERE a.patient_id = ${userId}
        AND a.appointment_status IN ('scheduled', 'confirmed', 'rescheduled')
        AND (a.scheduled_date + a.scheduled_time) >= (now() AT TIME ZONE ${config.rwanda.timezone})
      ORDER BY a.scheduled_date, a.scheduled_time
      LIMIT 3`);
    return list.map<UssdAppointment>((r) => ({
      appointmentId: r.appointment_id,
      date: r.scheduled_date,
      time: r.scheduled_time,
      facilityName: r.facility_name,
      doctorName: [r.first_name, r.last_name].filter(Boolean).join(' ') || null,
    }));
  },

  async cancelAppointment(userId, appointmentId) {
    await appointments.cancelAppointment({ userId, userType: 'patient' }, appointmentId, 'Cancelled by phone (USSD)');
  },

  async newCounts(userId) {
    const [counts] = await rows<{ results: number; prescriptions: number }>(sql`
      SELECT
        (SELECT count(*)::int FROM lab_results r
           JOIN lab_order_items i ON i.item_id = r.item_id
           JOIN lab_orders o ON o.order_id = i.order_id
          WHERE o.patient_user_id = ${userId} AND r.status = 'released'
            AND r.released_at > now() - make_interval(days => ${NEW_WITHIN_DAYS})) AS results,
        (SELECT count(*)::int FROM prescriptions p
          WHERE p.patient_user_id = ${userId} AND p.status = 'signed'
            AND p.signed_at > now() - make_interval(days => ${NEW_WITHIN_DAYS})) AS prescriptions`);
    return { results: Number(counts?.results ?? 0), prescriptions: Number(counts?.prescriptions ?? 0) };
  },

  async smsReminders(userId) {
    const prefs = await getPreferences(userId);
    return Boolean(prefs.categories.find((c) => c.category === 'reminders')?.channels.sms);
  },

  async setSmsReminders(userId, on) {
    await setPreference(userId, { category: 'reminders', channel: 'sms', enabled: on });
  },

  async audit(userId, action, details = {}) {
    try {
      const { statusCode = 200, ...rest } = details as { statusCode?: number } & Record<string, unknown>;
      const logId = await recordAuditEvent({ userId: userId ?? undefined, action, details: { ...rest, channel: 'ussd' } });
      await finishAuditEvent(logId, statusCode);
    } catch (error) {
      logger.error('USSD activity could not be audited', { action, error: (error as Error).message });
    }
  },
});
