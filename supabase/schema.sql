-- ==============================================================================
-- DUKAN.AI – Supabase Backend Database Schema & Security Policies
-- ==============================================================================
-- Run this script in the Supabase SQL Editor (Dashboard -> SQL Editor -> New Query).
--
-- Tenancy model: ONE ACCOUNT = ONE STORE. Every row is owned by the `user_id`
-- that created it and is reachable only by that owner (see RLS below).
--
-- Client ids are NOT globally unique — each store's WhatsApp engine numbers its
-- own orders starting from DKN-1001, and every store using the same preset
-- shares product ids like `product_parle_g`. They are therefore stored as
-- `external_id` and scoped by `user_id`, never used as a primary key.
--
-- TRUST MODEL — read this before adding a column.
-- `business_profiles`, `products`, `orders`, `device_sessions` and
-- `merchant_preferences` are writable by their owner, so a value in them is a
-- CLAIM, not a fact. Anything a business decision would rest on is therefore
-- either DERIVED by Postgres (the two views at the bottom) or kept in a table
-- with no client policy at all (`user_roles`). Never put a number you intend to
-- act on in an owner-writable column.
--
-- !! THIS SCRIPT DROPS AND RECREATES THE TABLES !!
-- It is the bootstrap for the grocery-only build and the previous contents were
-- test output; re-running it wipes all store data.
-- ==============================================================================

-- ==============================================================================
-- 0. RESET (destructive)
-- ==============================================================================
DROP VIEW  IF EXISTS public.v_user_360 CASCADE;
DROP VIEW  IF EXISTS public.merchant_engagement_metrics CASCADE;
DROP VIEW  IF EXISTS public.merchant_order_metrics CASCADE;
DROP VIEW  IF EXISTS public.merchant_signin_stats CASCADE;
DROP VIEW  IF EXISTS public.shops_missing_location CASCADE;
-- MCP-era objects (section 11 below; dropped first so a re-run is clean).
DROP TABLE IF EXISTS public.admin_push_logs CASCADE;
DROP TABLE IF EXISTS public.user_push_tokens CASCADE;
DROP TABLE IF EXISTS public.customer_addresses CASCADE;
DROP TABLE IF EXISTS public.customer_profiles CASCADE;
DROP TABLE IF EXISTS public.order_quotes CASCADE;
DROP FUNCTION IF EXISTS public.mcp_place_order(uuid, uuid, text) CASCADE;
DROP FUNCTION IF EXISTS public.mcp_expire_quotes() CASCADE;
DROP FUNCTION IF EXISTS public.mcp_find_shops(double precision, double precision, double precision, text, integer, boolean) CASCADE;
DROP FUNCTION IF EXISTS public.mcp_search_nearby_products(double precision, double precision, double precision, text[], integer) CASCADE;
DROP FUNCTION IF EXISTS public.is_email_confirmed(text) CASCADE;
DROP FUNCTION IF EXISTS public.guard_mcp_order_channel() CASCADE;
DROP FUNCTION IF EXISTS public.guard_device_sessions_server_fields() CASCADE;
DROP FUNCTION IF EXISTS public.guard_customer_addresses_provenance() CASCADE;
DROP TABLE IF EXISTS public.user_identities CASCADE;
DROP TABLE IF EXISTS public.device_sessions CASCADE;
DROP TABLE IF EXISTS public.merchant_preferences CASCADE;
DROP TABLE IF EXISTS public.user_roles CASCADE;
DROP TABLE IF EXISTS public.orders CASCADE;
DROP TABLE IF EXISTS public.suppliers CASCADE;
DROP TABLE IF EXISTS public.products CASCADE;
DROP TABLE IF EXISTS public.business_profiles CASCADE;
DROP TRIGGER  IF EXISTS on_auth_user_created_identity ON auth.users;
DROP FUNCTION IF EXISTS public.seed_user_role() CASCADE;
DROP FUNCTION IF EXISTS public.seed_user_identity() CASCADE;
DROP FUNCTION IF EXISTS public.get_user_overview(uuid) CASCADE;

-- ==============================================================================
-- 1. BUSINESS PROFILES — exactly one row per store owner
-- ==============================================================================
CREATE TABLE public.business_profiles (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
    store_name   TEXT NOT NULL,
    -- NOT NULL + default per 2026-10-19_null_integrity.sql (the language writer
    -- could otherwise create a profile with a NULL category).
    category     TEXT NOT NULL DEFAULT 'Kirana / General Store',
    profile_data JSONB NOT NULL DEFAULT '{}'::jsonb,  -- storeDetails + raw answers
    onboarding   JSONB NOT NULL DEFAULT '{}'::jsonb,  -- dynamic Q&A: [{question,intent,type,answer}]

    -- Owner identity, mirrored from the auth session so the shop is readable in
    -- the dashboard without joining auth.users.
    owner_first_name   TEXT,
    owner_last_name    TEXT,
    owner_email        TEXT,
    google_picture_url TEXT,
    auth_provider      TEXT,          -- google | email | ...
    -- NOT NULL + default per 2026-10-19_null_integrity.sql.
    preferred_language TEXT NOT NULL DEFAULT 'en',          -- en-IN, hi-IN, ...

    -- MCP / AI-ordering controls (2026-10-26_mcp.sql, default flipped by
    -- 2026-10-27_mcp_default_on.sql, public id widened 2026-12-10 Batch 4).
    -- public_shop_id is the ONLY shop identifier MCP tools may hand a customer;
    -- the merchant's auth UUID never leaves the server.
    mcp_enabled       BOOLEAN NOT NULL DEFAULT true,
    delivery_radius_km NUMERIC NOT NULL DEFAULT 5
        CHECK (delivery_radius_km >= 1 AND delivery_radius_km <= 10),
    orders_paused     BOOLEAN NOT NULL DEFAULT false,
    public_shop_id    TEXT NOT NULL DEFAULT ('shop_' || substr(md5(gen_random_uuid()::text), 1, 16))
        CONSTRAINT business_profiles_public_shop_id_key UNIQUE,

    -- Store location. Captured during onboarding (or at first product add) and
    -- required before the catalog can be filled. source records HOW it was
    -- obtained so approximate values are never mistaken for measured ones.
    store_lat                  DOUBLE PRECISION,
    store_lng                  DOUBLE PRECISION,
    store_location_accuracy_m  DOUBLE PRECISION,
    store_location_source      TEXT CHECK (
        store_location_source IS NULL
        OR store_location_source IN ('gps', 'manual', 'ip_approximate')
    ),
    store_location_captured_at TIMESTAMPTZ,

    -- The shop's OWN UPI account, paid by the QR shown on its orders. NULL
    -- means "not set up yet" and the app shows no QR then — a payee must
    -- never be invented or shared between shops. upi_payee_name is the name
    -- the customer's payment app displays for this account (optional; the
    -- app falls back to the store name). Checks mirror the client validation
    -- in src/utils/upi.ts; see migrations/2026-12-10_shop_upi_id.sql.
    upi_id         TEXT CHECK (
        upi_id IS NULL
        OR (
            upi_id = trim(upi_id)
            AND char_length(upi_id) BETWEEN 3 AND 64
            AND upi_id ~ '^[^@\s]+@[^@\s]+$'
        )
    ),
    upi_payee_name TEXT CHECK (
        upi_payee_name IS NULL
        OR (
            upi_payee_name = trim(upi_payee_name)
            AND char_length(upi_payee_name) BETWEEN 1 AND 64
        )
    ),

    created_at   TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- ==============================================================================
