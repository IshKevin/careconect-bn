-- 0030: Rwanda access features.
--   1. MTN MoMo and Airtel Money payments (payment_provider values, payer number, provider reference,
--      failure reason, and a record of every provider callback).
--   2. Mutuelle de Santé (CBHI): insurers get a scheme code and an optional DRAFT co-payment rule;
--      coverages get the household head and coverage year; invoices can be split between insurer
--      and patient.
--   3. Rwandan addresses: province/district/sector/cell/village on profiles and facilities, and
--      existing district values moved onto the official list of 30 districts. Values that do not
--      match are kept as they are and listed in location_reviews for an admin to fix.
-- The new payment_provider values are not used in this migration (they cannot be used in the same
-- transaction that adds them).

ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'mtn_momo';--> statement-breakpoint
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'airtel_money';--> statement-breakpoint

ALTER TABLE "payment_transactions"
  ADD COLUMN IF NOT EXISTS "payer_phone" varchar(20),
  ADD COLUMN IF NOT EXISTS "provider_reference" varchar(200),
  ADD COLUMN IF NOT EXISTS "failure_reason" varchar(40),
  ADD COLUMN IF NOT EXISTS "last_checked_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "status_checks" integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS "payment_transactions_pending_invoice_idx" ON "payment_transactions" ("invoice_id") WHERE "status" = 'pending';
--> statement-breakpoint

