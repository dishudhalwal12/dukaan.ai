/**
 * Supabase Edge Function: capture-session
 *
 * Writes one `device_sessions` row per app load, filling in the block a browser
 * cannot know: the caller's IP (hashed, never stored) and the geography derived
 * from it.
 *
 * The caller is authenticated with their own token (anon client + getUser),
 * and `user_id` is taken from that verified identity — never from the body —
 * so a caller cannot file a session under another shop. The WRITE itself uses
 * the service role (Batch 4, H-M6): the ip-derived / client_ip_hash block and
 * captured_by are server-only columns, and the provenance trigger on
 * device_sessions strips them from any authenticated-role write. Using the
 * service key here is safe precisely because authentication already happened
 * above and the only identity in the row is the verified token's.
 *
 * The request body is untrusted and is filtered to the client-owned columns
 * before it reaches the table. Writes are throttled per verified user.
 *
 * Deploy:  supabase functions deploy capture-session
 * No secrets to set — SUPABASE_URL, SUPABASE_ANON_KEY and
 * SUPABASE_SERVICE_ROLE_KEY are injected by the platform.
 */

import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  buildServerFields,
  createUserWindowLimiter,
  extractClientIp,
  lookupIpGeo,
  pickSessionColumns,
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

// Per-verified-user throttle (Batch 4): a session is one row per app load, so
// 30/min is generous headroom that still stops a token flooding the table
// (and the ip-api lookup behind it). In-memory per warm instance, capped.
const rateLimited = createUserWindowLimiter({ maxPerWindow: 30, windowMs: 60_000, maxKeys: 5000 });

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS_HEADERS });
  }
  if (request.method !== 'POST') {
    return json({ error: 'method not allowed' }, 405);
  }

  const authorization = request.headers.get('Authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) {
    return json({ error: 'missing bearer token' }, 401);
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!supabaseUrl || !anonKey) {
    return json({ error: 'edge function is not configured' }, 500);
  }

  const supabase = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: userData, error: authError } = await supabase.auth.getUser();
  if (authError || !userData?.user) {
    return json({ error: 'unauthorized' }, 401);
  }

  if (rateLimited(userData.user.id)) {
    return json({ error: 'too many requests' }, 429);
  }

  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceRoleKey) {
    return json({ error: 'edge function is not configured' }, 500);
  }
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return json({ error: 'invalid json body' }, 400);
  }

  const session = pickSessionColumns((payload as { session?: unknown })?.session);
  if (typeof session.session_id !== 'string' || session.session_id.length === 0) {
    return json({ error: 'session_id is required' }, 400);
  }

  const serverFields = await buildServerFields(extractClientIp(request.headers), lookupIpGeo);

  const { error: writeError } = await admin.from('device_sessions').upsert(
    {
      ...session,
      ...serverFields,
      user_id: userData.user.id,
      captured_by: 'edge_function',
    },
    { onConflict: 'user_id,session_id' },
  );

  if (writeError) {
    // Raw PostgREST text (constraint names, column lists) is an operator
    // detail; the collector only needs to know the save did not land.
    console.warn('capture-session write failed:', writeError.message);
    return json({ error: 'could not save session' }, 400);
  }

  return json({ ok: true, captured_by: 'edge_function' });
});
