-- ============================================================================
-- Migration: public_shop_id default widened to 64 bits (audit M4, Batch 4)
-- Project: glkzpygjodhnmtlxejzg
--
-- The 2026-10-26 default was 'shop_' || substr(md5(...), 1, 10): 10 hex chars
-- = 40 bits. Birthday collisions become plausible well before that is a
-- comforting margin for a globally-unique public identifier, and a collision
-- is a hard failure (unique index) on shop creation. The new default uses
-- 16 hex chars = 64 bits from gen_random_uuid().
--
-- Existing ids are deliberately NOT rewritten: they are already printed on
-- customer chats/cards, the unique index (business_profiles_public_shop_id_key)
-- still protects every row, and 16-hex values simply join the 10-hex space.
-- A collision on insert remains possible in principle (any random default can
-- collide); the unique index turns it into a retryable insert error rather
-- than a duplicate shop, which is the correct failure mode.
--
-- NON-DESTRUCTIVE and idempotent. Run once in the Supabase SQL Editor.
-- ============================================================================

ALTER TABLE public.business_profiles
    ALTER COLUMN public_shop_id SET DEFAULT ('shop_' || substr(md5(gen_random_uuid()::text), 1, 16));
