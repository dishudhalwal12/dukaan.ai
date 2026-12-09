-- ============================================================================
-- Migration: backfill-before-validate for device_sessions.geo_source (Batch 4)
-- Project: glkzpygjodhnmtlxejzg
--
-- 2026-10-17_identity_and_signals.sql added the geo_source CHECK with no
-- NOT VALID escape and no preceding cleanup, so any row written before the
-- constraint existed with an out-of-set value (older builds wrote free-form
-- source strings) would make VALIDATE fail — or, on the inline-CHECK path in
-- supabase/schema.sql, the whole bootstrap fail. schema.sql already carries
-- the constraint inline for fresh installs; this file repairs live databases.
--
-- Out-of-set values become NULL ("unknown"), never a guessed valid value:
-- geo_source records HOW a coordinate was obtained, and inventing 'gps' for an
-- unknown provenance would repeat the exact lie the column exists to prevent.
-- The CHECK allows NULL, so the repair cannot itself violate the constraint.
--
-- NON-DESTRUCTIVE and idempotent. Run once in the Supabase SQL Editor.
-- ============================================================================

UPDATE public.device_sessions
SET geo_source = NULL
WHERE geo_source IS NOT NULL
  AND geo_source NOT IN ('store_location', 'ip_approximate', 'device_gps');

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'device_sessions_geo_source_check'
          AND conrelid = 'public.device_sessions'::regclass
    ) THEN
        ALTER TABLE public.device_sessions
            ADD CONSTRAINT device_sessions_geo_source_check
            CHECK (
                geo_source IS NULL
                OR geo_source IN ('store_location', 'ip_approximate', 'device_gps')
            ) NOT VALID;
    END IF;
END
$$;

ALTER TABLE public.device_sessions
    VALIDATE CONSTRAINT device_sessions_geo_source_check;
