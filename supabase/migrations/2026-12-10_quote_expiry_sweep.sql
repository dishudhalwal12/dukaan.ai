-- ============================================================================
-- Migration: sweep expired quotes as soon as they expire
-- Project: glkzpygjodhnmtlxejzg
-- Run once in the Supabase SQL Editor after 2026-11-01_mcp_nearby_search.sql
-- (and after any later migrations already applied to the project).
--
-- WHY
-- `mcp_expire_quotes()` (2026-10-26_mcp.sql) only deleted quotes that had
-- expired more than 24 hours ago. That was housekeeping, but it left a
-- correctness gap: the unique partial index
--   order_quotes_request_hash_idx ON (user_id, request_hash)
--   WHERE request_hash IS NOT NULL AND consumed_at IS NULL
-- (2026-10-30_quote_request_hash.sql) keeps holding the slot for an
-- expired-but-unconsumed quote, so re-quoting the same basket after the
-- 10-minute TTL failed with a duplicate-key error until the sweep caught up.
--
-- WHAT CHANGES
-- The sweep now deletes every unconsumed quote with `expires_at <= now()`.
-- Same signature and return value (INTEGER, number of rows removed) as before.
--
-- SCHEDULING (choose one; neither is enabled by this migration)
-- Preferred, where pg_cron is available (Supabase dashboard → Database →
-- Extensions, or `CREATE EXTENSION IF NOT EXISTS pg_cron;` run manually in
-- the SQL Editor — deliberately NOT done here, so this migration cannot fail
-- on a project without the extension):
--
--   SELECT cron.schedule(
--       'mcp-expire-quotes',
--       '*/15 * * * *',
--       $$SELECT public.mcp_expire_quotes();$$
--   );
--
-- Otherwise, run the external cron entry point on any scheduler (host cron,
-- GitHub Actions, Supabase scheduled external caller, ...):
--
--   npm run mcp:cleanup        -- scripts/mcp/cleanup.mjs calls this RPC
--
-- NOTE ON THE INDEX
-- The partial-index predicate cannot reference now(): index predicates must
-- be IMMUTABLE, and now() is only STABLE. So the index alone can never
-- release an expired quote's slot. The JavaScript expire-and-retry in
-- mcp/data.js createQuote() is the runtime guard for that gap; this sweep
-- only keeps the table small so dead rows do not accumulate between retries.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.mcp_expire_quotes()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    removed INTEGER;
BEGIN
    DELETE FROM public.order_quotes
    WHERE consumed_at IS NULL
      AND expires_at <= now();
    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_expire_quotes() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_expire_quotes() TO service_role;
