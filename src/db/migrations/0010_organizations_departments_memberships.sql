-- PF07 organizations, PF08 facilities belong to organizations, PF09 departments, PF10 memberships.
CREATE TYPE "public"."organization_status" AS ENUM('pending', 'active', 'suspended', 'closed');--> statement-breakpoint
CREATE TYPE "public"."department_status" AS ENUM('active', 'inactive');--> statement-breakpoint
CREATE TYPE "public"."membership_status" AS ENUM('invited', 'pending_approval', 'active', 'suspended', 'removed');--> statement-breakpoint
CREATE TYPE "public"."membership_role" AS ENUM('facility_admin', 'doctor', 'nurse', 'pharmacist', 'lab_technician', 'receptionist', 'staff');--> statement-breakpoint
CREATE TABLE "organizations" (
	"organization_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(255) NOT NULL,
	"registration_number" varchar(100) NOT NULL,
	"organization_type" varchar(50) DEFAULT 'private' NOT NULL,
	"status" "organization_status" DEFAULT 'pending' NOT NULL,
	"district" varchar(100),
	"contact_email" varchar(255),
	"contact_phone" varchar(20),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_registration_number_unique" UNIQUE("registration_number")
);--> statement-breakpoint
ALTER TABLE "facilities" ADD COLUMN "organization_id" uuid;--> statement-breakpoint
-- Every existing facility gets its own organization, named after it, so the new rule
-- "a facility belongs to an organization" holds for old rows too. Admins can regroup them later.
INSERT INTO "organizations" ("name", "registration_number", "status", "district", "contact_email", "contact_phone")
SELECT f."name", 'ORG-' || f."registration_number",
       (CASE WHEN f."verification_status" = 'verified' THEN 'active' ELSE 'pending' END)::"organization_status",
       f."district", f."contact_email", f."contact_phone"
FROM "facilities" f;--> statement-breakpoint
UPDATE "facilities" f SET "organization_id" = o."organization_id"
FROM "organizations" o WHERE o."registration_number" = 'ORG-' || f."registration_number";--> statement-breakpoint
ALTER TABLE "facilities" ALTER COLUMN "organization_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "facilities" ADD CONSTRAINT "facilities_organization_id_organizations_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("organization_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "facilities_organization_id_idx" ON "facilities" USING btree ("organization_id");--> statement-breakpoint
CREATE TABLE "departments" (
	"department_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"name" varchar(150) NOT NULL,
	"code" varchar(30),
	"status" "department_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "departments_facility_id_facilities_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("facility_id") ON DELETE restrict ON UPDATE no action,
	-- Lets memberships reference (department, facility) together, so a member's department is always in their facility.
	CONSTRAINT "departments_department_facility_unique" UNIQUE("department_id", "facility_id")
);--> statement-breakpoint
CREATE UNIQUE INDEX "departments_facility_name_unique" ON "departments" USING btree ("facility_id", lower("name"));--> statement-breakpoint
CREATE TABLE "facility_memberships" (
	"membership_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"facility_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"department_id" uuid,
	"role" "membership_role" NOT NULL,
	"status" "membership_status" NOT NULL,
	"invited_by" uuid,
	"invited_at" timestamp with time zone,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"status_changed_by" uuid,
	"status_changed_at" timestamp with time zone,
	"status_reason" varchar(500),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facility_memberships_facility_id_facilities_facility_id_fk" FOREIGN KEY ("facility_id") REFERENCES "public"."facilities"("facility_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "facility_memberships_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "facility_memberships_department_fk" FOREIGN KEY ("department_id", "facility_id") REFERENCES "public"."departments"("department_id", "facility_id") ON DELETE restrict ON UPDATE no action,
	CONSTRAINT "facility_memberships_invited_by_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("user_id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "facility_memberships_approved_by_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("user_id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "facility_memberships_status_changed_by_fk" FOREIGN KEY ("status_changed_by") REFERENCES "public"."users"("user_id") ON DELETE set null ON UPDATE no action
);--> statement-breakpoint
-- One open membership per person per facility; removed ones stay as history.
CREATE UNIQUE INDEX "facility_memberships_open_unique" ON "facility_memberships" USING btree ("facility_id", "user_id") WHERE "status" <> 'removed';--> statement-breakpoint
CREATE INDEX "facility_memberships_user_id_idx" ON "facility_memberships" USING btree ("user_id");--> statement-breakpoint
-- Doctors already assigned to a facility become active members of it.
INSERT INTO "facility_memberships" ("facility_id", "user_id", "role", "status", "approved_at", "status_changed_at")
SELECT d."facility_id", d."user_id", 'doctor', 'active', now(), now()
FROM "doctors" d WHERE d."facility_id" IS NOT NULL;
