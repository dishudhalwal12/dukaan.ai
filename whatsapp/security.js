import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Shared backend security helpers.
 *
 * Every outbound webhook and every unauthenticated burst passes through here so
 * the checks live in one testable place rather than being copied between the
 * WhatsApp bridge routes and their tests.
 */

export function hasControlChars(value) {
  return /[\r\n\0]/.test(String(value == null ? '' : value));
}

export function isPrivateOrLoopbackIp(raw) {
  const ip = String(raw || '').replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (!ip) return true;
  if (ip === 'localhost' || ip.endsWith('.localhost') || ip.endsWith('.local') || ip.endsWith('.internal')) return true;
  if (ip.startsWith('::ffff:')) return isPrivateOrLoopbackIp(ip.slice(7));
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 192 && b === 0 && c === 2) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 198 && b === 51 && c === 100) return true;
    if (a === 203 && b === 0 && c === 113) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const hextets = ip.split(':').map((part) => (part === '' ? 0 : parseInt(part, 16)));
    const [first, second] = hextets;
    if (Number.isFinite(first)) {
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
      if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
      if (first === 0x2001 && second === 0x0db8) return true; // documentation
    }
    return false;
  }
  return false;
}

/**
 * Syntax + local-host validation for a webhook target. Only https is accepted
 * and the value may not contain CR/LF/NUL (those would inject a new .env line).
 */
export function validateWebhookUrl(rawUrl, { allowEmpty = true } = {}) {
  const raw = String(rawUrl == null ? '' : rawUrl);
  if (hasControlChars(raw)) {
    return { valid: false, error: 'Webhook URL must not contain newline or control characters' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return allowEmpty ? { valid: true, url: '' } : { valid: false, error: 'Webhook URL is required' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid webhook URL format' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use https://' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Webhook URL must not contain credentials' };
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
    return { valid: false, error: 'Webhook URL cannot target localhost or a private network address' };
  }
  return { valid: true, url: parsed.toString(), host };
}

export async function resolveAndValidateWebhookUrl(
  rawUrl,
  lookupFn = (host) => dns.lookup(host, { all: true }),
  timeoutMs = 5000
) {
  const base = validateWebhookUrl(rawUrl, { allowEmpty: false });
  if (!base.valid) return base;
  const host = base.host;
  if (net.isIP(host)) {
    if (isPrivateOrLoopbackIp(host)) {
      return { valid: false, error: 'Webhook URL cannot target localhost or a private network address' };
    }
    return { valid: true, url: base.url, host, addresses: [host] };
  }
  try {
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
    if (list.length === 0) return { valid: false, error: 'Webhook hostname did not resolve' };
    const addresses = [];
    for (const record of list) {
      const address = typeof record === 'string' ? record : record?.address;
      if (!address || isPrivateOrLoopbackIp(address)) {
        return { valid: false, error: 'Webhook URL resolved to a private or loopback network address' };
      }
      addresses.push(String(address));
    }
    return { valid: true, url: base.url, host, addresses };
  } catch {
    return { valid: false, error: 'Webhook hostname resolution failed' };
  }
}

/**
 * POST to an already-validated public target, pinning the TCP connection to the
 * address DNS returned during validation. Redirects are refused and the whole
 * exchange is bounded by a timeout.
 */
export async function postWebhook(
  target,
  { payload, headers = {}, timeoutMs = 8000, lookupFn, allowPrivatePinnedForTest = false } = {}
) {
  const checked =
    typeof target === 'string'
      ? await resolveAndValidateWebhookUrl(target, lookupFn)
      : target && typeof target === 'object'
        ? target
        : { valid: false, error: 'Invalid webhook URL' };
  if (!checked.valid || !checked.url) {
    const error = new Error(checked.error || 'Invalid webhook URL');
    error.code = 'invalid_webhook_url';
    throw error;
  }
  const parsed = new URL(checked.url);
  const host = checked.host || parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const addresses = Array.isArray(checked.addresses) && checked.addresses.length
    ? checked.addresses
    : await resolveAndValidateWebhookUrl(checked.url, lookupFn).then((r) => r.addresses || []);
  const pinned = addresses.find(
    (address) => (allowPrivatePinnedForTest || !isPrivateOrLoopbackIp(address)) && net.isIP(String(address).replace(/^\[|\]$/g, ''))
  );
  if (!pinned) {
    const error = new Error('Webhook URL resolved to a private or loopback network address');
    error.code = 'invalid_webhook_url';
    throw error;
  }
  const pinnedIp = String(pinned).replace(/^\[|\]$/g, '');
  const isHttps = parsed.protocol === 'https:';
  const defaultPort = isHttps ? '443' : '80';
  const hostForHeader = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const hostHeader = parsed.port && parsed.port !== defaultPort ? `${hostForHeader}:${parsed.port}` : hostForHeader;
  const bodyText = JSON.stringify(payload == null ? {} : payload);

  return new Promise((resolve, reject) => {
    let settled = false;
    const transport = isHttps ? https : http;
    const req = transport.request({
      protocol: parsed.protocol,
      host: pinnedIp,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname || '/'}${parsed.search || ''}`,
      method: 'POST',
      servername: net.isIP(host) ? undefined : host,
      headers: {
        'Content-Type': 'application/json',
        ...headers,
        Host: hostHeader,
        'Content-Length': Buffer.byteLength(bodyText),
      },
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy(new Error('Webhook request timed out'));
      reject(new Error('Webhook request timed out'));
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      const status = res.statusCode || 0;
      res.resume();
      req.destroy();
      if (settled) return;
      settled = true;
      if (status >= 300 && status < 400) {
        reject(new Error('Webhook redirect blocked'));
        return;
      }
      resolve({ ok: status >= 200 && status < 300, status, statusText: res.statusMessage || '' });
    });
    req.end(bodyText);
  });
}

/** Sliding-window limiter keyed by the caller. */
export function createRateLimiter({
  windowMs = 60_000,
  max = 120,
  keyGenerator = (req) => String(req.auth?.userId || req.ip || req.socket?.remoteAddress || 'anonymous'),
  maxKeys = 5000,
  now = () => Date.now(),
  bypass = () => false,
} = {}) {
  const hits = new Map();
  return function rateLimiter(req, res, next) {
    if (typeof bypass === 'function' && bypass(req)) return next();
    const key = String(keyGenerator(req) || 'anonymous');
    const current = now();
    const cutoff = current - windowMs;
    const recent = (hits.get(key) || []).filter((timestamp) => timestamp > cutoff);
    if (recent.length >= max) {
      const retrySec = Math.max(1, Math.ceil((recent[0] + windowMs - current) / 1000));
      if (res && typeof res.setHeader === 'function') res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({ error: 'rate_limited', message: 'Too many requests. Please slow down.' });
    }
    recent.push(current);
    hits.set(key, recent);
    while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
    return next();
  };
}
