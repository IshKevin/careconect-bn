-- Direct bookings belong to a clinic (28 Dec 2026). A booking made for a facility service already carries that
-- facility. A direct booking with a doctor now carries the doctor's facility at booking time: the same rule the
-- clinic invoice (booking-billing clinicOf) and the permission engine (COALESCE(a.facility_id, d.facility_id))
-- use, stamped so the visit stays with that clinic if the doctor later moves. This back-fills older rows only
-- where the clinic is unambiguous; the rest stay NULL and keep falling back to the doctor's facility.
--
-- 1. The clinic named on the visit's clinic invoice(s), when they name exactly one.
UPDATE "appointments" a
SET "facility_id" = x."facility_id", "updated_at" = now()
FROM (
  SELECT i."appointment_id", min(i."facility_id"::text)::uuid AS "facility_id"
  FROM "invoices" i
  WHERE i."appointment_id" IS NOT NULL AND i."facility_id" IS NOT NULL AND i."invoice_type"::text = 'consultation'
  GROUP BY i."appointment_id"
  HAVING count(DISTINCT i."facility_id") = 1
) x
WHERE a."appointment_id" = x."appointment_id" AND a."facility_id" IS NULL;
--> statement-breakpoint
-- 2. Otherwise the doctor's facility, when the doctor has never been a member of any other facility.
UPDATE "appointments" a
SET "facility_id" = d."facility_id", "updated_at" = now()
FROM "doctors" d
WHERE a."doctor_id" = d."doctor_id" AND a."facility_id" IS NULL AND d."facility_id" IS NOT NULL
  AND EXISTS (SELECT 1 FROM "facilities" f WHERE f."facility_id" = d."facility_id")
  AND NOT EXISTS (
    SELECT 1 FROM "facility_memberships" m
    WHERE m."user_id" = d."user_id" AND m."facility_id" <> d."facility_id"
  );
