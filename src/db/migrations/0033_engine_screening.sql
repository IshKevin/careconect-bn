-- The engine and online screening by doctors.
--  - treatment_requests.proposal: what the deterministic protocol engine proposed (protocol, reasons,
--    exclusions checked, draft items). Doctor-facing only: the patient sees no medicine name until a
--    doctor signs. proposal_outcome records whether the signed prescription kept the proposed items.
--  - screening_visits: the live video screening queue (patient waits, a doctor takes the next one, a
--    WebRTC call opens through the existing signalling server, the doctor records the outcome).
--  - screening_programmes / screening_enrolments: programmes made from DRAFT templates
--    (isanomed-clinical/clinical-content/screening-programmes); patients answer and get the engine's
--    result at once.
--  - screening_reviews: the doctors' review queue (no call) for engine results that need a doctor.
--  - 'screening' as an emergency signal source.

ALTER TABLE "treatment_requests"
  ADD COLUMN IF NOT EXISTS "proposal" jsonb,
  ADD COLUMN IF NOT EXISTS "proposal_outcome" varchar(10);
--> statement-breakpoint
ALTER TABLE "treatment_requests" DROP CONSTRAINT IF EXISTS "treatment_requests_proposal_outcome_check";
--> statement-breakpoint
ALTER TABLE "treatment_requests" ADD CONSTRAINT "treatment_requests_proposal_outcome_check"
  CHECK ("proposal_outcome" IS NULL OR "proposal_outcome" IN ('accepted', 'changed'));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "screening_visits" (
  "visit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "status" varchar(12) NOT NULL DEFAULT 'waiting',
  "reason" varchar(500),
  "language" varchar(2) NOT NULL DEFAULT 'en',
  "session_id" uuid REFERENCES "isano_sessions"("session_id") ON DELETE SET NULL,
  "assessment" jsonb,
  "doctor_user_id" uuid REFERENCES "users"("user_id"),
  "task_id" uuid REFERENCES "clinical_tasks"("task_id"),
  "taken_at" timestamptz,
  "completed_at" timestamptz,
  "left_at" timestamptz,
  "outcome" varchar(20),
  "outcome_note" varchar(2000),
  "patient_message" varchar(1000),
  "treatment_request_id" uuid REFERENCES "treatment_requests"("request_id") ON DELETE SET NULL,
  "emergency_case_id" uuid,
  "join_link_jti" varchar(64),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "screening_visits_status_check" CHECK ("status" IN ('waiting', 'in_call', 'completed', 'left')),
  CONSTRAINT "screening_visits_language_check" CHECK ("language" IN ('en', 'rw', 'fr')),
  CONSTRAINT "screening_visits_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('no_action', 'advice', 'treatment_request', 'book_visit', 'refer', 'emergency')),
  CONSTRAINT "screening_visits_doctor_check" CHECK ("status" NOT IN ('in_call', 'completed') OR "doctor_user_id" IS NOT NULL),
  CONSTRAINT "screening_visits_completed_check" CHECK (("status" = 'completed') = ("outcome" IS NOT NULL AND "completed_at" IS NOT NULL))
);
--> statement-breakpoint
-- One open visit (waiting or in a call) per patient.
CREATE UNIQUE INDEX IF NOT EXISTS "screening_visits_open_uniq" ON "screening_visits" ("patient_user_id") WHERE "status" IN ('waiting', 'in_call');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "screening_visits_queue_idx" ON "screening_visits" ("status", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "screening_programmes" (
  "programme_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "template_id" varchar(64) NOT NULL,
  "content_version" varchar(120) NOT NULL,
  "title" varchar(200) NOT NULL,
  "description" varchar(1000),
  "audience" varchar(10) NOT NULL DEFAULT 'all',
  "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "starts_on" date NOT NULL,
  "ends_on" date NOT NULL,
  "status" varchar(10) NOT NULL DEFAULT 'active',
  "created_by" uuid NOT NULL REFERENCES "users"("user_id"),
  "closed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "screening_programmes_audience_check" CHECK ("audience" IN ('all', 'facility')),
  CONSTRAINT "screening_programmes_facility_check" CHECK (("audience" = 'facility') = ("facility_id" IS NOT NULL)),
  CONSTRAINT "screening_programmes_dates_check" CHECK ("ends_on" >= "starts_on"),
  CONSTRAINT "screening_programmes_status_check" CHECK ("status" IN ('active', 'closed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "screening_programmes_dates_idx" ON "screening_programmes" ("status", "starts_on", "ends_on");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "screening_enrolments" (
  "enrolment_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "programme_id" uuid NOT NULL REFERENCES "screening_programmes"("programme_id") ON DELETE CASCADE,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "status" varchar(10) NOT NULL DEFAULT 'enrolled',
  "language" varchar(2) NOT NULL DEFAULT 'en',
  "answers" jsonb,
  "readings" jsonb,
  "result" jsonb,
  "result_level" varchar(12),
  "flagged" boolean NOT NULL DEFAULT false,
  "review_id" uuid,
  "emergency_case_id" uuid,
  "enrolled_at" timestamptz NOT NULL DEFAULT now(),
  "completed_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "screening_enrolments_status_check" CHECK ("status" IN ('enrolled', 'completed')),
  CONSTRAINT "screening_enrolments_result_check" CHECK ("result_level" IS NULL OR "result_level" IN ('normal', 'see_doctor', 'urgent')),
  CONSTRAINT "screening_enrolments_completed_check" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL AND "result_level" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "screening_enrolments_patient_uniq" ON "screening_enrolments" ("programme_id", "patient_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "screening_enrolments_patient_idx" ON "screening_enrolments" ("patient_user_id", "enrolled_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "screening_reviews" (
  "review_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "source" varchar(10) NOT NULL,
  "programme_id" uuid REFERENCES "screening_programmes"("programme_id") ON DELETE CASCADE,
  "enrolment_id" uuid REFERENCES "screening_enrolments"("enrolment_id") ON DELETE CASCADE,
  "session_id" uuid REFERENCES "isano_sessions"("session_id") ON DELETE CASCADE,
  "urgent" boolean NOT NULL DEFAULT false,
  "engine_result" jsonb NOT NULL,
  "status" varchar(12) NOT NULL DEFAULT 'pending',
  "assigned_to" uuid REFERENCES "users"("user_id"),
  "task_id" uuid REFERENCES "clinical_tasks"("task_id"),
  "final_result" varchar(12),
  "next_step" varchar(12),
  "note" varchar(2000),
  "decided_by" uuid REFERENCES "users"("user_id"),
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "screening_reviews_source_check" CHECK ("source" IN ('programme', 'isano')),
  CONSTRAINT "screening_reviews_source_ref_check" CHECK (("source" = 'programme' AND "enrolment_id" IS NOT NULL) OR ("source" = 'isano' AND "session_id" IS NOT NULL)),
  CONSTRAINT "screening_reviews_status_check" CHECK ("status" IN ('pending', 'in_review', 'confirmed', 'corrected')),
  CONSTRAINT "screening_reviews_result_check" CHECK ("final_result" IS NULL OR "final_result" IN ('normal', 'see_doctor', 'urgent')),
  CONSTRAINT "screening_reviews_next_step_check" CHECK ("next_step" IS NULL OR "next_step" IN ('none', 'book_visit')),
  CONSTRAINT "screening_reviews_decided_check" CHECK (("status" IN ('confirmed', 'corrected')) = ("decided_at" IS NOT NULL AND "decided_by" IS NOT NULL AND "final_result" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "screening_reviews_enrolment_uniq" ON "screening_reviews" ("enrolment_id") WHERE "enrolment_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "screening_reviews_session_uniq" ON "screening_reviews" ("session_id") WHERE "source" = 'isano';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "screening_reviews_queue_idx" ON "screening_reviews" ("status", "urgent", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "screening_reviews_patient_idx" ON "screening_reviews" ("patient_user_id", "created_at" DESC);
--> statement-breakpoint
ALTER TABLE "screening_enrolments" DROP CONSTRAINT IF EXISTS "screening_enrolments_review_fk";
--> statement-breakpoint
ALTER TABLE "screening_enrolments" ADD CONSTRAINT "screening_enrolments_review_fk"
  FOREIGN KEY ("review_id") REFERENCES "screening_reviews"("review_id") ON DELETE SET NULL;
--> statement-breakpoint
-- A warning sign in a screening answer, or a doctor's "emergency" outcome on a screening call, opens
-- (or joins) an emergency case like a check-in does.
ALTER TABLE "emergency_cases" DROP CONSTRAINT IF EXISTS "emergency_cases_source_check";
--> statement-breakpoint
ALTER TABLE "emergency_cases" ADD CONSTRAINT "emergency_cases_source_check"
  CHECK ("source" IN ('sos', 'intake', 'checkin', 'measurement', 'crisis', 'sensor', 'isano', 'screening'));
