-- Section 9: facility workspace.

-- Facility admins and receptionists are not clinicians: they get their own account type, whose home
-- is the facility workspace.
ALTER TYPE "user_type" ADD VALUE IF NOT EXISTS 'staff';
--> statement-breakpoint

-- FA01/FA02/FA15: a facility can register itself, keeps a public profile, and carries who reviewed
-- or suspended it and why.
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "address" varchar(500);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "latitude" numeric(9, 6) CHECK ("latitude" BETWEEN -90 AND 90);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "longitude" numeric(9, 6) CHECK ("longitude" BETWEEN -180 AND 180);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "opening_hours" jsonb;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "description" varchar(1000);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "registered_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "review_note" varchar(1000);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "reviewed_at" timestamptz;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "suspension_reason" varchar(500);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "suspended_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "suspended_at" timestamptz;
ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "registered_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL;
--> statement-breakpoint

-- FA06: services a facility offers. Only approved services of a verified facility can be booked.
CREATE TABLE IF NOT EXISTS "facility_services" (
  "service_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "department_id" uuid,
  "name" varchar(150) NOT NULL,
  "code" varchar(30),
  "description" varchar(1000),
  "specialty" varchar(100),
  "mode" varchar(20) NOT NULL DEFAULT 'in_person' CHECK ("mode" IN ('in_person', 'telemedicine')),
  "duration_minutes" integer NOT NULL DEFAULT 30 CHECK ("duration_minutes" BETWEEN 15 AND 480),
  "price" numeric(10, 2) NOT NULL DEFAULT 0 CHECK ("price" >= 0),
  "status" varchar(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'pending_approval', 'approved', 'rejected', 'retired')),
  "review_note" varchar(1000),
  "submitted_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "facility_services_department_fk" FOREIGN KEY ("department_id", "facility_id")
    REFERENCES "departments"("department_id", "facility_id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS "facility_services_name_unique" ON "facility_services" ("facility_id", lower("name")) WHERE "status" <> 'retired';
CREATE INDEX IF NOT EXISTS "facility_services_pending" ON "facility_services" ("updated_at") WHERE "status" = 'pending_approval';
--> statement-breakpoint

-- FA05: a staff member's working hours at a facility. Facility bookings only use approved hours.
CREATE TABLE IF NOT EXISTS "facility_schedules" (
  "schedule_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE CASCADE,
  "membership_id" uuid NOT NULL REFERENCES "facility_memberships"("membership_id") ON DELETE CASCADE,
  "day_of_week" integer NOT NULL CHECK ("day_of_week" BETWEEN 0 AND 6),
  "start_time" time NOT NULL,
  "end_time" time NOT NULL,
  "slot_minutes" integer NOT NULL DEFAULT 30 CHECK ("slot_minutes" BETWEEN 15 AND 240),
  "status" varchar(20) NOT NULL DEFAULT 'proposed' CHECK ("status" IN ('proposed', 'approved', 'rejected', 'retired')),
  "proposed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_at" timestamptz,
  "review_note" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("end_time" > "start_time")
);
CREATE INDEX IF NOT EXISTS "facility_schedules_member" ON "facility_schedules" ("membership_id", "day_of_week") WHERE "status" = 'approved';
CREATE INDEX IF NOT EXISTS "facility_schedules_facility" ON "facility_schedules" ("facility_id", "status");
--> statement-breakpoint

-- FA07: an appointment may be at a facility, for one of its services. Existing appointments keep
-- no facility (independent or telemedicine bookings).
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE RESTRICT;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "service_id" uuid REFERENCES "facility_services"("service_id") ON DELETE RESTRICT;
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "cancellation_reason" varchar(500);
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "cancelled_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS "appointments_facility_date" ON "appointments" ("facility_id", "scheduled_date") WHERE "facility_id" IS NOT NULL;
--> statement-breakpoint

-- FA08: the waiting queue. One entry per checked-in appointment, always with a state and an owner.
CREATE TABLE IF NOT EXISTS "queue_entries" (
  "entry_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE CASCADE,
  "appointment_id" uuid NOT NULL UNIQUE REFERENCES "appointments"("appointment_id") ON DELETE CASCADE,
  "department_id" uuid REFERENCES "departments"("department_id") ON DELETE SET NULL,
  "owner_membership_id" uuid NOT NULL REFERENCES "facility_memberships"("membership_id") ON DELETE RESTRICT,
  "status" varchar(20) NOT NULL DEFAULT 'waiting' CHECK ("status" IN ('waiting', 'called', 'in_service', 'done', 'left')),
  "checked_in_at" timestamptz NOT NULL DEFAULT now(),
  "checked_in_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "called_at" timestamptz,
  "service_started_at" timestamptz,
  "finished_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "queue_entries_facility_open" ON "queue_entries" ("facility_id", "checked_in_at") WHERE "status" IN ('waiting', 'called', 'in_service');
--> statement-breakpoint

-- FA12: operational notices to facility staff. The email's delivery is tracked from the provider.
CREATE TABLE IF NOT EXISTS "facility_notifications" (
  "notification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE CASCADE,
  "recipient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "kind" varchar(50) NOT NULL,
  "title" varchar(200) NOT NULL,
  "body" varchar(1000) NOT NULL,
  "link" varchar(500),
  "email_status" varchar(20) NOT NULL DEFAULT 'pending' CHECK ("email_status" IN ('pending', 'accepted', 'delivered', 'failed', 'skipped')),
  "email_detail" varchar(200),
  "provider_message_id" varchar(200),
  "read_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "facility_notifications_recipient" ON "facility_notifications" ("recipient_user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "facility_notifications_facility" ON "facility_notifications" ("facility_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "facility_notifications_provider" ON "facility_notifications" ("provider_message_id") WHERE "provider_message_id" IS NOT NULL;
--> statement-breakpoint

-- FA13: a recorded review of who has access to the facility. One open review at a time.
CREATE TABLE IF NOT EXISTS "access_reviews" (
  "review_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE CASCADE,
  "started_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "completed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "completed_at" timestamptz,
  "notes" varchar(1000)
);
CREATE UNIQUE INDEX IF NOT EXISTS "access_reviews_one_open" ON "access_reviews" ("facility_id") WHERE "completed_at" IS NULL;

CREATE TABLE IF NOT EXISTS "access_review_items" (
  "review_id" uuid NOT NULL REFERENCES "access_reviews"("review_id") ON DELETE CASCADE,
  "membership_id" uuid NOT NULL REFERENCES "facility_memberships"("membership_id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "role_at_review" varchar(30) NOT NULL,
  "status_at_review" varchar(30) NOT NULL,
  "decision" varchar(10) CHECK ("decision" IN ('keep', 'remove')),
  "note" varchar(500),
  "decided_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "decided_at" timestamptz,
  PRIMARY KEY ("review_id", "membership_id")
);
--> statement-breakpoint

-- FA14: the facility's own audit view looks events up by the facility they target.
CREATE INDEX IF NOT EXISTS "audit_logs_facility_idx" ON "audit_logs" ((("details"->'target')->>'facilityId'), "timestamp" DESC);
