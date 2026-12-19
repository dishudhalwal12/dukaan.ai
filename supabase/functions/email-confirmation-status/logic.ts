/**
 * Pure helpers for the `email-confirmation-status` Edge Function.
 *
 * Deliberately free of Deno and Supabase APIs so the same code can be imported
 * and tested under plain node — the same split `capture-session` uses.
 *
 * The question this function answers is unauthenticated by necessity: the whole
 * point is that a device waiting on a confirmation has no session yet. What
 * keeps it from being an email oracle is that the answer carries one bit and
 * nothing else — never the user id, never a timestamp — and that a malformed
 * address is rejected before any lookup happens.
 */

/** One casing and one trim, so the lookup matches `auth.users.email`. */
export const normalizeEmail = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

/** Extracts a bearer token from an Authorization header, or ''. */
export const extractBearerToken = (headerValue: unknown): string => {
  if (typeof headerValue !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match ? match[1].trim() : '';
};

/**
 * Whether an authenticated user's identity matches the requested address.
 * The endpoint only ever answers about the caller's own address.
 */
export const doesAuthenticatedUserMatchEmail = (
  user: { email?: unknown; email_confirmed_at?: unknown; confirmed_at?: unknown } | null | undefined,
  requestedEmail: unknown
): { authorized: boolean; confirmed: boolean } => {
  const authedEmail = normalizeEmail(user?.email);
  const targetEmail = normalizeEmail(requestedEmail);
  if (!authedEmail || !targetEmail || authedEmail !== targetEmail) {
    return { authorized: false, confirmed: false };
  }
  return {
    authorized: true,
    confirmed: Boolean(user?.email_confirmed_at || user?.confirmed_at),
  };
};

/**
 * A shape check, not a deliverability check. Its job is to keep junk out of the
 * database call, so it stays deliberately loose about the local part and firm
 * about the structure: exactly one `@`, a dotted domain with no empty labels.
 */
export const isLikelyEmail = (value: unknown): boolean => {
  const email = normalizeEmail(value);
  if (email.length < 5 || email.length > 254) return false;
  if (/\s/.test(email)) return false;

  const parts = email.split('@');
  if (parts.length !== 2) return false;

  const [local, domain] = parts;
  if (!local || !domain) return false;
  if (!domain.includes('.')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;

  return true;
};

/** The RPC returns a boolean; anything else is not a confirmation. */
export const parseConfirmedFlag = (data: unknown): boolean => data === true;

/**
 * The throttle key: the hop the platform appended to `x-forwarded-for`.
 *
 * That header is client-supplied and a caller can prepend anything to it, so only
 * the LAST entry — the one the platform added — names the caller honestly.
 * Everything before it is discarded, for the same reason `capture-session`
 * discards it.
 */
export const callerKey = (forwardedFor: unknown): string => {
  if (typeof forwardedFor !== 'string') return 'unknown';
  const hops = forwardedFor.split(',').map((hop) => hop.trim()).filter(Boolean);
  return hops.length > 0 ? hops[hops.length - 1]! : 'unknown';
};

/**
 * Capped sliding-window limiter used by the endpoint. The map is bounded so a
 * caller spraying distinct addresses cannot grow a warm instance's memory.
 */
export function createWindowLimiter(
  { maxPerWindow = 30, windowMs = 60_000, maxKeys = 5000 }: { maxPerWindow?: number; windowMs?: number; maxKeys?: number } = {},
  nowFn: () => number = () => Date.now(),
): (key: string) => boolean {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = nowFn();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
    recent.push(now);
    hits.set(key, recent);
    while (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
    return recent.length > maxPerWindow;
  };
}
