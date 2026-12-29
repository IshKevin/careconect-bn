-- PD02/PD03 (29 Dec 2026): medicines a doctor records in the consultation history (history_items, type
-- 'medication') are on the patient's medicine schedule with the key 'history:<itemId>', so the patient can
-- log doses of them. This widens the CHECK on medication_dose_logs.source. No enum values are added.
ALTER TABLE "medication_dose_logs" DROP CONSTRAINT IF EXISTS "medication_dose_logs_source_check";
--> statement-breakpoint
ALTER TABLE "medication_dose_logs" ADD CONSTRAINT "medication_dose_logs_source_check" CHECK ("source" IN ('prescription', 'own', 'history'));
