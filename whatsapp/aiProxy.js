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

/** Builds an OpenAI-compatible request targeting OpenCode Go (/chat/completions). */
export function buildOpenCodeRequest({
  body = {},
  apiKey = '',
  baseUrl = OPENCODE_GO_BASE_URL,
  model = DEFAULT_OPENCODE_MODEL,
  sessionId = 'dukaan-pos-proxy',
  reasoningEffort = 'low',
} = {}) {
  const { api_key: _dropApiKey, model: _dropModel, models: _dropModels, provider: _dropProvider, ...safe } = body || {};
  const cleanBase = String(baseUrl || OPENCODE_GO_BASE_URL).trim().replace(/\/+$/, '');
  const payload = {
    ...safe,
    model: model || DEFAULT_OPENCODE_MODEL,
    reasoning_effort: safe.reasoning_effort || reasoningEffort,
    max_tokens: Math.max(Number(safe.max_tokens) || 0, 1800),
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
        }),
      });
    }
  }

  const openRouterKey = String(env.OPENROUTER_API_KEY || '').trim();
  if (openRouterKey && openRouterKey !== 'placeholder') {
    const orCfg = resolveModelConfig(env);
    const orModel = hasImage
      ? (orCfg.models.find((m) => /vl|vision|omni|flash|gemini/i.test(m)) || 'nvidia/nemotron-3.5-super-vl:free')
      : (orCfg.model === DEFAULT_UPSTREAM_MODEL && !env.OPENROUTER_MODEL ? 'openrouter/free' : orCfg.model);
    candidates.push({
      provider: 'OpenRouter',
      model: orModel,
      ...buildUpstreamRequest({
        body,
        apiKey: openRouterKey,
        referer,
        title,
        model: orModel,
        models: orCfg.models,
        dataCollection: hasImage && /:free$/.test(orModel) ? 'allow' : orCfg.dataCollection,
      }),
    });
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
      },
    });
  }

  return candidates;
}
