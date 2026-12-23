import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { sql, type SQL } from 'drizzle-orm';
import { db } from '../config/database';
import { config } from '../config/env';
import { logger } from '../config/logger';
import { currentContext } from '../utils/request-context';

// Section 16.2: domain events. Every event is checked against its contract in isanomed-contracts
// (vendored in src/contracts) before it is recorded, and recorded in the outbox table
// domain_events, inside the caller's transaction when one is passed. Consumers read them in order
// from GET /api/v1/events. Delivery is at least once: consumers ignore an eventId they have seen.

export const PRODUCER = 'careconect-bn';

export type EventType =
  | 'patient.registered'
  | 'patient.profile.updated'
  | 'consent.granted'
  | 'consent.withdrawn'
  | 'case.submitted'
  | 'case.assigned'
  | 'case.reviewed'
  | 'alert.raised'
  | 'alert.acknowledged'
  | 'alert.escalated'
  | 'alert.closed'
  | 'prescription.signed'
  | 'prescription.dispensed'
  | 'appointment.booked'
  | 'appointment.completed'
  | 'referral.created'
  | 'result.released'
  | 'payment.succeeded';

export interface EventActor {
  kind: 'user' | 'system' | 'partner';
  userId?: string;
  role?: string;
  partnerId?: string;
}

export interface PublishInput {
  type: EventType;
  subjectId: string;
  data: Record<string, unknown>;
  /** One event per key; the same change recorded twice is ignored. Defaults to type + subject. */
  dedupeKey?: string;
  /** Defaults to the signed-in user of the current request, or `system` outside a request. */
  actor?: EventActor;
  occurredAt?: Date;
}

/** Anything that can run SQL: the db itself or a transaction. */
interface Executor {
  execute: (query: SQL) => Promise<unknown>;
}

export class EventContractError extends Error {
  constructor(type: string, detail: string) {
    super(`Event ${type} does not match its contract: ${detail}`);
    this.name = 'EventContractError';
  }
}

interface CatalogueEntry {
  type: string;
  version: number;
  schema: string;
  producer: string;
  subjectKind: string;
}

let contracts: { validators: Map<string, ValidateFunction>; entries: Map<string, CatalogueEntry> } | null = null;

const loadContracts = () => {
  if (contracts) return contracts;
  const dir = resolve(process.cwd(), config.events.contractsDir);
  const ajv = new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
  addFormats(ajv);
  ajv.addSchema(JSON.parse(readFileSync(join(dir, 'common/common.v1.schema.json'), 'utf8')));
  for (const f of readdirSync(join(dir, 'events')).filter((n) => n.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(readFileSync(join(dir, 'events', f), 'utf8')));
  }
  const catalogue = JSON.parse(readFileSync(join(dir, 'events/catalogue.json'), 'utf8')).events as CatalogueEntry[];
  const entries = new Map<string, CatalogueEntry>();
  const validators = new Map<string, ValidateFunction>();
  for (const e of catalogue.filter((x) => x.producer === PRODUCER)) {
    const validate = ajv.getSchema(`https://isanomed.org/contracts/events/${e.schema}`);
    if (!validate) throw new Error(`Event contract ${e.schema} is listed but missing from ${dir}`);
    entries.set(e.type, e);
    validators.set(e.type, validate);
  }
  contracts = { validators, entries };
  return contracts;
};

/** Loads and compiles every contract at startup, so a broken contract stops the server, not a request. */
export const assertEventContractsLoad = () => {
  const { entries } = loadContracts();
  return entries.size;
};

const defaultActor = (): EventActor => {
  const { user } = currentContext();
  return user ? { kind: 'user', userId: user.userId, role: user.userType } : { kind: 'system' };
};