-- 2. PRODUCTS / CATALOG — owner-scoped
-- ==============================================================================
CREATE TABLE public.products (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,                       -- client-side id, e.g. product_parle_g
    name        TEXT NOT NULL,
    price       TEXT NOT NULL,
    stock       INTEGER NOT NULL DEFAULT 0,
    stock_unit  TEXT NOT NULL DEFAULT 'pcs',
    image_url   TEXT,
    attributes  JSONB NOT NULL DEFAULT '{}'::jsonb,  -- business-type-specific fields
    created_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT products_owner_external_id_key UNIQUE (user_id, external_id),
    -- Stock is a count of things on a shelf: zero is "sold out", and there is no
    -- such thing as less. The client clamps too; this is the row-level backstop
    -- for anything else that writes here.
    CONSTRAINT products_stock_non_negative CHECK (stock >= 0)
);

-- ==============================================================================
-- 3. ORDERS — owner-scoped
-- ==============================================================================
CREATE TABLE public.orders (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id        UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    external_id    TEXT NOT NULL,                    -- this store's own engine id, e.g. DKN-1001
    customer       JSONB NOT NULL DEFAULT '{}'::jsonb,
    items          JSONB NOT NULL DEFAULT '[]'::jsonb,
    total          NUMERIC NOT NULL DEFAULT 0,
    payment_method TEXT NOT NULL CHECK (payment_method IN ('COD', 'UPI')),

    -- Flat copies of the customer fields, for a dashboard that reads a column
    -- instead of digging into the JSONB. Both writers (the WhatsApp bot and the
    -- POS app) fill customer/customer_* together, so the two never disagree.
    customer_phone   TEXT,
    customer_name    TEXT,
    delivery_address TEXT,
    notes            TEXT,

    status         TEXT NOT NULL CHECK (status IN ('NEW', 'PREPARING', 'READY_FOR_PICKUP', 'COMPLETED', 'REJECTED', 'CANCELLED')),

    -- MCP provenance (2026-10-26_mcp.sql): who ordered through the AI channel
    -- and from which price-locked quote. channel='mcp' rows are service-role
    -- only — see the INSERT policy in section 8 and the placement trigger in
    -- section 11 (Batch 4, H-M1).
    customer_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    channel        TEXT NOT NULL DEFAULT 'whatsapp'
        CHECK (channel IN ('whatsapp', 'mcp', 'pos')),
    quote_id       UUID,

    created_at     TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT orders_owner_external_id_key UNIQUE (user_id, external_id)
);

