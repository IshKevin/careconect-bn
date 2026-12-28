-- Isano health-guide answers cite reference passages (WHO fact sheets, Rwanda MoH/RBC pages): title,
-- publisher, link, licence and permission status, rebuilt by the AI service from its reference library.
-- Optional, so older messages are unchanged.
ALTER TABLE "isano_messages" ADD COLUMN IF NOT EXISTS "references" jsonb;
