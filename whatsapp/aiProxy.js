/**
 * Server-side proxy for model calls.
 *
 * The browser used to call OpenRouter directly with a key injected at build
 * time, which meant the live key shipped inside the public bundle and every
 * shopkeeper's inventory prompt left from their own browser. Now the client
 * calls `/api/ai/chat/completions` on this bot, which holds the key in .env and
 * forwards upstream. Three things are decided here rather than trusted from the
 * caller:
 *
 *   * the upstream key is always the server's — a key in the request body is
 *     dropped, so a caller cannot spend someone else's quota;
 *   * the model comes from .env (`OPENROUTER_MODEL`, plus `AI_MODEL_FALLBACKS`)
 *     — a caller cannot ask for a model the shop's credit cannot afford;
 *   * `provider.data_collection` comes from `AI_DATA_COLLECTION` and defaults to
 *     'deny', so shop data is not retained or trained on by the provider.
 *
 * Note the interaction between the last two: OpenRouter's free models (`:free`)
 * only exist on endpoints that collect data, so a free model serves nothing
 * under `deny`. `AI_DATA_COLLECTION=allow` is then required — or point
 * `OPENROUTER_MODEL` at an ordinary (paid) model and keep the guarantee. The bot
 * logs one line at the first model call when the pair is contradictory.
 */

export const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

/** Used when OPENROUTER_MODEL is unset; a paid model, so the default `deny` holds. */
export const DEFAULT_UPSTREAM_MODEL = 'meta-llama/llama-3.1-8b-instruct';

/** 'allow' only when asked for by name; anything else means 'deny'. */
export function resolveDataCollection(raw) {
  return String(raw == null ? '' : raw).trim().toLowerCase() === 'allow' ? 'allow' : 'deny';
}

/**
 * OpenRouter rejects a longer `models` array with
 * "'models' array must have 3 items or fewer." — a hard 400 on EVERY call,
 * text included, so an over-long list would take the whole AI down rather
 * than merely the extra entries. Truncate instead of forwarding the failure.
 */
export const MAX_FALLBACK_MODELS = 3;

/** "a, b ,c" -> ["a","b","c"], never longer than OpenRouter accepts. */
export function resolveFallbackModels(raw) {
  return String(raw == null ? '' : raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_FALLBACK_MODELS);
}

/** Default output ceiling injected by the server when the caller omits one. */
export const DEFAULT_MAX_TOKENS = 1024;
export const MAX_OUTPUT_TOKENS_CEILING = 8192;

function resolveMaxTokens(raw) {
  const parsed = Number.parseInt(String(raw ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_TOKENS;
  return Math.min(MAX_OUTPUT_TOKENS_CEILING, parsed);
}

/** The model set a shop actually runs, from .env alone. */
export function resolveModelConfig(env = {}) {
  const model = String(env.OPENROUTER_MODEL || '').trim() || DEFAULT_UPSTREAM_MODEL;
  return {
    model,
    models: resolveFallbackModels(env.AI_MODEL_FALLBACKS),
    dataCollection: resolveDataCollection(env.AI_DATA_COLLECTION),
    maxTokens: resolveMaxTokens(env.AI_MAX_TOKENS ?? env.AI_MAX_OUTPUT_TOKENS),
  };
}

// Only these request fields are forwarded upstream. `max_tokens`, `plugins`,
// `api_key`, `model`, `models` and anything else the caller invents are dropped.
const ALLOWED_REQUEST_FIELDS = [
  'messages',
  'temperature',
  'top_p',
  'stream',
  'stream_options',
  'stop',
  'tools',
  'tool_choice',
  'response_format',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'n',
  'user',
  'parallel_tool_calls',
];

export function buildUpstreamRequest({
  body = {},
  apiKey = '',
  referer = '',
  title = 'Dukaan.AI',
  model = DEFAULT_UPSTREAM_MODEL,
  models = [],
  dataCollection = 'deny',
  maxTokens = DEFAULT_MAX_TOKENS,
} = {}) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const safe = {};
  for (const field of ALLOWED_REQUEST_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) safe[field] = source[field];
  }

  const payload = {
    ...safe,
    model,
    // The output ceiling is always the server's, never the caller's.
    max_tokens: resolveMaxTokens(maxTokens),
    provider: {
      ...(source.provider && typeof source.provider === 'object' && !Array.isArray(source.provider)
        ? source.provider
        : {}),
      data_collection: resolveDataCollection(dataCollection),
    },
  };

  const fallbacks = (models || []).filter(Boolean);
  if (fallbacks.length) payload.models = fallbacks;
  else delete payload.models;

  return {
    url: OPENROUTER_ENDPOINT,
    init: {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(referer ? { 'HTTP-Referer': referer } : {}),
        'X-Title': title,
      },
      body: JSON.stringify(payload),
    },
  };
}

/** Per-account hourly call budget for the paid AI proxy route. */
export function createAiQuota({
  maxCalls = Number.parseInt(String(process.env.AI_MAX_CALLS_PER_HOUR || ''), 10) || 30,
  windowMs = 60 * 60 * 1000,
  now = () => Date.now(),
  maxKeys = 5000,
} = {}) {
  const hits = new Map();
  return {
    check(userId) {
      const key = String(userId || '');
      if (!key) return { ok: false, retryAfterSec: 60 };
      const current = now();
      const cutoff = current - windowMs;
      const recent = (hits.get(key) || []).filter((timestamp) => timestamp > cutoff);
      if (recent.length >= maxCalls) {
        hits.set(key, recent);
        const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - current) / 1000));
        return { ok: false, retryAfterSec };
      }
      recent.push(current);
      hits.set(key, recent);
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
      return { ok: true };
    },
  };
}
