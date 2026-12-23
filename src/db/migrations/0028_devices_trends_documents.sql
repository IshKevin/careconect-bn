-- Device readings (PB07), trend findings (EM17), sensor alerts (EM18, an exploration that is off by
-- default) and document extraction (AI11). Rule sets, the sensor detector settings and the list of
-- what may be extracted are content files in isanomed-clinical, not tables.

-- PB07: imported readings live in patient_measurements like manual ones (source 'import'), with
-- where they came from, when they were measured and received, and the measurement quality.
ALTER TABLE "patient_measurements"
  ADD COLUMN IF NOT EXISTS "import_integration" varchar(40),
  ADD COLUMN IF NOT EXISTS "import_device" varchar(200),
  ADD COLUMN IF NOT EXISTS "import_app" varchar(200),
  ADD COLUMN IF NOT EXISTS "device_reading_id" varchar(200),
  ADD COLUMN IF NOT EXISTS "received_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "quality" varchar(20),
  ADD COLUMN IF NOT EXISTS "quality_confidence" numeric(4, 3);
--> statement-breakpoint
-- A reading sent again by the same integration is not saved twice.
CREATE UNIQUE INDEX IF NOT EXISTS "patient_measurements_device_reading_unique"
  ON "patient_measurements" ("patient_user_id", "import_integration", "device_reading_id")
  WHERE "device_reading_id" IS NOT NULL;
--> statement-breakpoint
-- PB07: the patient's opt-in, per integration and reading type. No row (or no types) means off.
CREATE TABLE IF NOT EXISTS "device_import_settings" (
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "integration" varchar(40) NOT NULL,
  "reading_types" text[] NOT NULL DEFAULT '{}',
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("patient_user_id", "integration")
);
--> statement-breakpoint
-- EM17: possible deterioration across readings, for the care team to review. Never an emergency,
-- never shown to the patient. One open finding per patient and rule; later readings update it.
CREATE TABLE IF NOT EXISTS "trend_findings" (
  "finding_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "rule_set" varchar(120) NOT NULL,
  "rule_id" varchar(80) NOT NULL,
  "measurement_type" varchar(40) NOT NULL,
  "summary" varchar(500) NOT NULL,
  "measurement_ids" uuid[] NOT NULL DEFAULT '{}',
  "first_measured_at" timestamptz NOT NULL,
  "last_measured_at" timestamptz NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'open',
  "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_at" timestamptz,
  "review_note" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "trend_findings_status_check" CHECK ("status" IN ('open', 'reviewed', 'dismissed')),
  CONSTRAINT "trend_findings_review_check" CHECK ("status" = 'open' OR ("reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "trend_findings_open_uniq" ON "trend_findings" ("patient_user_id", "rule_id") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trend_findings_status_idx" ON "trend_findings" ("status", "created_at" DESC);
--> statement-breakpoint
-- EM18: the patient's opt-in to sensor alerts, and every sensor event received with what was decided.
CREATE TABLE IF NOT EXISTS "sensor_alert_settings" (
  "patient_user_id" uuid PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE,
  "enabled" boolean NOT NULL DEFAULT false,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sensor_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "client_event_id" uuid NOT NULL,
  "kind" varchar(20) NOT NULL,
  "occurred_at" timestamptz NOT NULL,
  "received_at" timestamptz NOT NULL DEFAULT now(),
  "confidence" numeric(4, 3),
  "device" varchar(200),
  "cancelled_by_patient" boolean NOT NULL DEFAULT false,
  "config_version" varchar(120) NOT NULL,
  "outcome" varchar(30) NOT NULL,
  "case_id" uuid REFERENCES "emergency_cases"("case_id") ON DELETE SET NULL,
  CONSTRAINT "sensor_events_kind_check" CHECK ("kind" IN ('fall', 'no_response')),
  CONSTRAINT "sensor_events_outcome_check" CHECK ("outcome" IN ('below_threshold', 'cancelled_by_patient', 'not_approved', 'alert_raised', 'alert_failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "sensor_events_client_uniq" ON "sensor_events" ("patient_user_id", "client_event_id");
--> statement-breakpoint
-- EM18: sensor alerts use the existing emergency workflow, with their own source.
ALTER TABLE "emergency_cases" DROP CONSTRAINT IF EXISTS "emergency_cases_source_check";
--> statement-breakpoint
ALTER TABLE "emergency_cases" ADD CONSTRAINT "emergency_cases_source_check"
  CHECK ("source" IN ('sos', 'intake', 'checkin', 'measurement', 'crisis', 'sensor'));
--> statement-breakpoint
-- AI11: document extraction is a fifth AI capability, recorded like the others (no intake).
ALTER TABLE "ai_runs" DROP CONSTRAINT IF EXISTS "ai_runs_capability_check";
--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_capability_check"
  CHECK ("capability" IN ('extract', 'interview', 'summary', 'explain', 'documents'));
--> statement-breakpoint
-- AI11: one extraction run on one document, and its candidate items. Items stay 'unverified' until a
-- person reviews each one; only accepted items are written to the record.
CREATE TABLE IF NOT EXISTS "document_extractions" (
  "extraction_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "document_id" uuid NOT NULL REFERENCES "patient_documents"("document_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "requested_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "run_id" uuid REFERENCES "ai_runs"("run_id") ON DELETE SET NULL,
  "list_version" varchar(120) NOT NULL,
  "status" varchar(20) NOT NULL,
  "error_code" varchar(40),
  "pages" integer,
  "text_layer" boolean,
  "notice" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "document_extractions_status_check" CHECK ("status" IN ('completed', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_extractions_document_idx" ON "document_extractions" ("document_id", "created_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "document_extraction_items" (
  "item_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "extraction_id" uuid NOT NULL REFERENCES "document_extractions"("extraction_id") ON DELETE CASCADE,
  "document_id" uuid NOT NULL REFERENCES "patient_documents"("document_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "kind" varchar(40) NOT NULL,
  "text" varchar(200) NOT NULL,
  "detail" varchar(200),
  "page" integer NOT NULL,
  "source_quote" varchar(300) NOT NULL,
  "quote_checked" boolean NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'unverified',
  -- What the reviewer accepted, when they corrected the wording; the AI's text above is kept.
  "accepted_text" varchar(200),
  "accepted_detail" varchar(200),
  "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewer_role" varchar(20),
  "reviewed_at" timestamptz,
  "review_note" varchar(500),
  "record_kind" varchar(20),
  "record_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "document_extraction_items_status_check" CHECK ("status" IN ('unverified', 'accepted', 'rejected')),
  CONSTRAINT "document_extraction_items_review_check" CHECK ("status" = 'unverified' OR ("reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_extraction_items_patient_idx" ON "document_extraction_items" ("patient_user_id", "status");
--> statement-breakpoint
-- AI11: record entries added from an accepted item say which document they came from.
ALTER TABLE "patient_medications" ADD COLUMN IF NOT EXISTS "source_document_id" uuid REFERENCES "patient_documents"("document_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "patient_allergies" ADD COLUMN IF NOT EXISTS "source_document_id" uuid REFERENCES "patient_documents"("document_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "patient_medical_history" ADD COLUMN IF NOT EXISTS "source_document_id" uuid REFERENCES "patient_documents"("document_id") ON DELETE SET NULL;
