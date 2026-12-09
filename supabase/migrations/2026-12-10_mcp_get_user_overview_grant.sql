-- ============================================================================
-- Migration: grant get_user_overview to service_role (audit L9, Batch 4)
-- Project: glkzpygjodhnmtlxejzg
--
-- schema.sql created get_user_overview with "REVOKE ALL ... FROM PUBLIC, anon,
-- authenticated" and no explicit GRANT. On projects with the newer
-- no-auto-grant defaults that leaves NOBODY able to execute it except the
-- owner — including the service role the admin tooling calls it with, which
-- then gets permission denied. The intent was always service-role-only
-- (see the comment on the function in schema.sql); state it explicitly.
--
-- NON-DESTRUCTIVE and idempotent.
-- ============================================================================

GRANT EXECUTE ON FUNCTION public.get_user_overview(uuid) TO service_role;
