-- ============================================================================
-- Migration: is_email_confirmed into the migrations chain (H-M5, Batch 4)
-- Project: glkzpygjodhnmtlxejzg
--
-- supabase/email_confirmation.sql lived outside migrations/, so a database
-- built by replaying migrations/ never got the RPC the
-- email-confirmation-status Edge Function calls. This file is that function,
-- verbatim, in the chain. The original file is left in place (idempotent —
-- running both is harmless); new installs should apply this chain only.
--
-- SECURITY DEFINER with search_path = '' so the function can read auth.users
-- while no client role can resolve anything through it: EXECUTE is granted to
-- service_role only, and it returns one boolean and never the row.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_email_confirmed(p_email text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users u
    WHERE lower(u.email) = lower(p_email)
      AND u.email_confirmed_at IS NOT NULL
  );
$$;

REVOKE ALL ON FUNCTION public.is_email_confirmed(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_email_confirmed(text) TO service_role;
