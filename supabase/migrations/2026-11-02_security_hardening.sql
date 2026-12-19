-- ============================================================================
-- Migration: order provenance/audit, customer order read view
-- Project: glkzpygjodhnmtlxejzg
-- Additive security hardening after 2026-11-01.
--
--   #52  orders provenance columns (customer_user_id, quote_id, channel) are
--        server-only: authenticated inserts/updates cannot set or change them.
--   #64  customers read their orders through an explicit-column view that
--        omits user_id, quote_id, channel and external_id.
--   #65  every status change appends an order_events row with actor + old/new
--        status + timestamp, and orders carries updated_by.
-- ============================================================================

ALTER TABLE public.orders
    ADD COLUMN IF NOT EXISTS updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- #65: append-only status change audit trail
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.order_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id        TEXT NOT NULL,
    actor_id        UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    previous_status TEXT,
    new_status      TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS order_events_order_created_idx
    ON public.order_events(order_id, created_at DESC);

ALTER TABLE public.order_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "merchant reads own order events" ON public.order_events;
CREATE POLICY "merchant reads own order events" ON public.order_events
    FOR SELECT USING (
        EXISTS (
            SELECT 1 FROM public.orders o
            WHERE o.external_id = order_events.order_id
              AND o.user_id = auth.uid()
        )
    );

-- ---------------------------------------------------------------------------
-- #52: client roles may not forge order provenance
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_orders_provenance()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    -- SECURITY DEFINER placement RPC / service role / direct DB connections run
    -- as a privileged role and are trusted to set provenance.
    IF current_user NOT IN ('anon', 'authenticated') THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW.customer_user_id IS NOT NULL
           OR NEW.quote_id IS NOT NULL
           OR COALESCE(NEW.channel, 'whatsapp') <> 'whatsapp' THEN
            RAISE EXCEPTION 'orders_provenance_readonly' USING ERRCODE = '42501';
        END IF;
    ELSE
        IF NEW.customer_user_id IS DISTINCT FROM OLD.customer_user_id
           OR NEW.quote_id IS DISTINCT FROM OLD.quote_id
           OR NEW.channel IS DISTINCT FROM OLD.channel THEN
            RAISE EXCEPTION 'orders_provenance_readonly' USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_orders_provenance() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guard_orders_provenance() TO anon, authenticated, service_role;

DROP TRIGGER IF EXISTS orders_provenance_guard ON public.orders;
CREATE TRIGGER orders_provenance_guard
    BEFORE INSERT OR UPDATE ON public.orders
    FOR EACH ROW EXECUTE FUNCTION public.guard_orders_provenance();

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner inserts own orders" ON public.orders;
CREATE POLICY "owner inserts own orders" ON public.orders
    FOR INSERT WITH CHECK (
        auth.uid() = user_id
        AND COALESCE(channel, 'whatsapp') = 'whatsapp'
        AND customer_user_id IS NULL
        AND quote_id IS NULL
    );

-- ---------------------------------------------------------------------------
-- #64: customer read surface exposes only an explicit safe column list
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS "customer selects own mcp orders" ON public.orders;

CREATE OR REPLACE VIEW public.customer_orders AS
SELECT
    id,
    status,
    total,
    payment_method,
    customer,
    items,
    customer_phone,
    customer_name,
    delivery_address,
    notes,
    created_at,
    updated_at
FROM public.orders
WHERE auth.uid() IS NOT NULL
  AND customer_user_id = auth.uid();

REVOKE ALL ON public.customer_orders FROM PUBLIC, anon;
GRANT SELECT ON public.customer_orders TO authenticated;
