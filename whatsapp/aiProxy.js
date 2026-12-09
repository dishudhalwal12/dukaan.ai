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
export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';
export const DEFAULT_OPENCODE_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_OPENCODE_VISION_MODEL = 'deepseek-v4.1-flash';
export const OPENCODE_TEXT_FALLBACKS = ['deepseek-v4.1-flash', 'glm-5.3-flash', 'deepseek-v4-pro'];
export const OPENCODE_VISION_FALLBACKS = ['deepseek-v4.1-flash', 'glm-5.3-flash', 'mimo-v2.6-flash'];

/** Used when OPENROUTER_MODEL is unset; a paid model, so the default `deny` holds. */
export const DEFAULT_UPSTREAM_MODEL = 'meta-llama/llama-3.1-8b-instruct';

/** Default deadline for an upstream model fetch (H-B6), headers included. */
export const AI_UPSTREAM_TIMEOUT_MS = 30_000;

/**
 * Fetch with an AbortController deadline (the dukanCloud.restRequest pattern),
 * optionally linked to a caller signal (e.g. client disconnect). The timer is
 * left running after headers arrive so it still bounds a slow body read; it
 * aborts harmlessly once the timeout passes, and callers that finish early
 * can invoke `response.__fetchTimeoutCleanup?.()` to clear it sooner.
 */
export async function fetchWithTimeout(url, init = {}, { timeoutMs = AI_UPSTREAM_TIMEOUT_MS, signal: parentSignal, fetchImpl = globalThis.fetch } = {}) {
  const ctrl = new AbortController();
  // Not unref'd: this timer IS the deadline for a possibly handle-less hung
  // fetch, so it must keep the loop alive until it fires or is cleaned up.
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    parentSignal?.removeEventListener?.('abort', onParentAbort);
  };
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    try { res.__fetchTimeoutCleanup = cleanup; } catch {}
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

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

/** The model set a shop actually runs, from .env alone. */
export function resolveModelConfig(env = {}) {
  const model = String(env.OPENROUTER_MODEL || '').trim() || DEFAULT_UPSTREAM_MODEL;
  return {
    model,
    models: resolveFallbackModels(env.AI_MODEL_FALLBACKS),
    dataCollection: resolveDataCollection(env.AI_DATA_COLLECTION),
  };
}

export function buildUpstreamRequest({
  body = {},
  apiKey = '',
  referer = '',
  title = 'Dukaan.AI',
  model = DEFAULT_UPSTREAM_MODEL,
  models = [],
  dataCollection = 'deny',
  signal,
} = {}) {
  // Never forward a caller-supplied key or model: the first would spend another
  // account's quota, the second could pick a model the shop cannot afford.
  const { api_key: _dropApiKey, model: _dropModel, models: _dropModels, ...safe } = body || {};

  const payload = {
    ...safe,
    model,
    provider: {
      ...(safe.provider && typeof safe.provider === 'object' ? safe.provider : {}),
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
      ...(signal ? { signal } : {}),
    },
  };
}

/** True when any message in the request carries an image payload (bill photo). */
export function bodyHasImageInput(body = {}) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some(
    (m) =>
      Array.isArray(m?.content) &&
      m.content.some((p) => p?.type === 'image_url' || p?.type === 'image' || Boolean(p?.inlineData))
  );
}

/**
 * Normalizes OpenCode Go config from env.
 * Note: OpenCode Go (/zen/go/v1) serves `deepseek-v4.1-flash` (which natively
 * handles both text and images), while `-free` aliases live on /zen/v1.
 */
export function resolveOpenCodeConfig(env = {}) {
  const apiKey = String(env.OPENCODE_API_KEY || '').trim();
  const baseUrl = String(env.OPENCODE_GO_BASE_URL || OPENCODE_GO_BASE_URL).trim().replace(/\/+$/, '');
  const rawModel = String(env.OPENCODE_MODEL || '').trim() || DEFAULT_OPENCODE_MODEL;
  const normalizedModel =
    /\/zen\/go\/v1$/i.test(baseUrl) && rawModel === 'deepseek-v4.1-flash-free'
      ? DEFAULT_OPENCODE_MODEL
      : rawModel;
  return { apiKey, baseUrl, model: normalizedModel, rawModel };
}

