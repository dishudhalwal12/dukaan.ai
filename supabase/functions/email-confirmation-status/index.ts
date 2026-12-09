/**
 * Supabase Edge Function: email-confirmation-status
 *
 * Answers one bit — "has this email been confirmed?" — so a device that is
 * waiting on a confirmation can finish its sign-in without the confirmation
 * link ever being opened in that device's browser.
 *
 * ## Why this endpoint exists
 *
 * The email link lands in whichever browser the mail client picks (Gmail's
 * in-app webview, Chrome, a second device). The session it creates lives in
 * that browser's storage and is invisible everywhere else, and there is no
 * client-side API for "is this address confirmed yet" — an unconfirmed user has
 * no session, and `auth.users` is not exposed to PostgREST. So the answer has to
 * come from the server, and it has to be reachable without a session.
 *
 * ## What bounds the exposure
 *
 * The response is one bit and nothing else — no user id, no timestamp — but the
 * bit is real: a caller holding the public anon key can ask whether any given
 * address has a confirmed account here. That is an email enumeration oracle in
 * the technical sense, just a weak one. Three things keep it weak rather than
 * absent:
 *
 *   * the body is untrusted and is only ever passed as a parameter to a
 *     `SECURITY DEFINER` function, never interpolated into a query;
 *   * a malformed address is rejected before the database is touched;
 *   * callers are throttled by the hop the platform appended to
 *     `x-forwarded-for` (see `callerKey`), not by anything the caller supplies.
 *
 * The throttle is best-effort: it lives in one warm instance's memory and is
 * reset by a cold start, so it bounds a burst and does not prevent enumeration.
 *
 * ## Batch 4 (audit H-M4): no bearer token, on purpose
 *
 * This function previously required a bearer token whose verified email
 * matched the queried address — which made it unreachable for exactly the
 * session-less device it exists for (an unconfirmed user HAS no session, so
 * the intended caller always got 401). The decision taken in the 2026-12-10
 * fix plan is to restore the original unauthenticated design and say so
 * plainly: anyone holding the public anon key can learn whether an arbitrary
 * address has a confirmed account here. That is a weak email-enumeration
 * oracle. It is bounded, not eliminated, by one boolean in the response, a
 * shape check before any database touch, the service-role-only RPC, and the
 * capped per-IP/per-email throttle below. If enumeration ever matters, the
 * fix is a signup nonce keyed lookup — not a bigger limit.
 *
 * Deploy:  supabase functions deploy email-confirmation-status
 * Needs:   migrations/2026-12-10_mcp_email_confirmation_rpc.sql applied (the
 *          RPC; supabase/email_confirmation.sql carries the same definition).
 * Secrets: none to set — SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected
 *          by the platform. The service role is required because the RPC is
 *          revoked from anon and authenticated.
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  callerKey,
  createWindowLimiter,
  isLikelyEmail,
  normalizeEmail,
  parseConfirmedFlag,
} from './logic.ts';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

// Best-effort throttle, keyed on the hop the platform appended (see callerKey).
// One instance's memory, reset by a cold start: it bounds a burst, it does not
// prevent enumeration. The key map is capped (oldest evicted) so a caller
// spraying distinct IPs/emails cannot grow a warm instance without bound; the
// `unknown` bucket is shared by every caller with no usable forwarded-for.
const rateLimited = createWindowLimiter({ maxPerWindow: 30, windowMs: 60_000, maxKeys: 5000 });

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return json({ error: 'method not allowed' }, 405);
  }

  const caller = callerKey(request.headers.get('x-forwarded-for'));
  if (rateLimited(`ip:${caller}`)) {
    return json({ error: 'too many requests' }, 429);
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'invalid json body' }, 400);
  }

  const email = (payload as { email?: unknown })?.email;
  if (!isLikelyEmail(email)) {
    return json({ error: 'invalid email' }, 400);
  }

  const normalized = normalizeEmail(email);
  if (rateLimited(`email:${normalized}`)) {
    return json({ error: 'too many requests' }, 429);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ error: 'edge function is not configured' }, 500);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data, error } = await admin.rpc('is_email_confirmed', {
    p_email: normalized,
  });

  if (error) {
    console.warn('email-confirmation-status lookup failed:', error.message);
    return json({ error: 'lookup failed' }, 500);
  }

  return json({ confirmed: parseConfirmedFlag(data) });
});