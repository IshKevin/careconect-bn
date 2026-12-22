-- Section 10: pharmacy and laboratory workflows.

-- PH04/LAB06: dispensing and releasing results need a verified pharmacy or laboratory licence,
-- reviewed like clinical licences (CL02).
ALTER TABLE "professional_credentials" DROP CONSTRAINT IF EXISTS "professional_credentials_kind_check";
ALTER TABLE "professional_credentials" ADD CONSTRAINT "professional_credentials_kind_check"
  CHECK ("kind" IN ('medical_licence', 'nursing_licence', 'pharmacy_licence', 'laboratory_licence', 'qualification', 'identity'));
--> statement-breakpoint

-- PH01/LAB01: a pharmacy or laboratory needs an operating licence; an expired one stops live orders.
-- PH02: how a pharmacy hands over medicines. The licence document itself is kept as a reference
-- until file storage (PF18) exists.
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "licence_number" varchar(100);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "licence_issuer" varchar(200);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "licence_expires_on" date;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "licence_document_ref" varchar(300);
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "offers_collection" boolean NOT NULL DEFAULT true;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "offers_delivery" boolean NOT NULL DEFAULT false;
ALTER TABLE "facilities" ADD COLUMN IF NOT EXISTS "delivery_districts" jsonb;
--> statement-breakpoint

-- PH05: a pharmacy's own products, each one a medicine from the approved medicines list.
CREATE TABLE IF NOT EXISTS "pharmacy_products" (
  "product_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "medicine_code" varchar(50) NOT NULL,
  "brand_name" varchar(150) NOT NULL,
  "pack_size" varchar(50),
  "unit_price" numeric(10, 2) NOT NULL DEFAULT 0 CHECK ("unit_price" >= 0),
  "status" varchar(20) NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'inactive')),
  "created_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "updated_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_products_unique" ON "pharmacy_products" ("facility_id", "medicine_code", lower("brand_name"));
--> statement-breakpoint

-- PH08/PH10: an order is a signed prescription sent by the patient to one pharmacy.
CREATE TABLE IF NOT EXISTS "pharmacy_orders" (
  "order_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "prescription_id" uuid NOT NULL REFERENCES "prescriptions"("prescription_id") ON DELETE RESTRICT,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "status" varchar(20) NOT NULL DEFAULT 'sent' CHECK ("status" IN (
    'sent', 'accepted', 'dispensed', 'out_for_delivery', 'delivery_failed',
    'collected', 'delivered', 'returned', 'rejected', 'cancelled')),
  "fulfilment" varchar(20) NOT NULL CHECK ("fulfilment" IN ('collection', 'delivery')),
  "delivery_address" varchar(500),
  "delivery_district" varchar(100),
  "verification" jsonb,
  "verified_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "verified_at" timestamptz,
  "availability" jsonb,
  "availability_checked_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "availability_checked_at" timestamptz,
  "decision_reason" varchar(500),
  "collection_code" varchar(10),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("fulfilment" = 'collection' OR "delivery_address" IS NOT NULL)
);
-- A prescription is with at most one pharmacy at a time.
CREATE UNIQUE INDEX IF NOT EXISTS "pharmacy_orders_one_open" ON "pharmacy_orders" ("prescription_id")
  WHERE "status" IN ('sent', 'accepted', 'dispensed', 'out_for_delivery', 'delivery_failed');