/** Builds the event and checks it against the contract. Exported for tests. */
export const buildEvent = (input: PublishInput) => {
  const { validators, entries } = loadContracts();
  const entry = entries.get(input.type);
  const validate = validators.get(input.type);
  if (!entry || !validate) throw new EventContractError(input.type, 'not in the catalogue for this producer');
  const event = {
    eventId: randomUUID(),
    type: input.type,
    version: entry.version,
    occurredAt: (input.occurredAt ?? new Date()).toISOString(),
    producer: PRODUCER,
    sequence: 1, // assigned by the database; any positive number passes the contract check
    subject: { kind: entry.subjectKind, id: input.subjectId },
    actor: input.actor ?? defaultActor(),
    correlationId: currentContext().requestId,
    data: input.data,
  };
  if (!validate(event)) {
    throw new EventContractError(input.type, (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; '));
  }
  return event;
};

/**
 * Records an event. Pass the transaction that makes the change, so the event exists if and only
 * if the change does. A contract violation is a bug: it throws outside production; in production
 * it is logged as an error and the change goes ahead without the event.
 */
export const publishEvent = async (input: PublishInput, exec: Executor = db) => {
  let event: ReturnType<typeof buildEvent>;
  try {
    event = buildEvent(input);
  } catch (error) {
    if (config.env !== 'production') throw error;
    logger.error('Domain event not recorded', { type: input.type, subjectId: input.subjectId, error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const dedupeKey = input.dedupeKey ?? `${input.type}:${input.subjectId}`;
  await exec.execute(sql`
    INSERT INTO domain_events (event_id, type, version, occurred_at, subject_kind, subject_id, actor, correlation_id, data, dedupe_key)
    VALUES (${event.eventId}, ${event.type}, ${event.version}, ${event.occurredAt}, ${event.subject.kind}, ${event.subject.id},
            ${JSON.stringify(event.actor)}::jsonb, ${event.correlationId}, ${JSON.stringify(event.data)}::jsonb, ${dedupeKey})
    ON CONFLICT (dedupe_key) DO NOTHING`);
};

/** Fire-and-log variant for code paths with no transaction, where an event failure must not undo the change. */
export const publishEventSafely = (input: PublishInput) =>
  publishEvent(input).catch((error) => {
    if (error instanceof EventContractError) throw error;
    logger.error('Domain event not recorded', { type: input.type, subjectId: input.subjectId, error: error instanceof Error ? error.message : String(error) });
  });

// ---------------------------------------------------------------------------------------- reading

interface Row {
  sequence: string;
  event_id: string;
  type: string;
  version: number;
  occurred_at: Date | string;
  subject_kind: string;
  subject_id: string;
  actor: EventActor;
  correlation_id: string | null;
  data: Record<string, unknown>;
}

export const readEvents = async (input: { after: number; limit: number; types?: string[] }) => {
  const typeFilter = input.types?.length ? sql`AND type IN (${sql.join(input.types.map((t) => sql`${t}`), sql`, `)})` : sql``;
  const rows = (await db.execute(sql`
    SELECT sequence::text AS sequence, event_id, type, version, occurred_at, subject_kind, subject_id, actor, correlation_id, data
    FROM domain_events WHERE domain_events.sequence > ${input.after} ${typeFilter} ORDER BY domain_events.sequence LIMIT ${input.limit + 1}`)) as unknown as Row[];
  const page = rows.slice(0, input.limit);
  const [bounds] = (await db.execute(sql`SELECT coalesce(min(sequence), 0)::text AS oldest, coalesce(max(sequence), 0)::text AS latest FROM domain_events`)) as unknown as {
    oldest: string;
    latest: string;
  }[];
  return {
    events: page.map((r) => ({
      eventId: r.event_id,
      type: r.type,
      version: r.version,
      occurredAt: new Date(r.occurred_at).toISOString(),
      producer: PRODUCER,
      sequence: Number(r.sequence),
      subject: { kind: r.subject_kind, id: r.subject_id },
      actor: r.actor,
      correlationId: r.correlation_id,
      data: r.data,
    })),
    // With a type filter, the cursor still moves past what was read, so filtered readers do not stall.
    nextAfter: page.length ? Number(page[page.length - 1].sequence) : input.after,
    hasMore: rows.length > input.limit,
    // A reader whose cursor is below `oldestAvailable - 1` has missed events that were pruned.
    oldestAvailable: Number(bounds?.oldest ?? 0),
    latest: Number(bounds?.latest ?? 0),
    retentionDays: config.events.retentionDays,
  };
};

let lastPrune = 0;
export const pruneEvents = async (force = false) => {
  if (!force && Date.now() - lastPrune < 60 * 60_000) return 0;
  lastPrune = Date.now();
  const result = await db.execute(sql`DELETE FROM domain_events WHERE occurred_at < now() - make_interval(days => ${config.events.retentionDays})`);
  const count = (result as unknown as { count?: number }).count ?? 0;
  if (count) logger.info(`Domain events: ${count} expired events removed`);
  return count;
};
