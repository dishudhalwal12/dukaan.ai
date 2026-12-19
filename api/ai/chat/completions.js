/**
 * Vercel serverless twin of the bot's AI proxy (`whatsapp/server.js` →
 * POST /api/ai/chat/completions), so the deployed web app's model calls —
 * dashboard insights and the onboarding questionnaire — work with no ngrok
 * tunnel and no always-on laptop. The WhatsApp bot routes (orders, catalog
 * sync, /events) still need the bot; this file only replaces the proxy hop.
 *
 * It reuses the bot's own pure helpers (`whatsapp/aiProxy.js` for payload
 * sanitising, model choice and upstream candidates; `whatsapp/apiAuth.js`
 * for Supabase token verification) so the two deployments cannot drift:
 * same key custody (server env only, never the bundle), same caller-model
 * and caller-key stripping, same `data_collection` policy, same per-account
 * daily quota, same billing-field redaction on the way back.
 *
 * Required Vercel project env vars (Production): one provider key
 * (OPENCODE_API_KEY and/or OPENROUTER_API_KEY, optionally GROQ_API_KEY),
 * SUPABASE_URL and SUPABASE_SERVICE_KEY. See .env.example.
 */
import { createApiAuth } from '../../../whatsapp/apiAuth.js';
import {
  AI_UPSTREAM_TIMEOUT_MS,
  buildAiCandidateRequests,
  createDailyAiQuotaLimiter,
  sanitizeAiProxyBody,
  sanitizeAiRawText,
  sanitizeAiSseLine,
} from '../../../whatsapp/aiProxy.js';

export const config = { maxDuration: 60 };

/** Bound on a streamed upstream that goes quiet mid-answer (bot parity). */
export const AI_SSE_IDLE_TIMEOUT_MS = 30_000;

