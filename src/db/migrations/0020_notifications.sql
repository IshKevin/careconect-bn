-- Section 14: notifications (NT01-NT08).
--
-- notifications             the in-app inbox: one row per person per event, always written first.
-- notification_deliveries   one row per channel attempt (email, SMS, push). It is the send queue
--                           (status 'queued', retried with backoff) and the delivery record for
--                           monitoring. Emails sent directly by older code are recorded here too
--                           (source 'direct'). Message content and the full address are kept only
--                           until the delivery is final; afterwards only a masked address remains.
-- push_devices              Expo push tokens registered by the mobile app.
-- notification_preferences  a person's choices per category and channel; mandatory categories
--                           (security, emergency) ignore them.
-- phone_verifications       one-time codes sent by SMS to confirm a phone number.

CREATE TABLE IF NOT EXISTS "notifications" (
  "notification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "category" varchar(20) NOT NULL CHECK ("category" IN ('security', 'emergency', 'appointments', 'reminders', 'messages', 'care', 'billing', 'operations', 'support')),
  "template" varchar(50) NOT NULL,
  "urgency" varchar(10) NOT NULL DEFAULT 'normal' CHECK ("urgency" IN ('normal', 'urgent')),
  "title" varchar(200) NOT NULL,
  "body" varchar(1000) NOT NULL,
  "link" varchar(500),
  "language" varchar(5) NOT NULL DEFAULT 'en',
  "dedupe_key" varchar(200) UNIQUE,
  "read_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "notifications_user" ON "notifications" ("user_id", "created_at" DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
  "delivery_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "notification_id" uuid REFERENCES "notifications"("notification_id") ON DELETE CASCADE,
  "user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "recipient_label" varchar(200),
  "channel" varchar(10) NOT NULL CHECK ("channel" IN ('email', 'sms', 'push')),
  "template" varchar(50) NOT NULL,
  "category" varchar(20) NOT NULL,
  "urgency" varchar(10) NOT NULL DEFAULT 'normal' CHECK ("urgency" IN ('normal', 'urgent')),
  "source" varchar(10) NOT NULL DEFAULT 'queue' CHECK ("source" IN ('queue', 'direct')),
  "destination" varchar(320),
  "destination_masked" varchar(100),
  "payload" jsonb,
  "status" varchar(12) NOT NULL DEFAULT 'queued' CHECK ("status" IN ('queued', 'sending', 'accepted', 'delivered', 'failed', 'skipped', 'cancelled')),
  "detail" varchar(300),
  "attempts" integer NOT NULL DEFAULT 0,
  "max_attempts" integer NOT NULL DEFAULT 4,
  "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
  "dedupe_key" varchar(250) UNIQUE,
  "provider" varchar(30),
  "provider_message_id" varchar(200),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "accepted_at" timestamptz,
  "delivered_at" timestamptz,
  "failed_at" timestamptz,
  "escalated_at" timestamptz,
  "resolved_at" timestamptz,
  "resolved_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "resolution" varchar(20) CHECK ("resolution" IS NULL OR "resolution" IN ('retried', 'acknowledged')),
  "resolution_note" varchar(500),
  -- A queued delivery must know where it is going and what to send.
  CONSTRAINT "notification_deliveries_sendable" CHECK ("status" NOT IN ('queued', 'sending') OR ("destination" IS NOT NULL AND "payload" IS NOT NULL)),
  CONSTRAINT "notification_deliveries_failed_at" CHECK ("status" <> 'failed' OR "failed_at" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "notification_deliveries_due" ON "notification_deliveries" ("next_attempt_at") WHERE "status" = 'queued';
CREATE INDEX IF NOT EXISTS "notification_deliveries_provider" ON "notification_deliveries" ("provider_message_id") WHERE "provider_message_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "notification_deliveries_failed" ON "notification_deliveries" ("failed_at" DESC) WHERE "status" = 'failed';
CREATE INDEX IF NOT EXISTS "notification_deliveries_user" ON "notification_deliveries" ("user_id", "created_at" DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "push_devices" (
  "device_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "token" varchar(200) NOT NULL UNIQUE,
  "platform" varchar(10) NOT NULL CHECK ("platform" IN ('ios', 'android')),
  "app_version" varchar(30),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_seen_at" timestamptz NOT NULL DEFAULT now(),
  "disabled_at" timestamptz,
  "disabled_reason" varchar(100)
);
CREATE INDEX IF NOT EXISTS "push_devices_user" ON "push_devices" ("user_id") WHERE "disabled_at" IS NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "notification_preferences" (
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "category" varchar(20) NOT NULL,
  "channel" varchar(10) NOT NULL CHECK ("channel" IN ('email', 'sms', 'push')),
  "enabled" boolean NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "category", "channel")
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "phone_verifications" (
  "verification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "phone_number" varchar(20) NOT NULL,
  "code_hash" varchar(128) NOT NULL,
  "attempts" integer NOT NULL DEFAULT 0,
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "phone_verifications_user" ON "phone_verifications" ("user_id", "created_at" DESC);
