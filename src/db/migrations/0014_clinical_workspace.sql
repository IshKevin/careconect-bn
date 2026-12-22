-- Section 8: clinical workspace.

-- CL18: nurses are their own account type, so permissions can tell them apart from doctors.
ALTER TYPE "user_type" ADD VALUE IF NOT EXISTS 'nurse';
--> statement-breakpoint

-- CL01/CL02: credentials a professional submits and an admin reviews. Restricted clinical actions
-- need a verified licence that has not expired.
CREATE TABLE IF NOT EXISTS "professional_credentials" (
  "credential_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "kind" varchar(30) NOT NULL CHECK ("kind" IN ('medical_licence', 'nursing_licence', 'qualification', 'identity')),
  "issuer" varchar(200) NOT NULL,
  "number" varchar(100) NOT NULL,
  "issued_on" date,
  "expires_on" date,
  "details" varchar(1000),
  "status" varchar(20) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'verified', 'rejected', 'revoked')),
  "submitted_at" timestamptz NOT NULL DEFAULT now(),
  "reviewed_by" uuid REFERENCES "users"("user_id"),
  "reviewed_at" timestamptz,
  "review_notes" varchar(1000)
);
CREATE INDEX IF NOT EXISTS "professional_credentials_user" ON "professional_credentials" ("user_id");
CREATE INDEX IF NOT EXISTS "professional_credentials_pending" ON "professional_credentials" ("submitted_at") WHERE "status" = 'pending';

-- Existing doctors were created by admins with a licence number. Their licence is recorded but
-- left pending: nobody has reviewed it yet, and no existing action depends on it.
INSERT INTO "professional_credentials" ("user_id", "kind", "issuer", "number", "details")
SELECT d."user_id", 'medical_licence', 'Not recorded', d."medical_license_number", 'Recorded from the doctor account when credential review was introduced'
FROM "doctors" d
WHERE NOT EXISTS (SELECT 1 FROM "professional_credentials" c WHERE c."user_id" = d."user_id" AND c."kind" = 'medical_licence');

