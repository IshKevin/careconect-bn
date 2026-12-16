ALTER TYPE "public"."payment_provider" ADD VALUE 'demo';--> statement-breakpoint
ALTER TABLE "invoices" ALTER COLUMN "consultation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "notes" text;
