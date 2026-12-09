import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Content-Security-Policy for the POS served from this origin (posStatic.js).
 * Mirrors the working vercel.json policy for the hosted POS — same-origin
 * scripts, Google Fonts styles/fonts, merchant product imagery over https:,
 * and Supabase over https:/wss: — plus ngrok tunnel hosts, since the bot is
 * routinely reached through a tunnel whose host changes per session and a
 * hardcoded tunnel hostname would rot. frame-ancestors 'none' matches the
 * X-Frame-Options DENY below.
 */
export const POS_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.ngrok-free.dev https://*.ngrok.app wss://*.ngrok-free.dev wss://*.ngrok.app",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

/** True when the request arrived over TLS, directly or via X-Forwarded-Proto. */
function requestIsTls(req) {
  if (!req) return false;
  if (req.secure === true) return true;
  const forwarded = typeof req.get === 'function'
    ? req.get('x-forwarded-proto')
    : req.headers?.['x-forwarded-proto'];
  // Behind a proxy chain the header can be a list ("https, http"); the first
  // hop is the client-facing scheme.
  return String(forwarded || '').split(',')[0].trim().toLowerCase() === 'https';
}

/**
 * Security headers applied to all HTTP responses on the WhatsApp/POS server.
 * HSTS is only sent over TLS: telling a plain-http client to upgrade would
 * brick local http development without adding protection.
 */
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', POS_CONTENT_SECURITY_POLICY);
  if (requestIsTls(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * Enforces per-tenant order mutation ownership: operators may mutate any order,
 * while merchants may mutate only orders stamped with their own userId.
 */
export function isOrderMutationAuthorized(req, order) {
  if (!req?.auth?.userId) return false;
  if (req.auth.isOperator) return true;
  if (!order?.userId) return false;
  return String(order.userId) === String(req.auth.userId);
}

function isPrivateOrLoopbackIp(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) return true;
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrLoopbackIp(clean.slice(7));
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    // Special-purpose / non-routable ranges (L10). A webhook must never be
    // pointed at benchmarking, documentation, reserved, multicast or the
    // IANA special-purpose blocks: none is a legitimate public endpoint and
    // several (multicast, reserved) reach the host's own network stack.
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF special-purpose
    if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
    if (a === 192 && b === 31 && c === 196) return true; // 192.31.196.0/24 AS112-v4
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
    if (a >= 224 && a <= 239) return true; // 224.0.0.0/4 multicast
    if (a >= 240) return true; // 240.0.0.0/4 reserved, incl. 255.255.255.255 broadcast
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    // Parse the leading hextets numerically so expanded forms (0fec::/1)
    // cannot slip past a prefix-string check.
    const hextets = clean.split(':').map((h) => (h === '' ? 0 : parseInt(h, 16)));
    const [first, second] = hextets;
    if (Number.isFinite(first)) {
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
      if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
      if (first === 0x2001 && second === 0x0db8) return true; // 2001:db8::/32 documentation
    }
    return false;
  }
  return false;
}

/** Returns true if a string contains CR, LF, or NUL control characters. */
export function hasControlChars(raw) {
  return /[\r\n\0]/.test(String(raw == null ? '' : raw));
}

/**
 * Validates and normalizes outbound webhook URLs against SSRF and header injection.
 */