export const MAX_AI_PROXY_TOKENS = 2048;
export const MAX_AI_PROXY_MESSAGES = 40;
export const MAX_AI_PROXY_BODY_BYTES = 4 * 1024 * 1024;
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

/**
 * Strictly allowlists and bounds caller-supplied AI proxy payload fields.
 * Prevents callers from injecting arbitrary upstream parameters, keys, or unbounded token limits.
 */
export function sanitizeAiProxyBody(rawBody) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, error: 'invalid_ai_payload' };
  }
  const messages = rawBody.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_AI_PROXY_MESSAGES) {
    return { ok: false, error: 'invalid_messages_count' };
  }

  let approxBytes = 0;
  const cleanMessages = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object' || !ALLOWED_ROLES.has(msg.role)) {
      return { ok: false, error: 'invalid_message_role' };
    }
    if (typeof msg.content === 'string') {
      approxBytes += msg.content.length;
      cleanMessages.push({ role: msg.role, content: msg.content });
    } else if (Array.isArray(msg.content) && msg.content.length > 0 && msg.content.length <= 10) {
      const parts = [];
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') return { ok: false, error: 'invalid_content_part' };
        if (part.type === 'text' && typeof part.text === 'string') {
          approxBytes += part.text.length;
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'image_url' && typeof part.image_url?.url === 'string') {
          approxBytes += part.image_url.url.length;
          parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
        } else {
          return { ok: false, error: 'unsupported_content_part' };
        }
      }
      cleanMessages.push({ role: msg.role, content: parts });
    } else {
      return { ok: false, error: 'invalid_message_content' };
    }
    if (approxBytes > MAX_AI_PROXY_BODY_BYTES) {
      return { ok: false, error: 'ai_payload_too_large' };
    }
  }

  const out = { messages: cleanMessages };
  if (typeof rawBody.stream === 'boolean') out.stream = rawBody.stream;
  if (typeof rawBody.temperature === 'number' && Number.isFinite(rawBody.temperature)) {
    out.temperature = Math.min(2, Math.max(0, rawBody.temperature));
  }
  if (typeof rawBody.top_p === 'number' && Number.isFinite(rawBody.top_p)) {
    out.top_p = Math.min(1, Math.max(0, rawBody.top_p));
  }
  if (typeof rawBody.max_tokens === 'number' && Number.isFinite(rawBody.max_tokens)) {
    out.max_tokens = Math.min(MAX_AI_PROXY_TOKENS, Math.max(1, Math.floor(rawBody.max_tokens)));
  }
  if (
    rawBody.response_format &&
    typeof rawBody.response_format === 'object' &&
    !Array.isArray(rawBody.response_format) &&
    typeof rawBody.response_format.type === 'string'
  ) {
    out.response_format = { type: rawBody.response_format.type };
  }

  return { ok: true, body: out };
}

/** Builds an OpenAI-compatible request targeting OpenCode Go (/chat/completions). */
export function buildOpenCodeRequest({
  body = {},
  apiKey = '',
  baseUrl = OPENCODE_GO_BASE_URL,
  model = DEFAULT_OPENCODE_MODEL,
  sessionId = 'dukaan-pos-proxy',
  reasoningEffort = 'low',
  signal,
} = {}) {
  const { api_key: _dropApiKey, model: _dropModel, models: _dropModels, provider: _dropProvider, ...safe } = body || {};
  const cleanBase = String(baseUrl || OPENCODE_GO_BASE_URL).trim().replace(/\/+$/, '');
  const requestedTokens = Number(safe.max_tokens);
  const boundedTokens = Number.isFinite(requestedTokens) && requestedTokens > 0
    ? Math.min(MAX_AI_PROXY_TOKENS, Math.floor(requestedTokens))
    : 1800;
  const payload = {
    ...safe,
    model: model || DEFAULT_OPENCODE_MODEL,
    reasoning_effort: safe.reasoning_effort || reasoningEffort,
    max_tokens: boundedTokens,
  };

  return {
    url: `${cleanBase}/chat/completions`,
    init: {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'x-opencode-session': String(sessionId || 'dukaan-pos-proxy'),
      },
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    },
  };
}

