-- Section 5, patient application.
--  PA02/PA03/PA04: source and verification on health record items.
--  PA05: several emergency contacts, each verified by the contact.
--  PA06 (PF15/PF16): consent records per purpose, with full history and withdrawal.
--  PA07: audit events name the patient whose record was touched.
--  PB03/PB04/PB08: symptom check-ins, measurements, versioned care plans.
--  PB09: language, text size and reminder preferences.
--  PC02/PC04: one active appointment per doctor and time slot; reminder tracking.

-- PA02/PA03/PA04: who recorded each item, and whether a clinician has checked it.
ALTER TABLE "patient_medical_history"
  ADD COLUMN IF NOT EXISTS "source" varchar(20) NOT NULL DEFAULT 'patient',
  ADD COLUMN IF NOT EXISTS "verification_status" varchar(20) NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS "verified_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "patient_allergies"
  ADD COLUMN IF NOT EXISTS "source" varchar(20) NOT NULL DEFAULT 'patient',
  ADD COLUMN IF NOT EXISTS "verification_status" varchar(20) NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS "verified_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp NOT NULL DEFAULT now();
--> statement-breakpoint
ALTER TABLE "patient_medications"
  ADD COLUMN IF NOT EXISTS "source" varchar(20) NOT NULL DEFAULT 'patient',
  ADD COLUMN IF NOT EXISTS "verification_status" varchar(20) NOT NULL DEFAULT 'unverified',
  ADD COLUMN IF NOT EXISTS "verified_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp NOT NULL DEFAULT now();
--> statement-breakpoint
-- Allergies already marked as checked by a doctor keep that status (who checked them was not recorded).
UPDATE "patient_allergies" SET "verification_status" = 'verified', "verified_at" = "created_at"
WHERE "verified_by_doctor" = true AND "verification_status" = 'unverified';
--> statement-breakpoint
-- History entries written by a doctor or admin came from a clinician, not the patient.
UPDATE "patient_medical_history" h SET "source" = 'clinician'
FROM "users" u
WHERE u."user_id" = h."documented_by" AND u."user_type" IN ('doctor', 'admin', 'super_admin') AND h."source" = 'patient';
--> statement-breakpoint