export function validateWebhookUrl(rawUrl) {
  const raw = String(rawUrl == null ? '' : rawUrl);
  if (hasControlChars(raw)) {
    return { valid: false, error: 'Webhook URL must not contain newline or control characters' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true, url: '' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid webhook URL format' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, error: 'Webhook URL must use http:// or https://' };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrLoopbackIp(host)
  ) {
    return { valid: false, error: 'Webhook URL cannot target localhost or private network addresses' };
  }
  return { valid: true, url: parsed.toString(), host };
}

/**
 * Resolves DNS A/AAAA records for a webhook URL and rejects private/loopback targets
 * to defeat DNS rebinding and indirect internal IP targeting.
 */
export async function resolveAndValidateWebhookUrl(
  rawUrl,
  lookupFn = (host) => dns.lookup(host, { all: true }),
  timeoutMs = 5000
) {
  const baseCheck = validateWebhookUrl(rawUrl);
  if (!baseCheck.valid || !baseCheck.url) {
    return baseCheck;
  }
  const host = baseCheck.host;
  if (net.isIP(host)) {
    return { valid: true, url: baseCheck.url, host, addresses: [host] };
  }
  try {
    // dns.lookup cannot be cancelled, but the caller must not hang forever
    // on a stuck resolver: race it against the timeout and fail closed.
    const lookupPromise = Promise.resolve().then(() => lookupFn(host));
    let records;
    if (timeoutMs > 0) {
      let timer;
      try {
        records = await Promise.race([
          lookupPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Webhook hostname resolution timed out')), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      records = await lookupPromise;
    }
    const list = Array.isArray(records) ? records : [];
    if (list.length === 0) {
      return { valid: false, error: 'Webhook hostname did not resolve' };
    }
    const addresses = [];
    for (const rec of list) {
      const addr = typeof rec === 'string' ? rec : rec?.address;
      if (!addr || isPrivateOrLoopbackIp(addr)) {
        return { valid: false, error: 'Webhook URL resolved to a private or loopback network address' };
      }
      addresses.push(String(addr));
    }
    // The validated addresses travel with the check so the delivery step can
    // pin its connection to exactly these IPs (see httpsRequestWithPinnedDns)
    // instead of resolving a second time into a possibly-rebound answer.
    return { valid: true, url: baseCheck.url, host, addresses };
  } catch {
    return { valid: false, error: 'Webhook hostname resolution failed' };
  }
}

/**
 * Minimal webhook POST with the DNS answer pinned (M14, DNS-rebinding TOCTOU).
 *
 * validate-then-fetch with the global fetch resolves the hostname TWICE: once
 * in resolveAndValidateWebhookUrl and once inside fetch, and a rebinding
 * attacker answers a public IP to the first lookup and 127.0.0.1 to the
 * second. Global fetch cannot take a custom lookup without the `undici`
 * package (not a dependency here, and Node's bundled undici is not importable
 * as a module), so instead this helper connects with node:http/https to the
 * already-validated IP while keeping the original hostname as the TLS
 * servername and Host header — the socket goes to the pinned address, TLS
 * still verifies against the hostname the operator configured.
 *
 * `target` is either a URL string (resolved + validated here) or the check
 * object returned by resolveAndValidateWebhookUrl, whose `addresses` are
 * reused verbatim — never re-resolved. Redirects fail closed, matching the
 * `redirect: 'error'` the fetch call sites used. Resolves on response
 * headers (callers only read status) with a fetch-shaped
 * { ok, status, statusText, __fetchTimeoutCleanup }.
 */
export async function httpsRequestWithPinnedDns(target, { headers = {}, body = '', timeoutMs = 8000, lookupFn, allowPrivatePinnedForTest = false } = {}) {
  let urlString;
  let addresses;
  let host;
  if (typeof target === 'string') {
    const check = await resolveAndValidateWebhookUrl(target, lookupFn);
    if (!check.valid || !check.url) {
      throw new Error(check.error || 'Invalid webhook URL');
    }
    urlString = check.url;
    addresses = check.addresses;
    host = check.host;
  } else if (target && typeof target === 'object' && target.url) {
    urlString = target.url;
    host = target.host || new URL(urlString).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    addresses = Array.isArray(target.addresses) && target.addresses.length ? [...target.addresses] : undefined;
    if (!addresses) {
      const check = await resolveAndValidateWebhookUrl(urlString, lookupFn);
      if (!check.valid || !check.url) {
        throw new Error(check.error || 'Invalid webhook URL');
      }
      addresses = check.addresses;
    }
  } else {
    throw new Error('Invalid webhook URL');
  }

  // Defense in depth: never connect to a blocked address, whatever the
  // caller's check object claims. The test-only seam lets the hermetic
  // suites point the pinned socket at a loopback test server; no production
  // call site passes it (asserted in test_security_hardening.js).
  const pinned = addresses.find((addr) => (allowPrivatePinnedForTest || !isPrivateOrLoopbackIp(addr)) && net.isIP(String(addr).replace(/^\[|\]$/g, '')));
  if (!pinned) {
    throw new Error('Webhook URL resolved to a private or loopback network address');
  }
  const pinnedIp = String(pinned).replace(/^\[|\]$/g, '');

  const parsed = new URL(urlString);
  const isHttps = parsed.protocol === 'https:';
  // Host header keeps a non-default port, like a normal client would send.
  const defaultPort = isHttps ? '443' : '80';
  const hostForHeader = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const hostHeader = parsed.port && parsed.port !== defaultPort ? `${hostForHeader}:${parsed.port}` : hostForHeader;
  const bodyText = body == null ? '' : String(body);

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const transport = isHttps ? https : http;
    const req = transport.request({
      protocol: parsed.protocol,
      host: pinnedIp,
      port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'POST',
      // SNI + certificate verification stay bound to the configured name
      // even though the TCP peer is the pinned IP (skipped for literals).
      servername: net.isIP(host) ? undefined : host,
      headers: {
        ...headers,
        Host: hostHeader,
        'Content-Length': Buffer.byteLength(bodyText),
      },
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error('Webhook request timed out'));
      rejectPromise(new Error('Webhook request timed out'));
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });

    req.on('response', (res) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) {
        res.resume();
        req.destroy();
        rejectPromise(new Error('Webhook redirect blocked'));
        return;
      }
      // Status-only contract: the caller never reads the body, so stop the
      // socket instead of waiting on a slow drip body.
      res.resume();
      req.destroy();
      resolvePromise({
        ok: status >= 200 && status < 300,
        status,
        statusText: res.statusMessage || '',
        __fetchTimeoutCleanup: () => {},
      });
    });

    req.end(bodyText);
  });
}

