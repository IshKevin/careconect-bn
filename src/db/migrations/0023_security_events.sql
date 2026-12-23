-- Section 15 (IN09): suspicious access patterns found in the audit log, recorded and escalated.
-- One row per pattern and key (an IP or a user) per detection window; a repeat inside the window is
-- counted on the same row instead of alerting again.
CREATE TABLE IF NOT EXISTS "security_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" varchar(40) NOT NULL,
  "severity" varchar(10) NOT NULL CHECK ("severity" IN ('medium', 'high')),
  "subject_key" varchar(100) NOT NULL,
  "user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "ip_address" varchar(64),
  "detail" varchar(500) NOT NULL,
  "observations" integer NOT NULL DEFAULT 1,
  "first_seen_at" timestamptz NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "status" varchar(12) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'acknowledged')),
  "acknowledged_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "acknowledged_at" timestamptz,
  "note" varchar(500),
  "notified_count" integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS "security_events_open_idx" ON "security_events" ("kind", "subject_key", "last_seen_at");
CREATE INDEX IF NOT EXISTS "security_events_status_idx" ON "security_events" ("status", "first_seen_at");
-- The detection queries read recent failures by IP and by user.
CREATE INDEX IF NOT EXISTS "audit_logs_ip_time_idx" ON "audit_logs" ("ip_address", "timestamp");
