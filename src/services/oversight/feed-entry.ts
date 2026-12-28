/**
 * Owner oversight, owner decision (28 Dec 2026): the feed shows ACTIONS ONLY, never health content.
 *
 * A feed entry is built field by field from an allowlist. Nothing from the audit row's details is
 * copied wholesale, so a handler that one day records a symptom, a note or a reading in its audit
 * details cannot leak it here. The tests feed rows full of clinical fields and check none survive.
 */
import { appOf, describe, outcomeOf, targetOf, type OversightApp, type OversightCategory, type OversightOutcome } from './classify';

/** Field names that carry health content. Never sent, even as a changed-field name. */
export const HEALTH_FIELD_PATTERN =
  /symptom|diagnos|note|complaint|finding|exam|history|allerg|medication|medicine|dose|dosage|drug|prescri|result|reading|value|vital|temperature|pressure|pulse|glucose|weight|height|bmi|message|text|content|question|answer|transcript|summary|reason|sexual|pregnan|mental|mood|treatment|plan|condition|icd|code|outcome_notes|follow/i;

/** Categories where a change's field names (and, for features and prices, its values) are shown. */
const CHANGE_FIELDS_SHOWN: ReadonlySet<OversightCategory> = new Set(['features_prices', 'accounts', 'licences', 'admin']);
const CHANGE_VALUES_SHOWN: ReadonlySet<OversightCategory> = new Set(['features_prices']);
/** From a whole record logged as one change (a new price row), only these fields are shown. */
const RECORD_FIELDS_SHOWN = ['chargeMode', 'amountRwf', 'firstUseFree', 'status', 'enabled'] as const;

export interface OversightRawRow {
  logId: string;
  at: Date | string;
  action: string;
  details: Record<string, unknown> | null;
  ipAddress: string | null;
  actorUserId: string | null;
  actorType: string | null;
  actorFirstName: string | null;
  actorLastName: string | null;
  actorMrn: string | null;
  subjectMrn: string | null;
  facilityId: string | null;
  facilityName: string | null;
}

export interface OversightFeedEntry {
  id: string;
  at: string;
  app: OversightApp;
  category: OversightCategory;
  verb: string;
  object: string | null;
  summary: string;
  action: string;
  actor: { userId: string | null; name: string | null; role: string | null; mrn: string | null };
  subject: { mrn: string } | null;
  target: { type: string; id: string } | null;
  facility: { id: string; name: string | null } | null;
  outcome: OversightOutcome;
  statusCode: number | null;
  ipAddress: string | null;
  requestId: string | null;
  changedFields: string[] | null;
  changes: Record<string, { from: string | number | boolean | null; to: string | number | boolean | null }> | null;
  refusal: string | null;
}

const scalar = (v: unknown): string | number | boolean | null =>
  v === null || v === undefined ? null : typeof v === 'number' || typeof v === 'boolean' ? v : typeof v === 'string' ? v.slice(0, 80) : null;

const actorName = (row: OversightRawRow): string | null => {
  // Patients are named by their record number only.
  if (row.actorType === 'patient') return null;
  const name = [row.actorFirstName, row.actorLastName].filter(Boolean).join(' ').trim();
  if (!name) return null;
  return row.actorType === 'doctor' ? `Dr ${name}` : name;
};

/** Fixed refusal sentences from the permission engine and role checks; anything longer is dropped. */
const refusalOf = (details: Record<string, unknown>, outcome: OversightOutcome): string | null => {
  if (outcome !== 'denied') return null;
  const reason = details.reason ?? details.refusal;
  if (typeof reason !== 'string' || reason.length > 160) return null;
  return reason;
};

export const toFeedEntry = (row: OversightRawRow): OversightFeedEntry => {
  const details = (row.details ?? {}) as Record<string, unknown>;
  const words = describe(row.action, details);
  const outcome = outcomeOf(details);
  const statusCode = Number.isInteger(Number(details.statusCode)) && details.statusCode !== undefined ? Number(details.statusCode) : null;

  let changedFields: string[] | null = null;
  let changes: OversightFeedEntry['changes'] = null;
  const raw = details.changes;
  if (raw && typeof raw === 'object' && CHANGE_FIELDS_SHOWN.has(words.category)) {
    const keys = Object.keys(raw as Record<string, unknown>).filter((k) => !HEALTH_FIELD_PATTERN.test(k)).slice(0, 20);
    changedFields = keys.length ? keys : null;
    if (CHANGE_VALUES_SHOWN.has(words.category)) {
      changes = {};
      for (const k of keys) {
        const v = (raw as Record<string, unknown>)[k];
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          // { from, to } pairs; from a whole record (a price row, say) only a few named price fields are copied.
          if ('from' in v || 'to' in v) changes[k] = { from: scalar((v as Record<string, unknown>).from), to: scalar((v as Record<string, unknown>).to) };
          else
            for (const f of RECORD_FIELDS_SHOWN)
              if (f in v) changes[`${k}.${f}`] = { from: null, to: scalar((v as Record<string, unknown>)[f]) };
        } else if (typeof v !== 'object') {
          changes[k] = { from: null, to: scalar(v) };
        }
      }
      if (!Object.keys(changes).length) changes = null;
    }
  }

  const role = row.actorType ?? (typeof details.actorRole === 'string' ? details.actorRole : null);
  return {
    id: row.logId,
    at: new Date(row.at).toISOString(),
    app: appOf(details, row.action),
    category: words.category,
    verb: words.verb,
    object: words.object,
    summary: words.summary,
    action: row.action.slice(0, 255),
    actor: {
      userId: row.actorUserId,
      name: actorName(row),
      role: role ?? (row.actorUserId ? null : 'system'),
      mrn: row.actorType === 'patient' ? row.actorMrn : null,
    },
    subject: row.subjectMrn ? { mrn: row.subjectMrn } : null,
    target: targetOf(details.target),
    facility: row.facilityId ? { id: row.facilityId, name: row.facilityName } : null,
    outcome,
    statusCode,
    ipAddress: row.ipAddress,
    requestId: typeof details.requestId === 'string' ? details.requestId : null,
    changedFields,
    changes,
    refusal: refusalOf(details, outcome),
  };
};

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Formula injection: a cell starting with = + - @ is opened as text.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const CSV_COLUMNS = ['time', 'app', 'category', 'what', 'actor', 'actor_role', 'patient_mrn', 'target_type', 'target_id', 'facility', 'outcome', 'status', 'ip', 'request_id', 'action'] as const;

export const toCsvRow = (e: OversightFeedEntry) =>
  [
    e.at,
    e.app,
    e.category,
    e.summary,
    e.actor.name ?? (e.actor.mrn ? `Patient ${e.actor.mrn}` : e.actor.role ?? ''),
    e.actor.role,
    e.subject?.mrn,
    e.target?.type,
    e.target?.id,
    e.facility?.name ?? e.facility?.id,
    e.outcome,
    e.statusCode,
    e.ipAddress,
    e.requestId,
    e.action,
  ]
    .map(csvCell)
    .join(',');
