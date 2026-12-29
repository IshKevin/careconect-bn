import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { getConsentState } from './consent.service';
import { getAccessHistory } from './patient-record.service';

// Patient "My data" page (redesign spec item 3): a plain-language inventory of what IsanoMed
// holds about the signed-in patient. Counts and dates only; the apps explain each category in
// en/rw/fr, keyed by its id. Only the patient themselves reads it (see the route).

export const MY_DATA_CATEGORIES = [
  'profile',
  'health_history',
  'contacts',
  'appointments',
  'consultations',
  'prescriptions',
  'lab_results',
  'measurements',
  'documents',
  'emergency_cases',
  'payments',
  'intake_answers',
  'messages',
  'ai_runs',
] as const;
export type MyDataCategory = (typeof MY_DATA_CATEGORIES)[number];

export const SHARING_NOTE =
  'For statistics, the data platform receives a reduced copy of some records: internal ids, statuses, codes, times, a five-year age band and sex. ' +
  'It never receives your name, phone number, address, notes or results.';

export const RETENTION_NOTE =
  'How long each kind of record is kept has not been decided and approved yet. You can ask for a copy of your information or a correction at any time.';

type Row = Record<string, unknown>;
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** One row per category: how many records and when the newest one last changed. */
const countCategories = async (patientUserId: string) => {
  const me = patientUserId;
  const result = (await db.execute(sql`
    SELECT 'profile' AS id, count(*)::int AS count, max(updated_at) AS last FROM user_profiles WHERE user_id = ${me}
    UNION ALL
    SELECT 'health_history', count(*)::int, max(last) FROM (
      SELECT h.updated_at AS last FROM patient_medical_history h JOIN patients p ON p.patient_id = h.patient_id WHERE p.user_id = ${me}
      UNION ALL SELECT a.updated_at FROM patient_allergies a JOIN patients p ON p.patient_id = a.patient_id WHERE p.user_id = ${me}
      UNION ALL SELECT m.updated_at FROM patient_medications m JOIN patients p ON p.patient_id = m.patient_id WHERE p.user_id = ${me}
      -- The doctor's consultation history (EMR step 4), one source of truth with the old rows.
      UNION ALL SELECT i.updated_at FROM history_items i WHERE i.patient_user_id = ${me} AND i.status <> 'entered_in_error'
    ) hh
    UNION ALL
    SELECT 'contacts', count(*)::int, max(updated_at) FROM patient_emergency_contacts WHERE patient_user_id = ${me}
    UNION ALL
    SELECT 'appointments', count(*)::int, max(updated_at) FROM appointments WHERE patient_id = ${me}
    UNION ALL
    SELECT 'consultations', count(*)::int, max(updated_at) FROM consultations WHERE patient_id = ${me}
    UNION ALL
    SELECT 'prescriptions', count(*)::int, max(updated_at) FROM prescriptions WHERE patient_user_id = ${me}
    UNION ALL
    SELECT 'lab_results', count(*)::int, max(coalesce(r.released_at, r.entered_at))
      FROM lab_results r JOIN lab_order_items i ON i.item_id = r.item_id JOIN lab_orders o ON o.order_id = i.order_id
      WHERE o.patient_user_id = ${me}
    UNION ALL
    SELECT 'measurements', count(*)::int, max(created_at) FROM patient_measurements WHERE patient_user_id = ${me}
    UNION ALL
    SELECT 'documents', count(*)::int, max(updated_at) FROM patient_documents WHERE patient_user_id = ${me} AND deleted_at IS NULL
    UNION ALL
    SELECT 'emergency_cases', count(*)::int, max(updated_at) FROM emergency_cases WHERE patient_user_id = ${me}
    UNION ALL
    SELECT 'payments', count(*)::int, max(updated_at) FROM payment_transactions WHERE patient_id = ${me}
    UNION ALL
    SELECT 'intake_answers', count(*)::int, max(a.answered_at)
      FROM intake_answers a JOIN intake_sessions s ON s.intake_id = a.intake_id WHERE s.patient_user_id = ${me}
    UNION ALL
    SELECT 'messages', count(*)::int, max(m.created_at)
      FROM messages m JOIN message_threads t ON t.thread_id = m.thread_id WHERE t.patient_user_id = ${me}
    UNION ALL
    SELECT 'ai_runs', count(*)::int, max(r.created_at)
      FROM ai_runs r LEFT JOIN intake_sessions s ON s.intake_id = r.intake_id
      WHERE r.patient_user_id = ${me} OR s.patient_user_id = ${me}`)) as unknown as Row[];
  const byId = new Map(result.map((r) => [String(r.id), r]));
  return MY_DATA_CATEGORIES.map((id) => {
    const row = byId.get(id);
    return { id, count: row ? Number(row.count ?? 0) : 0, lastUpdatedAt: row ? iso(row.last) : null };
  });
};

/** Views and changes of the patient's record by other people in the last 30 days (same rule as access history). */
const accessCount30Days = async (patientUserId: string) => {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS n FROM audit_logs
    WHERE details->>'subjectUserId' = ${patientUserId}
      AND (user_id IS NULL OR user_id <> ${patientUserId})
      AND timestamp >= now() - interval '30 days'`)) as unknown as Row[];
  return Number(row?.n ?? 0);
};

const consentStatus = (status: string): 'granted' | 'withdrawn' | 'never' =>
  status === 'granted' ? 'granted' : status === 'withdrawn' ? 'withdrawn' : 'never';

export const getMyData = async (patientUserId: string) => {
  const categories = await countCategories(patientUserId);
  const consents = (await getConsentState(patientUserId)).map((c) => ({
    purpose: c.purpose,
    status: consentStatus(c.status),
    updatedAt: iso(c.recordedAt),
  }));
  const latest = await getAccessHistory(patientUserId, { limit: 5 });
  const last30Days = await accessCount30Days(patientUserId);
  const aiRuns = categories.find((c) => c.id === 'ai_runs')!;

  return {
    generatedAt: new Date().toISOString(),
    categories,
    consents,
    access: {
      last30Days,
      latest: latest.map((entry) => ({ at: new Date(entry.at).toISOString(), actorRole: entry.role, action: entry.what })),
    },
    ai: {
      runs: aiRuns.count,
      lastRunAt: aiRuns.lastUpdatedAt,
      consent: consents.find((c) => c.purpose === 'ai_assistance')?.status ?? ('never' as const),
    },
    sharing: { analytics: 'pseudonymised' as const, note: SHARING_NOTE },
    // No approved retention policy exists in the repositories (docs/database.md lists aspirations only).
    retention: { status: 'draft' as const, note: RETENTION_NOTE },
  };
};
