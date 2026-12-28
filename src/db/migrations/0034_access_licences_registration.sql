-- Physician demo changes (28 December 2026), part "access" (ACC-1..6, DOC-1..4, REG-1..3, PF12/PF13,
-- PF15/PF16, PD10, sponsor removal).
--  1. Patient identification (REG-1): ID type and number, unique per patient (passport accepted). Only a
--     keyed digest and the last four characters are kept (ACC-4).
--  2. Guardians and caregivers (PD10): a parent or guardian acts for a child under 16; an adult patient
--     can name a caregiver. Replaces sponsor medical access.
--  3. Doctor licences (DOC-2..4): the RMDC check an administrator records before approving, the start of
--     the licence year, and the 1 July cut-off (a medical licence is valid until 30 June at the latest).
--  4. Sponsor accounts are closed (owner decision): they cannot sign in, their sessions end and their
--     links end. Past payments, invoices and audit rows are kept.
--  5. REG-2: medical history, allergies and medicines typed by patients on the old registration form are
--     moved out of the patient file into an archive table nobody reads.
--  6. ACC-3: access_log, a view over audit_logs (user, patient, action, time) for every view and change
--     of a patient's file.

-- The number itself is not stored (ACC-4): a keyed digest (for uniqueness) and its last four characters.
ALTER TABLE "patients"
  ADD COLUMN IF NOT EXISTS "id_type" varchar(20),
  ADD COLUMN IF NOT EXISTS "id_number_digest" varchar(64),
  ADD COLUMN IF NOT EXISTS "id_number_last4" varchar(4);
