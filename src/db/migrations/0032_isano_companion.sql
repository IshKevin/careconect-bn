-- Isano, the patient's AI health companion: sessions and messages, treatment requests ("the AI
-- prepares, the doctor chooses"), photo readings, how each reading was captured, and the new
-- signal source, file purpose and AI capabilities. Clinical rules (questions Isano may ask, the
-- warning-sign and crisis phrases, the photo devices) are content files in isanomed-clinical (DRAFT).

CREATE TABLE IF NOT EXISTS "isano_sessions" (
  "session_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "status" varchar(10) NOT NULL DEFAULT 'active',
  "language" varchar(2) NOT NULL DEFAULT 'en',
  "red_flag" boolean NOT NULL DEFAULT false,
  "ai_used" boolean NOT NULL DEFAULT false,
  "content_version" varchar(120) NOT NULL,
  "asked_question_ids" text[] NOT NULL DEFAULT '{}',
  "pending_question_id" varchar(64),
  "summary" jsonb,
  "summary_run_id" uuid REFERENCES "ai_runs"("run_id") ON DELETE SET NULL,
  "treatment_request_id" uuid,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "ended_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "isano_sessions_status_check" CHECK ("status" IN ('active', 'ended')),
  CONSTRAINT "isano_sessions_language_check" CHECK ("language" IN ('en', 'rw', 'fr')),
  CONSTRAINT "isano_sessions_ended_check" CHECK (("status" = 'ended') = ("ended_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "isano_sessions_patient_idx" ON "isano_sessions" ("patient_user_id", "started_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "isano_messages" (
  "message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "session_id" uuid NOT NULL REFERENCES "isano_sessions"("session_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "seq" integer NOT NULL,
  "role" varchar(10) NOT NULL,
  "text" varchar(4000) NOT NULL,
  "ai" boolean NOT NULL DEFAULT false,
  "question" jsonb,
  "answer" jsonb,
  "suggestions" jsonb,
  "sources" jsonb,
  "safety" jsonb,
  "symptoms" jsonb,
  "run_id" uuid REFERENCES "ai_runs"("run_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "isano_messages_role_check" CHECK ("role" IN ('patient', 'isano', 'safety', 'system')),
  -- A safety reply never comes from the AI.
  CONSTRAINT "isano_messages_safety_not_ai" CHECK ("role" <> 'safety' OR "ai" = false)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "isano_messages_seq_uniq" ON "isano_messages" ("session_id", "seq");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "treatment_requests" (
  "request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "session_id" uuid REFERENCES "isano_sessions"("session_id") ON DELETE SET NULL,
  "status" varchar(20) NOT NULL DEFAULT 'pending',
  "patient_note" varchar(1000),
  "summary" jsonb NOT NULL,
  "readings_days" integer NOT NULL DEFAULT 7,
  "urgent" boolean NOT NULL DEFAULT false,
  "assigned_to" uuid REFERENCES "users"("user_id"),
  "task_id" uuid REFERENCES "clinical_tasks"("task_id"),
  "draft_prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "decision_kind" varchar(20),
  "decision_note" varchar(1000),
  "prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "decided_by" uuid REFERENCES "users"("user_id"),
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "treatment_requests_status_check" CHECK ("status" IN ('pending', 'in_review', 'waiting_for_patient', 'prescribed', 'visit_booked', 'declined', 'withdrawn')),
  CONSTRAINT "treatment_requests_days_check" CHECK ("readings_days" IN (7, 30)),
  CONSTRAINT "treatment_requests_decision_check" CHECK ("decision_kind" IS NULL OR "decision_kind" IN ('prescribed', 'visit_booked', 'declined')),
  -- Only a doctor's decision closes a request (or the patient withdrawing it).
  CONSTRAINT "treatment_requests_decided_check" CHECK ("status" NOT IN ('prescribed', 'visit_booked', 'declined') OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
  CONSTRAINT "treatment_requests_prescribed_check" CHECK ("status" <> 'prescribed' OR "prescription_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "treatment_requests_patient_idx" ON "treatment_requests" ("patient_user_id", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "treatment_requests_status_idx" ON "treatment_requests" ("status", "created_at");
--> statement-breakpoint
-- One open request per session.
CREATE UNIQUE INDEX IF NOT EXISTS "treatment_requests_open_session_uniq" ON "treatment_requests" ("session_id")
  WHERE "session_id" IS NOT NULL AND "status" IN ('pending', 'in_review', 'waiting_for_patient');
--> statement-breakpoint
ALTER TABLE "isano_sessions" DROP CONSTRAINT IF EXISTS "isano_sessions_request_fk";
--> statement-breakpoint
ALTER TABLE "isano_sessions" ADD CONSTRAINT "isano_sessions_request_fk"
  FOREIGN KEY ("treatment_request_id") REFERENCES "treatment_requests"("request_id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "treatment_request_messages" (
  "message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "request_id" uuid NOT NULL REFERENCES "treatment_requests"("request_id") ON DELETE CASCADE,
  "from_role" varchar(10) NOT NULL,
  "author_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "text" varchar(2000) NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "treatment_request_messages_from_check" CHECK ("from_role" IN ('doctor', 'patient'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "treatment_request_messages_request_idx" ON "treatment_request_messages" ("request_id", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "isano_photo_readings" (
  "photo_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "file_id" uuid NOT NULL REFERENCES "stored_files"("file_id") ON DELETE CASCADE,
  "run_id" uuid REFERENCES "ai_runs"("run_id") ON DELETE SET NULL,
  "content_version" varchar(120) NOT NULL,
  "suggestion" jsonb,
  "outcome" varchar(30) NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "isano_photo_readings_patient_idx" ON "isano_photo_readings" ("patient_user_id", "created_at" DESC);
--> statement-breakpoint
-- How each reading was captured; a photo reading keeps the photo it was confirmed from.
ALTER TABLE "patient_measurements"
  ADD COLUMN IF NOT EXISTS "capture_method" varchar(20),
  ADD COLUMN IF NOT EXISTS "source_file_id" uuid REFERENCES "stored_files"("file_id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "patient_measurements" DROP CONSTRAINT IF EXISTS "patient_measurements_capture_method_check";
--> statement-breakpoint
ALTER TABLE "patient_measurements" ADD CONSTRAINT "patient_measurements_capture_method_check"
  CHECK ("capture_method" IS NULL OR "capture_method" IN ('manual', 'photo', 'health_connect', 'apple_health', 'phone_sensor'));
--> statement-breakpoint
-- Photos of device screens are stored files like documents (encrypted, malware-scanned).
ALTER TABLE "stored_files" DROP CONSTRAINT IF EXISTS "stored_files_purpose_check";
--> statement-breakpoint
ALTER TABLE "stored_files" ADD CONSTRAINT "stored_files_purpose_check"
  CHECK ("purpose" IN ('patient_document', 'credential_document', 'facility_licence', 'lab_result_attachment', 'reading_photo'));
--> statement-breakpoint
-- A warning sign in an Isano message opens (or joins) an emergency case like a check-in does.
ALTER TABLE "emergency_cases" DROP CONSTRAINT IF EXISTS "emergency_cases_source_check";
--> statement-breakpoint
ALTER TABLE "emergency_cases" ADD CONSTRAINT "emergency_cases_source_check"
  CHECK ("source" IN ('sos', 'intake', 'checkin', 'measurement', 'crisis', 'sensor', 'isano'));
--> statement-breakpoint
ALTER TABLE "ai_runs" DROP CONSTRAINT IF EXISTS "ai_runs_capability_check";
--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_capability_check"
  CHECK ("capability" IN ('extract', 'interview', 'summary', 'explain', 'documents', 'companion', 'companion_summary', 'insights', 'reading_photo'));
--> statement-breakpoint
-- Section 12 analytics outbox: sessions and treatment requests are sent like other entities
-- (ids, statuses, flags and times only: no message text, summaries, notes or symptoms).
CREATE OR REPLACE FUNCTION analytics_payload(entity text, r jsonb) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  extra jsonb;
BEGIN
  IF entity = 'appointment' THEN
    RETURN jsonb_build_object(
      'appointment_id', r->'appointment_id', 'patient_id', r->'patient_id', 'doctor_id', r->'doctor_id',
      'facility_id', r->'facility_id', 'service_id', r->'service_id', 'appointment_type', r->'appointment_type',
      'status', r->'appointment_status', 'scheduled_date', r->'scheduled_date', 'scheduled_time', r->'scheduled_time',
      'cancelled_by_patient', CASE WHEN r->>'cancelled_by' IS NULL THEN NULL ELSE (r->>'cancelled_by') = (r->>'patient_id') END,
      'created_at', r->'created_at', 'updated_at', r->'updated_at');
  ELSIF entity = 'queue_entry' THEN
    RETURN jsonb_build_object(
      'entry_id', r->'entry_id', 'facility_id', r->'facility_id', 'appointment_id', r->'appointment_id',
      'department_id', r->'department_id', 'status', r->'status', 'checked_in_at', r->'checked_in_at',
      'called_at', r->'called_at', 'service_started_at', r->'service_started_at', 'finished_at', r->'finished_at');
  ELSIF entity = 'clinical_case' THEN
    RETURN jsonb_build_object(
      'case_id', r->'case_id', 'patient_id', r->'patient_user_id', 'source', r->'source', 'urgency', r->'urgency',
      'status', r->'status', 'assigned_to', r->'assigned_to', 'assigned_at', r->'assigned_at',
      'escalated_at', r->'escalated_at', 'closed_at', r->'closed_at', 'created_at', r->'created_at');
  ELSIF entity = 'referral' THEN
    RETURN jsonb_build_object(
      'referral_id', r->'referral_id', 'patient_id', r->'patient_user_id', 'case_id', r->'case_id',
      'from_facility_id', r->'from_facility_id', 'to_facility_id', r->'to_facility_id', 'to_specialty', r->'to_specialty',
      'urgency', r->'urgency', 'status', r->'status', 'responded_at', r->'responded_at', 'created_at', r->'created_at');
  ELSIF entity = 'emergency_case' THEN
    RETURN jsonb_build_object(
      'case_id', r->'case_id', 'patient_id', r->'patient_user_id', 'level', r->'level', 'status', r->'status',
      'source', r->'source', 'escalation_tier', r->'escalation_tier', 'outcome', r->'outcome',
      'cancel_reason', r->'cancel_reason', 'created_at', r->'created_at', 'acknowledged_at', r->'acknowledged_at',
      'closed_at', r->'closed_at');
  ELSIF entity = 'pharmacy_order' THEN
    RETURN jsonb_build_object(
      'order_id', r->'order_id', 'facility_id', r->'facility_id', 'patient_id', r->'patient_user_id',
      'status', r->'status', 'fulfilment', r->'fulfilment', 'delivery_district', r->'delivery_district',
      'verified_at', r->'verified_at', 'availability_checked_at', r->'availability_checked_at',
      'items_checked', CASE WHEN jsonb_typeof(r->'availability') = 'array' THEN jsonb_array_length(r->'availability') END,
      'items_available', CASE WHEN jsonb_typeof(r->'availability') = 'array'
        THEN (SELECT count(*) FROM jsonb_array_elements(r->'availability') a WHERE a->>'status' = 'available') END,
      'created_at', r->'created_at', 'updated_at', r->'updated_at');
  ELSIF entity = 'lab_order' THEN
    RETURN jsonb_build_object(
      'order_id', r->'order_id', 'facility_id', r->'facility_id', 'patient_id', r->'patient_user_id',
      'priority', r->'priority', 'status', r->'status', 'created_at', r->'created_at', 'updated_at', r->'updated_at');
  ELSIF entity = 'lab_result' THEN
    SELECT jsonb_build_object('order_id', i.order_id, 'test_code', i.test_code) INTO extra
      FROM lab_order_items i WHERE i.item_id = (r->>'item_id')::uuid;
    RETURN jsonb_build_object(
      'result_id', r->'result_id', 'item_id', r->'item_id', 'version', r->'version', 'status', r->'status',
      'entered_at', r->'entered_at', 'released_at', r->'released_at') || coalesce(extra, '{}'::jsonb);
  ELSIF entity = 'patient' THEN
    RETURN jsonb_build_object(
      'patient_id', r->'user_id', 'age_band', analytics_age_band((r->>'date_of_birth')::date),
      'sex', CASE WHEN r->>'gender' IN ('male', 'female') THEN r->'gender' ELSE NULL END);
  ELSIF entity = 'facility' THEN
    RETURN jsonb_build_object(
      'facility_id', r->'facility_id', 'organization_id', r->'organization_id', 'name', r->'name',
      'facility_type', r->'facility_type', 'district', r->'district', 'verification_status', r->'verification_status');
  ELSIF entity = 'isano_session' THEN
    RETURN jsonb_build_object(
      'session_id', r->'session_id', 'patient_id', r->'patient_user_id', 'status', r->'status', 'language', r->'language',
      'red_flag', r->'red_flag', 'ai_used', r->'ai_used', 'has_summary', (r->'summary') IS NOT NULL AND jsonb_typeof(r->'summary') <> 'null',
      'treatment_request_id', r->'treatment_request_id', 'started_at', r->'started_at', 'ended_at', r->'ended_at');
  ELSIF entity = 'treatment_request' THEN
    RETURN jsonb_build_object(
      'request_id', r->'request_id', 'patient_id', r->'patient_user_id', 'session_id', r->'session_id', 'status', r->'status',
      'urgent', r->'urgent', 'readings_days', r->'readings_days', 'assigned_to', r->'assigned_to', 'decision_kind', r->'decision_kind',
      'decided_at', r->'decided_at', 'created_at', r->'created_at', 'updated_at', r->'updated_at');
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('isano_sessions', 'isano_session', 'session_id'),
    ('treatment_requests', 'treatment_request', 'request_id')
  ) AS v(tbl, entity, key_column) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS analytics_capture ON %I', t.tbl);
    EXECUTE format('CREATE TRIGGER analytics_capture AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION analytics_capture(%L, %L)', t.tbl, t.entity, t.key_column);
  END LOOP;
END
$$;