function supabaseConfig(env) {
  const url = String(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(
    env.SUPABASE_SERVICE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '',
  ).trim();
  // Token verification only needs a valid project key as `apikey`; the
  // service key is preferred because the quota check below reads
  // business_profiles, which RLS keeps away from the anon role.
  const verifyKey =
    serviceKey ||
    String(env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_ANON_KEY || '').trim();
  return { url, serviceKey, verifyKey };
}

function isNewSupabaseApiKey(key) {
  return typeof key === 'string' && (key.startsWith('sb_secret_') || key.startsWith('sb_publishable_'));
}

/** Bot parity: verified = a business_profiles row exists (dukanCloud.js). */
async function lookupHasBusinessProfile(env, fetchImpl, userId) {
  const { url, serviceKey } = supabaseConfig(env);
  if (!url || !serviceKey || !userId) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetchImpl(
      `${url}/rest/v1/business_profiles?select=user_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          ...(isNewSupabaseApiKey(serviceKey) ? {} : { Authorization: `Bearer ${serviceKey}` }),
          Accept: 'application/json',
        },
        signal: ctrl.signal,
      },
    );
    if (!res.ok) return null;
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function bearerToken(headerValue) {
  const m = /^\s*Bearer\s+(.+?)\s*$/i.exec(String(headerValue == null ? '' : headerValue));
  return m ? m[1] : '';
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.trim() ? JSON.parse(raw) : {};
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.headersSent) return;
  res.statusCode = status;
  if (typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
  }
  res.end(JSON.stringify(payload));
}

export function createAiProxyHandler({ env = process.env, fetchImpl = globalThis.fetch, verifyToken } = {}) {
  const { url: supabaseUrl, verifyKey } = supabaseConfig(env);
  const auth =
    typeof verifyToken === 'function'
      ? null
      : createApiAuth({ supabaseUrl, supabaseKey: verifyKey, fetchImpl });
  const operators = new Set(
    String(env.OPERATOR_USER_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const checkQuota = createDailyAiQuotaLimiter({
    env,
    isVerifiedAccount: (userId) => lookupHasBusinessProfile(env, fetchImpl, userId),
  });

  return async function aiProxyHandler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.statusCode = 204;
      if (typeof res.setHeader === 'function') {
        res.setHeader('Allow', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      }
      res.end();
      return;
    }
    if (method !== 'POST') {
      if (typeof res.setHeader === 'function') res.setHeader('Allow', 'POST, OPTIONS');
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    if (!verifyToken && (!supabaseUrl || !verifyKey)) {
      console.error('[AI Proxy] Supabase env not configured on this deployment (SUPABASE_URL / SUPABASE_SERVICE_KEY)');
      return sendJson(res, 503, { error: 'ai_not_configured' });
    }
    const token = bearerToken(req.headers?.authorization || req.headers?.Authorization);
    if (!token) return sendJson(res, 401, { error: 'unauthorized' });
    let userId = null;
    try {
      userId = typeof verifyToken === 'function' ? await verifyToken(token) : await auth.verify(token, { bypassCache: true });
    } catch {
      userId = null;
    }
    if (!userId) return sendJson(res, 401, { error: 'unauthorized' });

    let parsedBody;
    try {
      parsedBody = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_ai_payload' });
    }
    const sanitized = sanitizeAiProxyBody(parsedBody);
    if (!sanitized.ok) return sendJson(res, 400, { error: sanitized.error });

    const quota = await checkQuota({ userId, isOperator: operators.has(userId) });
    if (!quota.allowed) {
      if (typeof res.setHeader === 'function') res.setHeader('Retry-After', String(quota.retryAfterSec));
      return sendJson(res, 429, { error: 'daily_ai_quota_exceeded', limit: quota.limit });
    }

    if (!env.OPENCODE_API_KEY && !env.OPENROUTER_API_KEY && !env.GROQ_API_KEY) {
      console.error('[AI Proxy] no provider key configured (OPENCODE_API_KEY / OPENROUTER_API_KEY / GROQ_API_KEY)');
      return sendJson(res, 503, { error: 'ai_not_configured' });
    }

    const host = req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost';
    const clientCtrl = new AbortController();
    const onClientClose = () => { try { clientCtrl.abort(); } catch {} };
    if (typeof res.once === 'function') res.once('close', onClientClose);

    const candidates = buildAiCandidateRequests({
      body: sanitized.body,
      env,
      referer: `https://${host}`,
      title: 'Dukaan.AI',
      sessionId: `pos-${userId}`,
      signal: clientCtrl.signal,
    });
    if (candidates.length === 0) {
      if (typeof res.off === 'function') res.off('close', onClientClose);
      return sendJson(res, 503, { error: 'ai_not_configured' });
    }

    let lastStatus = 502;
    let lastText = '';
    let lastContentType = 'application/json';

    try {
      for (const candidate of candidates) {
        if (clientCtrl.signal.aborted) break;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(new Error('AI upstream timeout')), AI_UPSTREAM_TIMEOUT_MS);
        timer.unref?.();
        const onClientAbort = () => { try { ctrl.abort(clientCtrl.signal.reason); } catch {} };
        if (clientCtrl.signal.aborted) onClientAbort();
        else clientCtrl.signal.addEventListener('abort', onClientAbort, { once: true });

        try {
          const upstream = await fetchImpl(candidate.url, { ...candidate.init, signal: ctrl.signal });
          const contentType = upstream.headers?.get?.('content-type') || 'application/json';

          if (sanitized.body.stream && upstream.ok && upstream.body) {
            res.statusCode = upstream.status;
            if (typeof res.setHeader === 'function') {
              res.setHeader('Content-Type', contentType);
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('X-Accel-Buffering', 'no');
            }
            // Headers arrived inside the deadline; the body is bounded by
            // the client-disconnect abort and the idle timer below.
            clearTimeout(timer);
            await pipeSseBody(upstream.body, res, ctrl);
            return;
          }

          const rawText = await upstream.text();
          if (upstream.ok) {
            let hasUsableContent = true;
            try {
              const parsed = JSON.parse(rawText);
              const content = parsed?.choices?.[0]?.message?.content;
              if (typeof content === 'string' && !content.trim()) hasUsableContent = false;
            } catch {
              // Non-JSON ok response is passed through as-is (bot parity).
            }
            if (hasUsableContent) {
              res.statusCode = upstream.status;
              if (typeof res.setHeader === 'function') res.setHeader('Content-Type', contentType);
              res.end(sanitizeAiRawText(rawText));
              return;
            }
            console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) returned empty content; trying fallback.`);
            lastStatus = 502;
            lastText = sanitizeAiRawText(rawText);
            lastContentType = contentType;
            continue;
          }

          console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) HTTP ${upstream.status}`);
          lastStatus = upstream.status;
          lastText = sanitizeAiRawText(rawText);
          lastContentType = contentType;
        } catch (err) {
          console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) failed:`, err?.message || err);
          if (clientCtrl.signal.aborted) break;
        } finally {
          clearTimeout(timer);
          clientCtrl.signal.removeEventListener?.('abort', onClientAbort);
        }
      }
    } finally {
      if (typeof res.off === 'function') res.off('close', onClientClose);
    }

    if (!res.headersSent && !res.writableEnded) {
      res.statusCode = lastStatus;
      if (lastText) {
        if (typeof res.setHeader === 'function') res.setHeader('Content-Type', lastContentType);
        res.end(lastText);
      } else {
        sendJson(res, lastStatus, { error: 'ai_upstream_failed' });
      }
    }
  };
}

/** Relay an upstream SSE body line-by-line (billing redaction), idle-bounded. */
async function pipeSseBody(body, res, ctrl) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let idleTimer = null;
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      console.warn(`[AI Proxy] stream idle for ${AI_SSE_IDLE_TIMEOUT_MS}ms; aborting upstream`);
      try { ctrl.abort(new Error('AI upstream stream idle timeout')); } catch {}
      if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch {} }
    }, AI_SSE_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };
  const flushLines = (final) => {
    const parts = buf.split('\n');
    buf = final ? '' : (parts.pop() ?? '');
    const lines = final ? parts : parts;
    for (const line of lines) {
      if (line && !res.writableEnded) res.write(`${sanitizeAiSseLine(line)}\n`);
    }
  };
  armIdleTimer();
  try {
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdleTimer();
        buf += decoder.decode(value, { stream: true });
        flushLines(false);
        if (res.writableEnded) { try { ctrl.abort(); } catch {} break; }
      }
      buf += decoder.decode();
    } else {
      for await (const chunk of body) {
        armIdleTimer();
        buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
        flushLines(false);
        if (res.writableEnded) { try { ctrl.abort(); } catch {} break; }
      }
      buf += decoder.decode();
    }
    flushLines(true);
  } catch (err) {
    console.warn('[AI Proxy] stream error:', err?.message || err);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (!res.writableEnded) { try { res.end(); } catch {} }
  }
}

const defaultHandler = createAiProxyHandler();

export default async function aiChatCompletions(req, res) {
  try {
    await defaultHandler(req, res);
  } catch (error) {
    console.error('[AI Proxy] unhandled failure:', error?.message || error);
    sendJson(res, 500, { error: 'ai_proxy_error' });
  }
}
