#!/usr/bin/env node
/**
 * Dukaan Localhost-Only Boss Admin Server (127.0.0.1:5055)
 *
 * Security invariants:
 *   1. Binds strictly to 127.0.0.1 (never 0.0.0.0).
 *   2. Rejects any socket whose remoteAddress is not loopback (403 Forbidden).
 *   3. Holds Supabase service_role + Firebase Admin credentials ONLY in memory
 *      on localhost — never exposed to the public Vite dist/ bundle or HTML.
 */

import http from 'node:http';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import {
  buildAdminFcmPayload,
  hasPersonalizationTokens,
  normalizeHexColor,
  normalizePushTab,
  renderPersonalizedText,
  resolveSoundConfig,
  resolveTemplateVariables,
  sanitizePushActions,
  validatePushMediaUpload,
} from './admin-push-helpers.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';
const PORT = 5055;
const ADMIN_IN_DOCKER = process.env.ADMIN_IN_DOCKER === '1';
const BIND_HOST = ADMIN_IN_DOCKER ? '0.0.0.0' : HOST;
const DASHBOARD_HTML_PATH = join(ROOT, 'scripts', 'admin-dashboard.html');
const LOCAL_PUSH_LOG_PATH = join(ROOT, '.work', 'admin-push-history.json');
const WHATSAPP_QR_CACHE_PATH = join(ROOT, '.work', 'whatsapp-qr.png');
const WHATSAPP_LIVE_QR_JSON_PATH = join(ROOT, '.work', 'whatsapp-live-qr.json');
const LOCAL_OPS_TOKEN_PATH = join(ROOT, '.work', 'local-ops-token');

function loadRootEnv() {
  const envPath = join(ROOT, '.env');
  const out = {};
  if (!existsSync(envPath)) return out;
  const text = readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[m[1]] = val;
  }
  return out;
}

function getEnv(fileEnv, key) {
  return (process.env[key] || fileEnv[key] || '').trim();
}

const fileEnv = loadRootEnv();
// The bot's port comes from PORT (process env wins over .env, via getEnv),
// NOT from this server's own fixed 5055 listen port above. In Docker,
// PORT=5001 is the bot; standalone, a custom PORT in .env moves the bot and
// the admin panel must follow it instead of probing a dead 5001.
const BOT_PORT_RAW = getEnv(fileEnv, 'PORT');
const BOT_PORT =
  /^\d+$/.test(BOT_PORT_RAW) && Number(BOT_PORT_RAW) >= 1 && Number(BOT_PORT_RAW) <= 65535
    ? Number(BOT_PORT_RAW)
    : 5001;
const BOT_BASE = `http://127.0.0.1:${BOT_PORT}`;
const SUPABASE_URL = (getEnv(fileEnv, 'SUPABASE_URL') || getEnv(fileEnv, 'VITE_SUPABASE_URL')).replace(/\/+$/, '');
const SUPABASE_SERVICE_KEY =
  getEnv(fileEnv, 'SUPABASE_SERVICE_KEY') ||
  getEnv(fileEnv, 'SUPABASE_SERVICE_ROLE_KEY') ||
  getEnv(fileEnv, 'SUPABASE_SECRET_KEY');
const OPENROUTER_API_KEY = getEnv(fileEnv, 'OPENROUTER_API_KEY');
const FIREBASE_SA_RAW =
  getEnv(fileEnv, 'FIREBASE_SERVICE_ACCOUNT_PATH') || './.secrets/firebase-admin.json';
const FIREBASE_SA_PATH = resolve(ROOT, FIREBASE_SA_RAW);

function isNewSupabaseApiKey(key) {
  return typeof key === 'string' && (key.startsWith('sb_secret_') || key.startsWith('sb_publishable_'));
}

function createSupabaseFetch(secretKey) {
  if (!isNewSupabaseApiKey(secretKey)) return undefined;
  return async (input, init = {}) => {
    const headers = new Headers(init?.headers || {});
    if (!headers.has('apikey')) headers.set('apikey', secretKey);
    // Supabase rejects sb_secret_... tokens if passed in Authorization: Bearer
    if (headers.get('Authorization') === `Bearer ${secretKey}`) {
      headers.delete('Authorization');
    }
    return fetch(input, { ...init, headers });
  };
}

const supabaseAdmin =
  SUPABASE_URL && SUPABASE_SERVICE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: createSupabaseFetch(SUPABASE_SERVICE_KEY)
          ? { fetch: createSupabaseFetch(SUPABASE_SERVICE_KEY) }
          : undefined,
      })
    : null;

let firebaseMessaging = null;
let firebaseProjectId = null;
let firebaseInitError = null;

try {
  if (existsSync(FIREBASE_SA_PATH)) {
    const serviceAccount = JSON.parse(readFileSync(FIREBASE_SA_PATH, 'utf8'));
    firebaseProjectId = serviceAccount.project_id || null;
    const app =
      getApps().length > 0
        ? getApps()[0]
        : initializeApp({ credential: cert(serviceAccount) });
    firebaseMessaging = getMessaging(app);
  } else {
    firebaseInitError = `Service account file not found at ${FIREBASE_SA_RAW}`;
  }
} catch (err) {
  firebaseInitError = err?.message || 'Failed to initialize firebase-admin';
}

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 8;
const ADMIN_PANEL_PASSWORD_CONFIGURED = Boolean(getEnv(fileEnv, 'ADMIN_PANEL_PASSWORD'));
export const ADMIN_PANEL_PASSCODE =
  getEnv(fileEnv, 'ADMIN_PANEL_PASSWORD') || randomBytes(12).toString('base64url');
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
]);

