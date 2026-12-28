-- Physician demo changes (28 December 2026), EMR-1..7: one patient file, the 10-step consultation form,
-- autosaved drafts, "awaiting results", signing with the licence number, locking, dated additions,
-- doctor-recorded history carried forward between visits, private sexual history.
-- Every statement is idempotent (IF NOT EXISTS, CREATE OR REPLACE, guarded updates) so the file can be
-- applied by hand ahead of 0034 on a shared local database and again by the migrator later.

-- 1. Consultations become the consultation record (one per appointment, as before).
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "status" varchar(20) NOT NULL DEFAULT 'draft';
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "current_step" smallint NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "chief_complaints" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "exam_findings" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "exam_not_done_reason" varchar(300);
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "allergy_status" varchar(20);
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "plan_treatment" text;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "plan_advice" text;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "follow_up_date" date;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "draft_version" integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "draft_saved_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "awaiting_results_since" timestamptz;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "started_by" uuid REFERENCES "users"("user_id");
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signed_by" uuid REFERENCES "users"("user_id");
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signed_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signed_name" varchar(200);
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signed_licence_number" varchar(100);
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signed_snapshot" jsonb;
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "content_hash" varchar(64);
--> statement-breakpoint
ALTER TABLE "consultations" ADD COLUMN IF NOT EXISTS "signature" varchar(128);
--> statement-breakpoint
ALTER TABLE "consultations" DROP CONSTRAINT IF EXISTS "consultations_status_check";
--> statement-breakpoint
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_status_check" CHECK ("status" IN ('draft', 'awaiting_results', 'signed'));
--> statement-breakpoint
ALTER TABLE "consultations" DROP CONSTRAINT IF EXISTS "consultations_allergy_status_check";
--> statement-breakpoint
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_allergy_status_check" CHECK ("allergy_status" IS NULL OR "allergy_status" IN ('none_known', 'recorded'));
--> statement-breakpoint
ALTER TABLE "consultations" DROP CONSTRAINT IF EXISTS "consultations_step_check";
--> statement-breakpoint
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_step_check" CHECK ("current_step" BETWEEN 1 AND 10);
--> statement-breakpoint
ALTER TABLE "consultations" DROP CONSTRAINT IF EXISTS "consultations_signed_check";
--> statement-breakpoint
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_signed_check"
  CHECK (("status" = 'signed') = ("signed_at" IS NOT NULL AND "signed_by" IS NOT NULL));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultations_patient_created_idx" ON "consultations" ("patient_id", "created_at" DESC);
--> statement-breakpoint
-- Notes written with the earlier notes-only screen for a completed visit count as signed by their
-- doctor, so they are locked like new records. Rows started with the new form (started_by set) are
-- never touched. Drafts and in-progress notes stay drafts.
UPDATE "consultations" c
SET "status" = 'signed',
    "current_step" = 10,
    "signed_by" = d."user_id",
    "signed_at" = c."updated_at",
    "signed_name" = trim(coalesce(p."first_name", '') || ' ' || coalesce(p."last_name", '')),
    "signed_licence_number" = d."medical_license_number",
    "signed_snapshot" = jsonb_build_object('legacyNotes', true, 'notes', c."notes")
FROM "doctors" d
LEFT JOIN "user_profiles" p ON p."user_id" = d."user_id", "appointments" a
WHERE d."doctor_id" = c."doctor_id"
  AND a."appointment_id" = c."appointment_id"
  AND a."appointment_status" = 'completed'
  AND c."status" = 'draft'
  AND c."started_by" IS NULL
  AND c."signed_at" IS NULL
  AND length(trim(c."notes")) > 0;
--> statement-breakpoint

