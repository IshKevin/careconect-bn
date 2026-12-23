-- Rwanda access (1): sign-in by SMS code, so patients without an email can use IsanoMed, and
-- account recovery by SMS (PF04). Rwanda access (2): USSD for basic phones, with a 4-digit PIN.

-- A patient or sponsor who signed up with a phone number may have no email address. Staff accounts
-- still always have one (the application refuses staff sign-up without it).
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;
--> statement-breakpoint
-- One-time codes sent by SMS to sign in, sign up or reset a password. Only a keyed hash of the code
-- is kept. A row is written for every request, also when no account exists and nothing is sent, so
-- the per-number limits and the answer are the same either way (no account discovery).
CREATE TABLE IF NOT EXISTS "phone_sign_in_codes" (
  "code_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "phone_number" varchar(20) NOT NULL,
  "purpose" varchar(20) NOT NULL,
  "code_hash" varchar(64) NOT NULL,
  "sent" boolean NOT NULL DEFAULT false,
  "attempts" integer NOT NULL DEFAULT 0,
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "ip_key" varchar(24),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "phone_sign_in_codes_purpose" CHECK ("purpose" IN ('sign_in', 'reset'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phone_sign_in_codes_phone" ON "phone_sign_in_codes" ("phone_number", "purpose", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "phone_sign_in_codes_created" ON "phone_sign_in_codes" ("created_at");
--> statement-breakpoint
-- USSD access for a patient: the PIN (keyed hash), wrong-PIN counter and lockout, and the menu
-- language chosen on the phone. No row means USSD menus other than emergency are not available.
CREATE TABLE IF NOT EXISTS "ussd_access" (
  "user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("user_id") ON DELETE CASCADE,
  "pin_hash" varchar(64),
  "failed_attempts" integer NOT NULL DEFAULT 0,
  "locked_until" timestamptz,
  "language" varchar(5),
  "pin_set_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
