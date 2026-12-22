-- Section 13: care coordination and external integrations (CC04, CC08 to CC13).
--
-- Nothing here talks to an outside organization by itself. An integration only runs once a super
-- admin has recorded the partner, its signed agreement and where its secret is kept; until then
-- every check is done by a person, who records where the answer came from. No status can say
-- "verified", "eligible" or "dispatched" without a recorded confirmation.

-- Approved outside partners: insurers' eligibility services, identity providers and emergency
-- responders. The secret is never stored here: secret_env names the server setting that holds it.
CREATE TABLE IF NOT EXISTS "integration_partners" (
  "partner_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "kind" varchar(30) NOT NULL CHECK ("kind" IN ('insurance_eligibility', 'identity', 'emergency_dispatch')),
  "name" varchar(200) NOT NULL,
  "channel" varchar(10) NOT NULL DEFAULT 'api' CHECK ("channel" IN ('api', 'phone')),
  "endpoint" varchar(500),
  "secret_env" varchar(100) CHECK ("secret_env" IS NULL OR "secret_env" ~ '^[A-Z][A-Z0-9_]{2,99}$'),
  "contact_phone" varchar(30),
  "agreement_reference" varchar(200),
  "agreement_approved_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "agreement_approved_at" timestamptz,
  "status" varchar(12) NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'active', 'suspended')),
  "status_reason" varchar(500),
  "created_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "integration_partners_name_unique" UNIQUE ("kind", "name"),
  -- Active means approved: an agreement is recorded, and an API partner has an address and a secret.
  CONSTRAINT "integration_partners_active_needs_agreement" CHECK (
    "status" <> 'active' OR ("agreement_reference" IS NOT NULL AND "agreement_approved_at" IS NOT NULL
      AND ("channel" = 'phone' OR ("endpoint" LIKE 'https://%' AND "secret_env" IS NOT NULL)))),
  CONSTRAINT "integration_partners_phone_has_number" CHECK ("channel" <> 'phone' OR "contact_phone" IS NOT NULL)
);
--> statement-breakpoint

