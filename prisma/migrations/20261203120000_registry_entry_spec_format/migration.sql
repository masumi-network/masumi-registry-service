-- Record which document format a validated spec used. X402 entries can now
-- link to a plain x402 discovery JSON (/.well-known/x402) as well as to a
-- Masumi resource manifest, and API callers must be able to tell them apart.
CREATE TYPE "SpecFormat" AS ENUM ('OpenApi', 'X402Manifest', 'X402Discovery', 'A2AAgentCard');

ALTER TABLE "RegistryEntry" ADD COLUMN "specFormat" "SpecFormat";

-- Backfill rows that already hold a validated spec. Before this change the x402
-- validator accepted only the Masumi manifest, so X402 rows map to X402Manifest.
UPDATE "RegistryEntry"
SET "specFormat" = CASE "type"
    WHEN 'OpenApi' THEN 'OpenApi'::"SpecFormat"
    WHEN 'X402' THEN 'X402Manifest'::"SpecFormat"
    WHEN 'A2A' THEN 'A2AAgentCard'::"SpecFormat"
  END
WHERE "specValidatedAt" IS NOT NULL
  AND "type" IN ('OpenApi', 'X402', 'A2A');
