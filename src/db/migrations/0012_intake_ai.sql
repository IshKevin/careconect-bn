-- Section 6 (AI services) and the intake workflow from section 6.2.
-- Intake: a patient describes a concern, answers questions from an approved question graph,
-- and submits. AI is optional: every step works without it (AI12).

CREATE TABLE IF NOT EXISTS "intake_sessions" (
  "intake_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "status" varchar(20) NOT NULL DEFAULT 'in_progress'
    CHECK ("status" IN ('in_progress', 'emergency', 'submitted', 'cancelled')),
  "stage" varchar(20) NOT NULL DEFAULT 'warning'
    CHECK ("stage" IN ('warning', 'required', 'optional', 'review', 'done')),
  "mode" varchar(20) NOT NULL CHECK ("mode" IN ('ai', 'fixed_form')),
  "fallback_reason" varchar(50),
  "language" varchar(5) NOT NULL DEFAULT 'en',
  "graph_id" varchar(100) NOT NULL,
  "graph_version" varchar(20) NOT NULL,
  "graph_status" varchar(20) NOT NULL,
  "profile" jsonb NOT NULL,
  "concern" text NOT NULL,
  "pending_question_ids" text[] NOT NULL DEFAULT '{}',
  "pending_note" varchar(300),
  "skipped_question_ids" text[] NOT NULL DEFAULT '{}',
  "warning_rechecked" boolean NOT NULL DEFAULT false,
  "interview_rounds" smallint NOT NULL DEFAULT 0,
  "emergency_options" text[],
  "appointment_id" uuid REFERENCES "appointments"("appointment_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "submitted_at" timestamptz,
  "closed_at" timestamptz
);
CREATE INDEX IF NOT EXISTS "intake_sessions_patient_idx" ON "intake_sessions" ("patient_user_id", "created_at" DESC);

-- The patient's own answers, exactly as given. Editable until submission, then fixed.
CREATE TABLE IF NOT EXISTS "intake_answers" (
  "answer_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intake_id" uuid NOT NULL REFERENCES "intake_sessions"("intake_id") ON DELETE CASCADE,
  "question_id" varchar(64) NOT NULL,
  "question_text" varchar(300) NOT NULL,
  "answer" jsonb NOT NULL,
  "answer_text" varchar(1000) NOT NULL,
  "answered_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "intake_answers_unique" UNIQUE ("intake_id", "question_id")
);

-- AI13: every AI call, successful or not, with the configuration that produced it.
-- The output is what the backend accepted after its own validation.
CREATE TABLE IF NOT EXISTS "ai_runs" (
  "run_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "intake_id" uuid REFERENCES "intake_sessions"("intake_id") ON DELETE CASCADE,
  "patient_user_id" uuid REFERENCES "users"("user_id") ON DELETE CASCADE,
  "capability" varchar(20) NOT NULL CHECK ("capability" IN ('extract', 'interview', 'summary')),
  "status" varchar(20) NOT NULL CHECK ("status" IN ('succeeded', 'failed')),
  "error_code" varchar(40),
  "request_id" varchar(64) NOT NULL,
  "model" varchar(100),
  "prompt_version" varchar(100),
  "schema_version" varchar(50),
  "config_version" varchar(50),
  "content_version" varchar(100),
  "latency_ms" integer,
  "rejected_items" integer NOT NULL DEFAULT 0,
  "output" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ai_runs_intake_idx" ON "ai_runs" ("intake_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "ai_runs_created_idx" ON "ai_runs" ("created_at" DESC);

-- AI14: clinician review of an AI result. Feedback is a quality record only:
-- it gives no permission to train models on patient data.
CREATE TABLE IF NOT EXISTS "ai_feedback" (
  "feedback_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "run_id" uuid NOT NULL REFERENCES "ai_runs"("run_id") ON DELETE CASCADE,
  "clinician_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "action" varchar(20) NOT NULL CHECK ("action" IN ('approved', 'edited', 'rejected')),
  "edited_output" jsonb,
  "comment" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ai_feedback_run_idx" ON "ai_feedback" ("run_id", "created_at");
