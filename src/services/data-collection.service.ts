import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';

// Admin "Data collection" dashboard (redesign spec item 1): what the platform collects for
// analytics and how far the data platform got. Counts and times only, never event content.
//
// Events are written by database triggers (migration 0018) into the analytics_events outbox; the
// data platform reads them through GET /api/v1/analytics/events, which records its progress in
// analytics_export_state (migration 0031).

export const DATA_PLATFORM_CONSUMER = 'data_platform';

export const PRIVACY_NOTE =
  'Only a reduced copy of each change leaves the core system: internal ids, statuses, codes, times, five-year age bands and sex. ' +
  'No names, phone numbers, addresses, free text, clinical notes, result values or locations are sent to the data platform.';

type Row = Record<string, unknown>;
const rows = async (query: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(query)) as unknown as Row[];
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

/** Records the data platform's latest fetch: when, the cursor it now holds and how many events it got. */
export const recordExport = async (exportedSeq: number, batchSize: number) => {
  await db.execute(sql`
    INSERT INTO analytics_export_state (consumer, exported_seq, last_export_at, last_batch_size)
    VALUES (${DATA_PLATFORM_CONSUMER}, ${exportedSeq}, now(), ${batchSize})
    ON CONFLICT (consumer) DO UPDATE SET exported_seq = EXCLUDED.exported_seq, last_export_at = EXCLUDED.last_export_at,
      last_batch_size = EXCLUDED.last_batch_size`);
};

export const dataCollectionSummary = async (hours = 24) => {
  // The window is whole hours: the current hour and the (hours - 1) before it.
  const start = sql`date_trunc('hour', now()) - make_interval(hours => ${hours - 1})`;

  const perHour = await rows(sql`
    SELECT h.hour, count(e.seq)::int AS events
    FROM generate_series(${start}, date_trunc('hour', now()), interval '1 hour') AS h(hour)
    LEFT JOIN analytics_events e ON e.occurred_at >= h.hour AND e.occurred_at < h.hour + interval '1 hour'
    GROUP BY h.hour ORDER BY h.hour`);

  const byEntity = await rows(sql`
    SELECT entity,
      count(*) FILTER (WHERE op = 'insert')::int AS inserts,
      count(*) FILTER (WHERE op = 'update')::int AS updates,
      count(*) FILTER (WHERE op = 'delete')::int AS deletes,
      count(*) FILTER (WHERE op = 'snapshot')::int AS snapshots,
      count(*)::int AS total
    FROM analytics_events WHERE occurred_at >= ${start}
    GROUP BY entity ORDER BY total DESC, entity`);

  const [latest] = await rows(sql`
    SELECT max(seq)::text AS seq, max(occurred_at) AS at FROM analytics_events`);
  const [state] = await rows(sql`
    SELECT exported_seq::text AS seq, last_export_at AS at FROM analytics_export_state WHERE consumer = ${DATA_PLATFORM_CONSUMER}`);
  const exportedSeq = numOrNull(state?.seq);
  let pendingEvents: number | null = null;
  if (exportedSeq !== null) {
    // Counted rather than latestSeq - exportedSeq, so gaps in the sequence are not reported as events.
    const [pending] = await rows(sql`SELECT count(*)::int AS n FROM analytics_events WHERE seq > ${exportedSeq}`);
    pendingEvents = num(pending?.n);
  }

  const entities = byEntity.map((r) => ({
    entity: String(r.entity),
    inserts: num(r.inserts),
    updates: num(r.updates),
    deletes: num(r.deletes),
    snapshots: num(r.snapshots),
  }));

  return {
    windowHours: hours,
    generatedAt: new Date().toISOString(),
    totals: { events: byEntity.reduce((sum, r) => sum + num(r.total), 0), entities: entities.length },
    perHour: perHour.map((r) => ({ hour: new Date(r.hour as string).toISOString(), events: num(r.events) })),
    byEntity: entities,
    // Events are written by database triggers, which do not know which app caused the change, and
    // requests do not record their channel either. Not derivable, so not reported.
    bySource: null,
    pipeline: {
      latestEventAt: isoOrNull(latest?.at),
      latestSeq: numOrNull(latest?.seq),
      exportedSeq,
      lastExportAt: isoOrNull(state?.at),
      pendingEvents,
      consumerConfigured: !!config.analytics.exportToken,
    },
    privacy: { pseudonymised: true as const, note: PRIVACY_NOTE },
  };
};
