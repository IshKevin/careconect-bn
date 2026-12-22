-- Section 12 (DP01, DP02, DP08): the only way data leaves for the data platform.
-- Database triggers write a minimized copy of each change to analytics_events. The data platform
-- reads it through GET /api/v1/analytics/events with its own token; it never connects to this
-- database. Payloads carry internal ids, statuses, codes and times only: no names, contact
-- details, addresses, free text, clinical notes, result values or locations.
CREATE TABLE IF NOT EXISTS "analytics_events" (
  "seq" bigserial PRIMARY KEY,
  "event_id" uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  "entity" varchar(40) NOT NULL,
  "entity_id" uuid NOT NULL,
  "op" varchar(10) NOT NULL CHECK ("op" IN ('insert', 'update', 'delete', 'snapshot')),
  "occurred_at" timestamptz NOT NULL DEFAULT now(),
  "payload" jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "analytics_events_occurred" ON "analytics_events" ("occurred_at");
--> statement-breakpoint

-- Age in five-year bands, so a birthday is never sent.
CREATE OR REPLACE FUNCTION analytics_age_band(dob date) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN dob IS NULL THEN NULL
    WHEN date_part('year', age(dob)) >= 80 THEN '80+'
    ELSE (floor(date_part('year', age(dob)) / 5) * 5)::int || '-' || (floor(date_part('year', age(dob)) / 5) * 5 + 4)::int
  END
$$;
--> statement-breakpoint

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
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION analytics_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  entity text := TG_ARGV[0];
  key_column text := TG_ARGV[1];
  row_json jsonb;
  payload jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    row_json := to_jsonb(OLD);
  ELSE
    row_json := to_jsonb(NEW);
  END IF;
  -- Patients: demographics come from the profile of a patient account only. A deleted account's
  -- users row may already be gone (cascade), so every profile delete is sent: it carries only the
  -- id, and the data platform erases everything it holds about that id (the event included).
  IF entity = 'patient' AND TG_OP <> 'DELETE'
     AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = (row_json->>'user_id')::uuid AND u.user_type = 'patient') THEN
    RETURN NULL;
  END IF;
  payload := analytics_payload(entity, row_json);
  -- An update that changes nothing the platform receives is not sent.
  IF TG_OP = 'UPDATE' AND payload = analytics_payload(entity, to_jsonb(OLD)) THEN
    RETURN NULL;
  END IF;
  INSERT INTO analytics_events (entity, entity_id, op, payload)
    VALUES (entity, (row_json->>key_column)::uuid, lower(TG_OP), CASE WHEN TG_OP = 'DELETE' THEN jsonb_build_object(key_column, row_json->key_column) ELSE payload END);
  RETURN NULL;
END
$$;
--> statement-breakpoint

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('appointments', 'appointment', 'appointment_id'),
    ('queue_entries', 'queue_entry', 'entry_id'),
    ('clinical_cases', 'clinical_case', 'case_id'),
    ('referrals', 'referral', 'referral_id'),
    ('emergency_cases', 'emergency_case', 'case_id'),
    ('pharmacy_orders', 'pharmacy_order', 'order_id'),
    ('lab_orders', 'lab_order', 'order_id'),
    ('lab_results', 'lab_result', 'result_id'),
    ('user_profiles', 'patient', 'user_id'),
    ('facilities', 'facility', 'facility_id')
  ) AS v(tbl, entity, key_column) LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS analytics_capture ON %I', t.tbl);
    EXECUTE format('CREATE TRIGGER analytics_capture AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION analytics_capture(%L, %L)', t.tbl, t.entity, t.key_column);
    -- What already exists is sent once as a snapshot.
    EXECUTE format(
      'INSERT INTO analytics_events (entity, entity_id, op, payload) SELECT %L, (to_jsonb(x)->>%L)::uuid, ''snapshot'', analytics_payload(%L, to_jsonb(x)) FROM %I x %s',
      t.entity, t.key_column, t.entity, t.tbl,
      CASE WHEN t.entity = 'patient' THEN 'WHERE EXISTS (SELECT 1 FROM users u WHERE u.user_id = x.user_id AND u.user_type = ''patient'')' ELSE '' END);
  END LOOP;
END
$$;
