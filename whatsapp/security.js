import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * Security headers applied to all HTTP responses on the WhatsApp/POS server.
 */
export function securityHeadersMiddleware(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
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
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) return true;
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
    return { valid: true, url: baseCheck.url };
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
    for (const rec of list) {
      const addr = typeof rec === 'string' ? rec : rec?.address;
      if (!addr || isPrivateOrLoopbackIp(addr)) {
        return { valid: false, error: 'Webhook URL resolved to a private or loopback network address' };
      }
    }
    return { valid: true, url: baseCheck.url };
  } catch {
    return { valid: false, error: 'Webhook hostname resolution failed' };
  }
}

/**
 * Simple sliding-window in-memory rate limiter.
 * Disabled in unit tests only when DUKAAN_DISABLE_RATE_LIMIT=1 is explicitly set.
 */
export function createRateLimiter({
  windowMs = 60_000,
  max = 60,
  bypass = () => process.env.DUKAAN_DISABLE_RATE_LIMIT === '1',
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
