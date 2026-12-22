-- Section 7: clinical safety and emergency system.
-- A signal is anything that was evaluated against the rules (SOS, intake, check-in, measurement).
-- Signals at watch level or above open a case, or join the patient's open case; a patient has at
-- most one open case, and its level only ever goes up.

CREATE TABLE IF NOT EXISTS "emergency_cases" (
  "case_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "level" varchar(20) NOT NULL CHECK ("level" IN ('watch', 'urgent', 'emergency')),
  "status" varchar(20) NOT NULL DEFAULT 'open'
    CHECK ("status" IN ('open', 'acknowledged', 'escalated', 'resolved', 'cancelled')),
  "source" varchar(20) NOT NULL CHECK ("source" IN ('sos', 'intake', 'checkin', 'measurement')),
  "owner_user_id" uuid REFERENCES "users"("user_id"),
  "escalation_tier" smallint NOT NULL DEFAULT 0,
  "next_escalation_at" timestamptz,
  "needs_attention" varchar(40),
  "location" jsonb,
  "outcome" varchar(40),
  "outcome_notes" varchar(2000),
  "follow_up" varchar(1000),
  "cancel_reason" varchar(40),
  "cancel_notes" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "acknowledged_at" timestamptz,
  "closed_at" timestamptz,
  "closed_by" uuid REFERENCES "users"("user_id")
);
-- One open case per patient: duplicate submissions cannot create conflicting cases.
CREATE UNIQUE INDEX IF NOT EXISTS "emergency_cases_one_open"
  ON "emergency_cases" ("patient_user_id") WHERE "status" IN ('open', 'acknowledged', 'escalated');
CREATE INDEX IF NOT EXISTS "emergency_cases_queue_idx" ON "emergency_cases" ("status", "level", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "emergency_cases_escalation_idx" ON "emergency_cases" ("next_escalation_at") WHERE "status" = 'open';

CREATE TABLE IF NOT EXISTS "emergency_signals" (
  "signal_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "case_id" uuid REFERENCES "emergency_cases"("case_id") ON DELETE CASCADE,
  "source" varchar(20) NOT NULL,
  "source_ref" uuid,
  "idempotency_key" varchar(64),
  "level" varchar(20) NOT NULL CHECK ("level" IN ('information', 'watch', 'urgent', 'emergency')),
  "rule_set" varchar(100),
  "matched_rules" text[] NOT NULL DEFAULT '{}',
  "facts" jsonb NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "emergency_signals_idempotency"
  ON "emergency_signals" ("patient_user_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "emergency_signals_case_idx" ON "emergency_signals" ("case_id", "created_at");

-- Every state change, note and delivery update, in order (EM12, section 7.3: all transitions audited).
CREATE TABLE IF NOT EXISTS "emergency_case_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "case_id" uuid NOT NULL REFERENCES "emergency_cases"("case_id") ON DELETE CASCADE,
  "type" varchar(40) NOT NULL,
  "actor_user_id" uuid REFERENCES "users"("user_id"),
  "data" jsonb NOT NULL DEFAULT '{}',
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "emergency_case_events_case_idx" ON "emergency_case_events" ("case_id", "created_at");

-- EM09/EM13: each message to a contact or responder. 'accepted' means the email provider took it;
-- only a provider delivery event makes it 'delivered'.
CREATE TABLE IF NOT EXISTS "emergency_notifications" (
  "notification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "case_id" uuid NOT NULL REFERENCES "emergency_cases"("case_id") ON DELETE CASCADE,
  "recipient_kind" varchar(20) NOT NULL CHECK ("recipient_kind" IN ('contact', 'responder')),
  "recipient_ref" uuid NOT NULL,
  "recipient_name" varchar(255) NOT NULL,
  "channel" varchar(20) NOT NULL DEFAULT 'email',
  "address" varchar(255),
  "escalation_tier" smallint,
  "status" varchar(20) NOT NULL CHECK ("status" IN ('accepted', 'delivered', 'failed', 'skipped')),
  "detail" varchar(200),
  "provider_message_id" varchar(100),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "emergency_notifications_case_idx" ON "emergency_notifications" ("case_id");
CREATE INDEX IF NOT EXISTS "emergency_notifications_provider_idx" ON "emergency_notifications" ("provider_message_id");

-- EM12/EM13: staff on the responder roster. Tier 1 is alerted first; tier 2 when tier 1 does not acknowledge.
CREATE TABLE IF NOT EXISTS "emergency_responders" (
  "user_id" uuid PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE,
  "tier" smallint NOT NULL DEFAULT 1 CHECK ("tier" IN (1, 2)),
  "active" boolean NOT NULL DEFAULT true,
  "added_by" uuid REFERENCES "users"("user_id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

-- EM09: contacting emergency contacts needs the patient's permission. Off unless they turn it on.
ALTER TABLE "patient_preferences" ADD COLUMN IF NOT EXISTS "notify_contacts_in_emergency" boolean NOT NULL DEFAULT false;
