-- Owner oversight (28 Dec 2026): sensitive actions raise an alert the platform admins see in the data portal
-- and receive by SMS/email. Watch-only: nothing in the portal changes these rows. Alerts carry no health content
-- (an English summary built from the action, the actor's name and record ids).
CREATE TABLE IF NOT EXISTS "oversight_alerts" (
  "alert_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" varchar(40) NOT NULL,
  "severity" varchar(10) NOT NULL CHECK ("severity" IN ('info', 'warning', 'critical')),
  "dedupe_key" varchar(200) NOT NULL UNIQUE,
  "summary" varchar(500) NOT NULL,
  "audit_log_id" uuid REFERENCES "audit_logs"("log_id") ON DELETE SET NULL,
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL,
  "details" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "notified_count" integer NOT NULL DEFAULT 0,
  "raised_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oversight_alerts_raised_at_idx" ON "oversight_alerts" ("raised_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oversight_alerts_kind_idx" ON "oversight_alerts" ("kind", "raised_at" DESC);
--> statement-breakpoint
-- The owner feed pages newest first by (timestamp, log_id) and filters by actor.
CREATE INDEX IF NOT EXISTS "audit_logs_timestamp_log_id_idx" ON "audit_logs" ("timestamp" DESC, "log_id" DESC);