/**
 * Ordered upstream candidates for `/api/ai/chat/completions`:
 * 1) OpenCode Go (primary + modality-appropriate fallbacks),
 * 2) OpenRouter fallback (honoring vision requirement when images are present),
 * 3) Groq (text-only fallback).
 */
export function buildAiCandidateRequests({
  body = {},
  env = {},
  referer = '',
  title = 'Dukaan.AI',
  sessionId = 'dukaan-pos-proxy',
  signal,
} = {}) {
  const candidates = [];
  const hasImage = bodyHasImageInput(body);

  const openCode = resolveOpenCodeConfig(env);
  if (openCode.apiKey && openCode.apiKey !== 'placeholder') {
    const fallbackPool = hasImage ? OPENCODE_VISION_FALLBACKS : OPENCODE_TEXT_FALLBACKS;
    const primaryForModality =
      hasImage && openCode.model === 'deepseek-v4-pro'
        ? DEFAULT_OPENCODE_VISION_MODEL
        : openCode.model;
    const ocModels = Array.from(new Set([primaryForModality, ...fallbackPool])).filter(Boolean);
    for (const model of ocModels) {
      candidates.push({
        provider: 'OpenCode Go',
        model,
        ...buildOpenCodeRequest({
          body,
          apiKey: openCode.apiKey,
          baseUrl: openCode.baseUrl,
          model,
          sessionId,
          signal,
        }),
      });
    }
  }

  const openRouterKey = String(env.OPENROUTER_API_KEY || '').trim();
  if (openRouterKey && openRouterKey !== 'placeholder') {
    const orCfg = resolveModelConfig(env);
    // Vision deny policy (M15): under AI_DATA_COLLECTION=deny (the default) a
    // `:free`/`openrouter/free` vision candidate must NEVER be forced through
    // with data_collection=allow — that silently overrode the operator's
    // privacy choice for exactly the payloads (bill photos) most likely to
    // carry sensitive shop data. Under deny, prefer a non-free vision model
    // from the configured fallbacks; when none exists the OpenRouter vision
    // candidate is skipped entirely and the caller fails closed through its
    // usual "no candidate" path (503 ai_not_configured) rather than leaking.
    // Allow-mode behavior is unchanged: the free vision default still runs
    // with dataCollection=allow.
    const isFreeModel = (m) => /:free$/i.test(String(m || '')) || String(m || '') === 'openrouter/free';
    const denyVision = hasImage && orCfg.dataCollection === 'deny';
    let orModel;
    let orModels = orCfg.models;
    if (hasImage) {
      const visionFallbacks = orCfg.models.filter((m) => /vl|vision|omni|flash|gemini/i.test(m));
      if (denyVision) {
        orModels = orCfg.models.filter((m) => !isFreeModel(m));
        orModel = visionFallbacks.find((m) => !isFreeModel(m)) || null;
      } else {
        orModel = visionFallbacks[0] || 'nvidia/nemotron-3.5-super-vl:free';
      }
    } else {
      orModel = orCfg.model === DEFAULT_UPSTREAM_MODEL && !env.OPENROUTER_MODEL ? 'openrouter/free' : orCfg.model;
    }
    if (orModel) {
      candidates.push({
        provider: 'OpenRouter',
        model: orModel,
        ...buildUpstreamRequest({
          body,
          apiKey: openRouterKey,
          referer,
          title,
          model: orModel,
          models: orModels,
          dataCollection: hasImage && isFreeModel(orModel) && !denyVision ? 'allow' : orCfg.dataCollection,
          signal,
        }),
      });
    }
  }

  const groqKey = String(env.GROQ_API_KEY || '').trim();
  if (!hasImage && groqKey && groqKey !== 'placeholder') {
    const groqModel = String(env.GROQ_MODEL || 'qwen/qwen3.8-27b').trim();
    const { api_key: _d1, model: _d2, models: _d3, provider: _d4, ...safe } = body || {};
    candidates.push({
      provider: 'Groq',
      model: groqModel,
      url: 'https://api.groq.com/openai/v1/chat/completions',
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...safe, model: groqModel }),
        ...(signal ? { signal } : {}),
      },
    });
  }

  return candidates;
}