-- Every callback a provider sent, whether or not it changed anything. The body is kept because it
-- holds no card data (mobile money callbacks carry the reference, status and payer number).
CREATE TABLE IF NOT EXISTS "payment_callbacks" (
  "callback_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "provider" varchar(20) NOT NULL,
  "reference" varchar(200),
  "transaction_id" uuid REFERENCES "payment_transactions"("id") ON DELETE SET NULL,
  "outcome" varchar(20) NOT NULL CHECK ("outcome" IN ('applied', 'unchanged', 'unknown_reference', 'check_failed', 'invalid')),
  "verified_status" varchar(20),
  "body" jsonb,
  "ip_address" varchar(64),
  "received_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "payment_callbacks_reference" ON "payment_callbacks" ("reference", "received_at" DESC);
--> statement-breakpoint

-- Mutuelle de Santé is a scheme, not just a name: the code finds it by scheme = 'cbhi'.
ALTER TABLE "insurers"
  ADD COLUMN IF NOT EXISTS "scheme" varchar(12),
  ADD COLUMN IF NOT EXISTS "copay_rule" jsonb;
DO $$ BEGIN
  ALTER TABLE "insurers" ADD CONSTRAINT "insurers_scheme_known" CHECK ("scheme" IS NULL OR "scheme" IN ('cbhi'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- A co-payment rule is only ever a DRAFT until the owners confirm one; amounts are suggestions.
DO $$ BEGIN
  ALTER TABLE "insurers" ADD CONSTRAINT "insurers_copay_rule_draft" CHECK (
    "copay_rule" IS NULL OR (
      "copay_rule"->>'status' = 'draft'
      AND "copay_rule"->>'kind' IN ('patient_percent', 'patient_fixed')
      AND jsonb_typeof("copay_rule"->'value') = 'number'
    ));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "insurers_one_per_scheme" ON "insurers" ("scheme") WHERE "scheme" IS NOT NULL;
-- An insurer an admin already added for Mutuelle becomes the scheme; otherwise it is added.
UPDATE "insurers" SET "scheme" = 'cbhi', "kind" = 'community', "updated_at" = now()
WHERE "insurer_id" = (
    SELECT "insurer_id" FROM "insurers"
    WHERE "scheme" IS NULL AND ("name" ILIKE '%mutuelle%' OR "name" ILIKE '%cbhi%')
    ORDER BY "created_at" LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM "insurers" WHERE "scheme" = 'cbhi');
INSERT INTO "insurers" ("name", "kind", "scheme")
SELECT 'Mutuelle de Santé (CBHI)', 'community', 'cbhi'
WHERE NOT EXISTS (SELECT 1 FROM "insurers" WHERE "scheme" = 'cbhi')
ON CONFLICT ("name") DO NOTHING;
--> statement-breakpoint

ALTER TABLE "insurance_coverages"
  ADD COLUMN IF NOT EXISTS "household_head_name" varchar(200),
  ADD COLUMN IF NOT EXISTS "coverage_year" varchar(9);
DO $$ BEGIN
  ALTER TABLE "insurance_coverages" ADD CONSTRAINT "insurance_coverages_coverage_year" CHECK ("coverage_year" IS NULL OR "coverage_year" ~ '^[0-9]{4}(/[0-9]{4})?$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint

-- What the insurer pays and what the patient pays of a bill. Staff record it after the coverage is
-- confirmed; the patient then pays only their share through IsanoMed.
ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "insurer_share" numeric(10, 2),
  ADD COLUMN IF NOT EXISTS "patient_share" numeric(10, 2),
  ADD COLUMN IF NOT EXISTS "cost_split_coverage_id" uuid REFERENCES "insurance_coverages"("coverage_id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "cost_split_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "cost_split_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "cost_split_note" varchar(300);
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_cost_split_whole" CHECK (
    ("insurer_share" IS NULL AND "patient_share" IS NULL AND "cost_split_coverage_id" IS NULL)
    OR ("insurer_share" >= 0 AND "patient_share" >= 0 AND "cost_split_coverage_id" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint

-- Addresses: district from the list (province follows from it), sector, cell and village as text.
ALTER TABLE "user_profiles"
  ADD COLUMN IF NOT EXISTS "district" varchar(100),
  ADD COLUMN IF NOT EXISTS "sector" varchar(100),
  ADD COLUMN IF NOT EXISTS "cell" varchar(100),
  ADD COLUMN IF NOT EXISTS "village" varchar(100);
ALTER TABLE "facilities"
  ADD COLUMN IF NOT EXISTS "sector" varchar(100),
  ADD COLUMN IF NOT EXISTS "cell" varchar(100),
  ADD COLUMN IF NOT EXISTS "village" varchar(100);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "location_reviews" (
  "review_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "table_name" varchar(40) NOT NULL,
  "row_id" uuid NOT NULL,
  "column_name" varchar(40) NOT NULL,
  "old_value" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz,
  UNIQUE ("table_name", "row_id", "column_name", "old_value")
);
--> statement-breakpoint

-- The 30 districts (the same list as src/utils/rwanda-locations.ts). Used only by this migration.
CREATE OR REPLACE FUNCTION "pg_temp"."rw_district"(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT d FROM unnest(ARRAY[
    'Gasabo','Kicukiro','Nyarugenge',
    'Burera','Gakenke','Gicumbi','Musanze','Rulindo',
    'Gisagara','Huye','Kamonyi','Muhanga','Nyamagabe','Nyanza','Nyaruguru','Ruhango',
    'Bugesera','Gatsibo','Kayonza','Kirehe','Ngoma','Nyagatare','Rwamagana',
    'Karongi','Ngororero','Nyabihu','Nyamasheke','Rubavu','Rusizi','Rutsiro'
  ]) AS d
  WHERE lower(d) = trim(regexp_replace(regexp_replace(regexp_replace(lower(coalesce(v, '')), '\s+', ' ', 'g'), '^\s*(akarere ka|district of) ', ''), ' district\s*$', ''))
$$;
--> statement-breakpoint

INSERT INTO "location_reviews" ("table_name", "row_id", "column_name", "old_value")
SELECT 'facilities', "facility_id", 'district', "district" FROM "facilities"
WHERE nullif(trim("district"), '') IS NOT NULL AND pg_temp.rw_district("district") IS NULL
ON CONFLICT DO NOTHING;
UPDATE "facilities" SET "district" = pg_temp.rw_district("district")
WHERE pg_temp.rw_district("district") IS NOT NULL AND "district" IS DISTINCT FROM pg_temp.rw_district("district");

INSERT INTO "location_reviews" ("table_name", "row_id", "column_name", "old_value")
SELECT 'organizations', "organization_id", 'district', "district" FROM "organizations"
WHERE nullif(trim("district"), '') IS NOT NULL AND pg_temp.rw_district("district") IS NULL
ON CONFLICT DO NOTHING;
UPDATE "organizations" SET "district" = pg_temp.rw_district("district")
WHERE pg_temp.rw_district("district") IS NOT NULL AND "district" IS DISTINCT FROM pg_temp.rw_district("district");

-- Delivery areas: each name that matches becomes the official name; others stay and are listed.
INSERT INTO "location_reviews" ("table_name", "row_id", "column_name", "old_value")
SELECT 'facilities', f."facility_id", 'delivery_districts', e.value
FROM "facilities" f, jsonb_array_elements_text(f."delivery_districts") e
WHERE jsonb_typeof(f."delivery_districts") = 'array' AND pg_temp.rw_district(e.value) IS NULL
ON CONFLICT DO NOTHING;
UPDATE "facilities" f SET "delivery_districts" = (
  SELECT coalesce(jsonb_agg(DISTINCT coalesce(pg_temp.rw_district(e.value), e.value)), '[]'::jsonb)
  FROM jsonb_array_elements_text(f."delivery_districts") e)
WHERE jsonb_typeof(f."delivery_districts") = 'array';

-- Past pharmacy orders: only spelling is corrected; nothing is listed for review.
UPDATE "pharmacy_orders" SET "delivery_district" = pg_temp.rw_district("delivery_district")
WHERE pg_temp.rw_district("delivery_district") IS NOT NULL AND "delivery_district" IS DISTINCT FROM pg_temp.rw_district("delivery_district");