-- PA05: emergency contacts.
CREATE TABLE IF NOT EXISTS "patient_emergency_contacts" (
  "contact_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "name" varchar(255) NOT NULL,
  "phone" varchar(20) NOT NULL,
  "email" varchar(255),
  "relationship" varchar(100),
  "is_primary" boolean NOT NULL DEFAULT false,
  "verification_status" varchar(20) NOT NULL DEFAULT 'unverified',
  "verification_token_hash" varchar(64),
  "verification_sent_at" timestamp with time zone,
  "verified_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patient_emergency_contacts_patient_idx" ON "patient_emergency_contacts" ("patient_user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "patient_emergency_contacts_one_primary" ON "patient_emergency_contacts" ("patient_user_id") WHERE "is_primary";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "patient_emergency_contacts_token" ON "patient_emergency_contacts" ("verification_token_hash") WHERE "verification_token_hash" IS NOT NULL;
--> statement-breakpoint
-- The single contact stored on the patient profile becomes the primary contact (not yet verified).
INSERT INTO "patient_emergency_contacts" ("patient_user_id", "name", "phone", "relationship", "is_primary")
SELECT p."user_id", p."emergency_contact_name", p."emergency_contact_phone", p."emergency_contact_relationship", true
FROM "patients" p
WHERE p."emergency_contact_name" IS NOT NULL AND p."emergency_contact_phone" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "patient_emergency_contacts" c WHERE c."patient_user_id" = p."user_id");
--> statement-breakpoint

-- PA06 (PF15/PF16): one row per decision; the latest row for a purpose is the current state.
CREATE TABLE IF NOT EXISTS "patient_consents" (
  "consent_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "purpose" varchar(40) NOT NULL,
  "status" varchar(20) NOT NULL,
  "policy_version" varchar(20) NOT NULL,
  "recorded_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "ip_address" varchar(64),
  "recorded_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "patient_consents_status_check" CHECK ("status" IN ('granted', 'withdrawn'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patient_consents_lookup_idx" ON "patient_consents" ("patient_user_id", "purpose", "recorded_at" DESC);
--> statement-breakpoint
-- Earlier yes/no choices on the preferences screen are kept as consent records.
INSERT INTO "patient_consents" ("patient_user_id", "purpose", "status", "policy_version", "recorded_at")
SELECT p."user_id", 'research_analytics', 'granted', 'legacy', pp."updated_at"
FROM "patient_preferences" pp JOIN "patients" p ON p."patient_id" = pp."patient_id"
WHERE pp."research_participation_consent" = true
  AND NOT EXISTS (SELECT 1 FROM "patient_consents" c WHERE c."patient_user_id" = p."user_id" AND c."purpose" = 'research_analytics');
--> statement-breakpoint
INSERT INTO "patient_consents" ("patient_user_id", "purpose", "status", "policy_version", "recorded_at")
SELECT p."user_id", 'marketing', 'granted', 'legacy', pp."updated_at"
FROM "patient_preferences" pp JOIN "patients" p ON p."patient_id" = pp."patient_id"
WHERE pp."marketing_consent" = true
  AND NOT EXISTS (SELECT 1 FROM "patient_consents" c WHERE c."patient_user_id" = p."user_id" AND c."purpose" = 'marketing');
--> statement-breakpoint

-- PA07: find the events about one patient's record quickly.
CREATE INDEX IF NOT EXISTS "audit_logs_subject_idx" ON "audit_logs" (("details"->>'subjectUserId'), "timestamp" DESC);
--> statement-breakpoint

-- PB04/PB05: measurements entered by the patient or a clinician.
CREATE TABLE IF NOT EXISTS "patient_measurements" (
  "measurement_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "type" varchar(40) NOT NULL,
  "value" numeric(8, 2) NOT NULL,
  "value2" numeric(8, 2),
  "unit" varchar(20) NOT NULL,
  "flag" varchar(20) NOT NULL DEFAULT 'normal',
  "measured_at" timestamp with time zone NOT NULL,
  "source" varchar(20) NOT NULL DEFAULT 'patient',
  "recorded_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "notes" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patient_measurements_lookup_idx" ON "patient_measurements" ("patient_user_id", "type", "measured_at" DESC);
--> statement-breakpoint

-- PB03: symptom check-ins.
CREATE TABLE IF NOT EXISTS "patient_symptom_checkins" (
  "checkin_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "symptoms" jsonb NOT NULL,
  "severity" smallint NOT NULL,
  "started_on" date,
  "trend" varchar(20) NOT NULL,
  "warning_signs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "notes" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "patient_symptom_checkins_severity_check" CHECK ("severity" BETWEEN 0 AND 10)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patient_symptom_checkins_patient_idx" ON "patient_symptom_checkins" ("patient_user_id", "created_at" DESC);
--> statement-breakpoint

-- PB08: care plans. Every change is a new version; patients see the latest one.
CREATE TABLE IF NOT EXISTS "care_plans" (
  "plan_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "doctor_id" uuid NOT NULL REFERENCES "doctors"("doctor_id") ON DELETE RESTRICT,
  "title" varchar(200) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "current_version" integer NOT NULL DEFAULT 1,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_plans_patient_idx" ON "care_plans" ("patient_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_plan_versions" (
  "version_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "plan_id" uuid NOT NULL REFERENCES "care_plans"("plan_id") ON DELETE CASCADE,
  "version" integer NOT NULL,
  "goals" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "instructions" text NOT NULL,
  "review_date" date,
  "change_note" varchar(500),
  "approved_by" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "approved_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "care_plan_versions_plan_version" UNIQUE ("plan_id", "version")
);
--> statement-breakpoint

-- PB09: language, text size and appointment reminder preferences.
ALTER TABLE "patient_preferences"
  ADD COLUMN IF NOT EXISTS "language" varchar(10) NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS "text_size" varchar(10) NOT NULL DEFAULT 'normal',
  ADD COLUMN IF NOT EXISTS "appointment_reminders" boolean NOT NULL DEFAULT true;
--> statement-breakpoint

-- PC04: when the reminder for an appointment was sent (cleared when it is rescheduled).
ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "reminder_sent_at" timestamp with time zone;
--> statement-breakpoint

-- PC02: the database refuses a second active appointment in the same slot. Existing clashes are
-- left alone (the index is then not created and a notice says so); they must be resolved by hand.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "appointments"
    WHERE "appointment_status" NOT IN ('cancelled', 'no_show')
    GROUP BY "doctor_id", "scheduled_date", "scheduled_time" HAVING count(*) > 1
  ) THEN
    RAISE NOTICE 'appointments_active_slot_unique not created: resolve double-booked appointments, then create it';
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "appointments_active_slot_unique"
      ON "appointments" ("doctor_id", "scheduled_date", "scheduled_time")
      WHERE "appointment_status" NOT IN ('cancelled', 'no_show');
  END IF;
END $$;
