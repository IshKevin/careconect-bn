-- Physician demo changes (28 December 2026), part "billing" (BOOK-1..5, PAY-1..21, owner decision 4).
--  1. Booking (BOOK-1..5): the payer type chosen at booking (private, insured, mutuelle), the insurer and
--     member number, and for mutuelle a transfer with a status (not requested, requested, received), an
--     optional uploaded note and reminders until it is received.
--  2. Booking service fee (PAY-11, 14, 16-21): issued to IsanoMed when the doctor confirms, with a payment
--     deadline (12 hours or the visit, whichever is sooner), one reminder, release of the slot when it is
--     not paid, credits and refunds when a visit is cancelled, one free change of date.
--  3. Clinic invoices (PAY-1..10, 12, 15): the doctor records who pays, their telephone and the payment
--     way during the visit; that creates the clinic's consultation invoice and messages it at once.
--     Correcting it cancels the unpaid invoice and issues a new one. Each invoice has its own public pay
--     link (stored as a hash). Never any card number, expiry, security code, PIN or bank login.
--  4. Clinics: merchant account (Pesapal) and bank account for transfers, and whether the clinic has an
--     RSSB agreement (mutuelle patients are warned when it does not).
--  5. Feature catalogue (owner decision 4): every patient-facing feature with on/off, availability dates,
--     and prices in RWF that take effect on a date (free or paid, first use free, exemption per insurer).
--     Prices start as DRAFT until the owner approves them. Every change is a numbered, audited version.
--  6. Messages sent about bookings and invoices (PAY-3), and payments that need an admin (paid twice).
-- Every statement is safe to run twice.

ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'bank_transfer';--> statement-breakpoint
ALTER TYPE "public"."payment_provider" ADD VALUE IF NOT EXISTS 'credit';--> statement-breakpoint

