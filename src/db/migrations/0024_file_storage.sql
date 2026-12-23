-- PF18 file storage, PA08 patient documents, and file attachments for licences and lab results.
-- File contents live encrypted in S3-compatible object storage (SeaweedFS); this table holds what
-- is needed to find, check and authorize them. A file is downloadable only after its malware scan
-- (scan_status 'clean', or 'not_scanned' where scanning is switched off outside production).
CREATE TABLE IF NOT EXISTS "stored_files" (
  "file_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "purpose" varchar(40) NOT NULL,
  "owner_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "subject_user_id" uuid REFERENCES "users"("user_id") ON DELETE CASCADE,
  "object_key" varchar(300) NOT NULL UNIQUE,
  "original_name" varchar(255) NOT NULL,
  "content_type" varchar(100) NOT NULL,
  "size_bytes" integer NOT NULL,
  "sha256" char(64) NOT NULL,
  "encryption" varchar(20) NOT NULL DEFAULT 'aes-256-gcm:v1',
  "scan_status" varchar(20) NOT NULL DEFAULT 'pending',
  "scan_detail" varchar(300),
  "scanned_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "deleted_at" timestamptz,
  "deleted_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  CONSTRAINT "stored_files_purpose_check" CHECK ("purpose" IN ('patient_document', 'credential_document', 'facility_licence', 'lab_result_attachment')),
  CONSTRAINT "stored_files_scan_check" CHECK ("scan_status" IN ('pending', 'clean', 'infected', 'error', 'not_scanned')),
  CONSTRAINT "stored_files_size_check" CHECK ("size_bytes" > 0)
);
CREATE INDEX IF NOT EXISTS "stored_files_subject_idx" ON "stored_files" ("subject_user_id") WHERE "deleted_at" IS NULL;
CREATE INDEX IF NOT EXISTS "stored_files_scan_idx" ON "stored_files" ("scan_status") WHERE "scan_status" IN ('pending', 'error');

-- PA08: documents a patient keeps in their record (reports, scans, referral letters ...).
CREATE TABLE IF NOT EXISTS "patient_documents" (
  "document_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "file_id" uuid NOT NULL UNIQUE REFERENCES "stored_files"("file_id"),
  "title" varchar(200) NOT NULL,
  "category" varchar(30) NOT NULL,
  "document_date" date,
  "notes" varchar(1000),
  -- The patient chooses whether clinicians who care for them can see it. Off by default.
  "shared_with_care_team" boolean NOT NULL DEFAULT false,
  "uploaded_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "deleted_at" timestamptz,
  CONSTRAINT "patient_documents_category_check" CHECK ("category" IN ('lab_report', 'imaging', 'prescription', 'referral', 'discharge_summary', 'vaccination', 'insurance', 'other'))
);
CREATE INDEX IF NOT EXISTS "patient_documents_patient_idx" ON "patient_documents" ("patient_user_id", "created_at" DESC) WHERE "deleted_at" IS NULL;

-- A licence document for a professional credential (reviewed by admins), and one for a facility.
ALTER TABLE "professional_credentials" ADD COLUMN IF NOT EXISTS "document_file_id" uuid REFERENCES "stored_files"("file_id");
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "licence_file_id" uuid REFERENCES "stored_files"("file_id");
-- A laboratory's report file attached to one result version (released with it, never edited after).
ALTER TABLE "lab_results" ADD COLUMN IF NOT EXISTS "attachment_file_id" uuid REFERENCES "stored_files"("file_id");
