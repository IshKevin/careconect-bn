-- Section 12 (DP01, AD dashboards): how far the data platform got. Each call to
-- GET /api/v1/analytics/events records when it happened and the cursor the platform now holds
-- (the highest seq it was given), so the admin "Data collection" page can show pipeline progress.
-- One row per consumer; only counts and times, no event content.
CREATE TABLE IF NOT EXISTS "analytics_export_state" (
  "consumer" varchar(40) PRIMARY KEY,
  "exported_seq" bigint NOT NULL DEFAULT 0,
  "last_export_at" timestamptz NOT NULL DEFAULT now(),
  "last_batch_size" integer NOT NULL DEFAULT 0
);
