-- ============================================================================
-- Migration: per-shop UPI ID for payment QRs
-- Project: glkzpygjodhnmtlxejzg
--
-- NON-DESTRUCTIVE and IDEMPOTENT. Re-running is harmless.
--
-- Why this is needed:
--   * the payment QR built for every shop's orders encoded one hardcoded
--     platform UPI ID, so every shop's customers paid the same account;
--   * each shop must configure its OWN UPI ID (and optionally the payee name
--     shown in the customer's payment app), and a shop that has not set one
--     must not show a payment QR at all.
--
-- Both columns stay nullable on purpose: NULL means "not set up yet", never
-- a value to invent. The checks mirror the client validation (trimmed,
-- non-empty, <= 64 chars; a UPI handle contains '@' and no spaces) so a bad
-- value written by anything other than the app is rejected at the row level.
--
-- Run it in the Supabase SQL Editor. It can be re-run without harm.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. The columns, once.
-- ---------------------------------------------------------------------------
ALTER TABLE public.business_profiles
    ADD COLUMN IF NOT EXISTS upi_id TEXT,
    ADD COLUMN IF NOT EXISTS upi_payee_name TEXT;

-- ---------------------------------------------------------------------------
-- 2. Repair anything already stored that could not satisfy the checks below
--    (only possible via a manual SQL write between steps 1 and 3): an invalid
--    handle is cleared to NULL ("not set up") rather than blocking the
--    validated constraint. A padded payee name is kept, trimmed.
-- ---------------------------------------------------------------------------
UPDATE public.business_profiles
SET upi_id = NULL
WHERE upi_id IS NOT NULL
  AND NOT (
      upi_id = trim(upi_id)
      AND char_length(upi_id) BETWEEN 3 AND 64
      AND upi_id ~ '^[^@\s]+@[^@\s]+$'
  );

UPDATE public.business_profiles
SET upi_payee_name = CASE
        WHEN char_length(trim(upi_payee_name)) BETWEEN 1 AND 64 THEN trim(upi_payee_name)
        ELSE NULL
    END
WHERE upi_payee_name IS NOT NULL
  AND NOT (
      upi_payee_name = trim(upi_payee_name)
      AND char_length(upi_payee_name) BETWEEN 1 AND 64
  );

-- ---------------------------------------------------------------------------
-- 3. Add the constraints, once.
--
-- NOT VALID first, then validated: step 2 already repaired the rows, so the
-- check holds and validation is a formality. Adding them twice is a no-op
-- thanks to the catalog lookup (the 2026-10-19/2026-10-26 pattern).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'business_profiles_upi_id_check'
          AND conrelid = 'public.business_profiles'::regclass
    ) THEN
        ALTER TABLE public.business_profiles
            ADD CONSTRAINT business_profiles_upi_id_check
            CHECK (
                upi_id IS NULL
                OR (
                    upi_id = trim(upi_id)
                    AND char_length(upi_id) BETWEEN 3 AND 64
                    AND upi_id ~ '^[^@\s]+@[^@\s]+$'
                )
            ) NOT VALID;
    END IF;
END
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'business_profiles_upi_payee_name_check'
          AND conrelid = 'public.business_profiles'::regclass
    ) THEN
        ALTER TABLE public.business_profiles
            ADD CONSTRAINT business_profiles_upi_payee_name_check
            CHECK (
                upi_payee_name IS NULL
                OR (
                    upi_payee_name = trim(upi_payee_name)
                    AND char_length(upi_payee_name) BETWEEN 1 AND 64
                )
            ) NOT VALID;
    END IF;
END
$$;

ALTER TABLE public.business_profiles
    VALIDATE CONSTRAINT business_profiles_upi_id_check,
    VALIDATE CONSTRAINT business_profiles_upi_payee_name_check;