const SENSITIVE_USAGE_KEYS = ['opencode', 'cost', 'cost_details', 'billing', 'allowance', 'credits'];
const SENSITIVE_TOP_KEYS = ['allowance', 'billing_source', 'provider_billing', 'cost', 'credits'];

export function sanitizeAiUpstreamPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const clean = { ...payload };
  for (const key of SENSITIVE_TOP_KEYS) delete clean[key];
  if (clean.usage && typeof clean.usage === 'object' && !Array.isArray(clean.usage)) {
    const cleanUsage = { ...clean.usage };
    for (const key of SENSITIVE_USAGE_KEYS) delete cleanUsage[key];
    clean.usage = cleanUsage;
  }
  return clean;
}

export function sanitizeAiRawText(rawText) {
  try {
    return JSON.stringify(sanitizeAiUpstreamPayload(JSON.parse(rawText)));
  } catch {
    return rawText;
  }
}

export function sanitizeAiSseLine(line) {
  if (!line.startsWith('data:')) return line;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return line;
  return `data: ${sanitizeAiRawText(payload)}`;
}

/**
 * Per-account daily AI call quota:
 * verified shopkeepers (business_profiles row exists) get higher quota than
 * fresh/unverified Supabase accounts.
 */
export function createDailyAiQuotaLimiter({
  env = process.env,
  isVerifiedAccount = async () => false,
  now = () => Date.now(),
} = {}) {
  const verifiedLimit = Math.max(1, Number(env.AI_DAILY_QUOTA_VERIFIED) || 150);
  const unverifiedLimit = Math.max(1, Number(env.AI_DAILY_QUOTA_UNVERIFIED) || 10);
  const operatorLimit = Math.max(1, Number(env.AI_DAILY_QUOTA_OPERATOR) || 1000);
  const counts = new Map();
  const verifiedCache = new Map();

  async function checkVerified(userId) {
    const t = now();
    const cached = verifiedCache.get(userId);
    if (cached && cached.expiresAt > t) return cached.verified;
    let verified = false;
    try {
      verified = (await isVerifiedAccount(userId)) === true;
    } catch {
      verified = false;
    }
    verifiedCache.set(userId, { verified, expiresAt: t + 60_000 });
    return verified;
  }

  return async function checkQuota({ userId, isOperator = false } = {}) {
    if (!userId) return { allowed: false, limit: 0, remaining: 0, retryAfterSec: 3600 };
    const dayKey = new Date(now()).toISOString().slice(0, 10);
    const verified = isOperator ? true : await checkVerified(userId);
    const limit = isOperator ? operatorLimit : verified ? verifiedLimit : unverifiedLimit;
    const entry = counts.get(userId);
    const used = entry && entry.day === dayKey ? entry.used : 0;
    if (used >= limit) {
      const tomorrowMs = Date.parse(`${dayKey}T00:00:00.000Z`) + 86_400_000;
      const retryAfterSec = Math.max(60, Math.ceil((tomorrowMs - now()) / 1000));
      return { allowed: false, limit, remaining: 0, verified, retryAfterSec };
    }
    counts.set(userId, { day: dayKey, used: used + 1 });
    if (counts.size > 2000) {
      for (const [k, v] of counts.entries()) {
        if (v.day !== dayKey) counts.delete(k);
      }
    }
    return { allowed: true, limit, remaining: limit - (used + 1), verified, retryAfterSec: 0 };
  };
}
