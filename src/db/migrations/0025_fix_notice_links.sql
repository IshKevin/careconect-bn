-- Notices for laboratory, pharmacy and substitution events linked to pages that do not exist
-- (/laboratory/..., /pharmacy/..., /patient/pharmacy/orders/..., /doctor/substitutions).
-- Rewrite the path of links already saved; the host part is kept. Safe to run again.
UPDATE facility_notifications SET link = regexp_replace(link, '/laboratory/([0-9a-f-]{36})/orders/', '/facility/\1/lab-orders/') WHERE link ~ '/laboratory/[0-9a-f-]{36}/orders/';
--> statement-breakpoint
UPDATE facility_notifications SET link = regexp_replace(link, '/laboratory/([0-9a-f-]{36})/tests$', '/facility/\1/lab-tests') WHERE link ~ '/laboratory/[0-9a-f-]{36}/tests$';
--> statement-breakpoint
UPDATE facility_notifications SET link = regexp_replace(link, '/pharmacy/([0-9a-f-]{36})/orders/', '/facility/\1/pharmacy-orders/') WHERE link ~ '/pharmacy/[0-9a-f-]{36}/orders/';
--> statement-breakpoint
UPDATE facility_notifications SET link = regexp_replace(link, '/patient/pharmacy/orders/[0-9a-f-]{36}$', '/patient/pharmacy-orders') WHERE link ~ '/patient/pharmacy/orders/[0-9a-f-]{36}$';
--> statement-breakpoint
UPDATE facility_notifications SET link = regexp_replace(link, '/doctor/substitutions$', '/clinical/substitutions') WHERE link ~ '/doctor/substitutions$';
--> statement-breakpoint
UPDATE notifications SET link = regexp_replace(link, '/laboratory/([0-9a-f-]{36})/orders/', '/facility/\1/lab-orders/') WHERE link ~ '/laboratory/[0-9a-f-]{36}/orders/';
--> statement-breakpoint
UPDATE notifications SET link = regexp_replace(link, '/laboratory/([0-9a-f-]{36})/tests$', '/facility/\1/lab-tests') WHERE link ~ '/laboratory/[0-9a-f-]{36}/tests$';
--> statement-breakpoint
UPDATE notifications SET link = regexp_replace(link, '/pharmacy/([0-9a-f-]{36})/orders/', '/facility/\1/pharmacy-orders/') WHERE link ~ '/pharmacy/[0-9a-f-]{36}/orders/';
--> statement-breakpoint
UPDATE notifications SET link = regexp_replace(link, '/patient/pharmacy/orders/[0-9a-f-]{36}$', '/patient/pharmacy-orders') WHERE link ~ '/patient/pharmacy/orders/[0-9a-f-]{36}$';
--> statement-breakpoint
UPDATE notifications SET link = regexp_replace(link, '/doctor/substitutions$', '/clinical/substitutions') WHERE link ~ '/doctor/substitutions$';