-- ==============================================================================
-- 3b. SUPPLIERS — owner-scoped
-- ==============================================================================
CREATE TABLE public.suppliers (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    supplier_name     TEXT NOT NULL,
    supplier_whatsapp TEXT NOT NULL,
    notes             TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- ==============================================================================
-- 4. DEVICE SESSIONS — one row per app load, append-only telemetry
-- ==============================================================================
-- The browser can report everything below except the `ip_derived_*` block and
-- `client_ip_hash`, which only a server can observe (a browser cannot see its
-- own public IP, and would lie if asked). Those are written by the
-- `capture-session` Edge Function; `captured_by` records which path wrote the row.
--
-- Columns reported by APIs that not every browser implements (device memory,
-- battery, the Network Information API) are expected to be NULL on iOS Safari.
-- A NULL there means "not reported", never "zero".
CREATE TABLE public.device_sessions (
    id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id              UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    session_id           UUID NOT NULL,            -- per app load; makes the write idempotent
    install_id           UUID,                     -- stable per device across logins
    app_version          TEXT,
    is_returning_device  BOOLEAN,

    started_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    last_active_at       TIMESTAMPTZ,
    session_duration_sec INTEGER,
    current_page_url     TEXT,
    referrer_url         TEXT,

    -- device
    device_category        TEXT,                   -- Mobile | Tablet | Desktop
    operating_system       TEXT,                   -- iOS | Android | Windows | macOS | Linux
    os_version             TEXT,
    browser_name           TEXT,
    browser_version        TEXT,
    user_agent_string      TEXT,
    device_memory_gb       NUMERIC,                -- navigator.deviceMemory, coarse, Chromium only
    hardware_concurrency   INTEGER,
    device_pixel_ratio     NUMERIC,
    screen_width_css       INTEGER,                -- CSS pixels
    screen_height_css      INTEGER,
    screen_width_physical  INTEGER,                -- CSS pixels x device pixel ratio
    screen_height_physical INTEGER,
    device_orientation     TEXT,                   -- portrait | landscape

    -- locale
    browser_language         TEXT,
    current_timezone         TEXT,
    timezone_offset_minutes  INTEGER,              -- minutes EAST of UTC (+330 for IST)

    -- network (Network Information API: Chromium only)
    is_online              BOOLEAN,
    network_effective_type TEXT,                   -- 4g | 3g | 2g | slow-2g
    downlink_speed_mbps    NUMERIC,
    round_trip_time_ms     INTEGER,
    is_data_saver_mode     BOOLEAN,
    is_cookies_enabled     BOOLEAN,

    -- battery (Chromium only)
    battery_level_percentage INTEGER,
    is_device_charging       BOOLEAN,

    -- performance
    app_performance_load_time_ms INTEGER,
    dom_interactive_time_ms      INTEGER,
    ssl_handshake_duration_ms    INTEGER,          -- TLS only: secureConnectionStart -> connectEnd

    -- session health, measured in the app
    session_timeout_count INTEGER,
    sync_error_count      INTEGER,

    -- deep signals, all cheap scalar reads; null when the browser cannot report.
    ua_ch_platform         TEXT,                   -- UA-CH platform, better than UA parsing
    ua_ch_model            TEXT,                   -- hardware model (Android)
    gpu_renderer           TEXT,                   -- WebGL renderer: device-tier signal
    storage_quota_bytes    BIGINT,
    storage_usage_bytes    BIGINT,
    display_mode           TEXT,                   -- browser | standalone (installed PWA)
    color_scheme           TEXT,                   -- light | dark
    prefers_reduced_motion BOOLEAN,
    prefers_reduced_data   BOOLEAN,
    max_touch_points       INTEGER,
    viewport_width_css     INTEGER,
    viewport_height_css    INTEGER,
    color_depth            INTEGER,
    active_time_sec        INTEGER,                -- foreground seconds this session
    page_view_count        INTEGER,
    cpu_pressure           TEXT,                   -- nominal|fair|serious|critical; desktop Chromium only

    -- Location: the store's ALREADY-captured position is REUSED (never re-prompted);
    -- geo_source says which coordinates these are. geo_city/region/country hold a
    -- place name ONLY when a client resolved it — no reverse-geocode fetch is made,
    -- so they stay null otherwise.
    geo_lat                DOUBLE PRECISION,
    geo_lng                DOUBLE PRECISION,
    geo_accuracy_m         DOUBLE PRECISION,
    geo_altitude_m         DOUBLE PRECISION,
    geo_speed_mps          DOUBLE PRECISION,
    geo_heading_deg        DOUBLE PRECISION,
    geo_source             TEXT CHECK (
        geo_source IS NULL
        OR geo_source IN ('store_location', 'ip_approximate', 'device_gps')
    ),
    geo_city               TEXT,
    geo_region             TEXT,
    geo_country            TEXT,

    -- NOT obtainable by a web app: Compute Pressure is desktop-Chromium only and
    -- no browser exposes device temperature. Kept NULL-able for a future native
    -- shell to report; the web app never fakes it.
    temperature_celsius    NUMERIC,
    -- forward-compat bucket for a signal added before it earns a column.
    extra                  JSONB NOT NULL DEFAULT '{}'::jsonb,

    -- observed by the server ONLY. The raw address is never stored.
    client_ip_hash        TEXT,
    ip_derived_country    TEXT,
    ip_derived_region_state TEXT,
    ip_derived_city       TEXT,
    ip_derived_postal_code TEXT,
    captured_by           TEXT NOT NULL DEFAULT 'client'
        CHECK (captured_by IN ('client', 'edge_function')),

    created_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT device_sessions_owner_session_key UNIQUE (user_id, session_id)
);

-- ==============================================================================
-- 5. MERCHANT PREFERENCES — one small row per owner
-- ==============================================================================
CREATE TABLE public.merchant_preferences (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
    -- NOT NULL + default per 2026-10-19_null_integrity.sql (localStorage could
    -- otherwise write NULL before a language was chosen).
    preferred_language   TEXT NOT NULL DEFAULT 'en',
    ui_theme_preference  TEXT,
    push_token_web       TEXT,
    is_push_subscribed   BOOLEAN NOT NULL DEFAULT false,
    feature_flags_enabled JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- ==============================================================================
-- 6. USER ROLES — service role ONLY. No client policy, by design.
-- ==============================================================================
-- A role is an access level. If the owner could write it, the owner could grant
-- themselves anything, so this table has RLS on and ZERO policies: the anon and
-- authenticated roles can neither read nor write it. Only the service role (the
-- dashboard, and server-side functions) can touch it.
CREATE TABLE public.user_roles (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
    user_role       TEXT NOT NULL DEFAULT 'owner'
        CHECK (user_role IN ('owner', 'staff', 'support', 'admin')),
    role_changed_at TIMESTAMPTZ,
    role_changed_by UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Every new auth user gets exactly one owner role. SECURITY DEFINER so the
-- function (not the signing-up user) performs the insert, since no client role
-- may write this table.
CREATE OR REPLACE FUNCTION public.seed_user_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.user_roles (user_id, user_role)
    VALUES (NEW.id, 'owner')
    ON CONFLICT (user_id) DO NOTHING;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_seed_role ON auth.users;
CREATE TRIGGER on_auth_user_created_seed_role
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.seed_user_role();

-- ==============================================================================
-- 6b. USER IDENTITIES — one durable row per ACCOUNT, seeded at signup
-- ==============================================================================
-- Written the moment the account is created, by a trigger on auth.users, so the
-- email/name/picture exist for EVERY provider (Google and email/password alike)
-- BEFORE onboarding and regardless of the client. Without this, a Google user
-- kept only a name (the email was never mapped) and an email/password user kept
-- nothing at all (empty user_metadata). The client also upserts this row on sign
-- in to refresh last_sign_in_at.
--
-- Owner-writable by RLS: it holds identity CLAIMS. Anything a business decision
-- rests on is DERIVED in a view, never read from a raw column here.
CREATE TABLE public.user_identities (
    user_id            UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email              TEXT,
    -- NOT NULL defaults per 2026-10-19_null_integrity.sql: the signup trigger
    -- below guarantees a real value for each of these on every account.
    email_verified     BOOLEAN NOT NULL DEFAULT false,
    owner_first_name   TEXT NOT NULL DEFAULT 'Store',
    owner_last_name    TEXT NOT NULL DEFAULT 'Owner',
    display_name       TEXT NOT NULL DEFAULT 'Store Owner',
    avatar_url         TEXT,
    auth_provider      TEXT NOT NULL DEFAULT 'email',          -- google | email | ...
    preferred_language TEXT NOT NULL DEFAULT 'en',
    phone              TEXT,
    signup_at          TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    last_sign_in_at    TIMESTAMPTZ,
    -- Wealth/engagement profiling is opt-in; nothing is offered on it until this
    -- is true. consent_at records when it was given.
    consent_profiling  BOOLEAN NOT NULL DEFAULT false,
    consent_at         TIMESTAMPTZ,
    signals            JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Every new auth user gets an identity row, at the database, for every provider.
-- SECURITY DEFINER so the insert succeeds regardless of the caller's rights.
-- Body mirrors 2026-10-19_null_integrity.sql section 5 (Batch 4, H-M5): the
-- previous version copied `user_metadata.locale` through nullif() alone, so an
-- email signup with no locale seeded preferred_language = NULL against the
-- NOT NULL column above; whitespace-only names could likewise seed a NULL
-- display_name. lang/display_name now coalesce to real defaults.
CREATE OR REPLACE FUNCTION public.seed_user_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    meta       jsonb := coalesce(NEW.raw_user_meta_data, '{}'::jsonb);
    app        jsonb := coalesce(NEW.raw_app_meta_data, '{}'::jsonb);
    email_name text  := initcap(regexp_replace(split_part(coalesce(NEW.email, ''), '@', 1), '[._+]+', ' ', 'g'));
    raw_name   text  := coalesce(
        nullif(meta->>'full_name', ''),
        nullif(meta->>'name', ''),
        nullif(email_name, ''),
        'Store Owner'
    );
    -- Collapse runs of whitespace so the split agrees with the client builder;
    -- otherwise ' Ramesh  Kumar' would seed a last name of ' Kumar'.
    full_name  text  := nullif(regexp_replace(trim(raw_name), '\s+', ' ', 'g'), '');
    first      text  := coalesce(nullif(split_part(full_name, ' ', 1), ''), 'Store');
    last_raw   text  := nullif(substr(full_name, length(first) + 2), '');
    last       text  := coalesce(last_raw, 'Owner');
    prov       text  := coalesce(nullif(app->>'provider', ''), 'email');
    lang       text  := coalesce(nullif(meta->>'locale', ''), 'en');
BEGIN
    INSERT INTO public.user_identities (
        user_id, email, email_verified, owner_first_name, owner_last_name,
        display_name, avatar_url, auth_provider, preferred_language, phone,
        signup_at, last_sign_in_at
    ) VALUES (
        NEW.id,
        NEW.email,
        (NEW.email_confirmed_at IS NOT NULL),
        first,
        last,
        coalesce(full_name, 'Store Owner'),
        coalesce(nullif(meta->>'picture', ''), nullif(meta->>'avatar_url', '')),
        prov,
        lang,
        NEW.phone,
        NEW.created_at,
        NEW.last_sign_in_at
    )
    ON CONFLICT (user_id) DO UPDATE SET
        owner_first_name = EXCLUDED.owner_first_name,
        owner_last_name  = EXCLUDED.owner_last_name,
        display_name     = EXCLUDED.display_name,
        email_verified   = EXCLUDED.email_verified,
        auth_provider    = EXCLUDED.auth_provider,
        preferred_language = coalesce(
            public.user_identities.preferred_language,
            EXCLUDED.preferred_language
        ),
        last_sign_in_at  = coalesce(EXCLUDED.last_sign_in_at, public.user_identities.last_sign_in_at);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_identity ON auth.users;
CREATE TRIGGER on_auth_user_created_identity
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.seed_user_identity();

-- Backfill every account that already exists (auth.users is not ours to wipe).
INSERT INTO public.user_identities (
    user_id, email, email_verified, display_name, avatar_url, auth_provider, signup_at
)
SELECT
    u.id,
    u.email,
    (u.email_confirmed_at IS NOT NULL),
    coalesce(nullif(regexp_replace(trim(coalesce(
        u.raw_user_meta_data->>'full_name', u.raw_user_meta_data->>'name', '')), '\s+', ' ', 'g'), ''), 'Store Owner'),
    nullif(coalesce(u.raw_user_meta_data->>'picture', u.raw_user_meta_data->>'avatar_url'), ''),
    coalesce(nullif(u.raw_app_meta_data->>'provider', ''), 'email'),
    u.created_at
FROM auth.users u
ON CONFLICT (user_id) DO NOTHING;

-- ==============================================================================
-- 7. INDEXES FOR PERFORMANCE
-- ==============================================================================
CREATE INDEX idx_business_profiles_user_id ON public.business_profiles(user_id);
CREATE INDEX idx_products_user_id ON public.products(user_id);
CREATE INDEX idx_products_owner_external ON public.products(user_id, external_id);
CREATE INDEX idx_orders_user_id ON public.orders(user_id);
CREATE INDEX idx_orders_owner_external ON public.orders(user_id, external_id);
CREATE INDEX idx_orders_created_at ON public.orders(created_at DESC);
CREATE INDEX idx_suppliers_user_id ON public.suppliers(user_id);
CREATE INDEX idx_device_sessions_user_id ON public.device_sessions(user_id);
CREATE INDEX idx_device_sessions_user_started ON public.device_sessions(user_id, started_at DESC);
CREATE INDEX idx_device_sessions_install_id ON public.device_sessions(install_id);
CREATE INDEX idx_merchant_preferences_user_id ON public.merchant_preferences(user_id);
CREATE INDEX idx_user_roles_user_id ON public.user_roles(user_id);

-- ==============================================================================
-- 8. ROW LEVEL SECURITY (RLS) POLICIES — owner only
-- ==============================================================================
-- Deliberately NO anon access and NO `user_id IS NULL` escape hatch. Those are
-- what let any holder of the public anon key read every store's orders (customer
-- phone numbers included) and let the first sign-in absorb every unowned row.
ALTER TABLE public.business_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.device_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.merchant_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

-- Business Profiles:
CREATE POLICY "owner selects own profile" ON public.business_profiles
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own profile" ON public.business_profiles
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own profile" ON public.business_profiles
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own profile" ON public.business_profiles
    FOR DELETE USING (auth.uid() = user_id);

-- Products:
CREATE POLICY "owner selects own products" ON public.products
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own products" ON public.products
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own products" ON public.products
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own products" ON public.products
    FOR DELETE USING (auth.uid() = user_id);

-- Orders:
CREATE POLICY "owner selects own orders" ON public.orders
    FOR SELECT USING (auth.uid() = user_id);
-- channel <> 'mcp' (Batch 4, H-M1): MCP orders are written only by the
-- SECURITY DEFINER placement RPC under the service role. Without this, any
-- authenticated shop owner could forge MCP orders attributed to any customer.
CREATE POLICY "owner inserts own orders" ON public.orders
    FOR INSERT WITH CHECK (auth.uid() = user_id AND channel <> 'mcp');
CREATE POLICY "owner updates own orders" ON public.orders
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own orders" ON public.orders
    FOR DELETE USING (auth.uid() = user_id);

-- Suppliers:
CREATE POLICY "owner selects own suppliers" ON public.suppliers
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own suppliers" ON public.suppliers
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own suppliers" ON public.suppliers
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own suppliers" ON public.suppliers
    FOR DELETE USING (auth.uid() = user_id);

-- Device Sessions:
CREATE POLICY "owner selects own sessions" ON public.device_sessions
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own sessions" ON public.device_sessions
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own sessions" ON public.device_sessions
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own sessions" ON public.device_sessions
    FOR DELETE USING (auth.uid() = user_id);

-- Merchant Preferences:
CREATE POLICY "owner selects own preferences" ON public.merchant_preferences
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own preferences" ON public.merchant_preferences
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own preferences" ON public.merchant_preferences
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own preferences" ON public.merchant_preferences
    FOR DELETE USING (auth.uid() = user_id);

-- User Identities:
CREATE POLICY "owner selects own identity" ON public.user_identities
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own identity" ON public.user_identities
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own identity" ON public.user_identities
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own identity" ON public.user_identities
    FOR DELETE USING (auth.uid() = user_id);

-- user_roles: NO POLICY ON PURPOSE. RLS is enabled with nothing attached, so
-- every client role is denied and only the service role can read or write it.

-- ==============================================================================
-- 9. DERIVED METRICS — computed by Postgres, impossible to forge
-- ==============================================================================
-- security_invoker = true is NOT optional here. A view defaults to running with
-- its DEFINER's rights, which would let any signed-in shopkeeper read every
-- other shop's money straight through these views, bypassing RLS entirely.
-- Money metrics exclude REJECTED and CANCELLED orders. Counting them as revenue
-- while the same view counts them as refunds made the two columns contradict
-- each other: a shop that cancels most orders showed inflated GMV.
CREATE VIEW public.merchant_order_metrics
WITH (security_invoker = true) AS
SELECT
    o.user_id,
    count(*)                                                                AS total_orders,
    coalesce(sum(o.total) FILTER (WHERE o.status NOT IN ('REJECTED', 'CANCELLED')), 0)
                                                                            AS total_gross_merchandise_value,
    coalesce(round(avg(o.total) FILTER (WHERE o.status NOT IN ('REJECTED', 'CANCELLED')), 2), 0)
                                                                            AS average_order_value_aov,
    coalesce(round(avg(jsonb_array_length(o.items))
        FILTER (WHERE o.status NOT IN ('REJECTED', 'CANCELLED')), 2), 0)    AS average_items_per_order,
    max(o.created_at)                                                       AS last_ordered_at,
    -- Elapsed weeks from the epoch, not date_part('week', interval): that unit
    -- is rejected for intervals before PG 18, and the whole script would fail to
    -- apply. Everything is numeric so round(numeric, 2) resolves — a numeric
    -- divided by a double becomes a double, and round(double, 2) does not exist.
    coalesce(round
        (count(*)::numeric
         / greatest(
             EXTRACT(EPOCH FROM (now() - min(o.created_at)))::numeric / 604800.0,
             1), 2), 0)                                                     AS order_frequency_per_week,
    coalesce(round
        (100.0 * count(*) FILTER (WHERE o.status IN ('REJECTED', 'CANCELLED'))
         / greatest(count(*), 1), 2), 0)                                     AS refund_rate_percentage,
    count(*) FILTER (WHERE o.payment_method = 'UPI')                        AS upi_orders,
    count(*) FILTER (WHERE o.payment_method = 'COD')                        AS cod_orders,
    coalesce(round
        (100.0 * count(*) FILTER (WHERE o.payment_method = 'UPI')
         / greatest(count(*), 1), 2), 0)                                     AS upi_share_percentage
FROM public.orders o
GROUP BY o.user_id;

CREATE VIEW public.merchant_signin_stats
WITH (security_invoker = true) AS
SELECT
    s.user_id,
    count(*)                     AS total_sign_in_count,
    max(s.started_at)            AS last_sign_in_at,
    min(s.started_at)            AS first_seen_at,
    count(DISTINCT s.install_id) AS device_count
FROM public.device_sessions s
GROUP BY s.user_id;

-- Engagement, derived from the append-only session log: how often the owner
-- actually opens the app, over how many devices, for how long. A number a
-- decision could rest on, so it is DERIVED here, never a client-written column.
CREATE VIEW public.merchant_engagement_metrics
WITH (security_invoker = true) AS
SELECT
    s.user_id,
    count(DISTINCT date_trunc('day', s.started_at))            AS active_days,
    count(DISTINCT s.install_id)                               AS device_count,
    round(count(*)::numeric
        / greatest(
            EXTRACT(EPOCH FROM (now() - min(s.started_at)))::numeric / 604800.0,
            1), 2)                                                 AS sessions_per_week,
    coalesce(round(avg(s.session_duration_sec)::numeric, 1), 0) AS avg_session_seconds,
    max(s.started_at)                                          AS last_seen_at
FROM public.device_sessions s
GROUP BY s.user_id;

-- ONE ROW PER USER, everything about them. This is the "click one thing and all
-- of it comes" surface. Every joined view is itself security_invoker, so it does
-- not widen what a caller can see.
CREATE VIEW public.v_user_360
WITH (security_invoker = true) AS
SELECT
    i.user_id,
    i.email,
    i.email_verified,
    i.display_name,
    i.owner_first_name,
    i.owner_last_name,
    i.avatar_url,
    i.auth_provider,
    i.preferred_language,
    i.phone,
    i.signup_at,
    i.last_sign_in_at,
    i.consent_profiling,
    b.store_name,
    b.category,
    m.total_orders,
    m.total_gross_merchandise_value,
    m.average_order_value_aov,
    m.refund_rate_percentage,
    m.upi_share_percentage,
    s.total_sign_in_count,
    s.device_count,
    s.last_sign_in_at AS last_session_at,
    e.active_days,
    e.sessions_per_week,
    e.avg_session_seconds,
    d.device_category   AS latest_device_category,
    d.operating_system  AS latest_operating_system,
    d.browser_name      AS latest_browser_name,
    d.display_mode      AS latest_display_mode,
    d.gpu_renderer      AS latest_gpu_renderer,
    d.cpu_pressure      AS latest_cpu_pressure,
    d.battery_level_percentage AS latest_battery_level,
    d.geo_city,
    d.geo_region,
    d.geo_country
FROM public.user_identities i
LEFT JOIN public.business_profiles        b ON b.user_id = i.user_id
LEFT JOIN public.merchant_order_metrics   m ON m.user_id = i.user_id
LEFT JOIN public.merchant_signin_stats    s ON s.user_id = i.user_id
LEFT JOIN public.merchant_engagement_metrics e ON e.user_id = i.user_id
LEFT JOIN LATERAL (
    SELECT * FROM public.device_sessions ds
    WHERE ds.user_id = i.user_id
    ORDER BY ds.started_at DESC
    LIMIT 1
) d ON true;

-- The whole user in ONE call, as a single jsonb. SERVICE-ROLE ONLY: a signed-in
-- shopkeeper must never read another shop's identity, devices, or orders, so
-- EXECUTE is revoked from every client role below.
CREATE OR REPLACE FUNCTION public.get_user_overview(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT jsonb_build_object(
        'identity',   (SELECT to_jsonb(i) FROM public.user_identities i WHERE i.user_id = p_user_id),
        'profile',    (SELECT to_jsonb(b) FROM public.business_profiles b WHERE b.user_id = p_user_id),
        'overview',   (SELECT to_jsonb(v) FROM public.v_user_360 v WHERE v.user_id = p_user_id),
        'engagement', (SELECT to_jsonb(e) FROM public.merchant_engagement_metrics e WHERE e.user_id = p_user_id),
        'devices',    (SELECT coalesce(jsonb_agg(to_jsonb(d) ORDER BY d.started_at DESC), '[]'::jsonb)
                       FROM public.device_sessions d WHERE d.user_id = p_user_id),
        'orders',     (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.created_at DESC), '[]'::jsonb)
                       FROM public.orders o WHERE o.user_id = p_user_id)
    );
$$;

REVOKE ALL ON FUNCTION public.get_user_overview(uuid) FROM PUBLIC, anon, authenticated;
-- Explicit service-role grant (2026-12-10 Batch 4, L9): the REVOKE above also
-- strips the implicit PUBLIC grant, so without this line nobody but the owner
-- can execute the function on no-auto-grant projects.
GRANT EXECUTE ON FUNCTION public.get_user_overview(uuid) TO service_role;

-- ==============================================================================
-- 10. STORE LOCATION GUARD
-- ==============================================================================
-- The catalog gate is enforced in the app, but an owner-writable table cannot
-- enforce it, so this is a CONVENIENCE for reporting: shops that have not set a
-- location yet. It is deliberately a plain query, not a constraint.
CREATE VIEW public.shops_missing_location
WITH (security_invoker = true) AS
SELECT user_id, store_name, category, created_at
FROM public.business_profiles
WHERE store_lat IS NULL OR store_lng IS NULL;

-- ==============================================================================
-- 11. MCP / AI-ORDERING OBJECTS (Batch 4, H-M5 — schema-drift repair)
-- ==============================================================================
-- Until Batch 4 this bootstrap built a database with NO customer_profiles,
-- customer_addresses, order_quotes, push-token tables, or MCP RPCs, so a fresh
-- install following the header broke every MCP tool. The objects below are the
-- FINAL state of the migration chain, in dependency order. A fresh bootstrap
-- applies this section INSTEAD OF replaying migrations/; a live database
-- applies migrations/ (and never this file). Keep the two in step.
--
-- Migration chain this section folds in, in order:
--   2026-10-17_identity_and_signals.sql        (device_sessions.geo_source CHECK — inline in section 4)
--   2026-10-19_null_integrity.sql              (seed_user_identity + NOT NULLs — sections 1/5/6b above)
--   2026-10-19_stock_non_negative.sql          (products_stock_non_negative — section 2 above)
--   2026-10-26_mcp.sql                         (customer tables, quotes, orders columns, mcp_place_order, mcp_expire_quotes)
--   2026-10-27_mcp_default_on.sql              (mcp_enabled DEFAULT true — section 1 above)
--   2026-10-28_mcp_customer_location.sql       (customer_profiles.location_* + CHECKs)
--   2026-10-29_address_source.sql              (customer_addresses precision_source/geocode_verified)
--   2026-10-30_quote_request_hash.sql          (order_quotes.request_hash + unique partial index)
--   2026-10-31_order_customer_mapsurl.sql      (customer.mapsUrl in mcp_place_order)
--   2026-11-01_mcp_nearby_search.sql            (mcp_find_shops, mcp_search_nearby_products)
--   2026-12-05_mobile_push_tokens.sql          (user_push_tokens, admin_push_logs)
--   email_confirmation.sql (repo root file)    (is_email_confirmed)
--   2026-12-10_quote_expiry_sweep.sql          (mcp_expire_quotes deletes at expires_at)
--   2026-12-10_shop_upi_id.sql                 (business_profiles.upi_id — section 1 above)
--   2026-12-10_mcp_* (Batch 4)                 (forgery guard + stock decrement, server-only
--                                               column guards, 64-bit public_shop_id — section 1,
--                                               email RPC in chain, get_user_overview grant §9,
--                                               geo_source backfill — inline CHECK §4)
-- ==============================================================================

-- ---------------------------------------------------------------------------
-- 11a. Customer identity + the position captured at MCP sign-in
--      (2026-10-26_mcp.sql §2 + 2026-10-28_mcp_customer_location.sql)
-- ---------------------------------------------------------------------------
CREATE TABLE public.customer_profiles (
    user_id     UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    full_name   TEXT,
    phone       TEXT,
    -- The customer's last known position, captured with consent in the app.
    -- Discovery only: delivery still needs a customer_addresses row.
    location_lat          DOUBLE PRECISION,
    location_lng          DOUBLE PRECISION,
    location_accuracy_m   DOUBLE PRECISION,
    location_source       TEXT
        CHECK (
            location_source IS NULL
            OR location_source IN ('gps', 'ip_approximate', 'manual', 'chat_shared')
        ),
    location_label        TEXT,
    location_captured_at  TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    -- Either both coordinates present and in range, or neither. Written with
    -- IS NULL on purpose: a CHECK evaluating to NULL counts as satisfied.
    CONSTRAINT customer_profiles_location_coords_check
        CHECK (
            (location_lat IS NULL AND location_lng IS NULL)
            OR (
                location_lat IS NOT NULL
                AND location_lng IS NOT NULL
                AND location_lat BETWEEN -90 AND 90
                AND location_lng BETWEEN -180 AND 180
            )
        )
);

ALTER TABLE public.customer_profiles ENABLE ROW LEVEL SECURITY;

CREATE POLICY "customer selects own profile" ON public.customer_profiles
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "customer inserts own profile" ON public.customer_profiles
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "customer updates own profile" ON public.customer_profiles
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "customer deletes own profile" ON public.customer_profiles
    FOR DELETE USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 11b. Saved delivery addresses
--      (2026-10-26_mcp.sql §3 + 2026-10-29_address_source.sql)
-- ---------------------------------------------------------------------------
CREATE TABLE public.customer_addresses (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    label       TEXT,
    line1       TEXT NOT NULL,
    line2       TEXT,
    landmark    TEXT,
    city        TEXT,
    state       TEXT,
    pincode     TEXT,
    lat         DOUBLE PRECISION NOT NULL,
    lng         DOUBLE PRECISION NOT NULL,
    accuracy_m  DOUBLE PRECISION,
    match_type  TEXT NOT NULL DEFAULT 'area'
                CHECK (match_type IN ('house', 'street', 'area', 'city')),
    source      TEXT NOT NULL DEFAULT 'geocoded'
                CHECK (source IN ('map_pin', 'geocoded', 'manual')),
    -- HOW the coordinate was obtained (2026-10-29). `geocode_verified` is the
    -- only flag allowed to unlock house-level delivery language, and the
    -- provenance trigger in §11h stops client roles from setting it.
    precision_source  TEXT
                CHECK (precision_source IS NULL
                    OR precision_source IN ('app_location', 'chat_shared', 'geocoded', 'typed')),
    geocode_verified  BOOLEAN NOT NULL DEFAULT false,
    coords_captured_at TIMESTAMPTZ,
    is_default  BOOLEAN NOT NULL DEFAULT false,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    CONSTRAINT customer_addresses_coords_check
        CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)
);

CREATE INDEX customer_addresses_user_idx
    ON public.customer_addresses(user_id, created_at DESC);

CREATE UNIQUE INDEX customer_addresses_one_default_idx
    ON public.customer_addresses(user_id)
    WHERE is_default = true;

ALTER TABLE public.customer_addresses ENABLE ROW LEVEL SECURITY;

CREATE POLICY "customer selects own addresses" ON public.customer_addresses
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "customer inserts own addresses" ON public.customer_addresses
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "customer updates own addresses" ON public.customer_addresses
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "customer deletes own addresses" ON public.customer_addresses
    FOR DELETE USING (auth.uid() = user_id);

-- ---------------------------------------------------------------------------
-- 11c. Price-locked quotes (the MCP "cart")
--      (2026-10-26_mcp.sql §4 + 2026-10-30_quote_request_hash.sql)
-- ---------------------------------------------------------------------------
CREATE TABLE public.order_quotes (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id          UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    shop_user_id     UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    address_snapshot JSONB NOT NULL,
    items            JSONB NOT NULL,
    total            NUMERIC(12,2) NOT NULL CHECK (total > 0),
    payment_method   TEXT NOT NULL DEFAULT 'COD' CHECK (payment_method IN ('COD', 'UPI')),
    notes            TEXT,
    expires_at       TIMESTAMPTZ NOT NULL,
    consumed_at      TIMESTAMPTZ,
    -- sha256 of shop + address + normalised basket (2026-10-30). The unique
    -- partial index below is what makes a retried quote_order safe.
    request_hash     TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX order_quotes_user_created_idx
    ON public.order_quotes(user_id, created_at DESC);

CREATE INDEX order_quotes_expiry_idx
    ON public.order_quotes(expires_at);

CREATE UNIQUE INDEX order_quotes_request_hash_idx
    ON public.order_quotes(user_id, request_hash)
    WHERE request_hash IS NOT NULL AND consumed_at IS NULL;

ALTER TABLE public.order_quotes ENABLE ROW LEVEL SECURITY;

-- Writes are service_role only: the server owns price computation and expiry.
CREATE POLICY "customer selects own quotes" ON public.order_quotes
    FOR SELECT USING (auth.uid() = user_id);

-- Orders: MCP indexes + the customer's read policy (2026-10-26_mcp.sql §5).
CREATE INDEX orders_customer_user_created_idx
    ON public.orders(customer_user_id, created_at DESC)
    WHERE customer_user_id IS NOT NULL;

CREATE UNIQUE INDEX orders_quote_id_key
    ON public.orders(quote_id)
    WHERE quote_id IS NOT NULL;

CREATE POLICY "customer selects own mcp orders" ON public.orders
    FOR SELECT USING (auth.uid() = customer_user_id);

-- Nearby-search support indexes (2026-11-01_mcp_nearby_search.sql).
CREATE INDEX business_profiles_mcp_enabled_idx
    ON public.business_profiles(mcp_enabled)
    WHERE mcp_enabled = true;

CREATE INDEX business_profiles_store_bbox_idx
    ON public.business_profiles (store_lat, store_lng)
    WHERE mcp_enabled = true;

CREATE INDEX products_user_name_idx
    ON public.products (user_id, lower(name));

-- ---------------------------------------------------------------------------
-- 11d. Mobile push tokens + admin push log (2026-12-05_mobile_push_tokens.sql)
-- ---------------------------------------------------------------------------
CREATE TABLE public.user_push_tokens (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    fcm_token    TEXT NOT NULL UNIQUE,
    platform     TEXT NOT NULL DEFAULT 'android',
    device_model TEXT,
    os_version   TEXT,
    app_version  TEXT,
    install_id   TEXT,
    is_active    BOOLEAN NOT NULL DEFAULT true,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX idx_user_push_tokens_user_id
    ON public.user_push_tokens(user_id);

CREATE INDEX idx_user_push_tokens_active
    ON public.user_push_tokens(is_active)
    WHERE is_active = true;

ALTER TABLE public.user_push_tokens ENABLE ROW LEVEL SECURITY;

CREATE POLICY "owner selects own push tokens" ON public.user_push_tokens
    FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "owner inserts own push tokens" ON public.user_push_tokens
    FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner updates own push tokens" ON public.user_push_tokens
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
CREATE POLICY "owner deletes own push tokens" ON public.user_push_tokens
    FOR DELETE USING (auth.uid() = user_id);

-- Service-role only log of admin broadcasts / pushes: RLS on, no policies.
CREATE TABLE public.admin_push_logs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title         TEXT NOT NULL,
    body          TEXT NOT NULL,
    target_scope  TEXT NOT NULL,
    target_count  INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    sent_at       TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.admin_push_logs ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 11e. Email-confirmation RPC (email_confirmation.sql; in-chain copy at
--      2026-12-10_mcp_email_confirmation_rpc.sql). Service role only.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 11f. Quote expiry sweep — FINAL form (2026-12-10_quote_expiry_sweep.sql
--      supersedes the 24-hour grace in 2026-10-26_mcp.sql §7).
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 11g. Nearby search RPCs (2026-11-01_mcp_nearby_search.sql, verbatim) and
--      the placement RPC (2026-10-31 shape + Batch 4 stock decrement).
--      Both groups are service-role only: they return merchant identifiers
--      and coordinates no customer token may call for directly.
-- ---------------------------------------------------------------------------


CREATE OR REPLACE FUNCTION public.mcp_find_shops(
    p_lat double precision,
    p_lng double precision,
    p_radius_km double precision DEFAULT 5,
    p_query text DEFAULT NULL,
    p_limit integer DEFAULT 10,
    -- The out-of-range message needs "how far is the nearest shop", which is a
    -- different question from "which shops deliver here". Without this flag the
    -- radius filter also applies to the probe and the answer is always empty.
    p_ignore_radius boolean DEFAULT false
)
RETURNS TABLE (
    shop_id text,
    user_id uuid,
    name text,
    latitude double precision,
    longitude double precision,
    distance_km double precision,
    delivery_radius_km double precision,
    item_count bigint,
    orders_paused boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH bbox AS (
        SELECT
            p_lat AS lat,
            p_lng AS lng,
            -- 1 degree of latitude is ~111 km; the longitude degree shrinks with
            -- the cosine of the latitude. Both are widened by 1 % so a point on
            -- the edge of the circle is never dropped by rounding.
            (p_radius_km / 111.045) * 1.01 AS dlat,
            (p_radius_km / (111.045 * GREATEST(cos(radians(p_lat)), 0.01))) * 1.01 AS dlng
    ),
    candidates AS (
        SELECT
            b.public_shop_id,
            b.user_id,
            b.store_name,
            b.store_lat,
            b.store_lng,
            b.delivery_radius_km,
            b.orders_paused,
            2 * 6371 * asin(sqrt(
                power(sin(radians((b.store_lat - bbox.lat) / 2)), 2) +
                cos(radians(bbox.lat)) * cos(radians(b.store_lat)) *
                power(sin(radians((b.store_lng - bbox.lng) / 2)), 2)
            )) AS distance_km
        FROM public.business_profiles b
        CROSS JOIN bbox
        WHERE b.mcp_enabled = true
          -- A paused shop cannot accept an order, and discovery that offers one
          -- is worse than discovery that omits it: the customer would build a
          -- basket the shop will refuse. (mcp_search_nearby_products filters the
          -- same way; a "closed" hint belongs to get_shop, not to a list.)
          AND b.orders_paused = false
          AND b.store_lat IS NOT NULL
          AND b.store_lng IS NOT NULL
          -- An IP-approximate position cannot be trusted to rank a delivery.
          AND COALESCE(b.store_location_source, '') <> 'ip_approximate'
          AND b.store_lat BETWEEN bbox.lat - bbox.dlat AND bbox.lat + bbox.dlat
          AND b.store_lng BETWEEN bbox.lng - bbox.dlng AND bbox.lng + bbox.dlng
    )
    SELECT
        c.public_shop_id,
        c.user_id,
        c.store_name,
        c.store_lat,
        c.store_lng,
        c.distance_km,
        c.delivery_radius_km,
        counts.item_count,
        c.orders_paused
    FROM candidates c
    LEFT JOIN LATERAL (
        SELECT count(*) AS item_count FROM public.products p WHERE p.user_id = c.user_id
    ) counts ON true
    WHERE (p_ignore_radius OR c.distance_km <= LEAST(c.delivery_radius_km, p_radius_km))
      AND counts.item_count > 0
      AND (p_query IS NULL OR c.store_name ILIKE '%' || p_query || '%')
    ORDER BY c.distance_km ASC, counts.item_count DESC, c.public_shop_id ASC
    LIMIT GREATEST(1, LEAST(p_limit, 50));
$$;

CREATE OR REPLACE FUNCTION public.mcp_search_nearby_products(
    p_lat double precision,
    p_lng double precision,
    p_radius_km double precision DEFAULT 5,
    p_tokens text[] DEFAULT NULL,
    p_limit integer DEFAULT 40
)
RETURNS TABLE (
    shop_id text,
    user_id uuid,
    name text,
    latitude double precision,
    longitude double precision,
    distance_km double precision,
    product_id text,
    product_name text,
    price text,
    unit text,
    stock integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH bbox AS (
        SELECT
            p_lat AS lat,
            p_lng AS lng,
            (p_radius_km / 111.045) * 1.01 AS dlat,
            (p_radius_km / (111.045 * GREATEST(cos(radians(p_lat)), 0.01))) * 1.01 AS dlng
    ),
    shops AS (
        SELECT
            b.public_shop_id,
            b.user_id,
            b.store_name,
            b.store_lat,
            b.store_lng,
            b.delivery_radius_km,
            2 * 6371 * asin(sqrt(
                power(sin(radians((b.store_lat - bbox.lat) / 2)), 2) +
                cos(radians(bbox.lat)) * cos(radians(b.store_lat)) *
                power(sin(radians((b.store_lng - bbox.lng) / 2)), 2)
            )) AS distance_km
        FROM public.business_profiles b
        CROSS JOIN bbox
        WHERE b.mcp_enabled = true
          AND b.orders_paused = false
          AND b.store_lat IS NOT NULL
          AND b.store_lng IS NOT NULL
          AND COALESCE(b.store_location_source, '') <> 'ip_approximate'
          AND b.store_lat BETWEEN bbox.lat - bbox.dlat AND bbox.lat + bbox.dlat
          AND b.store_lng BETWEEN bbox.lng - bbox.dlng AND bbox.lng + bbox.dlng
    )
    SELECT
        s.public_shop_id,
        s.user_id,
        s.store_name,
        s.store_lat,
        s.store_lng,
        s.distance_km,
        p.external_id,
        p.name,
        p.price,
        p.stock_unit,
        p.stock
    FROM shops s
    JOIN public.products p ON p.user_id = s.user_id
    WHERE s.distance_km <= LEAST(s.delivery_radius_km, p_radius_km)
      AND p.stock > 0
      AND (
          p_tokens IS NULL
          OR cardinality(p_tokens) = 0
          -- ANY token (OR). The tokens are alias alternatives — "soap" and
          -- "sabun" describe the same shelf item — so requiring all of them would
          -- match nothing. Ranking inside one shop stays in mcp/catalog.js, where
          -- a multi-word query can be scored properly.
          OR EXISTS (
              SELECT 1 FROM unnest(p_tokens) AS token
              WHERE trim(token) <> '' AND p.name ILIKE '%' || trim(token) || '%'
          )
      )
    ORDER BY s.distance_km ASC, p.name ASC
    LIMIT GREATEST(1, LEAST(p_limit, 100));
$$;

REVOKE ALL ON FUNCTION public.mcp_find_shops(double precision, double precision, double precision, text, integer, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mcp_search_nearby_products(double precision, double precision, double precision, text[], integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_find_shops(double precision, double precision, double precision, text, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.mcp_search_nearby_products(double precision, double precision, double precision, text[], integer) TO service_role;

-- ---------------------------------------------------------------------------
-- 11h. Server-only column + MCP-channel guards (Batch 4 migrations
--      2026-12-10_mcp_server_only_columns_guard.sql and
--      2026-12-10_mcp_order_forgery_and_stock.sql §2, verbatim).
-- ---------------------------------------------------------------------------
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

CREATE OR REPLACE FUNCTION public.guard_mcp_order_channel()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_role text := auth.role();
BEGIN
    IF NEW.channel = 'mcp' THEN
        IF v_role = 'service_role'
           OR current_user = 'service_role'
           OR (v_role IS NULL AND current_user NOT IN ('anon', 'authenticated'))
        THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'mcp_channel_service_only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_mcp_order_channel() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_mcp_order_channel() TO anon, authenticated, service_role;

DROP TRIGGER IF EXISTS orders_mcp_channel_guard ON public.orders;
CREATE TRIGGER orders_mcp_channel_guard
    BEFORE INSERT ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.guard_mcp_order_channel();

CREATE OR REPLACE FUNCTION public.mcp_place_order(
    p_quote_id UUID,
    p_user_id UUID,
    p_external_id TEXT
)
RETURNS public.orders
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    q public.order_quotes;
    existing public.orders;
    created public.orders;
    addr JSONB;
    customer JSONB;
    prod RECORD;
    requested INTEGER;
    line_count INTEGER;
    found_count INTEGER;
BEGIN
    SELECT * INTO q
    FROM public.order_quotes
    WHERE id = p_quote_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'quote_not_found' USING ERRCODE = 'P0001';
    END IF;

    IF q.user_id <> p_user_id THEN
        RAISE EXCEPTION 'quote_not_owned' USING ERRCODE = 'P0001';
    END IF;

    -- Idempotent retry: the quote was consumed, return the order it produced.
    -- This returns BEFORE the stock block, so a replay never decrements twice.
    IF q.consumed_at IS NOT NULL THEN
        SELECT * INTO existing FROM public.orders WHERE quote_id = p_quote_id;
        IF FOUND THEN
            RETURN existing;
        END IF;
        RAISE EXCEPTION 'quote_already_used' USING ERRCODE = 'P0001';
    END IF;

    IF q.expires_at <= now() THEN
        RAISE EXCEPTION 'quote_expired' USING ERRCODE = 'P0001';
    END IF;

    -- Stock: lock the quoted products in id order (one global lock order for
    -- every placement, so concurrent orders cannot deadlock), verify, decrement.
    -- Quantities are aggregated per productId defensively: buildQuote already
    -- merges duplicates, but a hand-written quote row must not double-sell.
    SELECT COUNT(DISTINCT COALESCE(item->>'productId', item->>'product_id'))
    INTO line_count
    FROM jsonb_array_elements(q.items) AS item;

    SELECT COUNT(*)
    INTO found_count
    FROM public.products p
    WHERE p.user_id = q.shop_user_id
      AND p.external_id IN (
          SELECT DISTINCT COALESCE(item->>'productId', item->>'product_id')
          FROM jsonb_array_elements(q.items) AS item
      );

    IF found_count <> line_count THEN
        RAISE EXCEPTION 'product_not_found' USING ERRCODE = 'P0001';
    END IF;

    FOR prod IN
        SELECT p.id, p.external_id, p.stock
        FROM public.products p
        WHERE p.user_id = q.shop_user_id
          AND p.external_id IN (
              SELECT DISTINCT COALESCE(item->>'productId', item->>'product_id')
              FROM jsonb_array_elements(q.items) AS item
          )
        ORDER BY p.id
        FOR UPDATE
    LOOP
        SELECT COALESCE(SUM(CASE WHEN COALESCE(item->>'productId', item->>'product_id') = prod.external_id THEN (item->>'quantity')::integer ELSE 0 END), 0)::integer
        INTO requested
        FROM jsonb_array_elements(q.items) AS item;

        IF requested > prod.stock THEN
            RAISE EXCEPTION 'insufficient_stock' USING ERRCODE = 'P0001';
        END IF;

        IF requested > 0 THEN
            UPDATE public.products
            SET stock = stock - requested,
                updated_at = now()
            WHERE id = prod.id;
        END IF;
    END LOOP;

    addr := q.address_snapshot;
    customer := jsonb_build_object(
        'name', COALESCE(addr->>'name', 'Customer'),
        'whatsappNumber', COALESCE(addr->>'phone', ''),
        'address', COALESCE(addr->>'address', ''),
        'mapsUrl', addr->>'mapsUrl',
        'location', jsonb_build_object(
            'latitude', (addr->>'lat')::DOUBLE PRECISION,
            'longitude', (addr->>'lng')::DOUBLE PRECISION,
            'mapsUrl', addr->>'mapsUrl'
        ),
        'latitude', (addr->>'lat')::DOUBLE PRECISION,
        'longitude', (addr->>'lng')::DOUBLE PRECISION
    );

    INSERT INTO public.orders (
        user_id, external_id, customer, items, total, payment_method,
        customer_phone, customer_name, delivery_address, notes, status,
        customer_user_id, channel, quote_id, created_at, updated_at
    ) VALUES (
        q.shop_user_id, p_external_id, customer, q.items, q.total, q.payment_method,
        addr->>'phone', COALESCE(addr->>'name', 'Customer'), addr->>'address',
        q.notes, 'NEW', p_user_id, 'mcp', q.id, now(), now()
    )
    RETURNING * INTO created;

    UPDATE public.order_quotes SET consumed_at = now() WHERE id = q.id;

    RETURN created;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_place_order(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mcp_place_order(UUID, UUID, TEXT) TO service_role;