-- CC08: insurers patients can choose. Kept by admins.
CREATE TABLE IF NOT EXISTS "insurers" (
  "insurer_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "name" varchar(200) NOT NULL UNIQUE,
  "kind" varchar(12) NOT NULL DEFAULT 'private' CHECK ("kind" IN ('public', 'community', 'private', 'other')),
  "eligibility_partner_id" uuid REFERENCES "integration_partners"("partner_id") ON DELETE SET NULL,
  "active" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- CC08, CC09: a patient's coverage. It is "unverified" until a check confirms it; the latest
-- confirming check is linked, with its source and time.
CREATE TABLE IF NOT EXISTS "insurance_coverages" (
  "coverage_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "insurer_id" uuid REFERENCES "insurers"("insurer_id") ON DELETE RESTRICT,
  -- Free text kept only for coverage copied from the old profile fields, before insurers were listed.
  "insurer_name_text" varchar(255),
  "member_number" varchar(100) NOT NULL,
  "policy_number" varchar(100),
  "group_number" varchar(100),
  "holder" varchar(20) NOT NULL DEFAULT 'self' CHECK ("holder" IN ('self', 'family_member', 'employer')),
  "valid_from" date,
  "valid_to" date,
  "status" varchar(12) NOT NULL DEFAULT 'unverified'
    CHECK ("status" IN ('unverified', 'verified', 'not_eligible', 'expired', 'removed')),
  "verification_id" uuid,
  "verified_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "insurance_coverages_insurer_given" CHECK ("insurer_id" IS NOT NULL OR "insurer_name_text" IS NOT NULL),
  CONSTRAINT "insurance_coverages_dates" CHECK ("valid_to" IS NULL OR "valid_from" IS NULL OR "valid_to" >= "valid_from"),
  CONSTRAINT "insurance_coverages_verified_has_check" CHECK ("status" <> 'verified' OR ("verification_id" IS NOT NULL AND "verified_at" IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS "insurance_coverages_one_per_member" ON "insurance_coverages" ("patient_user_id", "insurer_id", "member_number") WHERE "status" <> 'removed';
CREATE INDEX IF NOT EXISTS "insurance_coverages_patient" ON "insurance_coverages" ("patient_user_id");

CREATE TABLE IF NOT EXISTS "coverage_verifications" (
  "verification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "coverage_id" uuid NOT NULL REFERENCES "insurance_coverages"("coverage_id") ON DELETE CASCADE,
  -- manual: a person asked the insurer; integration: an approved partner answered.
  "source" varchar(12) NOT NULL CHECK ("source" IN ('manual', 'integration')),
  "method" varchar(20) NOT NULL CHECK ("method" IN ('phone', 'insurer_portal', 'card_seen', 'letter', 'integration')),
  "partner_id" uuid REFERENCES "integration_partners"("partner_id") ON DELETE SET NULL,
  "result" varchar(12) NOT NULL CHECK ("result" IN ('eligible', 'not_eligible', 'unknown', 'error')),
  "covered_from" date,
  "covered_to" date,
  "reference" varchar(200),
  "note" varchar(1000),
  "response_digest" varchar(64),
  "checked_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "checked_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "coverage_verifications_integration_has_partner" CHECK ("source" <> 'integration' OR ("partner_id" IS NOT NULL AND "method" = 'integration')),
  CONSTRAINT "coverage_verifications_manual_has_person" CHECK ("source" <> 'manual' OR ("checked_by" IS NOT NULL AND "method" <> 'integration'))
);
CREATE INDEX IF NOT EXISTS "coverage_verifications_coverage" ON "coverage_verifications" ("coverage_id", "checked_at" DESC);
DO $$ BEGIN
  ALTER TABLE "insurance_coverages" ADD CONSTRAINT "insurance_coverages_verification_fk"
    FOREIGN KEY ("verification_id") REFERENCES "coverage_verifications"("verification_id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint

-- Coverage typed into the old profile fields becomes an unverified coverage, once.
INSERT INTO "insurance_coverages" ("patient_user_id", "insurer_name_text", "member_number", "policy_number", "group_number")
SELECT p."user_id", p."insurance_provider", coalesce(nullif(trim(p."insurance_policy_number"), ''), 'unknown'), p."insurance_policy_number", p."insurance_group_number"
FROM "patients" p
WHERE nullif(trim(p."insurance_provider"), '') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "insurance_coverages" c WHERE c."patient_user_id" = p."user_id");
--> statement-breakpoint

-- CC10: claims to insurers, tied to an invoice and a verified coverage.
CREATE SEQUENCE IF NOT EXISTS "insurance_claim_number_seq";
CREATE TABLE IF NOT EXISTS "insurance_claims" (
  "claim_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "claim_number" varchar(20) NOT NULL UNIQUE DEFAULT ('CLM-' || lpad(nextval('insurance_claim_number_seq')::text, 6, '0')),
  "invoice_id" uuid NOT NULL REFERENCES "invoices"("invoice_id") ON DELETE RESTRICT,
  "coverage_id" uuid NOT NULL REFERENCES "insurance_coverages"("coverage_id") ON DELETE RESTRICT,
  "patient_user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE RESTRICT,
  "amount_claimed" numeric(12, 2) NOT NULL CHECK ("amount_claimed" > 0),
  "amount_approved" numeric(12, 2) CHECK ("amount_approved" >= 0),
  "amount_paid" numeric(12, 2) NOT NULL DEFAULT 0 CHECK ("amount_paid" >= 0),
  "status" varchar(20) NOT NULL DEFAULT 'draft'
    CHECK ("status" IN ('draft', 'submitted', 'acknowledged', 'approved', 'partially_approved', 'rejected', 'paid', 'cancelled')),
  "insurer_reference" varchar(200),
  "decision_note" varchar(1000),
  "submitted_at" timestamptz,
  "decided_at" timestamptz,
  "paid_at" timestamptz,
  "created_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "insurance_claims_approved_le_claimed" CHECK ("amount_approved" IS NULL OR "amount_approved" <= "amount_claimed"),
  CONSTRAINT "insurance_claims_paid_le_approved" CHECK ("amount_paid" = 0 OR ("amount_approved" IS NOT NULL AND "amount_paid" <= "amount_approved")),
  CONSTRAINT "insurance_claims_submitted_has_reference" CHECK ("status" IN ('draft', 'cancelled') OR ("submitted_at" IS NOT NULL AND "insurer_reference" IS NOT NULL)),
  CONSTRAINT "insurance_claims_decided_has_amount" CHECK ("status" NOT IN ('approved', 'partially_approved', 'paid') OR "amount_approved" IS NOT NULL),
  CONSTRAINT "insurance_claims_rejected_has_reason" CHECK ("status" <> 'rejected' OR "decision_note" IS NOT NULL)
);
-- One live claim per invoice.
CREATE UNIQUE INDEX IF NOT EXISTS "insurance_claims_one_open_per_invoice" ON "insurance_claims" ("invoice_id") WHERE "status" NOT IN ('rejected', 'cancelled');
CREATE INDEX IF NOT EXISTS "insurance_claims_status" ON "insurance_claims" ("status", "updated_at" DESC);

CREATE TABLE IF NOT EXISTS "insurance_claim_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "claim_id" uuid NOT NULL REFERENCES "insurance_claims"("claim_id") ON DELETE CASCADE,
  "action" varchar(30) NOT NULL,
  "from_status" varchar(20),
  "to_status" varchar(20),
  "detail" jsonb,
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "at" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "insurance_claim_events_claim" ON "insurance_claim_events" ("claim_id", "at");
--> statement-breakpoint

-- CC04: sponsors tell IsanoMed who they are; an admin verifies them.
CREATE TABLE IF NOT EXISTS "sponsor_profiles" (
  "user_id" uuid PRIMARY KEY REFERENCES "users"("user_id") ON DELETE CASCADE,
  "sponsor_type" varchar(14) NOT NULL DEFAULT 'individual' CHECK ("sponsor_type" IN ('individual', 'organization')),
  "organization_name" varchar(200),
  "registration_number" varchar(100),
  "country" varchar(2),
  "evidence_reference" varchar(300),
  "status" varchar(12) NOT NULL DEFAULT 'unverified' CHECK ("status" IN ('unverified', 'pending', 'verified', 'rejected', 'suspended')),
  "submitted_at" timestamptz,
  "decided_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "decided_at" timestamptz,
  "decision_note" varchar(1000),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "sponsor_profiles_org_named" CHECK ("sponsor_type" <> 'organization' OR ("organization_name" IS NOT NULL AND "registration_number" IS NOT NULL)),
  CONSTRAINT "sponsor_profiles_decided" CHECK ("status" NOT IN ('verified', 'rejected', 'suspended') OR ("decided_by" IS NOT NULL AND "decided_at" IS NOT NULL)),
  CONSTRAINT "sponsor_profiles_reason" CHECK ("status" NOT IN ('rejected', 'suspended') OR "decision_note" IS NOT NULL)
);
CREATE TABLE IF NOT EXISTS "sponsor_profile_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "action" varchar(20) NOT NULL,
  "to_status" varchar(12) NOT NULL,
  "note" varchar(1000),
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "at" timestamptz NOT NULL DEFAULT now()
);
-- Every existing sponsor starts unverified.
INSERT INTO "sponsor_profiles" ("user_id") SELECT "user_id" FROM "users" WHERE "user_type"::text = 'sponsor' ON CONFLICT DO NOTHING;
--> statement-breakpoint

-- CC12: identity checks. The document number itself is never kept: only a keyed digest and its
-- last characters. A check that failed or could not run is never shown as verified.
CREATE TABLE IF NOT EXISTS "identity_verifications" (
  "verification_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "document_type" varchar(20) NOT NULL CHECK ("document_type" IN ('national_id', 'passport', 'refugee_id')),
  "document_digest" varchar(64) NOT NULL,
  "document_last4" varchar(4) NOT NULL,
  "source" varchar(12) NOT NULL CHECK ("source" IN ('manual', 'integration')),
  "partner_id" uuid REFERENCES "integration_partners"("partner_id") ON DELETE SET NULL,
  "result" varchar(12) NOT NULL CHECK ("result" IN ('verified', 'not_matched', 'error')),
  "reference" varchar(200),
  "note" varchar(1000),
  "checked_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "checked_at" timestamptz NOT NULL DEFAULT now(),
  "revoked_at" timestamptz,
  "revoked_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "revoke_reason" varchar(500),
  CONSTRAINT "identity_verifications_integration_has_partner" CHECK ("source" <> 'integration' OR "partner_id" IS NOT NULL),
  CONSTRAINT "identity_verifications_manual_has_person" CHECK ("source" <> 'manual' OR "checked_by" IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS "identity_verifications_user" ON "identity_verifications" ("user_id", "checked_at" DESC);
--> statement-breakpoint

-- CC13: asking an outside responder for help. "dispatch_confirmed" needs a confirmation from the
-- partner (by its signed API call, or a reference given on the phone and recorded by a responder).
CREATE TABLE IF NOT EXISTS "emergency_dispatches" (
  "dispatch_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "case_id" uuid NOT NULL REFERENCES "emergency_cases"("case_id") ON DELETE CASCADE,
  "partner_id" uuid NOT NULL REFERENCES "integration_partners"("partner_id") ON DELETE RESTRICT,
  "status" varchar(20) NOT NULL DEFAULT 'requested'
    CHECK ("status" IN ('requested', 'acknowledged', 'dispatch_confirmed', 'declined', 'failed', 'cancelled')),
  "requested_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "requested_at" timestamptz NOT NULL DEFAULT now(),
  "partner_reference" varchar(200),
  "confirmation_source" varchar(12) CHECK ("confirmation_source" IN ('partner_api', 'phone_call')),
  "confirmed_by" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "confirmed_at" timestamptz,
  "eta_minutes" integer CHECK ("eta_minutes" IS NULL OR "eta_minutes" BETWEEN 0 AND 600),
  "last_error" varchar(500),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "emergency_dispatches_confirmed" CHECK ("status" <> 'dispatch_confirmed'
    OR ("confirmed_at" IS NOT NULL AND "confirmation_source" IS NOT NULL AND "partner_reference" IS NOT NULL
        AND ("confirmation_source" = 'partner_api' OR "confirmed_by" IS NOT NULL)))
);
CREATE UNIQUE INDEX IF NOT EXISTS "emergency_dispatches_one_live" ON "emergency_dispatches" ("case_id", "partner_id")
  WHERE "status" IN ('requested', 'acknowledged', 'dispatch_confirmed');
CREATE TABLE IF NOT EXISTS "emergency_dispatch_events" (
  "event_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "dispatch_id" uuid NOT NULL REFERENCES "emergency_dispatches"("dispatch_id") ON DELETE CASCADE,
  "to_status" varchar(20) NOT NULL,
  "source" varchar(12) NOT NULL CHECK ("source" IN ('staff', 'partner_api', 'system')),
  "detail" jsonb,
  "actor_user_id" uuid REFERENCES "users"("user_id") ON DELETE SET NULL,
  "at" timestamptz NOT NULL DEFAULT now()
);
-- Signed partner calls are accepted once each.
CREATE TABLE IF NOT EXISTS "partner_callback_nonces" (
  "partner_id" uuid NOT NULL REFERENCES "integration_partners"("partner_id") ON DELETE CASCADE,
  "nonce" varchar(100) NOT NULL,
  "received_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("partner_id", "nonce")
);
