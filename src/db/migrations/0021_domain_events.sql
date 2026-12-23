-- Section 16.2: shared domain events. Each event is written in the same transaction as the change it
-- describes where the code allows (transactional outbox), checked against isanomed-contracts first,
-- and read by consumers in order through /api/v1/events with a cursor (the sequence).
CREATE TABLE IF NOT EXISTS "domain_events" (
  "sequence" bigserial PRIMARY KEY,
  "event_id" uuid NOT NULL DEFAULT gen_random_uuid(),
  "type" varchar(80) NOT NULL,
  "version" integer NOT NULL,
  "occurred_at" timestamptz NOT NULL DEFAULT now(),
  "subject_kind" varchar(40) NOT NULL,
  "subject_id" uuid NOT NULL,
  "actor" jsonb NOT NULL,
  "correlation_id" varchar(100),
  "data" jsonb NOT NULL,
  -- The same change recorded twice (a retried request, a repeated job) produces one event.
  "dedupe_key" varchar(200) NOT NULL,
  CONSTRAINT "domain_events_event_id_unique" UNIQUE ("event_id"),
  CONSTRAINT "domain_events_dedupe_unique" UNIQUE ("dedupe_key")
);
CREATE INDEX IF NOT EXISTS "domain_events_type_seq" ON "domain_events" ("type", "sequence");
CREATE INDEX IF NOT EXISTS "domain_events_occurred" ON "domain_events" ("occurred_at");
CREATE INDEX IF NOT EXISTS "domain_events_subject" ON "domain_events" ("subject_kind", "subject_id");
