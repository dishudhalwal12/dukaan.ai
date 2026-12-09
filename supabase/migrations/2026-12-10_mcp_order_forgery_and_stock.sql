-- ============================================================================
-- Migration: forged-MCP-order guard (H-M1) + stock decrement at placement (H-M2)
-- Project: glkzpygjodhnmtlxejzg
-- Batch 4 (bug audit 2026-12-10). Runs after 2026-10-31_order_customer_mapsurl.sql.
-- Does NOT depend on the other 2026-12-10 migrations (shop_upi_id, quote_expiry_sweep).
--
-- H-M1 WHY
-- The `orders` INSERT policy only checked the shop owner (auth.uid() = user_id),
-- so any authenticated user who owned a shop could insert channel='mcp' rows
-- attributed to ANY customer (customer_user_id unconstrained): forged orders in
-- the victim's list_orders, and the victim's hourly order limits burned.
--
-- WHAT CHANGES
--   1. The owner INSERT policy gains `AND channel <> 'mcp'`. MCP orders are
--      written only by public.mcp_place_order (SECURITY DEFINER, service role),
--      which bypasses RLS. UPDATE/SELECT policies are untouched.
--   2. A BEFORE INSERT trigger rejects channel='mcp' unless the request arrived
--      with the service role. auth.role() is the JWT role claim PostgREST sets
--      per request ('anon' / 'authenticated' / 'service_role'); inside the
--      SECURITY DEFINER RPC the GUC still carries the CALLER's role, so the
--      legitimate service-role call passes while a direct authenticated insert
--      (even one that somehow slipped past the policy, e.g. via a definer
--      helper owned by a non-service role) is refused. A NULL auth.role() with
--      a non-anon/authenticated current_user is a direct database connection
--      (dashboard SQL editor), which is trusted by definition and allowed.
--
-- H-M2 WHY
-- mcp_place_order never touched products.stock: stock was checked at quote time
-- only, so the last unit could be sold to every customer with a live quote.
--
-- WHAT CHANGES
-- The function now, after the consumed/expired checks and BEFORE inserting the
-- order: locks the quoted product rows FOR UPDATE in product-id order (a single
-- global order, so two concurrent placements cannot deadlock), verifies
-- stock >= aggregated quantity per line, and decrements products.stock. Any
-- shortage raises 'insufficient_stock' (ERRCODE P0001, the existing error shape
-- of this function) and the whole statement rolls back — no order, no decrement,
-- quote stays unconsumed. The already-consumed replay path returns BEFORE this
-- block, so a retry can never decrement twice.
--
-- OWNERSHIP NOTE (read before touching the POS stock rule):
-- For channel='mcp' the decrement now happens HERE, at placement (status NEW).
-- The POS lifecycle rule (src/utils/stockTransitions.ts, Batch 1) deducts at
-- NEW -> PREPARING for every channel. Until the frontend exempts channel='mcp'
-- from that accept-time deduction, an MCP order accepted in the POS would be
-- deducted twice. That exemption is frontend scope (src/**), outside Batch 4;
-- it MUST land with/before this migration reaches production traffic, or the
-- POS accept path for MCP orders must be verified to skip. Rejecting an MCP
-- order in the POS restores only the accept-time deduction (+1), leaving the
-- placement deduction in place — another reason the exemption is required.
--
-- NON-DESTRUCTIVE. Idempotent: the policy is dropped/recreated, the trigger
-- function is CREATE OR REPLACE, and the RPC is CREATE OR REPLACE.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Orders INSERT policy: owners may insert their own non-MCP orders only.
-- ---------------------------------------------------------------------------
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner inserts own orders" ON public.orders;
CREATE POLICY "owner inserts own orders" ON public.orders
    FOR INSERT WITH CHECK (auth.uid() = user_id AND channel <> 'mcp');

-- ---------------------------------------------------------------------------
-- 2. Trigger: channel='mcp' is service-role only, whatever the policy stack says.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 3. mcp_place_order: mapsUrl shape (2026-10-31) + stock decrement (H-M2).
--    Identical to 2026-10-31 apart from the stock block and search_path = ''
--    (every object below is schema-qualified).
-- ---------------------------------------------------------------------------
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
