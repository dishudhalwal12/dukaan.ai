-- Minimal Supabase-shaped bootstrap for testing the MCP migration in a plain
-- Postgres container. Not part of the app schema.
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

CREATE SCHEMA IF NOT EXISTS auth;
-- email/email_confirmed_at exist for the is_email_confirmed RPC migration
-- (2026-12-10 Batch 4), whose SECURITY DEFINER body resolves them at create
-- time even though the MCP tests only insert by id.
CREATE TABLE auth.users (
    id UUID PRIMARY KEY,
    email TEXT,
    email_confirmed_at TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

-- Mirrors Supabase's auth.role(): the JWT `role` claim PostgREST copies into
-- request.jwt.claim.role. Tests SET it alongside SET ROLE to simulate the
-- anon / authenticated / service_role request contexts.
CREATE OR REPLACE FUNCTION auth.role()
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.role', true), '');
$$;

CREATE TABLE public.business_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE,
    store_name TEXT NOT NULL,
    store_lat DOUBLE PRECISION,
    store_lng DOUBLE PRECISION,
    store_location_source TEXT
);

-- Mirrors supabase/schema.sql: the nearby-search functions join it.
CREATE TABLE public.products (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,
    name TEXT NOT NULL,
    price TEXT NOT NULL,
    stock INTEGER NOT NULL DEFAULT 0,
    stock_unit TEXT NOT NULL DEFAULT 'pcs',
    image_url TEXT,
    attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT products_owner_external_id_key UNIQUE (user_id, external_id),
    CONSTRAINT products_stock_non_negative CHECK (stock >= 0)
);

CREATE TABLE public.orders (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL,
    external_id TEXT NOT NULL,
    customer JSONB NOT NULL DEFAULT '{}'::jsonb,
    items JSONB NOT NULL DEFAULT '[]'::jsonb,
    total NUMERIC NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL,
    customer_phone TEXT,
    customer_name TEXT,
    delivery_address TEXT,
    notes TEXT,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT orders_owner_external_id_key UNIQUE (user_id, external_id)
);

-- Minimal device_sessions: only the columns the Batch 4 server-fields guard
-- trigger and the geo_source backfill migration touch. Mirrors the subset of
-- supabase/schema.sql that migration behaviour depends on.
CREATE TABLE public.device_sessions (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id UUID NOT NULL,
    session_id UUID NOT NULL,
    client_ip_hash TEXT,
    ip_derived_country TEXT,
    ip_derived_region_state TEXT,
    ip_derived_city TEXT,
    ip_derived_postal_code TEXT,
    captured_by TEXT NOT NULL DEFAULT 'client',
    geo_source TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stub so the 2026-12-10 get_user_overview GRANT migration can apply; the real
-- body lives in supabase/schema.sql section 9 (exercised by the schema-only
-- bootstrap test in test_mcp_schema.mjs).
CREATE OR REPLACE FUNCTION public.get_user_overview(p_user_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$ SELECT '{}'::jsonb $$;

GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO service_role;