let rateLimitBypassWarned = false;

/**
 * Whether the DUKAAN_DISABLE_RATE_LIMIT escape hatch is honored right now.
 * Gate (Batch 5 / H-D6): the variable is a TEST-ONLY opt-out. It works only
 * under NODE_ENV=test; in any other environment it is ignored and warned
 * about once, so a stray `DUKAAN_DISABLE_RATE_LIMIT=1` copied from a dev
 * shell into production cannot silently disarm every limiter.
 */
export function defaultRateLimitBypass(env = process.env) {
  if (env.DUKAAN_DISABLE_RATE_LIMIT !== '1') return false;
  if (env.NODE_ENV === 'test') return true;
  if (!rateLimitBypassWarned) {
    rateLimitBypassWarned = true;
    console.warn(
      '[Security] DUKAAN_DISABLE_RATE_LIMIT=1 is set but NODE_ENV is not "test"; ignoring it. ' +
      'The rate-limit bypass is honored only in the test environment.'
    );
  }
  return false;
}

/**
 * Simple sliding-window in-memory rate limiter.
 * Disabled only when DUKAAN_DISABLE_RATE_LIMIT=1 AND NODE_ENV=test (see
 * defaultRateLimitBypass); callers may still pass an explicit `bypass`.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  bypass = () => defaultRateLimitBypass(),
  keyGenerator = (req) => String(req.auth?.userId || req.ip || req.socket?.remoteAddress || 'anon'),
} = {}) {
  const hits = new Map();

  return function rateLimiter(req, res, next) {
    if (typeof bypass === 'function' && bypass(req)) {
      return next();
    }
    const key = String(keyGenerator(req) || 'anon');
    const now = Date.now();
    const cutoff = now - windowMs;
    const timestamps = (hits.get(key) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= max) {
      const oldest = timestamps[0];
      const retrySec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({ error: 'Too many requests. Please slow down.' });
    }
    timestamps.push(now);
    hits.set(key, timestamps);
    if (hits.size > 1000) {
      for (const [entryKey, list] of hits.entries()) {
        if (!list.length || list[list.length - 1] <= cutoff) {
          hits.delete(entryKey);
        }
      }
    }
    return next();
  };
}
