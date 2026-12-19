import crypto from 'node:crypto';
import { parseJwtPayload } from '../mcp/authConfig.js';
import { sharedRevocationStore } from '../mcp/tokenRevocation.js';

/**
 * Who may call what on the bot's HTTP API.
 *
 * The bot is reachable on a public tunnel, so the API is a trust boundary: an
 * unauthenticated caller must not be able to read another shop's orders, send
 * messages as the business number, or touch the WhatsApp session at all.
 *
 * Three policies:
 *   public   — reachable by anyone (a health check that needs a login is not a
 *              health check)
 *   auth     — any caller holding a valid Supabase access token
 *   operator — a valid token whose user id is in OPERATOR_USER_IDS; used for
 *              routes that act on the shared WhatsApp session or expose other
 *              people's conversations
 *
 * The policy table fails CLOSED: a route nobody declared is `auth`, never
 * `public`.
 */

const PUBLIC_EXACT = new Set(['/api/status']);

// Routes that act on the shared WhatsApp session, send as the business, or
// expose customer conversations. A plain logged-in shopkeeper must not reach
// these, because the WhatsApp link and the chat history are shared across every
// shop on this bot.
const OPERATOR_EXACT = new Set([
  '/api/qr',
  '/api/refresh-qr',
  '/api/pairing-code',
  '/api/logout',
  '/api/send',
  '/api/dukan/ai-config',
  '/api/dukan/ai-test',
]);
const OPERATOR_PREFIXES = ['/api/chats', '/api/webhook'];

// Routes that any signed-in account may use. Everything else is denied rather
// than silently inheriting the auth tier.
const AUTH_EXACT = new Set([
  '/api/ai/chat/completions',
  '/api/auth/revoke',
  '/api/dukan/catalog',
  '/api/dukan/catalog/sync',
  '/api/dukan/orders',
  '/api/dukan/stats',
  '/events',
]);
const AUTH_PREFIXES = ['/api/dukan/catalog/', '/api/dukan/orders/'];

function isAbsoluteFormRequestTarget(value) {
  const raw = String(value == null ? '' : value).trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith('//');
}

function normalizePath(p) {
  let s = String(p == null ? '/' : p);
  for (const sep of ['?', '#']) {
    const i = s.indexOf(sep);
    if (i !== -1) s = s.slice(0, i);
  }
  if (isAbsoluteFormRequestTarget(s)) return null;
  try {
    s = decodeURIComponent(s);
  } catch {
    return null;
  }
  // A path with control characters or backslashes cannot be one Express will
  // route predictably; refuse rather than guess.
  if (/[\r\n\0\\]/.test(s)) return null;
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s.toLowerCase();
}

