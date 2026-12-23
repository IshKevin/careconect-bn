-- Patient record corrections (PA10), lifestyle tracking (PB06), the emergency card (EM11),
-- wellbeing check-ins (PD09), the crisis pathway (EM04) and approved explanations (AI08).
-- Health education (PD08), check-in questions and crisis wording are content files in
-- isanomed-clinical, not tables.

-- PA10: a patient asks for an entry in their record to be corrected. A clinician on the care team
-- accepts (which writes an annotation, and for some kinds a new value, keeping the old one) or
-- declines with a reason. Nothing in the record is overwritten without an annotation saying who and why.
CREATE TABLE IF NOT EXISTS "record_correction_requests" (
  "request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "record_kind" varchar(20) NOT NULL,
  "record_id" uuid NOT NULL,
  -- What the entry said when the patient asked, so the reviewer sees what the patient saw.
  "record_snapshot" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "requested_change" varchar(2000) NOT NULL,
  "reason" varchar(1000) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "reviewer_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_at" timestamptz,
  "decision_note" varchar(2000),
  "client_record_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "record_correction_kind_check" CHECK ("record_kind" IN ('allergy', 'medication', 'history', 'measurement', 'consultation')),
  CONSTRAINT "record_correction_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'withdrawn')),
  CONSTRAINT "record_correction_decision_check" CHECK ("status" IN ('pending', 'withdrawn') OR ("reviewer_user_id" IS NOT NULL AND "decision_note" IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS "record_correction_patient_idx" ON "record_correction_requests" ("patient_user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "record_correction_pending_idx" ON "record_correction_requests" ("created_at") WHERE "status" = 'pending';
-- One open request per entry; a retried submission returns the first.
CREATE UNIQUE INDEX IF NOT EXISTS "record_correction_open_uniq" ON "record_correction_requests" ("record_kind", "record_id") WHERE "status" = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS "record_correction_client_uniq" ON "record_correction_requests" ("patient_user_id", "client_record_id") WHERE "client_record_id" IS NOT NULL;

-- Annotations are only ever added, never changed or deleted (the trigger below refuses it).
CREATE TABLE IF NOT EXISTS "record_annotations" (
  "annotation_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "record_kind" varchar(20) NOT NULL,
  "record_id" uuid NOT NULL,
  "request_id" uuid REFERENCES "record_correction_requests"("request_id") ON DELETE SET NULL,
  "author_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "text" varchar(2000) NOT NULL,
  -- For an amended entry: the fields before and after the change.
  "previous_value" jsonb,
  "new_value" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "record_annotations_record_idx" ON "record_annotations" ("record_kind", "record_id", "created_at");
CREATE INDEX IF NOT EXISTS "record_annotations_patient_idx" ON "record_annotations" ("patient_user_id", "created_at" DESC);

CREATE OR REPLACE FUNCTION "record_annotations_append_only"() RETURNS trigger AS $$
BEGIN
  -- Deleting the patient's account removes their annotations with it (ON DELETE CASCADE).
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM "users" WHERE "user_id" = OLD."patient_user_id") THEN
    RETURN OLD;
  END IF;
  -- Removing a reviewer's or request's reference (ON DELETE SET NULL) is the only allowed update.
  IF TG_OP = 'UPDATE' AND NEW."text" = OLD."text" AND NEW."record_id" = OLD."record_id"
     AND NEW."previous_value" IS NOT DISTINCT FROM OLD."previous_value" AND NEW."new_value" IS NOT DISTINCT FROM OLD."new_value" THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'record annotations cannot be changed or deleted';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "record_annotations_append_only" ON "record_annotations";
CREATE TRIGGER "record_annotations_append_only" BEFORE UPDATE OR DELETE ON "record_annotations"
  FOR EACH ROW EXECUTE FUNCTION "record_annotations_append_only"();

-- PB06 and PD09: what the patient chose to track and to share. Everything is off by default.
CREATE TABLE IF NOT EXISTS "patient_wellbeing_settings" (
  "patient_user_id" uuid PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE,
  "lifestyle_kinds" text[] NOT NULL DEFAULT '{}',
  "share_lifestyle" boolean NOT NULL DEFAULT false,
  "share_checkins" boolean NOT NULL DEFAULT false,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

-- PB06: optional sleep, activity, hydration and mood records. No targets, no advice.
CREATE TABLE IF NOT EXISTS "lifestyle_entries" (
  "entry_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "kind" varchar(20) NOT NULL,
  "value" numeric(7, 2) NOT NULL,
  "unit" varchar(20) NOT NULL,
  "recorded_on" date NOT NULL,
  "note" varchar(500),
  "client_record_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "lifestyle_entries_kind_check" CHECK ("kind" IN ('sleep', 'activity', 'hydration', 'mood'))
);
CREATE INDEX IF NOT EXISTS "lifestyle_entries_patient_idx" ON "lifestyle_entries" ("patient_user_id", "recorded_on" DESC, "created_at" DESC);
CREATE UNIQUE INDEX IF NOT EXISTS "lifestyle_entries_client_uniq" ON "lifestyle_entries" ("patient_user_id", "client_record_id") WHERE "client_record_id" IS NOT NULL;

-- PD09: wellbeing check-in answers, with the content version that asked them. No score.
CREATE TABLE IF NOT EXISTS "wellbeing_checkins" (
  "checkin_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "content_ref" varchar(100) NOT NULL,
  "answers" jsonb NOT NULL,
  "crisis_flags" text[] NOT NULL DEFAULT '{}',
  "wants_contact" boolean NOT NULL DEFAULT false,
  -- EM04: the emergency case a flagged answer opened or joined.
  "case_id" uuid REFERENCES "emergency_cases"("case_id") ON DELETE SET NULL,
  "client_record_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "wellbeing_checkins_patient_idx" ON "wellbeing_checkins" ("patient_user_id", "created_at" DESC);
CREATE UNIQUE INDEX IF NOT EXISTS "wellbeing_checkins_client_uniq" ON "wellbeing_checkins" ("patient_user_id", "client_record_id") WHERE "client_record_id" IS NOT NULL;

-- EM11: which items the patient chose to show on their emergency card. Nothing until they choose.
CREATE TABLE IF NOT EXISTS "emergency_cards" (
  "patient_user_id" uuid PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE,
  "items" text[] NOT NULL DEFAULT '{}',
  "contact_ids" uuid[] NOT NULL DEFAULT '{}',
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

-- EM04: crisis signals and cases use the existing emergency workflow, with their own source.
ALTER TABLE "emergency_cases" DROP CONSTRAINT IF EXISTS "emergency_cases_source_check";
ALTER TABLE "emergency_cases" ADD CONSTRAINT "emergency_cases_source_check"
  CHECK ("source" IN ('sos', 'intake', 'checkin', 'measurement', 'crisis'));

-- AI08: approved explanations are a fourth AI capability, recorded like the others (no intake).
ALTER TABLE "ai_runs" DROP CONSTRAINT IF EXISTS "ai_runs_capability_check";
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_capability_check"
  CHECK ("capability" IN ('extract', 'interview', 'summary', 'explain'));