-- 1, 2. Appointments.
ALTER TABLE "appointments"
  ADD COLUMN IF NOT EXISTS "payer_type" varchar(10),
  ADD COLUMN IF NOT EXISTS "insurer_id" uuid REFERENCES "insurers"("insurer_id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "member_number" varchar(60),
  ADD COLUMN IF NOT EXISTS "booked_by" varchar(10) NOT NULL DEFAULT 'patient',
  ADD COLUMN IF NOT EXISTS "booking_feature_key" varchar(60),
  ADD COLUMN IF NOT EXISTS "booking_fee_status" varchar(20) NOT NULL DEFAULT 'not_required',
  ADD COLUMN IF NOT EXISTS "booking_fee_invoice_id" uuid REFERENCES "invoices"("invoice_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "confirmed_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "payment_deadline_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "fee_reminder_sent_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "released_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "date_changes" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "transfer_reminder_sent_at" timestamptz;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "appointments" ADD CONSTRAINT "appointments_payer_type_check"
    CHECK ("payer_type" IS NULL OR "payer_type" IN ('private', 'insured', 'mutuelle'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "appointments" ADD CONSTRAINT "appointments_insured_has_insurer"
    CHECK ("payer_type" IS DISTINCT FROM 'insured' OR ("insurer_id" IS NOT NULL AND "member_number" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "appointments" ADD CONSTRAINT "appointments_booked_by_check" CHECK ("booked_by" IN ('patient', 'doctor'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
-- not_required: booked before the fee existed, booked by the doctor, or the fee is off/free for this patient.
-- awaiting_payment -> paid (final) | released (not paid in time) | cancelled (visit cancelled before payment).
-- paid -> refund_or_new_date (the doctor cancelled; the patient chooses) -> refund_requested | credited;
-- paid -> credited (the patient cancelled at least 24 hours before) | kept (cancelled later, or missed).
-- waived: the patient's first booking was free, an insurer exemption applied, or a credit covered it.
DO $$ BEGIN
  ALTER TABLE "appointments" ADD CONSTRAINT "appointments_booking_fee_status_check" CHECK ("booking_fee_status" IN
    ('not_required', 'awaiting_payment', 'paid', 'waived', 'released', 'cancelled', 'refund_or_new_date', 'refund_requested', 'credited', 'kept'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "appointments_fee_due_idx" ON "appointments" ("payment_deadline_at") WHERE "booking_fee_status" = 'awaiting_payment';
--> statement-breakpoint

-- BOOK-5: the mutuelle transfer note. A missing transfer never blocks the booking (BOOK-3).
CREATE TABLE IF NOT EXISTS "appointment_transfers" (
  "transfer_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "appointment_id" uuid NOT NULL UNIQUE REFERENCES "appointments"("appointment_id") ON DELETE CASCADE,
  "status" varchar(15) NOT NULL DEFAULT 'not_requested',
  "issuing_facility" varchar(200),
  "file_id" uuid REFERENCES "stored_files"("file_id") ON DELETE SET NULL,
  "received_on" date,
  "reminders_sent" integer NOT NULL DEFAULT 0,
  "last_reminder_at" timestamptz,
  "updated_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "appointment_transfers_status_check" CHECK ("status" IN ('not_requested', 'requested', 'received'))
);
--> statement-breakpoint

-- 3. Invoices. A booking fee or feature invoice is paid to IsanoMed; a consultation invoice to the clinic.
-- Feature invoices have no doctor, so doctor_id may be empty.
ALTER TABLE "invoices" ALTER COLUMN "doctor_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "invoices"
  ADD COLUMN IF NOT EXISTS "invoice_type" varchar(15) NOT NULL DEFAULT 'consultation',
  ADD COLUMN IF NOT EXISTS "payee" varchar(10) NOT NULL DEFAULT 'clinic',
  ADD COLUMN IF NOT EXISTS "appointment_id" uuid REFERENCES "appointments"("appointment_id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "facility_id" uuid REFERENCES "facilities"("facility_id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "feature_key" varchar(60),
  ADD COLUMN IF NOT EXISTS "payer_kind" varchar(10),
  ADD COLUMN IF NOT EXISTS "payer_name" varchar(200),
  ADD COLUMN IF NOT EXISTS "payer_phone" varchar(20),
  ADD COLUMN IF NOT EXISTS "payer_agreed_by_patient" boolean,
  ADD COLUMN IF NOT EXISTS "payment_way" varchar(15),
  ADD COLUMN IF NOT EXISTS "recorded_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "issued_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "due_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "replaces_invoice_id" uuid REFERENCES "invoices"("invoice_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "cancelled_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "cancel_reason" varchar(300),
  ADD COLUMN IF NOT EXISTS "credit_applied" numeric(10, 2),
  ADD COLUMN IF NOT EXISTS "pay_token_hash" varchar(64),
  ADD COLUMN IF NOT EXISTS "marked_paid_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "bank_reference" varchar(100);
--> statement-breakpoint
-- Invoices issued before this change were the clinic's consultation invoices.
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_type_check" CHECK ("invoice_type" IN ('consultation', 'booking_fee', 'feature'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payee_check" CHECK ("payee" IN ('clinic', 'isanomed')
    AND ("invoice_type" = 'consultation') = ("payee" = 'clinic'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_doctor_unless_feature" CHECK ("invoice_type" = 'feature' OR "doctor_id" IS NOT NULL);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payer_kind_check" CHECK ("payer_kind" IS NULL OR "payer_kind" IN ('patient', 'other'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
-- PAY-5: a payer other than the patient is named only with the patient's agreement.
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_other_payer_agreed" CHECK ("payer_kind" IS DISTINCT FROM 'other' OR ("payer_agreed_by_patient" IS TRUE AND "payer_name" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "invoices" ADD CONSTRAINT "invoices_payment_way_check" CHECK ("payment_way" IS NULL OR "payment_way" IN ('mtn_momo', 'airtel_money', 'card', 'bank_transfer'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
-- One open booking fee and one open clinic invoice per appointment (PAY-4, PAY-9). A paid clinic invoice
-- cannot be replaced (checked under a row lock); a second change of date asks for a new booking fee.
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_one_open_per_appointment"
  ON "invoices" ("appointment_id", "invoice_type") WHERE "appointment_id" IS NOT NULL AND "invoice_status" = 'pending';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invoices_pay_token_hash_uniq" ON "invoices" ("pay_token_hash") WHERE "pay_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_facility_idx" ON "invoices" ("facility_id", "invoice_status") WHERE "facility_id" IS NOT NULL;
--> statement-breakpoint

-- PAY-12: which account a payment was made to (IsanoMed's merchant account or the clinic's).
ALTER TABLE "payment_transactions" ADD COLUMN IF NOT EXISTS "payee_account" varchar(160);
--> statement-breakpoint

-- 4. Clinic payment accounts. Bank details are the clinic's own account shown to payers (PAY-8); a
-- payer's bank login is never asked for.
ALTER TABLE "facilities"
  ADD COLUMN IF NOT EXISTS "merchant_provider" varchar(20),
  ADD COLUMN IF NOT EXISTS "merchant_account_ref" varchar(120),
  ADD COLUMN IF NOT EXISTS "merchant_status" varchar(12) NOT NULL DEFAULT 'not_set',
  ADD COLUMN IF NOT EXISTS "merchant_verified_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "merchant_verified_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "bank_name" varchar(120),
  ADD COLUMN IF NOT EXISTS "bank_account_name" varchar(200),
  ADD COLUMN IF NOT EXISTS "bank_account_number" varchar(40),
  ADD COLUMN IF NOT EXISTS "bank_branch" varchar(120),
  ADD COLUMN IF NOT EXISTS "rssb_agreement" boolean,
  ADD COLUMN IF NOT EXISTS "payment_accounts_updated_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "payment_accounts_updated_at" timestamptz;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "facilities" ADD CONSTRAINT "facilities_merchant_status_check" CHECK ("merchant_status" IN ('not_set', 'pending', 'verified', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "facilities" ADD CONSTRAINT "facilities_merchant_provider_check" CHECK ("merchant_provider" IS NULL OR "merchant_provider" IN ('pesapal'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "facilities" ADD CONSTRAINT "facilities_bank_account_number_check" CHECK ("bank_account_number" IS NULL OR "bank_account_number" ~ '^[0-9A-Za-z -]{5,40}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint

-- PAY-18: a booking fee kept as credit (the patient cancelled at least 24 hours before, or chose a new
-- date after the doctor cancelled). Used on the next booking fee.
CREATE TABLE IF NOT EXISTS "booking_credits" (
  "credit_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "amount" numeric(10, 2) NOT NULL CHECK ("amount" > 0),
  "reason" varchar(30) NOT NULL CHECK ("reason" IN ('patient_cancelled', 'doctor_cancelled_new_date')),
  "original_invoice_id" uuid NOT NULL REFERENCES "invoices"("invoice_id") ON DELETE RESTRICT,
  "used_invoice_id" uuid REFERENCES "invoices"("invoice_id") ON DELETE SET NULL,
  "used_on" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("original_invoice_id")
);
CREATE INDEX IF NOT EXISTS "booking_credits_open_idx" ON "booking_credits" ("patient_id") WHERE "used_on" IS NULL;
--> statement-breakpoint

-- PAY-3: every message sent about a booking or invoice, linked to its delivery (status, retries and
-- failures live in notification_deliveries, which admins already see and retry).
CREATE TABLE IF NOT EXISTS "billing_messages" (
  "message_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" varchar(30) NOT NULL,
  "appointment_id" uuid REFERENCES "appointments"("appointment_id") ON DELETE SET NULL,
  "invoice_id" uuid REFERENCES "invoices"("invoice_id") ON DELETE SET NULL,
  "recipient" varchar(10) NOT NULL CHECK ("recipient" IN ('patient', 'payer')),
  "phone_masked" varchar(30),
  "delivery_id" uuid,
  "notification_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "billing_messages_invoice_idx" ON "billing_messages" ("invoice_id");
CREATE INDEX IF NOT EXISTS "billing_messages_appointment_idx" ON "billing_messages" ("appointment_id");
--> statement-breakpoint

-- Payments an admin must look at: money received for an invoice that was already paid or cancelled.
CREATE TABLE IF NOT EXISTS "billing_flags" (
  "flag_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" varchar(30) NOT NULL CHECK ("kind" IN ('paid_twice', 'paid_after_cancel')),
  "invoice_id" uuid NOT NULL REFERENCES "invoices"("invoice_id") ON DELETE RESTRICT,
  "transaction_id" uuid REFERENCES "payment_transactions"("id") ON DELETE SET NULL,
  "detail" varchar(300),
  "resolved_at" timestamptz,
  "resolved_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "resolution" varchar(500),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("transaction_id")
);
--> statement-breakpoint

-- 5. Feature catalogue: the existing feature flags (AD14) become the catalogue.
ALTER TABLE "feature_flags"
  ADD COLUMN IF NOT EXISTS "name" varchar(120),
  ADD COLUMN IF NOT EXISTS "category" varchar(30),
  ADD COLUMN IF NOT EXISTS "patient_facing" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "locked" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "locked_reason" varchar(300),
  ADD COLUMN IF NOT EXISTS "charge_point" varchar(20) NOT NULL DEFAULT 'on_use',
  ADD COLUMN IF NOT EXISTS "available_from" timestamptz,
  ADD COLUMN IF NOT EXISTS "available_until" timestamptz;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_charge_point_check" CHECK ("charge_point" IN ('on_use', 'after_confirmation'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
ALTER TABLE "feature_flag_changes"
  ADD COLUMN IF NOT EXISTS "kind" varchar(10) NOT NULL DEFAULT 'switch',
  ADD COLUMN IF NOT EXISTS "details" jsonb;
--> statement-breakpoint

-- A feature's price from a date. The price in force is the latest one that has started and not ended.
-- DRAFT prices are charged only where draft prices are allowed (not in production by default).
CREATE TABLE IF NOT EXISTS "feature_prices" (
  "price_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "feature_key" varchar(60) NOT NULL REFERENCES "feature_flags"("key") ON DELETE CASCADE,
  "charge_mode" varchar(5) NOT NULL CHECK ("charge_mode" IN ('free', 'paid')),
  "amount_rwf" integer NOT NULL DEFAULT 0 CHECK ("amount_rwf" >= 0 AND "amount_rwf" <= 10000000),
  "first_use_free" boolean NOT NULL DEFAULT false,
  "exempt_insurer_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Booking service fee only: hours to pay after the doctor confirms (PAY-17, PAY-20).
  "payment_deadline_hours" integer CHECK ("payment_deadline_hours" IS NULL OR ("payment_deadline_hours" BETWEEN 1 AND 72)),
  "status" varchar(10) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'approved')),
  "effective_from" timestamptz NOT NULL DEFAULT now(),
  "effective_until" timestamptz,
  "reason" varchar(500) NOT NULL,
  "created_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "approved_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "approved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "feature_prices_paid_amount" CHECK ("charge_mode" = 'free' OR "amount_rwf" > 0),
  CONSTRAINT "feature_prices_dates" CHECK ("effective_until" IS NULL OR "effective_until" > "effective_from")
);
CREATE INDEX IF NOT EXISTS "feature_prices_key_idx" ON "feature_prices" ("feature_key", "effective_from" DESC);
--> statement-breakpoint

-- Uses of a feature that count for "first use free", and paid uses waiting to be used.
CREATE TABLE IF NOT EXISTS "feature_uses" (
  "use_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "feature_key" varchar(60) NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "basis" varchar(15) NOT NULL CHECK ("basis" IN ('free', 'first_free', 'exempt', 'paid', 'draft_free')),
  "invoice_id" uuid REFERENCES "invoices"("invoice_id") ON DELETE SET NULL,
  "status" varchar(10) NOT NULL DEFAULT 'used' CHECK ("status" IN ('awaiting', 'available', 'used', 'cancelled')),
  "reference" varchar(100),
  "used_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "feature_uses_user_idx" ON "feature_uses" ("user_id", "feature_key", "status");
--> statement-breakpoint

-- The catalogue. Patient-facing features start on and free; booking a doctor or a facility service
-- carries the booking service fee: 500 RWF, 12 hours to pay, DRAFT until the owner approves it.
INSERT INTO "feature_flags" ("key", "description") VALUES
  ('doctor_booking', 'Patients book a visit with a doctor'),
  ('doctor_search', 'Patients find doctors and see their availability'),
  ('facility_directory', 'Patients find clinics, pharmacies and laboratories'),
  ('video_visits', 'Patients join video consultations'),
  ('isano_companion', 'Isano, the health companion that talks with patients'),
  ('treatment_requests', 'Patients ask a doctor for a protocol treatment through Isano'),
  ('symptom_intake', 'Patients describe their symptoms before a visit'),
  ('screening_programmes', 'Patients join screening programmes and online screening visits'),
  ('health_readings', 'Patients record readings such as blood pressure and blood sugar'),
  ('symptom_diary', 'Patients keep a diary of symptoms'),
  ('device_readings', 'Readings from phones and health devices'),
  ('patient_documents', 'Patients upload and share their documents'),
  ('medicine_reminders', 'Medicine schedules and dose reminders'),
  ('medicine_refills', 'Patients ask for a repeat prescription'),
  ('care_plans', 'Patients see their care plans'),
  ('health_timeline', 'Patients see a timeline of their health'),
  ('health_education', 'Health articles for patients'),
  ('wellbeing_checkins', 'Wellbeing check-ins and lifestyle tracking'),
  ('record_corrections', 'Patients ask for a correction to their file'),
  ('insurance_cover', 'Patients add their insurance and mutuelle cover'),
  ('lab_results_view', 'Patients see their laboratory orders and results'),
  ('data_export', 'Patients download a copy of their data'),
  ('emergency_help', 'Emergency button, emergency contacts, emergency card and crisis help'),
  ('online_payments', 'Patients pay invoices by mobile money or card')
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
UPDATE "feature_flags" f SET
  "name" = v.name, "category" = v.category, "patient_facing" = v.patient_facing, "charge_point" = v.charge_point,
  "locked" = v.locked, "locked_reason" = v.locked_reason
FROM (VALUES
  ('doctor_booking', 'Book a doctor', 'booking', true, 'after_confirmation', false, NULL),
  ('facility_booking', 'Book a facility service', 'booking', true, 'after_confirmation', false, NULL),
  ('doctor_search', 'Find a doctor', 'booking', true, 'on_use', false, NULL),
  ('facility_directory', 'Find a facility', 'booking', true, 'on_use', false, NULL),
  ('video_visits', 'Video consultations', 'care', true, 'on_use', false, NULL),
  ('isano_companion', 'Isano health companion', 'isano', true, 'on_use', false, NULL),
  ('treatment_requests', 'Treatment requests through Isano', 'isano', true, 'on_use', false, NULL),
  ('symptom_intake', 'Symptoms before a visit', 'care', true, 'on_use', false, NULL),
  ('screening_programmes', 'Screening programmes', 'care', true, 'on_use', false, NULL),
  ('health_readings', 'Health readings', 'self_care', true, 'on_use', false, NULL),
  ('symptom_diary', 'Symptom diary', 'self_care', true, 'on_use', false, NULL),
  ('device_readings', 'Device readings', 'self_care', true, 'on_use', false, NULL),
  ('patient_documents', 'My documents', 'records', true, 'on_use', false, NULL),
  ('medicine_reminders', 'Medicine reminders', 'medicines', true, 'on_use', false, NULL),
  ('medicine_refills', 'Repeat prescriptions', 'medicines', true, 'on_use', false, NULL),
  ('pharmacy_orders', 'Send prescriptions to a pharmacy', 'medicines', true, 'on_use', false, NULL),
  ('pharmacy_delivery', 'Medicine delivery', 'medicines', true, 'on_use', false, NULL),
  ('care_plans', 'Care plans', 'records', true, 'on_use', false, NULL),
  ('health_timeline', 'Health timeline', 'records', true, 'on_use', false, NULL),
  ('health_education', 'Health articles', 'self_care', true, 'on_use', false, NULL),
  ('wellbeing_checkins', 'Wellbeing check-ins', 'self_care', true, 'on_use', false, NULL),
  ('record_corrections', 'Ask for a correction', 'records', true, 'on_use', false, NULL),
  ('insurance_cover', 'Insurance and mutuelle', 'payments', true, 'on_use', false, NULL),
  ('lab_results_view', 'Laboratory results', 'records', true, 'on_use', true,
     'Patients have a right of access to their own file (ACC-6); it cannot be switched off or charged for.'),
  ('data_export', 'Download my data', 'records', true, 'on_use', true,
     'Patients have a right to a copy of their data; it cannot be switched off or charged for.'),
  ('emergency_help', 'Emergency help', 'safety', true, 'on_use', true,
     'Emergency help must always work and is always free.'),
  ('online_payments', 'Pay online', 'payments', true, 'on_use', true,
     'Paying an invoice is how fees are settled; it cannot be switched off or charged for.'),
  ('patient_messaging', 'Messages with my care team', 'care', true, 'on_use', false, NULL),
  ('support_tickets', 'Help requests', 'support', true, 'on_use', false, NULL),
  ('lab_ordering', 'Laboratory orders (doctors)', 'staff', false, 'on_use', false, NULL)
) AS v(key, name, category, patient_facing, charge_point, locked, locked_reason)
WHERE f."key" = v.key;
--> statement-breakpoint
-- Every feature starts free, except the booking service fee (DRAFT until the owner approves it).
INSERT INTO "feature_prices" ("feature_key", "charge_mode", "amount_rwf", "first_use_free", "payment_deadline_hours", "status", "effective_from", "reason")
SELECT f."key",
       CASE WHEN f."key" IN ('doctor_booking', 'facility_booking') THEN 'paid' ELSE 'free' END,
       CASE WHEN f."key" IN ('doctor_booking', 'facility_booking') THEN 500 ELSE 0 END,
       false,
       CASE WHEN f."key" IN ('doctor_booking', 'facility_booking') THEN 12 END,
       CASE WHEN f."key" IN ('doctor_booking', 'facility_booking') THEN 'draft' ELSE 'approved' END,
       '2026-01-01T00:00:00Z',
       CASE WHEN f."key" IN ('doctor_booking', 'facility_booking')
            THEN 'Booking service fee from the physician demo report: 500 RWF, 12 hours to pay. DRAFT: the amount awaits the owner.'
            ELSE 'Free when the catalogue started' END
FROM "feature_flags" f
WHERE NOT EXISTS (SELECT 1 FROM "feature_prices" p WHERE p."feature_key" = f."key");
--> statement-breakpoint

-- RSSB's medical scheme is named in the report; other insurers are added by admins.
INSERT INTO "insurers" ("name", "kind") VALUES ('RSSB Medical Scheme (RAMA)', 'public') ON CONFLICT ("name") DO NOTHING;
--> statement-breakpoint

-- PAY-12, PAY-14, PAY-15 and "paid twice", whichever code path records the money (Pesapal, MTN MoMo,
-- Airtel Money, a demo payment, an admin, the clinic for a bank transfer):
--  * every payment attempt records the account it pays: IsanoMed's or the clinic's merchant account;
--  * a booking service fee that is paid makes the booking final, and a paid feature use available;
--  * money for an invoice that was already paid, or cancelled, is flagged for an admin.
CREATE OR REPLACE FUNCTION "billing_payee_account"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."payee_account" IS NULL THEN
    SELECT CASE WHEN i."payee" = 'isanomed' THEN 'isanomed'
                ELSE 'clinic:' || coalesce(i."facility_id"::text, 'unknown') || ':' || coalesce(f."merchant_account_ref", 'no-merchant-account') END
      INTO NEW."payee_account"
      FROM "invoices" i LEFT JOIN "facilities" f ON f."facility_id" = i."facility_id"
     WHERE i."invoice_id" = NEW."invoice_id";
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "payment_transactions_payee_account" ON "payment_transactions";
--> statement-breakpoint
CREATE TRIGGER "payment_transactions_payee_account" BEFORE INSERT ON "payment_transactions"
  FOR EACH ROW EXECUTE FUNCTION "billing_payee_account"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "billing_invoice_paid"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."invoice_status" = 'paid' AND OLD."invoice_status" IS DISTINCT FROM 'paid' THEN
    IF NEW."invoice_type" = 'booking_fee' THEN
      UPDATE "appointments" SET "booking_fee_status" = 'paid', "payment_deadline_at" = NULL, "updated_at" = now()
       WHERE "booking_fee_invoice_id" = NEW."invoice_id" AND "booking_fee_status" = 'awaiting_payment';
    ELSIF NEW."invoice_type" = 'feature' THEN
      UPDATE "feature_uses" SET "status" = 'available' WHERE "invoice_id" = NEW."invoice_id" AND "status" = 'awaiting';
    END IF;
    NEW."pay_token_hash" := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "invoices_billing_paid" ON "invoices";
--> statement-breakpoint
CREATE TRIGGER "invoices_billing_paid" BEFORE UPDATE OF "invoice_status" ON "invoices"
  FOR EACH ROW EXECUTE FUNCTION "billing_invoice_paid"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "billing_flag_extra_payment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv_status text;
  earlier int;
BEGIN
  IF NEW."status" = 'completed' AND (TG_OP = 'INSERT' OR OLD."status" IS DISTINCT FROM 'completed') THEN
    SELECT "invoice_status"::text INTO inv_status FROM "invoices" WHERE "invoice_id" = NEW."invoice_id";
    SELECT count(*) INTO earlier FROM "payment_transactions"
     WHERE "invoice_id" = NEW."invoice_id" AND "status" = 'completed' AND "id" <> NEW."id" AND "provider" <> 'credit';
    IF earlier > 0 AND NEW."provider" <> 'credit' THEN
      INSERT INTO "billing_flags" ("kind", "invoice_id", "transaction_id", "detail")
      VALUES ('paid_twice', NEW."invoice_id", NEW."id", 'A second payment was received for this invoice. Whoever received it refunds it.')
      ON CONFLICT ("transaction_id") DO NOTHING;
    ELSIF inv_status = 'cancelled' THEN
      INSERT INTO "billing_flags" ("kind", "invoice_id", "transaction_id", "detail")
      VALUES ('paid_after_cancel', NEW."invoice_id", NEW."id", 'Money arrived for a cancelled invoice (for example a released booking). Refund it or apply it.')
      ON CONFLICT ("transaction_id") DO NOTHING;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "payment_transactions_flag_extra" ON "payment_transactions";
--> statement-breakpoint
CREATE TRIGGER "payment_transactions_flag_extra" AFTER INSERT OR UPDATE OF "status" ON "payment_transactions"
  FOR EACH ROW EXECUTE FUNCTION "billing_flag_extra_payment"();