CREATE INDEX IF NOT EXISTS "pharmacy_orders_inbox" ON "pharmacy_orders" ("facility_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "pharmacy_orders_patient" ON "pharmacy_orders" ("patient_user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "pharmacy_order_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" uuid NOT NULL REFERENCES "pharmacy_orders"("order_id") ON DELETE CASCADE,
  "kind" varchar(40) NOT NULL,
  "from_status" varchar(20),
  "to_status" varchar(20),
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "note" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "pharmacy_order_events_order" ON "pharmacy_order_events" ("order_id", "created_at");
--> statement-breakpoint

-- PH09: a prescription can be dispensed once. Set in the same transaction as the dispensing.
ALTER TABLE "prescriptions" ADD COLUMN IF NOT EXISTS "dispensed_order_id" uuid REFERENCES "pharmacy_orders"("order_id") ON DELETE RESTRICT;
ALTER TABLE "prescriptions" ADD COLUMN IF NOT EXISTS "dispensed_at" timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS "prescriptions_dispensed_once" ON "prescriptions" ("dispensed_order_id") WHERE "dispensed_order_id" IS NOT NULL;
--> statement-breakpoint

-- PH11: a different medicine than prescribed needs the prescriber's approval.
CREATE TABLE IF NOT EXISTS "substitution_requests" (
  "request_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" uuid NOT NULL REFERENCES "pharmacy_orders"("order_id") ON DELETE CASCADE,
  "item_index" integer NOT NULL CHECK ("item_index" >= 0),
  "original_code" varchar(50) NOT NULL,
  "proposed_code" varchar(50) NOT NULL,
  "reason" varchar(500) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'approved', 'declined', 'withdrawn')),
  "requested_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "decided_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "decided_at" timestamptz,
  "decision_note" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("proposed_code" <> "original_code")
);
CREATE UNIQUE INDEX IF NOT EXISTS "substitution_requests_one_pending" ON "substitution_requests" ("order_id", "item_index") WHERE "status" = 'pending';
--> statement-breakpoint

