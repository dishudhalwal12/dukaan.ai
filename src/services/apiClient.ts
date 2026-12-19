/**
 * Transport helpers for every browser call to the bot's API.
 *
 * Kept free of browser globals so it can be unit-tested under plain node — the
 * caller passes `window.location` in rather than this module reaching for it.
 *
 * Two things live here that fix real deployment bugs:
 *   * the API origin can be moved off the page origin (VITE_API_BASE), so the
 *     Vercel deployment can call the backend directly without a proxy hop;
 *   * requests carry `ngrok-skip-browser-warning`, without which ngrok answers a
 *     browser-shaped request with its HTML warning page instead of JSON.
 */

export function resolveApiUrl(
  base: string | null | undefined,
  endpoint: string,
  location: { hostname?: string; port?: string } | null,
): string {
  const trimmed = typeof base === 'string' ? base.trim().replace(/\/+$/, '') : '';
  if (trimmed) return `${trimmed}${endpoint}`;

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

/**
 * URL for a model call. Unlike the bot routes, the AI proxy also exists as a
 * same-origin Vercel serverless function (`api/ai/chat/completions.js`), so
 * the web build calls it relatively and needs neither the tunnel nor the
 * always-on bot: on Vercel the relative path hits the function, behind the
 * Vite dev server it is proxied to the local bot, and when the bot serves
 * dist/ itself it answers on its own origin — three hosts, one path.
 * Native (Tauri) builds have no same-origin server at all, so they keep the
 * `VITE_API_BASE` bot origin like every other /api call.
 */
export function resolveAiUrl(
  base: string | null | undefined,
  endpoint: string,
  location: { hostname?: string; port?: string } | null,
  isNativeApp = false,
): string {
  if (isNativeApp) return resolveApiUrl(base, endpoint, location);
  return endpoint;
}

/** SSE reconnect bounds: 3 s base, doubling, capped at 30 s, plus jitter. */
export const SSE_RECONNECT_BASE_MS = 3000;
export const SSE_RECONNECT_MAX_MS = 30000;

/**
 * Delay before the next SSE reconnect attempt. Exponential backoff from a
 * 3 s base capped at 30 s, with up to 1 s of jitter so a fleet of clients
 * whose gateway dropped at the same moment does not reconnect in lockstep.
 * `random` is injectable for tests. The caller resets the attempt counter
 * after a successful connect, so the first retry after a healthy stream
 * drops is the base delay again.
 */
export function sseReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.floor(Number(attempt) || 0));
  const backoff = Math.min(
    SSE_RECONNECT_MAX_MS,
    SSE_RECONNECT_BASE_MS * 2 ** safeAttempt,
  );
  const jitter = Math.floor(Math.min(1, Math.max(0, Number(random()) || 0)) * 1000);
  return Math.min(SSE_RECONNECT_MAX_MS, backoff + jitter);
}

export function buildAuthHeaders(
  token: string | null | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...extra, 'ngrok-skip-browser-warning': '1' };
  if (token) headers.Authorization = `Bearer ${token}`;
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