--> statement-breakpoint
ALTER TABLE "patients" DROP CONSTRAINT IF EXISTS "patients_id_type_check";
--> statement-breakpoint
ALTER TABLE "patients" ADD CONSTRAINT "patients_id_type_check"
  CHECK ("id_type" IS NULL OR "id_type" IN ('national_id', 'passport', 'refugee_id', 'birth_certificate'));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "patients_identity_document_uniq"
  ON "patients" ("id_number_digest") WHERE "id_number_digest" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "patient_guardians" (
  "guardianship_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "guardian_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "kind" varchar(10) NOT NULL,
  "relationship" varchar(20) NOT NULL,
  "scope" varchar(10) NOT NULL DEFAULT 'full',
  "status" varchar(10) NOT NULL DEFAULT 'active',
  "consent_version" varchar(20) NOT NULL,
  "consent_given_at" timestamp with time zone NOT NULL DEFAULT now(),
  "granted_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "ended_at" timestamp with time zone,
  "ended_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "end_reason" varchar(300),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "patient_guardians_kind_check" CHECK ("kind" IN ('guardian', 'caregiver')),
  CONSTRAINT "patient_guardians_relationship_check" CHECK ("relationship" IN ('parent', 'guardian', 'spouse', 'child', 'sibling', 'other')),
  CONSTRAINT "patient_guardians_scope_check" CHECK ("scope" IN ('full', 'booking')),
  CONSTRAINT "patient_guardians_status_check" CHECK ("status" IN ('active', 'ended')),
  CONSTRAINT "patient_guardians_not_self" CHECK ("patient_user_id" <> "guardian_user_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "patient_guardians_active_uniq"
  ON "patient_guardians" ("patient_user_id", "guardian_user_id") WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patient_guardians_guardian_idx" ON "patient_guardians" ("guardian_user_id") WHERE "status" = 'active';
--> statement-breakpoint

ALTER TABLE "professional_credentials"
  ADD COLUMN IF NOT EXISTS "valid_from" date,
  ADD COLUMN IF NOT EXISTS "rmdc_checked_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "rmdc_checked_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "rmdc_reference" varchar(200);
--> statement-breakpoint
-- DOC-4: a medical licence runs to 30 June at the latest. Existing verified licences are capped at the
-- end of the licence year they started in (the current one when no start date was recorded).
UPDATE "professional_credentials"
SET "expires_on" = make_date(
      CASE WHEN EXTRACT(MONTH FROM COALESCE("valid_from", CURRENT_DATE)) >= 7
           THEN EXTRACT(YEAR FROM COALESCE("valid_from", CURRENT_DATE))::int + 1
           ELSE EXTRACT(YEAR FROM COALESCE("valid_from", CURRENT_DATE))::int END, 6, 30)
WHERE "kind" = 'medical_licence'
  AND ("expires_on" IS NULL OR "expires_on" > make_date(
      CASE WHEN EXTRACT(MONTH FROM COALESCE("valid_from", CURRENT_DATE)) >= 7
           THEN EXTRACT(YEAR FROM COALESCE("valid_from", CURRENT_DATE))::int + 1
           ELSE EXTRACT(YEAR FROM COALESCE("valid_from", CURRENT_DATE))::int END, 6, 30));
--> statement-breakpoint

-- Sponsor accounts are closed; their records are kept.
INSERT INTO "audit_logs" ("user_id", "action", "details")
SELECT NULL, 'migration.0034.sponsor_accounts_closed',
       jsonb_build_object('outcome', 'success', 'accounts', (SELECT count(*) FROM "users" WHERE "user_type"::text = 'sponsor' AND "account_status" <> 'inactive'),
                          'links', (SELECT count(*) FROM "sponsor_links" WHERE "status" <> 'revoked'));
--> statement-breakpoint
UPDATE "user_sessions" SET "revoked_at" = now(), "revoked_reason" = 'sponsor_accounts_closed'
WHERE "revoked_at" IS NULL AND "user_id" IN (SELECT "user_id" FROM "users" WHERE "user_type"::text = 'sponsor');
--> statement-breakpoint
UPDATE "users" SET "account_status" = 'inactive', "updated_at" = now()
WHERE "user_type"::text = 'sponsor' AND "account_status" <> 'inactive';
--> statement-breakpoint
UPDATE "sponsor_links" SET "status" = 'revoked', "medical_access_granted" = false,
       "revoked_at" = COALESCE("revoked_at", now()), "updated_at" = now()
WHERE "status" <> 'revoked' OR "medical_access_granted";
--> statement-breakpoint

-- REG-2: patient-typed history from the old registration form leaves the patient file.
CREATE TABLE IF NOT EXISTS "legacy_patient_entered_history" (
  "archive_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "source_table" varchar(40) NOT NULL,
  "patient_user_id" uuid,
  "payload" jsonb NOT NULL,
  "archived_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO "legacy_patient_entered_history" ("source_table", "patient_user_id", "payload")
SELECT 'patient_medical_history', p."user_id", to_jsonb(h) FROM "patient_medical_history" h JOIN "patients" p ON p."patient_id" = h."patient_id"
WHERE h."source" = 'patient';
--> statement-breakpoint
DELETE FROM "patient_medical_history" WHERE "source" = 'patient';
--> statement-breakpoint
INSERT INTO "legacy_patient_entered_history" ("source_table", "patient_user_id", "payload")
SELECT 'patient_allergies', p."user_id", to_jsonb(a) FROM "patient_allergies" a JOIN "patients" p ON p."patient_id" = a."patient_id"
WHERE a."source" = 'patient';
--> statement-breakpoint
DELETE FROM "patient_allergies" WHERE "source" = 'patient';
--> statement-breakpoint
-- Medicines a patient tracks doses or side effects for are kept (they came from medicine tracking, not the form).
INSERT INTO "legacy_patient_entered_history" ("source_table", "patient_user_id", "payload")
SELECT 'patient_medications', p."user_id", to_jsonb(m) FROM "patient_medications" m JOIN "patients" p ON p."patient_id" = m."patient_id"
WHERE m."source" = 'patient'
  AND NOT EXISTS (SELECT 1 FROM "medication_dose_logs" d WHERE d."medication_id" = m."medication_id")
  AND NOT EXISTS (SELECT 1 FROM "side_effect_reports" s WHERE s."medication_id" = m."medication_id");
--> statement-breakpoint
DELETE FROM "patient_medications" m
WHERE m."source" = 'patient'
  AND NOT EXISTS (SELECT 1 FROM "medication_dose_logs" d WHERE d."medication_id" = m."medication_id")
  AND NOT EXISTS (SELECT 1 FROM "side_effect_reports" s WHERE s."medication_id" = m."medication_id");
--> statement-breakpoint

-- ACC-3: who viewed or changed which patient's file, and when.
CREATE OR REPLACE VIEW "access_log" AS
SELECT a."log_id", a."user_id", (a."details"->>'subjectUserId')::uuid AS "patient_user_id", a."action",
       a."details"->>'outcome' AS "outcome", a."timestamp"
FROM "audit_logs" a
WHERE a."details" ? 'subjectUserId'
  AND (a."details"->>'subjectUserId') ~ '^[0-9a-fA-F-]{36}$';