-- CL03: changes to specialty, licence number or facility wait for review.
CREATE TABLE IF NOT EXISTS "profile_change_requests" (
  "request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "changes" jsonb NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'approved', 'rejected', 'withdrawn')),
  "reviewed_by" uuid REFERENCES "users"("user_id"),
  "reviewed_at" timestamptz,
  "review_notes" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "profile_change_requests_one_pending" ON "profile_change_requests" ("user_id") WHERE "status" = 'pending';

-- Clinicians allowed to read a patient's record because of a case, referral or task.
CREATE TABLE IF NOT EXISTS "care_team" (
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "clinician_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "source" varchar(20) NOT NULL CHECK ("source" IN ('case', 'referral', 'task')),
  "source_ref" uuid NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "ended_at" timestamptz,
  PRIMARY KEY ("patient_user_id", "clinician_user_id", "source_ref")
);
CREATE INDEX IF NOT EXISTS "care_team_clinician" ON "care_team" ("clinician_user_id");

-- CL04-CL07, CL19: clinical cases. Never deleted; every change is an event.
CREATE TABLE IF NOT EXISTS "clinical_cases" (
  "case_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "source" varchar(20) NOT NULL CHECK ("source" IN ('intake', 'referral', 'clinician')),
  "source_ref" uuid,
  "title" varchar(300) NOT NULL,
  "urgency" varchar(20) NOT NULL DEFAULT 'routine' CHECK ("urgency" IN ('routine', 'soon', 'urgent')),
  "status" varchar(20) NOT NULL DEFAULT 'new' CHECK ("status" IN ('new', 'assigned', 'awaiting_info', 'closed')),
  "assigned_to" uuid REFERENCES "users"("user_id"),
  "assigned_at" timestamptz,
  "escalated_from" uuid REFERENCES "users"("user_id"),
  "escalated_at" timestamptz,
  "escalation_reason" varchar(1000),
  "close_note" varchar(2000),
  "closed_by" uuid REFERENCES "users"("user_id"),
  "closed_at" timestamptz,
  "created_by" uuid REFERENCES "users"("user_id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK (("status" = 'new') = ("assigned_to" IS NULL) OR "status" = 'closed')
);
CREATE UNIQUE INDEX IF NOT EXISTS "clinical_cases_source" ON "clinical_cases" ("source", "source_ref") WHERE "source_ref" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "clinical_cases_queue" ON "clinical_cases" ("status", "urgency", "created_at");
CREATE INDEX IF NOT EXISTS "clinical_cases_assigned" ON "clinical_cases" ("assigned_to") WHERE "status" <> 'closed';

CREATE TABLE IF NOT EXISTS "clinical_case_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "case_id" uuid NOT NULL REFERENCES "clinical_cases"("case_id") ON DELETE CASCADE,
  "type" varchar(40) NOT NULL,
  "actor_user_id" uuid REFERENCES "users"("user_id"),
  "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "clinical_case_events_case" ON "clinical_case_events" ("case_id", "created_at");

-- CL10: assessments and diagnoses. Rows are never changed: an amendment is a new row that
-- supersedes the previous one and says why.
CREATE TABLE IF NOT EXISTS "clinical_assessments" (
  "assessment_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "case_id" uuid REFERENCES "clinical_cases"("case_id"),
  "author_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "findings" text NOT NULL,
  "diagnoses" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "plan" text,
  "supersedes" uuid REFERENCES "clinical_assessments"("assessment_id"),
  "amendment_reason" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CHECK (("supersedes" IS NULL) = ("amendment_reason" IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "clinical_assessments_one_amendment" ON "clinical_assessments" ("supersedes") WHERE "supersedes" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "clinical_assessments_patient" ON "clinical_assessments" ("patient_user_id", "created_at");

-- CL12/CL13: prescriptions. Signed content is fixed; its hash and signature detect any change.
CREATE TABLE IF NOT EXISTS "prescriptions" (
  "prescription_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "prescriber_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "case_id" uuid REFERENCES "clinical_cases"("case_id"),
  "status" varchar(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'signed', 'cancelled')),
  "items" jsonb NOT NULL,
  "notes" varchar(1000),
  "catalog_version" varchar(50) NOT NULL,
  "signed_at" timestamptz,
  "valid_until" timestamptz,
  "content_hash" varchar(64),
  "signature" varchar(128),
  "verification_code" varchar(20) UNIQUE,
  "cancelled_at" timestamptz,
  "cancelled_by" uuid REFERENCES "users"("user_id"),
  "cancel_reason" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("status" = 'draft' OR "signed_at" IS NOT NULL OR "status" = 'cancelled')
);
CREATE INDEX IF NOT EXISTS "prescriptions_patient" ON "prescriptions" ("patient_user_id", "created_at");

-- CL14: referrals have an origin, a destination and a status.
CREATE TABLE IF NOT EXISTS "referrals" (
  "referral_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "from_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "from_facility_id" uuid REFERENCES "facilities"("facility_id"),
  "to_user_id" uuid REFERENCES "users"("user_id"),
  "to_facility_id" uuid REFERENCES "facilities"("facility_id"),
  "to_specialty" varchar(100),
  "case_id" uuid REFERENCES "clinical_cases"("case_id"),
  "reason" text NOT NULL,
  "urgency" varchar(20) NOT NULL DEFAULT 'routine' CHECK ("urgency" IN ('routine', 'soon', 'urgent')),
  "status" varchar(20) NOT NULL DEFAULT 'sent' CHECK ("status" IN ('sent', 'accepted', 'declined', 'completed', 'cancelled')),
  "response_note" varchar(1000),
  "responded_by" uuid REFERENCES "users"("user_id"),
  "responded_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("to_user_id" IS NOT NULL OR "to_facility_id" IS NOT NULL OR "to_specialty" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "referrals_patient" ON "referrals" ("patient_user_id");
CREATE INDEX IF NOT EXISTS "referrals_to_user" ON "referrals" ("to_user_id") WHERE "status" = 'sent';

-- CL15: follow-up tasks have an owner and a due date. request_info tasks ask the patient something.
CREATE TABLE IF NOT EXISTS "clinical_tasks" (
  "task_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid REFERENCES "users"("user_id") ON DELETE CASCADE,
  "case_id" uuid REFERENCES "clinical_cases"("case_id"),
  "kind" varchar(20) NOT NULL CHECK ("kind" IN ('review', 'call_patient', 'request_info', 'measurement', 'other')),
  "title" varchar(300) NOT NULL,
  "details" varchar(2000),
  "owner_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "due_at" timestamptz NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'open' CHECK ("status" IN ('open', 'done', 'cancelled')),
  "patient_question" varchar(1000),
  "patient_response" varchar(2000),
  "responded_at" timestamptz,
  "created_by" uuid NOT NULL REFERENCES "users"("user_id"),
  "completed_by" uuid REFERENCES "users"("user_id"),
  "completed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("kind" <> 'request_info' OR ("patient_user_id" IS NOT NULL AND "patient_question" IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS "clinical_tasks_owner" ON "clinical_tasks" ("owner_user_id", "due_at") WHERE "status" = 'open';
CREATE INDEX IF NOT EXISTS "clinical_tasks_patient" ON "clinical_tasks" ("patient_user_id");

-- CL16 / PC06: messages between a patient and a clinician on their care team.
CREATE TABLE IF NOT EXISTS "message_threads" (
  "thread_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "clinician_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "case_id" uuid REFERENCES "clinical_cases"("case_id"),
  "subject" varchar(200) NOT NULL,
  "closed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_message_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "message_threads_patient" ON "message_threads" ("patient_user_id", "last_message_at");
CREATE INDEX IF NOT EXISTS "message_threads_clinician" ON "message_threads" ("clinician_user_id", "last_message_at");

CREATE TABLE IF NOT EXISTS "messages" (
  "message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "thread_id" uuid NOT NULL REFERENCES "message_threads"("thread_id") ON DELETE CASCADE,
  "sender_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "body" varchar(4000) NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "read_at" timestamptz
);
CREATE INDEX IF NOT EXISTS "messages_thread" ON "messages" ("thread_id", "created_at");

-- CL20: reviews of safety events and clinical overrides.
CREATE TABLE IF NOT EXISTS "safety_reviews" (
  "review_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "event_type" varchar(40) NOT NULL,
  "event_ref" uuid NOT NULL,
  "reviewer_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "outcome" varchar(20) NOT NULL CHECK ("outcome" IN ('no_issue', 'action_needed', 'incident_raised')),
  "notes" varchar(2000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("event_type", "event_ref")
);
