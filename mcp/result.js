import { redact } from './logging.js';

/** Uniform tool results: a readable text line plus structured data for hosts. */

export function ok(text, structured = {}) {
  return {
    content: [{ type: 'text', text }],
    structuredContent: { ok: true, ...structured },
  };
}

export function fail(code, message, details = undefined) {
  const payload = { ok: false, code, message, ...(details === undefined ? {} : { details }) };
  return {
    isError: true,
    content: [{ type: 'text', text: `${code}: ${message}` }],
    structuredContent: payload,
  };
}

/**
 * Data-layer codes that all mean "the server could not read/write a Supabase row".
 * They share one failure mode worth translating: PostgREST's "Invalid API key".
 */
const DATABASE_CODES = new Set([
  'profile_unavailable',
  'address_unavailable',
  'address_save_failed',
  'address_delete_failed',
  'quote_unavailable',
  'quote_save_failed',
  'order_unavailable',
  'order_update_failed',
  'order_failed',
  'registry_unavailable',
  'catalog_unavailable',
  'limit_unavailable',
  'location_save_failed',
  'location_clear_failed',
]);

/**
 * Friendly lines for the placement RPC's own exception codes (ERRCODE P0001
 * messages are the bare code, e.g. `insufficient_stock`). These are business
 * answers, not leaks: each one is safe and useful for the customer to hear.
 */
const PLACEMENT_MESSAGES = {
  quote_not_found: 'That order preview no longer exists. Ask for a fresh preview.',
  quote_not_owned: 'That preview belongs to a different account.',
  quote_already_used: 'That preview was already used to place an order.',
  quote_expired: 'That preview expired. Ask for a fresh preview before placing the order.',
  insufficient_stock: 'Some items no longer have enough stock. Ask for a fresh preview.',
  product_not_found: 'Some items are no longer in the shop catalog. Ask for a fresh preview.',
  mcp_channel_service_only: 'This order channel is not available.',
};

/**
 * Turns a thrown DataError into a tool result.
 *
 * One translation matters more than the rest. When Supabase answers "Invalid API
 * key", the server's own anon key has been refused (usually a rotated key still
 * sitting in a Vercel env var). Passed through untouched, that surfaces as
 * `profile_unavailable: Invalid API key`, which sounds like the customer's
 * credential and made an assistant advise "re-authenticate the Dukaan MCP
 * server" — advice that can never work, because the key lives on the server.
 * Naming the variable and the operator is what lets the assistant say something
 * true instead.
 */
export function fromError(error, fallbackCode = 'internal_error') {
  let code = error?.code && typeof error.code === 'string' ? error.code : fallbackCode;
  let message = error?.message || 'Something went wrong.';

  if (PLACEMENT_MESSAGES[code]) {
    return fail(code, PLACEMENT_MESSAGES[code]);
  }

  if (DATABASE_CODES.has(code) && /invalid api key/i.test(message)) {
    code = 'anon_key_invalid';
    message =
      'The Dukaan MCP server cannot reach the database: its SUPABASE_ANON_KEY is not valid for the project. '
      + 'This is a server configuration problem, not a customer credential — re-authenticating will not fix it. '
      + 'Tell the Dukaan operator to update SUPABASE_ANON_KEY (or check /health).';
  } else if (DATABASE_CODES.has(code)) {
    // Raw PostgREST/Postgres text ("duplicate key value violates unique
    // constraint ...", SQLSTATEs, table names) is an operator detail, not a
    // customer message. Log it server-side (redacted) and answer generically;
    // the code still travels so the assistant can branch on it.
    console.error(`[mcp] database error ${code}: ${redact(message)}`);
    message = 'The database could not complete that request. Try again shortly.';
  } else if (code === 'internal_error' || code === fallbackCode) {
    console.error(`[mcp] internal error: ${redact(message)}`);
    message = 'Something went wrong. Try again.';
  }

  return fail(code, message);
}