export function resolvePolicy(method, path) {
  const p = normalizePath(path);
  if (!p || p.startsWith('//')) return 'deny';
  if (PUBLIC_EXACT.has(p)) return 'public';
  if (OPERATOR_EXACT.has(p)) return 'operator';
  if (OPERATOR_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`))) return 'operator';
  if (AUTH_EXACT.has(p)) return 'auth';
  if (AUTH_PREFIXES.some((prefix) => p.startsWith(prefix))) return 'auth';
  return 'deny';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * @param {object} options
 * @param {string} options.supabaseUrl  project URL, used to verify the token
 * @param {string} options.supabaseKey  project key, sent as `apikey`
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.ttlMs]      how long a verified token is trusted
 * @param {number} [options.maxEntries] cap on the verification cache
 * @param {Function} [options.now]
 * @param {Set<string>} [options.operatorIds]
 * @param {object} [options.revocationStore]
 */
export function createApiAuth({
  supabaseUrl = '',
  supabaseKey = '',
  fetchImpl = globalThis.fetch,
  ttlMs = 60000,
  failureTtlMs = 30000,
  maxEntries = 500,
  now = () => Date.now(),
  operatorIds = new Set(),
  revocationStore = sharedRevocationStore,
} = {}) {
  const base = String(supabaseUrl || '').replace(/\/+$/, '');
  const projectKey = String(supabaseKey || '');
  const operators = operatorIds instanceof Set ? operatorIds : new Set(operatorIds || []);

  // The POS polls orders every 2.5s. Verifying the token against Supabase on
  // every poll would double the project's request volume for no security gain,
  // so a verified token is trusted for `ttlMs` (capped at the token's own expiry).
  const cache = new Map();
  const failedCache = new Map();

  function cached(token) {
    const key = hashToken(token);
    if (revocationStore && revocationStore.isRevoked(token)) {
      cache.delete(key);
      return null;
    }
    const hit = cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now()) {
      cache.delete(key);
      return null;
    }
    return hit.userId;
  }

  function recentlyFailed(token) {
    const key = hashToken(token);
    const hit = failedCache.get(key);
    if (!hit) return false;
    if (hit.expiresAt <= now()) {
      failedCache.delete(key);
      return false;
    }
    return true;
  }

  function rememberFailure(token) {
    const key = hashToken(token);
    failedCache.delete(key);
    failedCache.set(key, { expiresAt: now() + Math.max(1, failureTtlMs) });
    while (failedCache.size > maxEntries) {
      failedCache.delete(failedCache.keys().next().value);
    }
  }

  function remember(token, userId) {
    const key = hashToken(token);
    cache.delete(key);
    failedCache.delete(key);

    const payload = parseJwtPayload(token);
    const tokenExpMs = Number.isFinite(payload?.exp) ? payload.exp * 1000 : null;

    if (tokenExpMs !== null && tokenExpMs <= now()) {
      return; // Token has expired, do not cache
    }

    const expiresAt = tokenExpMs !== null
      ? Math.min(tokenExpMs, now() + ttlMs)
      : now() + ttlMs;

    cache.set(key, { userId, expiresAt });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }

  function revoke(token) {
    if (!token) return;
    const key = hashToken(token);
    cache.delete(key);
    const payload = parseJwtPayload(token);
    const tokenExpMs = Number.isFinite(payload?.exp) ? payload.exp * 1000 : null;
    if (revocationStore) {
      revocationStore.revoke(token, tokenExpMs);
    }
  }

  async function verify(token) {
    if (revocationStore && revocationStore.isRevoked(token)) return null;

    const payload = parseJwtPayload(token);
    if (payload?.exp && payload.exp * 1000 <= now()) {
      return null;
    }

    const hit = cached(token);
    if (hit) return hit;
    if (recentlyFailed(token)) return null;
    if (!base || !projectKey || typeof fetchImpl !== 'function') return null;
    let res;
    try {
      res = await fetchImpl(`${base}/auth/v1/user`, {
        headers: { apikey: projectKey, Authorization: `Bearer ${token}` },
      });
    } catch {
      rememberFailure(token);
      return null; // a verification that cannot complete must not open the API
    }
    if (!res || res.status !== 200) {
      cache.delete(hashToken(token));
      // Only a definite rejection is negatively cached; a 5xx may be transient
      // and must not lock out a legitimate session for the failure window.
      if (res && res.status >= 400 && res.status < 500) rememberFailure(token);
      return null;
    }
    let user;
    try {
      user = await res.json();
    } catch {
      return null;
    }
    const userId = user && user.id ? String(user.id) : '';
    if (!userId) return null;
    remember(token, userId);
    return userId;
  }

  function bearer(headerValue) {
    const raw = String(headerValue == null ? '' : headerValue).trim();
    const match = /^Bearer\s+(.+)$/i.exec(raw);
    return match ? match[1].trim() : '';
  }

  /**
   * Express middleware. Mount as `app.use('/api', apiAuth.run)` BEFORE any
   * route, so no route can be reached without passing the policy.
   */
  function run(req, res, next) {
    const original = req.originalUrl || '';
    if (isAbsoluteFormRequestTarget(original)) {
      return res.status(404).json({ error: 'not_found' });
    }
    // Express routes the path after stripping the mount prefix. Classify exactly
    // that routed path, not the raw request target the caller controls.
    const routedPath =
      req.path !== undefined || req.baseUrl !== undefined
        ? `${req.baseUrl || ''}${req.path || ''}`
        : original;
    const policy = resolvePolicy(req.method, routedPath);
    if (policy === 'deny') return res.status(404).json({ error: 'not_found' });
    if (policy === 'public') return next();

    const token = bearer(req.headers && (req.headers.authorization || req.headers.Authorization));
    if (!token) return res.status(401).json({ error: 'unauthorized' });

    return verify(token).then(
      (userId) => {
        if (!userId) return res.status(401).json({ error: 'unauthorized' });
        req.auth = { userId, isOperator: operators.has(userId), token };
        if (policy === 'operator' && !req.auth.isOperator) {
          return res.status(403).json({ error: 'forbidden' });
        }
        return next();
      },
      () => res.status(401).json({ error: 'unauthorized' }),
    );
  }

  return { policyFor: resolvePolicy, run, verify, revoke };
}
