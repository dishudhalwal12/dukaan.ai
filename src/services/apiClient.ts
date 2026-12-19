/**
 * Transport helpers for every browser call to the bot's API.
 *
 * Kept free of browser globals so it can be unit-tested under plain node — the
 * caller passes `window.location` in rather than this module reaching for it.
 *
 * The API origin is a short, compiled-in allowlist. A login token is only ever
 * attached to one of those origins, so a tampered build/env cannot forward a
 * shopkeeper's session to an address the operator does not own.
 */

/** Origins owned by the project (plus local development). */
export const ALLOWED_API_ORIGINS: readonly string[] = Object.freeze([
  'https://dukaan-ai-hypnexis.vercel.app',
  'http://localhost:5001',
  'http://127.0.0.1:5001',
]);

export function isAllowedApiOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false;
  try {
    return ALLOWED_API_ORIGINS.includes(new URL(origin).origin);
  } catch {
    return false;
  }
}

export function isAllowedApiUrl(
  targetUrl: string | null | undefined,
  location: { hostname?: string; port?: string; origin?: string } | null = null,
): boolean {
  const raw = String(targetUrl || '').trim();
  if (!raw) return false;
  // Relative URLs stay on the current origin (the app shell itself).
  if (raw.startsWith('/')) return true;
  try {
    const origin = new URL(raw).origin;
    if (isAllowedApiOrigin(origin)) return true;
    if (location) {
      const currentOrigin =
        (location as { origin?: string }).origin ||
        (location.hostname
          ? `${location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? 'http:' : 'https:'}//${location.hostname}${location.port ? `:${location.port}` : ''}`
          : '');
      if (currentOrigin && origin === currentOrigin) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveApiUrl(
  base: string | null | undefined,
  endpoint: string,
  location: { hostname?: string; port?: string; origin?: string } | null,
): string {
  const trimmed = typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';
  if (trimmed) {
    // An address outside the compiled allowlist is never used as an API base;
    // fall back to the same origin rather than shipping tokens to it.
    if (isAllowedApiOrigin(trimmed)) return `${trimmed}${endpoint}`;
    return endpoint;
  }

  // Dev server on some port other than the bot's: talk to the bot directly. In
  // every other case the call is same-origin (in dev, Vite proxies /api).
  const isLocalDev =
    !!location &&
    (location.hostname === 'localhost' || location.hostname === '127.0.0.1') &&
    !!location.port &&
    location.port !== '5001';

  if (isLocalDev) return `http://localhost:5001${endpoint}`;
  return endpoint;
}

export function buildAuthHeaders(
  token: string | null | undefined,
  extra: Record<string, string> = {},
  targetUrl?: string | null,
  location: { hostname?: string; port?: string; origin?: string } | null = null,
): Record<string, string> {
  const headers: Record<string, string> = { ...extra, 'ngrok-skip-browser-warning': '1' };
  const canAttach = !targetUrl || isAllowedApiUrl(targetUrl, location);
  if (token && canAttach) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/**
 * Incremental SSE frame parser. A network chunk can end mid-frame, so the
 * caller keeps `rest` and prepends it to the next chunk.
 */
export function parseSseBuffer(buffer: string): { messages: string[]; rest: string } {
  const parts = String(buffer).split('\n\n');
  const rest = parts.pop() ?? '';
  const messages: string[] = [];
  for (const block of parts) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (data.length) messages.push(data.join('\n'));
  }
  return { messages, rest };
}