-- PH09: what was handed over, per prescription item.
CREATE TABLE IF NOT EXISTS "dispense_lines" (
  "line_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" uuid NOT NULL REFERENCES "pharmacy_orders"("order_id") ON DELETE RESTRICT,
  "item_index" integer NOT NULL CHECK ("item_index" >= 0),
  "prescribed_code" varchar(50) NOT NULL,
  "product_id" uuid NOT NULL REFERENCES "pharmacy_products"("product_id") ON DELETE RESTRICT,
  "dispensed_code" varchar(50) NOT NULL,
  "quantity" integer NOT NULL CHECK ("quantity" > 0),
  "batch_number" varchar(50),
  "substitution_id" uuid REFERENCES "substitution_requests"("request_id") ON DELETE RESTRICT,
  "dispensed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CHECK ("dispensed_code" = "prescribed_code" OR "substitution_id" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "dispense_lines_order" ON "dispense_lines" ("order_id");
--> statement-breakpoint

-- PH06: stock is the sum of its movements; nothing else changes it.
CREATE TABLE IF NOT EXISTS "stock_movements" (
  "movement_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "product_id" uuid NOT NULL REFERENCES "pharmacy_products"("product_id") ON DELETE RESTRICT,
  "kind" varchar(20) NOT NULL CHECK ("kind" IN ('receive', 'dispense', 'return', 'adjust', 'expire')),
  "quantity" integer NOT NULL CHECK ("quantity" <> 0),
  "batch_number" varchar(50),
  "expiry_date" date,
  "reason" varchar(500),
  "order_id" uuid REFERENCES "pharmacy_orders"("order_id") ON DELETE RESTRICT,
  "dispense_line_id" uuid UNIQUE REFERENCES "dispense_lines"("line_id") ON DELETE RESTRICT,
  "created_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CHECK (
    ("kind" IN ('receive', 'return') AND "quantity" > 0) OR
    ("kind" IN ('dispense', 'expire') AND "quantity" < 0) OR
    ("kind" = 'adjust')
  ),
  CHECK ("kind" <> 'dispense' OR "dispense_line_id" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "stock_movements_product" ON "stock_movements" ("product_id", "created_at");
CREATE INDEX IF NOT EXISTS "stock_movements_facility" ON "stock_movements" ("facility_id", "created_at");
--> statement-breakpoint

-- LAB02: tests a laboratory offers. Only approved tests of a verified laboratory can be ordered.
CREATE TABLE IF NOT EXISTS "lab_tests" (
  "test_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "code" varchar(30) NOT NULL,
  "name" varchar(150) NOT NULL,
  "specimen_type" varchar(50) NOT NULL,
  "unit" varchar(30),
  "reference_range" varchar(200),
  "turnaround_hours" integer CHECK ("turnaround_hours" > 0),
  "price" numeric(10, 2) NOT NULL DEFAULT 0 CHECK ("price" >= 0),
  "status" varchar(20) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'pending_approval', 'approved', 'rejected', 'retired')),
  "review_note" varchar(1000),
  "submitted_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "reviewed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "lab_tests_code_unique" ON "lab_tests" ("facility_id", lower("code")) WHERE "status" <> 'retired';
--> statement-breakpoint

-- LAB03: a test order from a clinician, for one patient, to one laboratory.
CREATE TABLE IF NOT EXISTS "lab_orders" (
  "order_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "facility_id" uuid NOT NULL REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "ordered_by" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "case_id" uuid REFERENCES "clinical_cases"("case_id") ON DELETE SET NULL,
  "priority" varchar(10) NOT NULL DEFAULT 'routine' CHECK ("priority" IN ('routine', 'urgent')),
  "clinical_note" varchar(1000),
  "status" varchar(20) NOT NULL DEFAULT 'sent' CHECK ("status" IN ('sent', 'accepted', 'in_progress', 'completed', 'rejected', 'cancelled')),
  "decision_reason" varchar(500),
  "decided_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "lab_orders_inbox" ON "lab_orders" ("facility_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "lab_orders_patient" ON "lab_orders" ("patient_user_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "lab_order_items" (
  "item_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" uuid NOT NULL REFERENCES "lab_orders"("order_id") ON DELETE CASCADE,
  "test_id" uuid NOT NULL REFERENCES "lab_tests"("test_id") ON DELETE RESTRICT,
  "test_code" varchar(30) NOT NULL,
  "test_name" varchar(150) NOT NULL,
  "specimen_type" varchar(50) NOT NULL,
  UNIQUE ("order_id", "test_id")
);
--> statement-breakpoint

-- LAB04: each sample has a code and a traceable status.
CREATE TABLE IF NOT EXISTS "lab_samples" (
  "sample_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "order_id" uuid NOT NULL REFERENCES "lab_orders"("order_id") ON DELETE RESTRICT,
  "sample_code" varchar(20) NOT NULL UNIQUE,
  "specimen_type" varchar(50) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'collected' CHECK ("status" IN ('collected', 'received', 'processing', 'done', 'rejected')),
  "rejected_reason" varchar(500),
  "collected_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "collected_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "lab_sample_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "sample_id" uuid NOT NULL REFERENCES "lab_samples"("sample_id") ON DELETE CASCADE,
  "from_status" varchar(20),
  "to_status" varchar(20) NOT NULL,
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "note" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- LAB05/LAB06: results are versions that are never edited. Only a released version reaches the
-- patient and clinicians; a correction is a new version that must be released again.
CREATE TABLE IF NOT EXISTS "lab_results" (
  "result_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "item_id" uuid NOT NULL REFERENCES "lab_order_items"("item_id") ON DELETE RESTRICT,
  "version" integer NOT NULL CHECK ("version" > 0),
  "value" varchar(200) NOT NULL,
  "unit" varchar(30),
  "reference_range" varchar(200),
  "flag" varchar(10) CHECK ("flag" IN ('normal', 'low', 'high', 'abnormal', 'critical')),
  "method" varchar(150) NOT NULL,
  "comment" varchar(1000),
  "correction_reason" varchar(500),
  "status" varchar(20) NOT NULL DEFAULT 'preliminary' CHECK ("status" IN ('preliminary', 'released', 'superseded', 'discarded')),
  "entered_by" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "entered_at" timestamptz NOT NULL DEFAULT now(),
  "released_by" uuid REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "released_at" timestamptz,
  UNIQUE ("item_id", "version"),
  CHECK ("status" <> 'released' OR ("released_by" IS NOT NULL AND "released_by" <> "entered_by"))
);
-- At most one released and one preliminary version per test at a time.
CREATE UNIQUE INDEX IF NOT EXISTS "lab_results_one_released" ON "lab_results" ("item_id") WHERE "status" = 'released';
CREATE UNIQUE INDEX IF NOT EXISTS "lab_results_one_preliminary" ON "lab_results" ("item_id") WHERE "status" = 'preliminary';
