-- ============================================================================
-- Migration: Mobile FCM Push Tokens & Admin Push Logs
-- NON-DESTRUCTIVE and IDEMPOTENT.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_push_tokens (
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

CREATE INDEX IF NOT EXISTS idx_user_push_tokens_user_id
    ON public.user_push_tokens(user_id);

CREATE INDEX IF NOT EXISTS idx_user_push_tokens_active
    ON public.user_push_tokens(is_active)
    WHERE is_active = true;

ALTER TABLE public.user_push_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "owner selects own push tokens" ON public.user_push_tokens;
CREATE POLICY "owner selects own push tokens" ON public.user_push_tokens
    FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "owner inserts own push tokens" ON public.user_push_tokens;
CREATE POLICY "owner inserts own push tokens" ON public.user_push_tokens
    FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "owner updates own push tokens" ON public.user_push_tokens;
CREATE POLICY "owner updates own push tokens" ON public.user_push_tokens
    FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "owner deletes own push tokens" ON public.user_push_tokens;
CREATE POLICY "owner deletes own push tokens" ON public.user_push_tokens
    FOR DELETE USING (auth.uid() = user_id);

-- Service-role only log of admin broadcasts / pushes
CREATE TABLE IF NOT EXISTS public.admin_push_logs (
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
