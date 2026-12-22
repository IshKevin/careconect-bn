-- Section 11: platform administration.

-- AD06: every settings change is kept with its before and after values, its reason and whether the
-- admin re-entered their password, so changes are traceable.
CREATE TABLE IF NOT EXISTS "settings_changes" (
  "change_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "changes" jsonb NOT NULL,
  "reason" varchar(500),
  "step_up" boolean NOT NULL DEFAULT false,
  "changed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "changed_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "settings_changes_time" ON "settings_changes" ("changed_at" DESC);
--> statement-breakpoint

-- AD14: feature flags. Each change is a numbered version that can be reverted.
CREATE TABLE IF NOT EXISTS "feature_flags" (
  "key" varchar(60) PRIMARY KEY,
  "description" varchar(500) NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  -- null: everyone; otherwise only these account types get the feature.
  "audience" jsonb,
  "version" integer NOT NULL DEFAULT 1,
  "updated_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "feature_flag_changes" (
  "change_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "key" varchar(60) NOT NULL REFERENCES "feature_flags"("key") ON DELETE CASCADE,
  "version" integer NOT NULL,
  "enabled" boolean NOT NULL,
  "audience" jsonb,
  "previous_enabled" boolean,
  "previous_audience" jsonb,
  "reason" varchar(500) NOT NULL,
  "reverts_change_id" uuid REFERENCES "feature_flag_changes"("change_id") ON DELETE SET NULL,
  "changed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "changed_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("key", "version")
);
INSERT INTO "feature_flags" ("key", "description") VALUES
  ('facility_booking', 'Patients book a facility''s approved services'),
  ('pharmacy_orders', 'Patients send signed prescriptions to a pharmacy'),
  ('pharmacy_delivery', 'Pharmacies deliver medicines to patients'),
  ('lab_ordering', 'Doctors order laboratory tests'),
  ('patient_messaging', 'Secure messages between patients and their clinicians'),
  ('support_tickets', 'Users open support requests from the apps')
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint

-- AD10: support tickets. A resolved or closed ticket always has an owner and an outcome.
CREATE TABLE IF NOT EXISTS "support_tickets" (
  "ticket_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "number" serial UNIQUE,
  "requester_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "subject" varchar(200) NOT NULL,
  "description" varchar(4000) NOT NULL,
  "category" varchar(20) NOT NULL CHECK ("category" IN ('account', 'appointment', 'payment', 'pharmacy', 'laboratory', 'technical', 'facility', 'other')),
  "priority" varchar(10) NOT NULL DEFAULT 'normal' CHECK ("priority" IN ('low', 'normal', 'high', 'urgent')),
  "status" varchar(30) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'in_progress', 'waiting_on_requester', 'resolved', 'closed')),
  "owner_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "outcome" varchar(1000),
  "resolved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("status" NOT IN ('resolved', 'closed') OR ("owner_user_id" IS NOT NULL AND "outcome" IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS "support_tickets_queue" ON "support_tickets" ("status", "priority", "created_at");
CREATE INDEX IF NOT EXISTS "support_tickets_requester" ON "support_tickets" ("requester_user_id", "created_at" DESC);
CREATE TABLE IF NOT EXISTS "support_ticket_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "ticket_id" uuid NOT NULL REFERENCES "support_tickets"("ticket_id") ON DELETE CASCADE,
  "kind" varchar(30) NOT NULL,
  -- internal notes are for support staff only; the requester sees public events.
  "visibility" varchar(10) NOT NULL DEFAULT 'public' CHECK ("visibility" IN ('public', 'internal')),
  "from_status" varchar(30),
  "to_status" varchar(30),
  "message" varchar(4000),
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "support_ticket_events_ticket" ON "support_ticket_events" ("ticket_id", "created_at");
--> statement-breakpoint

-- AD11: safety incidents. Beyond "reported", an incident always has an accountable owner; a
-- resolved incident records its root cause and resolution.
CREATE TABLE IF NOT EXISTS "safety_incidents" (
  "incident_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "number" serial UNIQUE,
  "title" varchar(200) NOT NULL,
  "description" varchar(4000) NOT NULL,
  "category" varchar(20) NOT NULL CHECK ("category" IN ('clinical', 'ai', 'medication', 'emergency', 'laboratory', 'data_privacy', 'technical', 'other')),
  "severity" varchar(10) NOT NULL CHECK ("severity" IN ('low', 'moderate', 'major', 'critical')),
  "status" varchar(20) NOT NULL DEFAULT 'reported' CHECK ("status" IN ('reported', 'investigating', 'actions_pending', 'resolved', 'closed')),
  "owner_user_id" uuid REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "reported_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "patient_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "source_kind" varchar(40),
  "source_ref" varchar(100),
  "occurred_at" timestamptz,
  "root_cause" varchar(2000),
  "actions" varchar(2000),
  "resolution" varchar(2000),
  "resolved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("status" = 'reported' OR "owner_user_id" IS NOT NULL),
  CHECK ("status" NOT IN ('resolved', 'closed') OR ("root_cause" IS NOT NULL AND "resolution" IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS "safety_incidents_queue" ON "safety_incidents" ("status", "severity", "created_at");
CREATE TABLE IF NOT EXISTS "safety_incident_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "incident_id" uuid NOT NULL REFERENCES "safety_incidents"("incident_id") ON DELETE CASCADE,
  "kind" varchar(30) NOT NULL,
  "from_status" varchar(20),
  "to_status" varchar(20),
  "note" varchar(2000),
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "safety_incident_events_incident" ON "safety_incident_events" ("incident_id", "created_at");
--> statement-breakpoint

-- AD13: an alert is opened when a health check starts failing and closed when it recovers.
CREATE TABLE IF NOT EXISTS "service_alerts" (
  "alert_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "check_key" varchar(40) NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'firing' CHECK ("status" IN ('firing', 'resolved')),
  "detail" varchar(1000),
  "notified_count" integer NOT NULL DEFAULT 0,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS "service_alerts_one_firing" ON "service_alerts" ("check_key") WHERE "status" = 'firing';