-- 2. Vital signs taken during the consultation (step 2): one column per measurement.
CREATE TABLE IF NOT EXISTS "consultation_vital_signs" (
  "consultation_id" uuid PRIMARY KEY REFERENCES "consultations"("consultation_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "temperature_c" numeric(4, 1),
  "systolic_mmhg" smallint,
  "diastolic_mmhg" smallint,
  "pulse_per_min" smallint,
  "respiratory_rate_per_min" smallint,
  "oxygen_saturation_pct" smallint,
  "weight_kg" numeric(5, 1),
  "height_cm" numeric(5, 1),
  "not_taken_reason" varchar(300),
  "measured_at" timestamptz NOT NULL DEFAULT now(),
  "recorded_by" uuid,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "consultation_vitals_ranges_check" CHECK (
    ("temperature_c" IS NULL OR "temperature_c" BETWEEN 25 AND 45)
    AND ("systolic_mmhg" IS NULL OR "systolic_mmhg" BETWEEN 40 AND 300)
    AND ("diastolic_mmhg" IS NULL OR "diastolic_mmhg" BETWEEN 20 AND 200)
    AND ("pulse_per_min" IS NULL OR "pulse_per_min" BETWEEN 10 AND 300)
    AND ("respiratory_rate_per_min" IS NULL OR "respiratory_rate_per_min" BETWEEN 2 AND 120)
    AND ("oxygen_saturation_pct" IS NULL OR "oxygen_saturation_pct" BETWEEN 30 AND 100)
    AND ("weight_kg" IS NULL OR "weight_kg" BETWEEN 0.3 AND 400)
    AND ("height_cm" IS NULL OR "height_cm" BETWEEN 20 AND 260)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultation_vitals_patient_idx" ON "consultation_vital_signs" ("patient_user_id", "measured_at" DESC);
--> statement-breakpoint

-- 3. Diagnoses (steps 5 and 8).
CREATE TABLE IF NOT EXISTS "consultation_diagnoses" (
  "diagnosis_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "consultation_id" uuid NOT NULL REFERENCES "consultations"("consultation_id") ON DELETE CASCADE,
  "stage" varchar(10) NOT NULL,
  "text" varchar(500) NOT NULL,
  "position" smallint NOT NULL DEFAULT 0,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "consultation_diagnoses_stage_check" CHECK ("stage" IN ('probable', 'final'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultation_diagnoses_consultation_idx" ON "consultation_diagnoses" ("consultation_id", "stage", "position");
--> statement-breakpoint

-- 4. Lab and radiology investigations (steps 6 and 7). A lab test sent to a laboratory through the
-- laboratory module keeps its lab order ID; results released there are shown with it.
CREATE TABLE IF NOT EXISTS "consultation_investigations" (
  "investigation_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "consultation_id" uuid NOT NULL REFERENCES "consultations"("consultation_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "type" varchar(10) NOT NULL,
  "name" varchar(200) NOT NULL,
  "requested_on" date NOT NULL DEFAULT CURRENT_DATE,
  "result" text,
  "result_on" date,
  "file_id" uuid,
  "lab_order_id" uuid,
  "created_by" uuid,
  "result_recorded_by" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "consultation_investigations_type_check" CHECK ("type" IN ('lab', 'radiology'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultation_investigations_consultation_idx" ON "consultation_investigations" ("consultation_id", "type", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultation_investigations_patient_idx" ON "consultation_investigations" ("patient_user_id", "created_at" DESC);
--> statement-breakpoint

-- 5. Orders written from the plan (step 9) stay in their own tables (prescriptions, referrals,
-- lab_orders); this links them to the consultation they came from.
CREATE TABLE IF NOT EXISTS "consultation_links" (
  "consultation_id" uuid NOT NULL REFERENCES "consultations"("consultation_id") ON DELETE CASCADE,
  "kind" varchar(20) NOT NULL,
  "ref_id" uuid NOT NULL,
  "created_by" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("consultation_id", "kind", "ref_id"),
  CONSTRAINT "consultation_links_kind_check" CHECK ("kind" IN ('prescription', 'referral', 'lab_order'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "consultation_links_ref_uniq" ON "consultation_links" ("kind", "ref_id");
--> statement-breakpoint

-- Signers, authors and files of locked rows are plain IDs (no ON DELETE SET NULL), so nothing
-- rewrites a signed record when a user or file is removed.

-- 6. Doctor-recorded history (step 4), kept per patient and carried to the next visit to confirm or
-- update. Sexual history is type 'sexual' and is only returned when the reader asks for it.
CREATE TABLE IF NOT EXISTS "history_items" (
  "item_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "type" varchar(20) NOT NULL,
  "detail" varchar(1000) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'active',
  "source_consultation_id" uuid REFERENCES "consultations"("consultation_id") ON DELETE SET NULL,
  "recorded_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "last_confirmed_at" timestamptz NOT NULL DEFAULT now(),
  "last_confirmed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "last_confirmed_consultation_id" uuid REFERENCES "consultations"("consultation_id") ON DELETE SET NULL,
  "imported_from" varchar(80),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "history_items_type_check" CHECK ("type" IN ('allergy', 'medical', 'surgical', 'sexual', 'medication', 'other')),
  CONSTRAINT "history_items_status_check" CHECK ("status" IN ('active', 'resolved', 'entered_in_error'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "history_items_patient_idx" ON "history_items" ("patient_user_id", "type", "status");
--> statement-breakpoint
-- An earlier record (patient_allergies, patient_medical_history, patient_medications) is brought into
-- the doctor's history once.
CREATE UNIQUE INDEX IF NOT EXISTS "history_items_imported_uniq" ON "history_items" ("patient_user_id", "imported_from") WHERE "imported_from" IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "history_item_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "item_id" uuid NOT NULL REFERENCES "history_items"("item_id") ON DELETE CASCADE,
  "consultation_id" uuid,
  "action" varchar(20) NOT NULL,
  "detail_before" varchar(1000),
  "detail_after" varchar(1000),
  "status_after" varchar(20) NOT NULL,
  "actor_user_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "history_item_events_action_check" CHECK ("action" IN ('added', 'confirmed', 'updated', 'resolved', 'entered_in_error', 'reactivated'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "history_item_events_item_idx" ON "history_item_events" ("item_id", "created_at");
--> statement-breakpoint

-- 7. Dated additions after signing (EMR-7). The signed record never changes.
CREATE TABLE IF NOT EXISTS "consultation_additions" (
  "addition_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "consultation_id" uuid NOT NULL REFERENCES "consultations"("consultation_id") ON DELETE CASCADE,
  "text" varchar(5000) NOT NULL,
  "file_id" uuid,
  "author_user_id" uuid,
  "author_name" varchar(200) NOT NULL,
  "author_licence_number" varchar(100),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "consultation_additions_consultation_idx" ON "consultation_additions" ("consultation_id", "created_at");
--> statement-breakpoint

-- 8. Locks enforced by the database as well as the API.
-- A signed consultation row cannot change (only updated_at may be touched).
CREATE OR REPLACE FUNCTION "emr_consultation_lock"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'signed' AND (to_jsonb(NEW) - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at') THEN
    RAISE EXCEPTION 'consultation % is signed and cannot be changed; add a dated addition instead', OLD."consultation_id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultations_signed_lock" ON "consultations";
--> statement-breakpoint
CREATE TRIGGER "consultations_signed_lock" BEFORE UPDATE ON "consultations"
  FOR EACH ROW EXECUTE FUNCTION "emr_consultation_lock"();
--> statement-breakpoint
-- Parts of a signed consultation cannot be added, changed or removed (a cascade from deleting the
-- consultation itself is allowed: the parent row is gone by then).
CREATE OR REPLACE FUNCTION "emr_consultation_part_lock"() RETURNS trigger AS $$
DECLARE
  target uuid;
  parent_status varchar(20);
BEGIN
  IF TG_OP = 'DELETE' THEN target := OLD."consultation_id"; ELSE target := NEW."consultation_id"; END IF;
  SELECT "status" INTO parent_status FROM "consultations" WHERE "consultation_id" = target;
  IF parent_status = 'signed' THEN
    RAISE EXCEPTION 'consultation % is signed and cannot be changed; add a dated addition instead', target
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."consultation_id" IS DISTINCT FROM NEW."consultation_id" THEN
    SELECT "status" INTO parent_status FROM "consultations" WHERE "consultation_id" = OLD."consultation_id";
    IF parent_status = 'signed' THEN
      RAISE EXCEPTION 'consultation % is signed and cannot be changed', OLD."consultation_id" USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultation_vitals_signed_lock" ON "consultation_vital_signs";
--> statement-breakpoint
CREATE TRIGGER "consultation_vitals_signed_lock" BEFORE INSERT OR UPDATE OR DELETE ON "consultation_vital_signs"
  FOR EACH ROW EXECUTE FUNCTION "emr_consultation_part_lock"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultation_diagnoses_signed_lock" ON "consultation_diagnoses";
--> statement-breakpoint
CREATE TRIGGER "consultation_diagnoses_signed_lock" BEFORE INSERT OR UPDATE OR DELETE ON "consultation_diagnoses"
  FOR EACH ROW EXECUTE FUNCTION "emr_consultation_part_lock"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultation_investigations_signed_lock" ON "consultation_investigations";
--> statement-breakpoint
CREATE TRIGGER "consultation_investigations_signed_lock" BEFORE INSERT OR UPDATE OR DELETE ON "consultation_investigations"
  FOR EACH ROW EXECUTE FUNCTION "emr_consultation_part_lock"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultation_links_signed_lock" ON "consultation_links";
--> statement-breakpoint
CREATE TRIGGER "consultation_links_signed_lock" BEFORE INSERT OR UPDATE OR DELETE ON "consultation_links"
  FOR EACH ROW EXECUTE FUNCTION "emr_consultation_part_lock"();
--> statement-breakpoint
-- Additions and history events are append-only (removal only by cascade when the parent is deleted).
CREATE OR REPLACE FUNCTION "emr_append_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION '% rows cannot be changed', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  -- Nested IFs: OLD has only the columns of its own table.
  IF TG_TABLE_NAME = 'consultation_additions' THEN
    IF EXISTS (SELECT 1 FROM "consultations" WHERE "consultation_id" = OLD."consultation_id") THEN
      RAISE EXCEPTION 'consultation additions cannot be removed' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_TABLE_NAME = 'history_item_events' THEN
    IF EXISTS (SELECT 1 FROM "history_items" WHERE "item_id" = OLD."item_id") THEN
      RAISE EXCEPTION 'history events cannot be removed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "consultation_additions_append_only" ON "consultation_additions";
--> statement-breakpoint
CREATE TRIGGER "consultation_additions_append_only" BEFORE UPDATE OR DELETE ON "consultation_additions"
  FOR EACH ROW EXECUTE FUNCTION "emr_append_only"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "history_item_events_append_only" ON "history_item_events";
--> statement-breakpoint
CREATE TRIGGER "history_item_events_append_only" BEFORE UPDATE OR DELETE ON "history_item_events"
  FOR EACH ROW EXECUTE FUNCTION "emr_append_only"();
--> statement-breakpoint

-- 9. Files attached to investigations and additions. The allowed purposes are extended in place
-- (other migrations may add their own purposes to the same list).
DO $$
DECLARE def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO def FROM pg_constraint
   WHERE conname = 'stored_files_purpose_check' AND conrelid = '"stored_files"'::regclass;
  IF def IS NOT NULL AND position('consultation_attachment' IN def) = 0 THEN
    IF position('ARRAY[' IN def) > 0 THEN
      def := regexp_replace(def, '\]', ', ''consultation_attachment''::character varying]');
    ELSE
      def := regexp_replace(def, '\)\s*\)\s*$', ', ''consultation_attachment''))');
    END IF;
    ALTER TABLE "stored_files" DROP CONSTRAINT "stored_files_purpose_check";
    EXECUTE 'ALTER TABLE "stored_files" ADD CONSTRAINT "stored_files_purpose_check" ' || def;
  END IF;
END $$;