const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Dukaan Boss Panel · Sign In</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #000; color: #fff; font-family: -apple-system, BlinkMacSystemFont, 'Inter', sans-serif; }
    .card { width: min(380px, 92vw); padding: 28px; border-radius: 18px; background: #111114; border: 1px solid rgba(255,255,255,0.1); }
    .mark { width: 40px; height: 40px; border-radius: 12px; background: #e6e6fa; color: #000; display: grid; place-items: center; font-weight: 800; font-size: 20px; margin-bottom: 16px; }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 800; }
    p { margin: 0 0 18px; font-size: 13px; color: #9ca3af; line-height: 1.5; }
    input { width: 100%; padding: 12px 14px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.16); background: #18181d; color: #fff; font-size: 14px; outline: none; }
    button { margin-top: 12px; width: 100%; padding: 12px 16px; border-radius: 999px; border: 0; background: #e6e6fa; color: #000; font-size: 14px; font-weight: 700; cursor: pointer; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .err { margin-top: 12px; font-size: 13px; color: #f87171; min-height: 18px; }
  </style>
</head>
<body>
  <form class="card" id="loginForm">
    <div class="mark">D</div>
    <h1>Dukaan Boss Panel</h1>
    <p>Enter your admin password (<code>ADMIN_PANEL_PASSWORD</code> in <code>.env</code> or startup log passcode) to unlock.</p>
    <input id="pwInput" type="password" autocomplete="current-password" placeholder="Admin password" required autofocus />
    <button id="loginBtn" type="submit">Unlock Console</button>
    <div class="err" id="errBox"></div>
  </form>
  <script>
    const form = document.getElementById('loginForm');
    const pw = document.getElementById('pwInput');
    const btn = document.getElementById('loginBtn');
    const errBox = document.getElementById('errBox');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.textContent = '';
      btn.disabled = true;
      try {
        const res = await fetch('/api/admin/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pw.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          errBox.textContent = data.error || ('Sign-in failed (HTTP ' + res.status + ')');
          pw.focus();
          return;
        }
        window.location.reload();
      } catch {
        errBox.textContent = 'Could not reach admin server.';
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;

function sha256Buf(value) {
  return createHash('sha256').update(String(value), 'utf8').digest();
}

export function safeTokenEqual(aStr, bStr) {
  const a = String(aStr || '');
  const b = String(bStr || '');
  if (!a || !b) return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function isLoopbackAddress(addr) {
  return LOOPBACK_ADDRS.has(String(addr || '').trim());
}

/**
 * Inside Docker (`ADMIN_IN_DOCKER=1`), port 5055 is published strictly on the host
 * as `127.0.0.1:5055:5055`, and the Docker bridge rewrites peer IP to a private
 * RFC1918 container-gateway address (e.g. `172.17.0.1` or `::ffff:172.18.0.1`).
 */
export function isPrivateDockerBridgeAddress(addr) {
  const cleaned = String(addr || '').trim().replace(/^::ffff:/i, '');
  const parts = cleaned.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isAllowedClientSocket(addr, inDocker = ADMIN_IN_DOCKER) {
  if (isLoopbackAddress(addr)) return true;
  if (inDocker && isPrivateDockerBridgeAddress(addr)) return true;
  return false;
}

export function isAllowedAdminHost(hostHeader, port = PORT) {
  const normalized = String(hostHeader || '').trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function hasValidAdminToken(providedToken) {
  const provided = String(providedToken || '').trim();
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(ADMIN_SESSION_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function applyCors(req, res, port = PORT) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (
    ALLOWED_ORIGINS.has(origin) ||
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}`
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Token');
    return true;
  }
  return false;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 3 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function missingEnvVars() {
  const missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL');
  if (!SUPABASE_SERVICE_KEY) missing.push('SUPABASE_SERVICE_KEY');
  if (!OPENROUTER_API_KEY) missing.push('OPENROUTER_API_KEY (needed by WhatsApp AI bot)');
  if (!firebaseMessaging) missing.push('FIREBASE_SERVICE_ACCOUNT_PATH');
  return missing;
}

function readLocalOpsToken() {
  try {
    if (!existsSync(LOCAL_OPS_TOKEN_PATH)) return '';
    return readFileSync(LOCAL_OPS_TOKEN_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}

async function fetchBotJson(path, options = {}, { useLocalOps = false } = {}) {
  try {
    const headers = { ...(options.headers || {}) };
    if (useLocalOps) {
      const token = readLocalOpsToken();
      if (token) headers['x-local-ops-token'] = token;
    }
    const res = await fetch(`${BOT_BASE}${path}`, {
      ...options,
      headers,
      signal: AbortSignal.timeout(4000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Bot unreachable', data: null };
  }
}

function readLiveQrFileSnapshot() {
  try {
    if (existsSync(WHATSAPP_LIVE_QR_JSON_PATH)) {
      const parsed = JSON.parse(readFileSync(WHATSAPP_LIVE_QR_JSON_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return null;
}

function readCachedQrDataUrl() {
  const snap = readLiveQrFileSnapshot();
  if (snap?.qr) return snap.qr;
  try {
    if (!existsSync(WHATSAPP_QR_CACHE_PATH)) return null;
    const buf = readFileSync(WHATSAPP_QR_CACHE_PATH);
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function listAllAuthUsers() {
  const users = [];
  let page = 1;
  const perPage = 200;
  for (;;) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;
    const batch = data?.users || [];
    users.push(...batch);
    if (batch.length < perPage) break;
    page += 1;
  }
  return users;
}

async function safeSelect(table, queryBuilder = (q) => q) {
  try {
    const { data, error } = await queryBuilder(supabaseAdmin.from(table).select('*'));
    if (error) return { data: [], missing: /schema cache|does not exist/i.test(error.message), error };
    return { data: data || [], missing: false, error: null };
  } catch (err) {
    return { data: [], missing: true, error: err };
  }
}

function extractTokensForUser(userId, pushTokenRows, prefRow) {
  const tokens = [];
  const seen = new Set();

  for (const row of pushTokenRows) {
    if (row.user_id === userId && row.is_active !== false && row.fcm_token) {
      if (!seen.has(row.fcm_token)) {
        seen.add(row.fcm_token);
        tokens.push({
          token: row.fcm_token,
          platform: row.platform || 'android',
          device_model: row.device_model || null,
          source: 'user_push_tokens',
          last_seen_at: row.last_seen_at || row.updated_at || null,
        });
      }
    }
  }

  const flagToken =
    prefRow?.feature_flags_enabled &&
    typeof prefRow.feature_flags_enabled === 'object' &&
    !Array.isArray(prefRow.feature_flags_enabled)
      ? prefRow.feature_flags_enabled.fcm_token
      : null;
  const fallbackToken = flagToken || prefRow?.push_token_web || null;
  if (typeof fallbackToken === 'string' && fallbackToken.trim() && !seen.has(fallbackToken.trim())) {
    seen.add(fallbackToken.trim());
    tokens.push({
      token: fallbackToken.trim(),
      platform: prefRow?.feature_flags_enabled?.fcm_platform || 'android',
      device_model: prefRow?.feature_flags_enabled?.fcm_model || null,
      source: 'merchant_preferences',
      last_seen_at: prefRow?.feature_flags_enabled?.fcm_updated_at || prefRow?.updated_at || null,
    });
  }

  return tokens;
}

async function buildMergedUsers() {
  const [
    authUsers,
    v360Res,
    identitiesRes,
    profilesRes,
    prefsRes,
    rolesRes,
    pushTokensRes,
    sessionsRes,
    ordersRes,
  ] = await Promise.all([
    listAllAuthUsers(),
    safeSelect('v_user_360'),
    safeSelect('user_identities'),
    safeSelect('business_profiles'),
    safeSelect('merchant_preferences'),
    safeSelect('user_roles'),
    safeSelect('user_push_tokens'),
    safeSelect('device_sessions', (q) => q.order('started_at', { ascending: false }).limit(1000)),
    safeSelect('orders', (q) => q.select('user_id, total, status, created_at')),
  ]);

  const byUser = (rows) => {
    const map = new Map();
    for (const r of rows) {
      if (r.user_id && !map.has(r.user_id)) map.set(r.user_id, r);
    }
    return map;
  };

  const v360Map = byUser(v360Res.data);
  const idMap = byUser(identitiesRes.data);
  const profileMap = byUser(profilesRes.data);
  const prefMap = byUser(prefsRes.data);
  const roleMap = byUser(rolesRes.data);
  const latestSessionMap = byUser(sessionsRes.data);

  const orderStatsMap = new Map();
  for (const o of ordersRes.data) {
    if (!o.user_id) continue;
    const cur = orderStatsMap.get(o.user_id) || { count: 0, sales: 0 };
    cur.count += 1;
    if (!['REJECTED', 'CANCELLED'].includes(String(o.status || ''))) {
      cur.sales += Number(o.total) || 0;
    }
    orderStatsMap.set(o.user_id, cur);
  }

  const nowMs = Date.now();
  const oneDayMs = 24 * 60 * 60 * 1000;

  return authUsers.map((u) => {
    const uid = u.id;
    const v = v360Map.get(uid) || {};
    const idRow = idMap.get(uid) || {};
    const prof = profileMap.get(uid) || {};
    const pref = prefMap.get(uid) || {};
    const roleRow = roleMap.get(uid) || {};
    const session = latestSessionMap.get(uid) || {};
    const oStats = orderStatsMap.get(uid) || { count: 0, sales: 0 };
    const pushTokens = extractTokensForUser(uid, pushTokensRes.data, pref);

    const lastSeen =
      session.last_active_at ||
      session.started_at ||
      v.last_session_at ||
      u.last_sign_in_at ||
      u.created_at;
    const lastSeenMs = lastSeen ? new Date(lastSeen).getTime() : 0;
    const isActive24h = lastSeenMs > 0 && nowMs - lastSeenMs <= oneDayMs;
    const isSuspended = Boolean(u.banned_until && new Date(u.banned_until).getTime() > nowMs);

    const ownerName =
      [prof.owner_first_name || idRow.owner_first_name, prof.owner_last_name || idRow.owner_last_name]
        .filter(Boolean)
        .join(' ')
        .trim() ||
      idRow.display_name ||
      u.user_metadata?.full_name ||
      u.email?.split('@')[0] ||
      'Store Owner';

    return {
      user_id: uid,
      email: u.email || idRow.email || prof.owner_email || null,
      phone: u.phone || idRow.phone || null,
      email_verified: Boolean(u.email_confirmed_at || idRow.email_verified),
      auth_provider: u.app_metadata?.provider || idRow.auth_provider || prof.auth_provider || 'email',
      owner_name: ownerName,
      owner_first_name: prof.owner_first_name || idRow.owner_first_name || null,
      owner_last_name: prof.owner_last_name || idRow.owner_last_name || null,
      avatar_url: idRow.avatar_url || prof.google_picture_url || u.user_metadata?.picture || null,
      store_name: prof.store_name || v.store_name || 'Unconfigured Store',
      category: prof.category || v.category || null,
      preferred_language:
        pref.preferred_language || prof.preferred_language || idRow.preferred_language || 'en',
      mcp_enabled: prof.mcp_enabled ?? true,
      orders_paused: Boolean(prof.orders_paused),
      delivery_radius_km: Number(prof.delivery_radius_km ?? 5),
      public_shop_id: prof.public_shop_id || null,
      user_role: roleRow.user_role || 'owner',
      is_suspended: isSuspended,
      banned_until: u.banned_until || null,
      total_orders: Number(v.total_orders ?? oStats.count ?? 0),
      total_sales: Number(v.total_gross_merchandise_value ?? oStats.sales ?? 0),
      active_days: Number(v.active_days ?? 0),
      device_count: Number(v.device_count ?? 0),
      latest_session: session,
      city: session.ip_derived_city || session.geo_city || v.geo_city || prof.city || null,
      region: session.ip_derived_region_state || session.geo_region || v.geo_region || null,
      country: session.ip_derived_country || session.geo_country || v.geo_country || null,
      device_model: session.ua_ch_model || session.extra?.native_device?.model || null,
      os_name: session.operating_system || v.latest_operating_system || null,
      os_version: session.os_version || null,
      browser_name: session.browser_name || v.latest_browser_name || null,
      last_seen_at: lastSeen || null,
      is_active_24h: isActive24h,
      push_ready: pushTokens.length > 0,
      push_tokens: pushTokens,
      created_at: u.created_at,
    };
  });
}

function appendLocalPushLog(entry) {
  try {
    mkdirSync(dirname(LOCAL_PUSH_LOG_PATH), { recursive: true });
    const existing = existsSync(LOCAL_PUSH_LOG_PATH)
      ? JSON.parse(readFileSync(LOCAL_PUSH_LOG_PATH, 'utf8'))
      : [];
    const next = [entry, ...(Array.isArray(existing) ? existing : [])].slice(0, 100);
    writeFileSync(LOCAL_PUSH_LOG_PATH, JSON.stringify(next, null, 2));
  } catch {
    // Non-fatal
  }
}

function readLocalPushLogs() {
  try {
    if (!existsSync(LOCAL_PUSH_LOG_PATH)) return [];
    const parsed = JSON.parse(readFileSync(LOCAL_PUSH_LOG_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function handleApi(req, res, pathname, urlObj) {
  if (pathname === '/api/admin/health' && req.method === 'GET') {
    let supabaseOk = false;
    let supabaseError = null;
    if (supabaseAdmin) {
      try {
        const { error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 });
        if (error) throw error;
        supabaseOk = true;
      } catch (err) {
        supabaseError = err?.message || 'Supabase auth check failed';
      }
    }

    const botStatus = await fetchBotJson('/api/status');
    const cachedQr = readCachedQrDataUrl();

    return sendJson(res, 200, {
      ok: true,
      localhostOnly: true,
      supabaseConfigured: Boolean(supabaseAdmin),
      supabaseOk,
      supabaseError,
      firebaseConfigured: Boolean(firebaseMessaging),
      firebaseProjectId,
      firebaseError: firebaseInitError,
      whatsappBot: {
        reachable: botStatus.ok,
        status: botStatus.data?.status || (botStatus.ok ? 'unknown' : 'offline'),
        hasCachedQr: Boolean(cachedQr),
      },
      missingEnv: missingEnvVars(),
    });
  }

  if (pathname === '/api/admin/whatsapp/qr' && req.method === 'GET') {
    const botStatus = await fetchBotJson('/api/status');
    const localQrRes = await fetchBotJson('/ops/local/qr', {}, { useLocalOps: true });
    const fileSnap = readLiveQrFileSnapshot();
    const fallbackQr = readCachedQrDataUrl();

    const status =
      (localQrRes.ok && localQrRes.data?.status) ||
      botStatus.data?.status ||
      (botStatus.ok ? 'unknown' : 'offline');
    const updatedAt =
      (localQrRes.ok && localQrRes.data?.updatedAt) ||
      fileSnap?.updatedAt ||
      null;
    const ageSeconds = updatedAt ? Math.max(0, Math.round((Date.now() - new Date(updatedAt).getTime()) / 1000)) : null;

    return sendJson(res, 200, {
      reachable: botStatus.ok,
      localOpsReady: localQrRes.ok,
      status,
      qr:
        (localQrRes.ok ? localQrRes.data?.qr : null) ||
        (status === 'qr_ready' || !botStatus.ok ? fallbackQr : null),
      raw: localQrRes.ok ? localQrRes.data?.raw || null : null,
      user: (localQrRes.ok ? localQrRes.data?.user : null) || fileSnap?.user || null,
      updatedAt,
      ageSeconds,
      lastDisconnectCode: localQrRes.ok ? localQrRes.data?.lastDisconnectCode || null : null,
      authNote:
        botStatus.ok && !localQrRes.ok
          ? 'Start WhatsApp bot with ENABLE_OPS_CONSOLE=1 for live local QR auto-refresh.'
          : null,
    });
  }

  if (pathname === '/api/admin/whatsapp/refresh-qr' && req.method === 'POST') {
    const refreshRes = await fetchBotJson('/ops/local/refresh-qr', { method: 'POST' }, { useLocalOps: true });
    return sendJson(res, refreshRes.ok ? 200 : 502, refreshRes.data || { error: refreshRes.error || 'Bot error' });
  }

  if (pathname === '/api/admin/whatsapp/reset-auth' && req.method === 'POST') {
    const resetRes = await fetchBotJson('/ops/local/reset-auth', { method: 'POST' }, { useLocalOps: true });
    return sendJson(res, resetRes.ok ? 200 : 502, resetRes.data || { error: resetRes.error || 'Bot error' });
  }

  if (pathname === '/api/admin/whatsapp/pairing-code' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const codeRes = await fetchBotJson(
      '/ops/local/pairing-code',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: body.phoneNumber || '' }),
      },
      { useLocalOps: true }
    );
    return sendJson(res, codeRes.ok ? 200 : codeRes.status || 502, codeRes.data || { error: codeRes.error || 'Bot error' });
  }

  if (pathname === '/api/admin/push/history' && req.method === 'GET') {
    let dbLogs = [];
    if (supabaseAdmin) {
      const resLogs = await safeSelect('admin_push_logs', (q) =>
        q.order('sent_at', { ascending: false }).limit(50)
      );
      if (!resLogs.missing) dbLogs = resLogs.data;
    }
    const localLogs = readLocalPushLogs();
    return sendJson(res, 200, {
      logs: dbLogs.length > 0 ? dbLogs : localLogs,
    });
  }

  if (pathname === '/api/admin/push/upload-media' && req.method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req, 3 * 1024 * 1024);
    } catch (err) {
      return sendJson(res, 413, { error: err?.message || 'Payload too large' });
    }
    const validation = validatePushMediaUpload(body);
    if (!validation.ok) {
      return sendJson(res, validation.status || 400, { error: validation.error });
    }
    if (!supabaseAdmin) {
      return sendJson(res, 503, { error: 'SUPABASE_SERVICE_KEY is required to host push media.' });
    }

    const bucketName = 'push-media';
    const { data: bucketInfo, error: bucketCheckErr } = await supabaseAdmin.storage.getBucket(bucketName);
    if (bucketCheckErr || !bucketInfo) {
      const { error: createErr } = await supabaseAdmin.storage.createBucket(bucketName, {
        public: true,
        fileSizeLimit: 1024 * 1024,
        allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      });
      if (createErr && !/already exists/i.test(String(createErr.message || ''))) {
        return sendJson(res, 500, { error: `Failed to initialize push-media bucket: ${createErr.message}` });
      }
    }

    const objectPath = `posters/${Date.now()}-${randomBytes(4).toString('hex')}.${validation.ext}`;
    const { error: uploadErr } = await supabaseAdmin.storage
      .from(bucketName)
      .upload(objectPath, validation.buffer, {
        contentType: validation.mimeType,
        upsert: false,
        cacheControl: '3600',
      });
    if (uploadErr) {
      return sendJson(res, 500, { error: `Upload failed: ${uploadErr.message}` });
    }

    const { data: pub } = supabaseAdmin.storage.from(bucketName).getPublicUrl(objectPath);
    return sendJson(res, 200, {
      ok: true,
      url: pub?.publicUrl || '',
      isGif: validation.isGif,
      sizeBytes: validation.sizeBytes,
      mimeType: validation.mimeType,
      path: objectPath,
    });
  }

  if (!supabaseAdmin) {
    return sendJson(res, 503, {
      setupRequired: true,
      error: 'SUPABASE_SERVICE_KEY is not set in .env yet.',
      missingEnv: missingEnvVars(),
    });
  }

  if (pathname === '/api/admin/overview' && req.method === 'GET') {
    const users = await buildMergedUsers();
    const botStatus = await fetchBotJson('/api/status');
    const totalOrders = users.reduce((s, u) => s + u.total_orders, 0);
    const totalSales = users.reduce((s, u) => s + u.total_sales, 0);
    return sendJson(res, 200, {
      totalShops: users.length,
      activeToday: users.filter((u) => u.is_active_24h).length,
      pushReadyPhones: users.filter((u) => u.push_ready).length,
      totalOrders,
      totalSales,
      whatsappStatus: botStatus.data?.status || (botStatus.ok ? 'unknown' : 'offline'),
    });
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    const users = await buildMergedUsers();
    users.sort((a, b) => new Date(b.last_seen_at || 0).getTime() - new Date(a.last_seen_at || 0).getTime());
    return sendJson(res, 200, { users });
  }

  const userDetailMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(pathname);
  if (userDetailMatch) {
    const userId = decodeURIComponent(userDetailMatch[1]);

    if (req.method === 'GET') {
      const [authRes, profileRes, identityRes, prefRes, roleRes, tokensRes, sessionsRes, ordersRes, productsRes, suppliersRes] =
        await Promise.all([
          supabaseAdmin.auth.admin.getUserById(userId),
          safeSelect('business_profiles', (q) => q.eq('user_id', userId)),
          safeSelect('user_identities', (q) => q.eq('user_id', userId)),
          safeSelect('merchant_preferences', (q) => q.eq('user_id', userId)),
          safeSelect('user_roles', (q) => q.eq('user_id', userId)),
          safeSelect('user_push_tokens', (q) => q.eq('user_id', userId)),
          safeSelect('device_sessions', (q) => q.eq('user_id', userId).order('started_at', { ascending: false }).limit(50)),
          safeSelect('orders', (q) => q.eq('user_id', userId).order('created_at', { ascending: false }).limit(100)),
          safeSelect('products', (q) => q.eq('user_id', userId).order('name', { ascending: true }).limit(250)),
          safeSelect('suppliers', (q) => q.eq('user_id', userId)),
        ]);

      if (authRes.error) return sendJson(res, 404, { error: authRes.error.message });
      const prefRow = prefRes.data[0] || null;
      const pushTokens = extractTokensForUser(userId, tokensRes.data, prefRow);

      return sendJson(res, 200, {
        authUser: authRes.data.user,
        profile: profileRes.data[0] || null,
        identity: identityRes.data[0] || null,
        preferences: prefRow,
        role: roleRes.data[0] || null,
        pushTokens,
        deviceSessions: sessionsRes.data,
        orders: ordersRes.data,
        products: productsRes.data,
        suppliers: suppliersRes.data,
      });
    }

    if (req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const nowIso = new Date().toISOString();

      // 1. business_profiles updates
      const profilePatch = {};
      if (typeof body.store_name === 'string' && body.store_name.trim()) profilePatch.store_name = body.store_name.trim();
      if (typeof body.owner_first_name === 'string') profilePatch.owner_first_name = body.owner_first_name.trim();
      if (typeof body.owner_last_name === 'string') profilePatch.owner_last_name = body.owner_last_name.trim();
      if (typeof body.category === 'string') profilePatch.category = body.category.trim();
      if (typeof body.preferred_language === 'string') profilePatch.preferred_language = body.preferred_language.trim();
      if (body.delivery_radius_km !== undefined) profilePatch.delivery_radius_km = Number(body.delivery_radius_km);
      if (typeof body.mcp_enabled === 'boolean') profilePatch.mcp_enabled = body.mcp_enabled;
      if (typeof body.orders_paused === 'boolean') profilePatch.orders_paused = body.orders_paused;

      if (Object.keys(profilePatch).length > 0) {
        profilePatch.updated_at = nowIso;
        const { data: existingProf } = await supabaseAdmin
          .from('business_profiles')
          .select('user_id')
          .eq('user_id', userId)
          .maybeSingle();
        if (existingProf) {
          const { error } = await supabaseAdmin.from('business_profiles').update(profilePatch).eq('user_id', userId);
          if (error) return sendJson(res, 400, { error: error.message });
        } else {
          const { error } = await supabaseAdmin.from('business_profiles').insert({
            user_id: userId,
            store_name: profilePatch.store_name || 'Dukaan Store',
            ...profilePatch,
          });
          if (error) return sendJson(res, 400, { error: error.message });
        }
      }

      // 2. user_identities & merchant_preferences mirror
      const idPatch = {};
      if (typeof body.owner_first_name === 'string') idPatch.owner_first_name = body.owner_first_name.trim();
      if (typeof body.owner_last_name === 'string') idPatch.owner_last_name = body.owner_last_name.trim();
      if (body.owner_first_name !== undefined || body.owner_last_name !== undefined) {
        idPatch.display_name = `${body.owner_first_name || ''} ${body.owner_last_name || ''}`.trim() || undefined;
      }
      if (typeof body.preferred_language === 'string') idPatch.preferred_language = body.preferred_language.trim();
      if (typeof body.email_verified === 'boolean') idPatch.email_verified = body.email_verified;
      if (Object.keys(idPatch).length > 0) {
        idPatch.updated_at = nowIso;
        await supabaseAdmin.from('user_identities').update(idPatch).eq('user_id', userId);
      }

      if (typeof body.preferred_language === 'string') {
        await supabaseAdmin
          .from('merchant_preferences')
          .upsert({ user_id: userId, preferred_language: body.preferred_language.trim(), updated_at: nowIso }, { onConflict: 'user_id' });
      }

      // 3. user_roles
      if (typeof body.user_role === 'string' && ['owner', 'staff', 'support', 'admin'].includes(body.user_role)) {
        const { error } = await supabaseAdmin
          .from('user_roles')
          .upsert({ user_id: userId, user_role: body.user_role, role_changed_at: nowIso }, { onConflict: 'user_id' });
        if (error) return sendJson(res, 400, { error: error.message });
      }

      // 4. auth.admin updates (verify email/phone or suspend/unsuspend)
      const authUpdate = {};
      if (typeof body.email_confirm === 'boolean') authUpdate.email_confirm = body.email_confirm;
      if (typeof body.phone_confirm === 'boolean') authUpdate.phone_confirm = body.phone_confirm;
      if (typeof body.suspended === 'boolean') {
        authUpdate.ban_duration = body.suspended ? '876000h' : 'none';
      }
      if (Object.keys(authUpdate).length > 0) {
        const { error } = await supabaseAdmin.auth.admin.updateUserById(userId, authUpdate);
        if (error) return sendJson(res, 400, { error: error.message });
      }

      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'DELETE') {
      const { error } = await supabaseAdmin.auth.admin.deleteUser(userId);
      if (error) return sendJson(res, 400, { error: error.message });
      return sendJson(res, 200, { ok: true, deleted: userId });
    }
  }

  const orderMatch = /^\/api\/admin\/orders\/([^/]+)$/.exec(pathname);
  if (orderMatch && req.method === 'PATCH') {
    const orderId = decodeURIComponent(orderMatch[1]);
    const body = await readJsonBody(req);
    const patch = {};
    if (typeof body.status === 'string') patch.status = body.status;
    if (typeof body.notes === 'string') patch.notes = body.notes;
    if (typeof body.payment_method === 'string') patch.payment_method = body.payment_method;
    patch.updated_at = new Date().toISOString();

    const isNumeric = /^\d+$/.test(orderId);
    const { data, error } = await supabaseAdmin
      .from('orders')
      .update(patch)
      .eq(isNumeric ? 'id' : 'external_id', isNumeric ? Number(orderId) : orderId)
      .select()
      .maybeSingle();
    if (error) return sendJson(res, 400, { error: error.message });
    return sendJson(res, 200, { ok: true, order: data });
  }

  const productMatch = /^\/api\/admin\/products\/([^/]+)$/.exec(pathname);
  if (productMatch && req.method === 'PATCH') {
    const productId = decodeURIComponent(productMatch[1]);
    const body = await readJsonBody(req);
    const patch = {};
    if (typeof body.name === 'string') patch.name = body.name.trim();
    if (body.price !== undefined) patch.price = String(body.price);
    if (body.stock !== undefined) patch.stock = Math.max(0, Math.floor(Number(body.stock) || 0));
    patch.updated_at = new Date().toISOString();

    const isNumeric = /^\d+$/.test(productId);
    const { data, error } = await supabaseAdmin
      .from('products')
      .update(patch)
      .eq(isNumeric ? 'id' : 'external_id', isNumeric ? Number(productId) : productId)
      .select()
      .maybeSingle();
    if (error) return sendJson(res, 400, { error: error.message });
    return sendJson(res, 200, { ok: true, product: data });
  }

  if (pathname === '/api/admin/push/send' && req.method === 'POST') {
    if (!firebaseMessaging) {
      return sendJson(res, 503, { error: firebaseInitError || 'Firebase Admin is not configured.' });
    }
    const body = await readJsonBody(req);
    const title = String(body.title || '').trim();
    const messageBody = String(body.body || '').trim();
    const target = String(body.target || 'all');
    const soundCfg = resolveSoundConfig(body.soundStyle);
    const accentColor = normalizeHexColor(body.color, '#F59E0B');
    const subText = String(body.subText || '').trim().slice(0, 32);
    const targetTab = normalizePushTab(body.targetTab || body.tab || 'orders', 'orders');
    const actions = sanitizePushActions(body.actions, targetTab);
    const deliveryMode =
      String(body.deliveryMode || 'rich').trim().toLowerCase() === 'max_wake' ? 'max_wake' : 'rich';
    const explicitIsGif = Boolean(body.isGif);

    const rawImageUrl = String(body.imageUrl || '').trim();
    let imageUrl = '';
    if (rawImageUrl) {
      try {
        const parsedImg = new URL(rawImageUrl);
        if (parsedImg.protocol !== 'https:') {
          return sendJson(res, 400, { error: 'Banner image URL must start with https://' });
        }
        imageUrl = parsedImg.toString();
      } catch {
        return sendJson(res, 400, { error: 'Banner image URL is not a valid URL.' });
      }
    }

    if (!title || !messageBody) {
      return sendJson(res, 400, { error: 'Notification title and message body are required.' });
    }

    const users = await buildMergedUsers();
    let selectedUsers = users;
    if (target === 'user' && body.userId) {
      selectedUsers = users.filter((u) => u.user_id === body.userId);
    } else if (target === 'active_24h') {
      selectedUsers = users.filter((u) => u.is_active_24h);
    } else if (target === 'android') {
      selectedUsers = users.filter((u) => u.push_tokens.some((t) => t.platform === 'android'));
    } else if (target === 'language' && body.language) {
      selectedUsers = users.filter((u) => u.preferred_language === body.language);
    } else if (Array.isArray(body.userIds) && body.userIds.length > 0) {
      const idSet = new Set(body.userIds);
      selectedUsers = users.filter((u) => idSet.has(u.user_id));
    }

    const tokenEntries = [];
    const seenTokens = new Set();
    for (const u of selectedUsers) {
      for (const t of u.push_tokens) {
        if (t.token && !seenTokens.has(t.token)) {
          seenTokens.add(t.token);
          tokenEntries.push({ token: t.token, userId: u.user_id, storeName: u.store_name, user: u });
        }
      }
    }

    if (tokenEntries.length === 0) {
      return sendJson(res, 200, {
        targeted: 0,
        sent: 0,
        failed: 0,
        details: [],
        message: 'No registered Android push tokens found for this target group.',
      });
    }

    let sentCount = 0;
    let failedCount = 0;
    const details = [];
    const staleTokens = [];
    const isPersonalized = hasPersonalizationTokens(title) || hasPersonalizationTokens(messageBody);
    const baseOpts = {
      deliveryMode,
      soundStyle: soundCfg.soundStyle,
      color: accentColor,
      subText,
      imageUrl,
      isGif: explicitIsGif,
      targetTab,
      actions,
      extraData: body.data && typeof body.data === 'object' ? body.data : null,
    };

    if (isPersonalized) {
      for (let i = 0; i < tokenEntries.length; i += 20) {
        const batch = tokenEntries.slice(i, i + 20);
        const results = await Promise.allSettled(
          batch.map((entry) => {
            const vars = resolveTemplateVariables(entry.user);
            const personalTitle = renderPersonalizedText(title, vars);
            const personalBody = renderPersonalizedText(messageBody, vars);
            const payload = buildAdminFcmPayload({
              ...baseOpts,
              token: entry.token,
              title: personalTitle,
              body: personalBody,
            });
            return firebaseMessaging.send(payload);
          })
        );

        results.forEach((resItem, idx) => {
          const entry = batch[idx];
          if (resItem.status === 'fulfilled') {
            sentCount += 1;
            details.push({
              userId: entry.userId,
              storeName: entry.storeName,
              ok: true,
              messageId: resItem.value,
            });
          } else {
            failedCount += 1;
            const err = resItem.reason;
            const code = err?.code || 'unknown';
            if (
              code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token'
            ) {
              staleTokens.push(entry.token);
            }
            details.push({
              userId: entry.userId,
              storeName: entry.storeName,
              ok: false,
              error: err?.message || code,
            });
          }
        });
      }
    } else {
      for (let i = 0; i < tokenEntries.length; i += 500) {
        const chunk = tokenEntries.slice(i, i + 500);
        const multicastPayload = buildAdminFcmPayload({
          ...baseOpts,
          tokens: chunk.map((c) => c.token),
          title,
          body: messageBody,
        });
        const response = await firebaseMessaging.sendEachForMulticast(multicastPayload);

        response.responses.forEach((resp, idx) => {
          const entry = chunk[idx];
          if (resp.success) {
            sentCount += 1;
            details.push({ userId: entry.userId, storeName: entry.storeName, ok: true, messageId: resp.messageId });
          } else {
            failedCount += 1;
            const code = resp.error?.code || 'unknown';
            if (
              code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token'
            ) {
              staleTokens.push(entry.token);
            }
            details.push({
              userId: entry.userId,
              storeName: entry.storeName,
              ok: false,
              error: resp.error?.message || code,
            });
          }
        });
      }
    }

    if (staleTokens.length > 0) {
      try {
        await supabaseAdmin
          .from('user_push_tokens')
          .update({ is_active: false, updated_at: new Date().toISOString() })
          .in('fcm_token', staleTokens);
      } catch {
        // Table may not be migrated yet
      }
    }

    const logEntry = {
      id: `local-${Date.now()}`,
      title,
      body: messageBody,
      sub_text: subText || null,
      delivery_mode: deliveryMode,
      personalized: isPersonalized,
      target_tab: targetTab,
      image_url: imageUrl || null,
      target_scope: target === 'language' ? `language:${body.language}` : target,
      target_count: tokenEntries.length,
      success_count: sentCount,
      failure_count: failedCount,
      sent_at: new Date().toISOString(),
    };
    appendLocalPushLog(logEntry);

    try {
      await supabaseAdmin.from('admin_push_logs').insert({
        title: logEntry.title,
        body: logEntry.body,
        target_scope: logEntry.target_scope,
        target_count: logEntry.target_count,
        success_count: logEntry.success_count,
        failure_count: logEntry.failure_count,
      });
    } catch {
      // Ignore if migration hasn't been applied
    }

    return sendJson(res, 200, {
      targeted: tokenEntries.length,
      sent: sentCount,
      failed: failedCount,
      personalized: isPersonalized,
      deliveryMode,
      cleanedInvalidTokens: staleTokens.length,
      details,
    });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

export function createAdminServer({ password = ADMIN_PANEL_PASSCODE } = {}) {
  const adminSessions = new Map();
  const loginFailures = new Map();
  // Password verification uses scrypt (per-boot random salt): the env
  // password itself is never compared directly, and candidate guesses cost
  // real CPU. CSRF/session tokens below keep the sha256+timingSafeEqual
  // compare (safeTokenEqual) — those are random 256-bit values, not passwords.
  const passwordSalt = randomBytes(16);
  const passwordHash = scryptSync(String(password), passwordSalt, 64);
  function verifyAdminPassword(candidate) {
    if (!candidate || typeof candidate !== 'string') return false;
    const derived = scryptSync(candidate, passwordSalt, 64);
    return timingSafeEqual(derived, passwordHash);
  }

  function getActiveSession(req) {
    const sid = parseCookies(req.headers.cookie).dukaan_admin_session || '';
    if (!sid) return null;
    const entry = adminSessions.get(sid);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      adminSessions.delete(sid);
      return null;
    }
    return { sid, ...entry };
  }

  function isLoginRateLimited(clientKey) {
    const entry = loginFailures.get(clientKey);
    if (!entry) return false;
    if (entry.resetAt <= Date.now()) {
      loginFailures.delete(clientKey);
      return false;
    }
    return entry.count >= LOGIN_MAX_ATTEMPTS;
  }

  function recordLoginFailure(clientKey) {
    const nowMs = Date.now();
    const cur = loginFailures.get(clientKey);
    if (!cur || cur.resetAt <= nowMs) {
      loginFailures.set(clientKey, { count: 1, resetAt: nowMs + LOGIN_WINDOW_MS });
    } else {
      cur.count += 1;
    }
  }

  return http.createServer(async (req, res) => {
    const localPort = req.socket?.localPort || PORT;

    // Security invariant: refuse any non-loopback socket (or private Docker bridge when published 127.0.0.1-only).
    if (!isAllowedClientSocket(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Forbidden: localhost only' }));
      return;
    }

    // Prevent DNS rebinding via spoofed Host headers.
    if (!isAllowedAdminHost(req.headers.host, localPort)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Forbidden host' }));
      return;
    }

    if (!applyCors(req, res, localPort)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${HOST}:${localPort}`);
    const pathname = urlObj.pathname;

    if (pathname === '/api/admin/ping' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/session' && req.method === 'GET') {
      const session = getActiveSession(req);
      if (!session) return sendJson(res, 200, { authenticated: false });
      return sendJson(res, 200, { authenticated: true, csrfToken: session.csrfToken });
    }

    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        return sendJson(res, 415, { error: 'Unsupported Media Type: application/json required' });
      }
      const clientKey = String(req.socket?.remoteAddress || 'loopback');
      if (isLoginRateLimited(clientKey)) {
        return sendJson(res, 429, { error: 'Too many failed login attempts. Try again in a minute.' });
      }
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON request body' });
      }
      if (!verifyAdminPassword(body?.password)) {
        recordLoginFailure(clientKey);
        return sendJson(res, 401, { error: 'Invalid admin password' });
      }
      loginFailures.delete(clientKey);
      const sid = randomBytes(32).toString('hex');
      const csrfToken = randomBytes(32).toString('hex');
      adminSessions.set(sid, { csrfToken, expiresAt: Date.now() + ADMIN_SESSION_TTL_MS });
      if (adminSessions.size > 100) {
        const oldest = adminSessions.keys().next().value;
        adminSessions.delete(oldest);
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Set-Cookie': `dukaan_admin_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ADMIN_SESSION_TTL_MS / 1000}`,
      });
      res.end(JSON.stringify({ ok: true, csrfToken }));
      return;
    }

    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        return sendJson(res, 415, { error: 'Unsupported Media Type: application/json required' });
      }
      const session = getActiveSession(req);
      if (session) {
        if (!safeTokenEqual(req.headers['x-admin-token'], session.csrfToken)) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid CSRF token' });
        }
        adminSessions.delete(session.sid);
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': 'dukaan_admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/' && req.method === 'GET') {
      const session = getActiveSession(req);
      const html = session ? readFileSync(DASHBOARD_HTML_PATH, 'utf8') : LOGIN_HTML;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
      });
      res.end(html);
      return;
    }

    if (pathname.startsWith('/api/admin/')) {
      const session = getActiveSession(req);
      if (!session || !safeTokenEqual(req.headers['x-admin-token'], session.csrfToken)) {
        return sendJson(res, 401, { error: 'Unauthorized: sign in to Boss Panel first' });
      }
      if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(req.method || '')) {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (!contentType.includes('application/json')) {
          return sendJson(res, 415, { error: 'Unsupported Media Type: application/json required' });
        }
      }
      try {
        await handleApi(req, res, pathname, urlObj);
      } catch (err) {
        console.error('[AdminServer Error]:', err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Internal server error' });
        }
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const server = createAdminServer();
  server.listen(PORT, BIND_HOST, () => {
    console.log(`\n🛡️  Dukaan Boss Admin Server (Localhost Only)`);
    console.log(`   URL:      http://${HOST}:${PORT}${ADMIN_IN_DOCKER ? ' (Docker 0.0.0.0 -> host 127.0.0.1 only)' : ''}`);
    console.log(
      ADMIN_PANEL_PASSWORD_CONFIGURED
        ? '   Auth:     Password protected (ADMIN_PANEL_PASSWORD from .env)'
        : `   Auth:     One-time startup passcode: ${ADMIN_PANEL_PASSCODE}`
    );
    console.log(`   Supabase: ${supabaseAdmin ? 'Connected (service_role)' : 'Setup required (SUPABASE_SERVICE_KEY missing in .env)'}`);
    console.log(`   Firebase: ${firebaseMessaging ? `Ready (${firebaseProjectId})` : `Not ready (${firebaseInitError})`}\n`);
  });
}
