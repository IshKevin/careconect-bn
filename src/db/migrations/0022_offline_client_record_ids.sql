-- IN17: offline synchronization. The patient app stores readings and symptom check-ins made without a
-- connection and sends them later, possibly more than once (the reply can be lost on a bad network).
-- Each one carries a client record ID made on the phone; a repeat with the same ID returns the row
-- already saved instead of adding a second one. NULLs never conflict, so records without an ID
-- (the web app, clinicians) are unaffected.
ALTER TABLE "patient_measurements" ADD COLUMN IF NOT EXISTS "client_record_id" uuid;
CREATE UNIQUE INDEX IF NOT EXISTS "patient_measurements_client_record_unique"
  ON "patient_measurements" ("patient_user_id", "client_record_id");

ALTER TABLE "patient_symptom_checkins" ADD COLUMN IF NOT EXISTS "client_record_id" uuid;
CREATE UNIQUE INDEX IF NOT EXISTS "patient_symptom_checkins_client_record_unique"
  ON "patient_symptom_checkins" ("patient_user_id", "client_record_id");
