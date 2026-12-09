-- ============================================================================
-- Migration: server-only columns cannot be written by client roles (H-M6)
-- Project: glkzpygjodhnmtlxejzg
-- Batch 4 (bug audit 2026-12-10). Independent of the other 2026-12-10 files.
--
-- WHY TRIGGERS AND NOT COLUMN PRIVILEGES
-- The obvious fix — REVOKE INSERT (ip_derived_*, ...) FROM authenticated — does
-- not work on its own: Supabase grants these tables at the TABLE level, and a
-- column-level REVOKE does not subtract from a table-level grant; the client
-- keeps INSERT on every column. Removing the table grant and re-granting
-- ~70 allowed columns per table is possible but brittle (every new column
-- silently breaks client writes until someone re-grants). BEFORE INSERT/UPDATE
-- triggers enforce the same rule regardless of how privileges were granted,
-- and a future column is untouched unless it is listed here on purpose.
--
-- WHAT CHANGES
--   * device_sessions: a non-service writer can no longer set client_ip_hash,
--     ip_derived_country/region_state/city/postal_code, or captured_by. On
--     INSERT they are stripped (captured_by forced to 'client'); on UPDATE the
--     OLD values are restored, so a client updating its own session fields can
--     neither forge nor erase the server-observed block.
--     The capture-session Edge Function now writes through the service role
--     (after verifying the caller's token itself), so its server fields pass.
--   * customer_addresses: a non-service writer can no longer claim a verified
--     geocode. geocode_verified is forced false, a 'geocoded' precision_source
--     is downgraded to 'typed', and an unverified match_type='house' is
--     downgraded to 'street'. The MCP server writes addresses through the
--     service-role client (mcp/repo.js), so a real geocoder match — verified
--     server-side in mcp/tools.js — still lands as verified.
--
-- "Service context" == auth.role() = 'service_role' OR current_user =
-- 'service_role' (the convention used by every RPC grant in this repo).
-- Anything else — including a direct dashboard connection — is stripped;
-- dashboard fixes remain available by SET ROLE service_role, the documented
-- break-glass path.
--
-- NON-DESTRUCTIVE. Idempotent CREATE OR REPLACE + DROP TRIGGER IF EXISTS.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.guard_device_sessions_server_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF auth.role() = 'service_role' OR current_user = 'service_role' THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        NEW.client_ip_hash := NULL;
        NEW.ip_derived_country := NULL;
        NEW.ip_derived_region_state := NULL;
        NEW.ip_derived_city := NULL;
        NEW.ip_derived_postal_code := NULL;
        NEW.captured_by := 'client';
    ELSE
        NEW.client_ip_hash := OLD.client_ip_hash;
        NEW.ip_derived_country := OLD.ip_derived_country;
        NEW.ip_derived_region_state := OLD.ip_derived_region_state;
        NEW.ip_derived_city := OLD.ip_derived_city;
        NEW.ip_derived_postal_code := OLD.ip_derived_postal_code;
        NEW.captured_by := OLD.captured_by;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_device_sessions_server_fields() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_device_sessions_server_fields() TO anon, authenticated, service_role;

DROP TRIGGER IF EXISTS device_sessions_server_fields_guard ON public.device_sessions;
CREATE TRIGGER device_sessions_server_fields_guard
    BEFORE INSERT OR UPDATE ON public.device_sessions
    FOR EACH ROW EXECUTE FUNCTION public.guard_device_sessions_server_fields();

CREATE OR REPLACE FUNCTION public.guard_customer_addresses_provenance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF auth.role() = 'service_role' OR current_user = 'service_role' THEN
        RETURN NEW;
    END IF;

    -- A client write can never claim another party verified its coordinate.
    NEW.geocode_verified := false;
    IF NEW.precision_source = 'geocoded' THEN
        NEW.precision_source := 'typed';
    END IF;
    IF NEW.match_type = 'house' THEN
        NEW.match_type := 'street';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_customer_addresses_provenance() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_customer_addresses_provenance() TO anon, authenticated, service_role;

DROP TRIGGER IF EXISTS customer_addresses_provenance_guard ON public.customer_addresses;
CREATE TRIGGER customer_addresses_provenance_guard
    BEFORE INSERT OR UPDATE ON public.customer_addresses
    FOR EACH ROW EXECUTE FUNCTION public.guard_customer_addresses_provenance();
