-- PF13 facility isolation for clinical records (29 Dec 2026). Consultations, clinical cases, assessments,
-- prescriptions and clinical tasks now carry the facility where they were written. The permission engine uses it:
-- a facility-scoped relation (a nurse who reaches the patient only because the patient is booked at their facility)
-- sees only the records of that facility. Personal relations (the patient, a guardian, the treating doctor, a nurse
-- on the patient's care team) are not limited by facility. NULL means "no facility" (an independent or online
-- doctor, an intake not tied to a visit): such records are not shown to facility-scoped relations.
-- No enum values are added.
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "clinical_cases" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "clinical_assessments" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "prescriptions" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "clinical_tasks" ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultations_facility_idx" ON "consultations" ("facility_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clinical_cases_facility_idx" ON "clinical_cases" ("facility_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "prescriptions_facility_idx" ON "prescriptions" ("facility_id");
--> statement-breakpoint
-- A signed consultation row cannot change (0035). Its facility is where it was written, not part of the signed
-- content (the sealed snapshot and its hash are unchanged), so it may be stamped once while it is still empty
-- (this back-fill); after that it is locked like every other column.
CREATE OR REPLACE FUNCTION "emr_consultation_lock"() RETURNS trigger AS $$
DECLARE
  stamp text := CASE WHEN OLD."facility_id" IS NULL THEN 'facility_id' ELSE '' END;
BEGIN
  IF OLD."status" = 'signed' AND (to_jsonb(NEW) - 'updated_at' - stamp) IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - stamp) THEN
    RAISE EXCEPTION 'consultation % is signed and cannot be changed; add a dated addition instead', OLD."consultation_id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
-- Back-fill. 1. A consultation belongs to its visit's clinic (the appointment's facility, else the doctor's: the
-- same rule as billing and the engine).
UPDATE "consultations" c
SET "facility_id" = COALESCE(a."facility_id", d."facility_id")
FROM "appointments" a JOIN "doctors" d ON d."doctor_id" = a."doctor_id"
WHERE a."appointment_id" = c."appointment_id" AND c."facility_id" IS NULL;
--> statement-breakpoint
-- 2. A case opened from an intake tied to a visit belongs to that visit's clinic.
UPDATE "clinical_cases" k
SET "facility_id" = COALESCE(a."facility_id", d."facility_id")
FROM "intake_sessions" s JOIN "appointments" a ON a."appointment_id" = s."appointment_id" JOIN "doctors" d ON d."doctor_id" = a."doctor_id"
WHERE k."source" = 'intake' AND k."source_ref" = s."intake_id" AND k."facility_id" IS NULL;
--> statement-breakpoint
-- 3. A case opened by accepting a referral belongs to the facility the referral was sent to.
UPDATE "clinical_cases" k
SET "facility_id" = r."to_facility_id"
FROM "referrals" r
WHERE k."source" = 'referral' AND k."source_ref" = r."referral_id" AND k."facility_id" IS NULL AND r."to_facility_id" IS NOT NULL;
--> statement-breakpoint
-- 4. A case a doctor opened belongs to that doctor's facility.
UPDATE "clinical_cases" k
SET "facility_id" = d."facility_id"
FROM "doctors" d
WHERE k."source" IN ('clinician', 'referral') AND k."facility_id" IS NULL AND d."user_id" = COALESCE(k."created_by", k."assigned_to") AND d."facility_id" IS NOT NULL;
--> statement-breakpoint
-- 5. Prescriptions written in a consultation belong to the consultation's clinic.
UPDATE "prescriptions" p
SET "facility_id" = c."facility_id"
FROM "consultation_links" l JOIN "consultations" c ON c."consultation_id" = l."consultation_id"
WHERE l."kind" = 'prescription' AND l."ref_id" = p."prescription_id" AND p."facility_id" IS NULL AND c."facility_id" IS NOT NULL;
--> statement-breakpoint
-- 6. Then prescriptions, assessments and tasks of a case belong to the case's facility.
UPDATE "prescriptions" p SET "facility_id" = k."facility_id"
FROM "clinical_cases" k WHERE p."case_id" = k."case_id" AND p."facility_id" IS NULL AND k."facility_id" IS NOT NULL;
--> statement-breakpoint
UPDATE "clinical_assessments" x SET "facility_id" = k."facility_id"
FROM "clinical_cases" k WHERE x."case_id" = k."case_id" AND x."facility_id" IS NULL AND k."facility_id" IS NOT NULL;
--> statement-breakpoint
UPDATE "clinical_tasks" t SET "facility_id" = k."facility_id"
FROM "clinical_cases" k WHERE t."case_id" = k."case_id" AND t."facility_id" IS NULL AND k."facility_id" IS NOT NULL;
--> statement-breakpoint
-- 7. The rest (no case, no consultation): the writer's facility as a doctor.
UPDATE "prescriptions" p SET "facility_id" = d."facility_id"
FROM "doctors" d WHERE d."user_id" = p."prescriber_user_id" AND p."facility_id" IS NULL AND d."facility_id" IS NOT NULL;
--> statement-breakpoint
UPDATE "clinical_assessments" x SET "facility_id" = d."facility_id"
FROM "doctors" d WHERE d."user_id" = x."author_user_id" AND x."facility_id" IS NULL AND d."facility_id" IS NOT NULL;
--> statement-breakpoint
-- PC03 per-facility change rules. A facility may set its own cut-off for patients changing or cancelling an
-- appointment (0-72 hours before the start); without a row the platform default (system settings) applies.
CREATE TABLE IF NOT EXISTS "facility_appointment_rules" (
  "facility_id" uuid PRIMARY KEY REFERENCES "facilities"("facility_id") ON DELETE CASCADE,
  "patient_change_cutoff_hours" smallint NOT NULL CHECK ("patient_change_cutoff_hours" BETWEEN 0 AND 72),
  "updated_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
