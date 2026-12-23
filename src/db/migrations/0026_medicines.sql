-- Medicines in daily use (PD02-PD05) and medication safety checks (EM16).
-- Reminders themselves live on the patient's phone (offline); the server only keeps what was recorded.

-- PD03: doses the patient recorded. client_record_id is made on the phone; a repeat is not saved twice.
CREATE TABLE IF NOT EXISTS "medication_dose_logs" (
  "dose_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "client_record_id" uuid NOT NULL,
  "medicine_key" varchar(80) NOT NULL,
  "source" varchar(20) NOT NULL,
  "prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "item_index" smallint,
  "medication_id" uuid REFERENCES "patient_medications"("medication_id") ON DELETE SET NULL,
  "medicine_name" varchar(300) NOT NULL,
  "status" varchar(10) NOT NULL,
  "scheduled_for" timestamptz,
  "taken_at" timestamptz,
  "note" varchar(500),
  "recorded_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "medication_dose_logs_source_check" CHECK ("source" IN ('prescription', 'own')),
  CONSTRAINT "medication_dose_logs_status_check" CHECK ("status" IN ('taken', 'missed', 'delayed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "medication_dose_logs_client_record_unique" ON "medication_dose_logs" ("patient_user_id", "client_record_id");
CREATE INDEX IF NOT EXISTS "medication_dose_logs_patient_idx" ON "medication_dose_logs" ("patient_user_id", "recorded_at" DESC);

-- PD04: suspected side effects. Each one becomes a review task for a clinician.
CREATE TABLE IF NOT EXISTS "side_effect_reports" (
  "report_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "client_record_id" uuid,
  "medicine_key" varchar(80) NOT NULL,
  "medicine_name" varchar(300) NOT NULL,
  "prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "medication_id" uuid REFERENCES "patient_medications"("medication_id") ON DELETE SET NULL,
  "description" varchar(2000) NOT NULL,
  "severity" varchar(10) NOT NULL,
  "started_on" date NOT NULL,
  "still_happening" boolean NOT NULL DEFAULT true,
  "stopped_taking" boolean NOT NULL DEFAULT false,
  "warning_signs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "urgent" boolean NOT NULL DEFAULT false,
  "checkin_id" uuid REFERENCES "patient_symptom_checkins"("checkin_id") ON DELETE SET NULL,
  "status" varchar(10) NOT NULL DEFAULT 'open',
  "assigned_to" uuid REFERENCES "users"("user_id"),
  "task_id" uuid REFERENCES "clinical_tasks"("task_id"),
  "outcome" varchar(30),
  "outcome_note" varchar(2000),
  "patient_message" varchar(1000),
  "reviewed_by" uuid REFERENCES "users"("user_id"),
  "reviewed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "side_effect_reports_severity_check" CHECK ("severity" IN ('mild', 'moderate', 'severe')),
  CONSTRAINT "side_effect_reports_status_check" CHECK ("status" IN ('open', 'reviewed')),
  CONSTRAINT "side_effect_reports_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('no_change', 'advice_given', 'medicine_changed', 'medicine_stopped', 'appointment_needed', 'referred')),
  CONSTRAINT "side_effect_reports_reviewed_check" CHECK ("status" = 'open' OR ("outcome" IS NOT NULL AND "reviewed_by" IS NOT NULL AND "reviewed_at" IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "side_effect_reports_client_record_unique" ON "side_effect_reports" ("patient_user_id", "client_record_id");
CREATE INDEX IF NOT EXISTS "side_effect_reports_patient_idx" ON "side_effect_reports" ("patient_user_id", "created_at" DESC);

-- PD05: refill requests. Approval is a newly signed prescription; nothing renews on its own.
CREATE TABLE IF NOT EXISTS "refill_requests" (
  "refill_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "prescription_id" uuid NOT NULL REFERENCES "prescriptions"("prescription_id"),
  "assigned_to" uuid NOT NULL REFERENCES "users"("user_id"),
  "note" varchar(1000),
  "status" varchar(12) NOT NULL DEFAULT 'requested',
  "task_id" uuid REFERENCES "clinical_tasks"("task_id"),
  "draft_prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "new_prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "decision_reason" varchar(1000),
  "decided_by" uuid REFERENCES "users"("user_id"),
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "refill_requests_status_check" CHECK ("status" IN ('requested', 'in_review', 'approved', 'declined', 'withdrawn')),
  -- Approved only with a new prescription; declined only with a reason.
  CONSTRAINT "refill_requests_approved_check" CHECK ("status" <> 'approved' OR "new_prescription_id" IS NOT NULL),
  CONSTRAINT "refill_requests_declined_check" CHECK ("status" <> 'declined' OR "decision_reason" IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS "refill_requests_one_open" ON "refill_requests" ("prescription_id") WHERE "status" IN ('requested', 'in_review');
CREATE UNIQUE INDEX IF NOT EXISTS "refill_requests_draft_unique" ON "refill_requests" ("draft_prescription_id") WHERE "draft_prescription_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "refill_requests_patient_idx" ON "refill_requests" ("patient_user_id", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "refill_requests_assigned_idx" ON "refill_requests" ("assigned_to", "status");

-- EM16: the medication safety checks run when a prescription is signed or dispensed, with any override.
CREATE TABLE IF NOT EXISTS "medication_safety_checks" (
  "check_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "context" varchar(10) NOT NULL,
  "prescription_id" uuid REFERENCES "prescriptions"("prescription_id"),
  "order_id" uuid,
  "actor_user_id" uuid NOT NULL REFERENCES "users"("user_id"),
  "rule_set" varchar(120),
  "status" varchar(12) NOT NULL,
  "findings" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "highest_severity" varchar(10),
  "override_reason" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "medication_safety_checks_context_check" CHECK ("context" IN ('prescribe', 'dispense')),
  CONSTRAINT "medication_safety_checks_status_check" CHECK ("status" IN ('checked', 'unavailable')),
  CONSTRAINT "medication_safety_checks_override_check" CHECK ("highest_severity" IS DISTINCT FROM 'serious' OR "override_reason" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "medication_safety_checks_prescription_idx" ON "medication_safety_checks" ("prescription_id");
