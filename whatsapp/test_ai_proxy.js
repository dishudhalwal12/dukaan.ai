import './test_setup_orders_file.js'; // pin the stores, blank the live credentials
import assert from 'assert';
import {
  buildUpstreamRequest,
  buildOpenCodeRequest,
  buildAiCandidateRequests,
  resolveOpenCodeConfig,
  OPENCODE_GO_BASE_URL,
  DEFAULT_OPENCODE_MODEL,
  OPENROUTER_ENDPOINT,
  DEFAULT_UPSTREAM_MODEL,
  resolveModelConfig,
  sanitizeAiProxyBody,
  MAX_AI_PROXY_TOKENS,
} from './aiProxy.js';
import { searchInCatalog } from './dukanCatalog.js';

console.log('--- RUNNING AI PROXY TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

const base = {
  body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
  apiKey: 'server-side-key',
  referer: 'https://dukaan-ai-beta.vercel.app',
};

// ── the key ──────────────────────────────────────────────────────────────────
{
  const { init } = buildUpstreamRequest(base);
  assert.strictEqual(init.headers.Authorization, 'Bearer server-side-key',
    'the provider key comes from the server env, never from the request');
  ok('the upstream call is authorised with the server-side key');
}

{
  const { init } = buildUpstreamRequest({
    ...base,
    body: { ...base.body, api_key: 'attacker-supplied-key' },
  });
  const sent = JSON.parse(init.body);
  assert.strictEqual(sent.api_key, undefined, 'a client-supplied key must be dropped');
  assert.strictEqual(init.headers.Authorization, 'Bearer server-side-key', 'the server key still wins');
  ok('a key supplied by the caller is discarded — the caller cannot choose whose quota is spent');
}

// ── the privacy flag ─────────────────────────────────────────────────────────
{
  const { init } = buildUpstreamRequest(base);
  const sent = JSON.parse(init.body);
  assert.strictEqual(sent.provider.data_collection, 'deny',
    'shop data must not be retained or trained on by the provider');
  ok('provider.data_collection defaults to deny');
}

{
  const { init } = buildUpstreamRequest({
    ...base,
    body: { ...base.body, provider: { data_collection: 'allow', order: ['x'] } },
  });
  const sent = JSON.parse(init.body);
  assert.strictEqual(sent.provider.data_collection, 'deny', 'the caller cannot re-enable data collection');
  assert.deepStrictEqual(sent.provider.order, ['x'], 'other provider options still pass through');
  ok('a caller asking for data collection is overruled, but its other options survive');
}

{
  const { init } = buildUpstreamRequest({ ...base, dataCollection: 'allow' });
  assert.strictEqual(JSON.parse(init.body).provider.data_collection, 'allow',
    'the operator can opt into data collection for a free model, explicitly');
  ok('AI_DATA_COLLECTION=allow is honoured when the operator sets it');
}

// ── the model ────────────────────────────────────────────────────────────────
{
  const { init } = buildUpstreamRequest({
    ...base,
    body: { ...base.body, model: 'expensive/model', models: ['a', 'b'] },
    model: 'server/chosen-model',
    models: ['server/fallback'],
  });
  const sent = JSON.parse(init.body);
  assert.strictEqual(sent.model, 'server/chosen-model',
    'the model comes from the server env, never from the caller');
  assert.deepStrictEqual(sent.models, ['server/fallback']);
  ok("a caller's model and fallback list are discarded in favour of the server's");
}

{
  const { init } = buildUpstreamRequest({ ...base, models: [] });
  assert.strictEqual(JSON.parse(init.body).models, undefined,
    'an empty fallback list must not send a bogus models field');
  ok('no fallback list means no models field at all');
}

{
  const cfg = resolveModelConfig({});
  assert.strictEqual(cfg.model, DEFAULT_UPSTREAM_MODEL, 'an unconfigured model falls back to a paid one');
  assert.strictEqual(cfg.dataCollection, 'deny', 'so the default privacy guarantee holds');
  assert.strictEqual(resolveModelConfig({ AI_DATA_COLLECTION: 'ALLOW' }).dataCollection, 'allow');
  assert.strictEqual(resolveModelConfig({ AI_DATA_COLLECTION: 'yes' }).dataCollection, 'deny');
  assert.deepStrictEqual(resolveModelConfig({ AI_MODEL_FALLBACKS: ' a , b , ' }).models, ['a', 'b']);
  assert.deepStrictEqual(
    resolveModelConfig({ AI_MODEL_FALLBACKS: 'a,b,c,d,e' }).models,
    ['a', 'b', 'c'],
    'more than three fallbacks must be truncated, not forwarded — OpenRouter 400s the whole call'
  );
  assert.strictEqual(resolveModelConfig({ OPENROUTER_MODEL: ' x/y ' }).model, 'x/y');
  ok('the env contract resolves exactly: model, fallbacks, and a fail-closed data policy');
}

// ── the payload ──────────────────────────────────────────────────────────────
{
  const { url, init } = buildUpstreamRequest({
    ...base,
    body: { ...base.body, stream: true },
  });
  assert.strictEqual(url, OPENROUTER_ENDPOINT);
  assert.ok(url.startsWith('https://'), 'the upstream is called over TLS');
  const sent = JSON.parse(init.body);
  assert.deepStrictEqual(sent.messages, base.body.messages);
  assert.strictEqual(sent.stream, true, 'the stream flag is preserved so SSE passes through');
  assert.strictEqual(init.method, 'POST');
  assert.strictEqual(init.headers['Content-Type'], 'application/json');
  ok('messages and the stream flag reach the provider, with the server-chosen model');
}

{
  const { init } = buildUpstreamRequest({ body: { prompt: 'x' }, apiKey: 'k' });
  assert.strictEqual(init.headers['HTTP-Referer'], undefined, 'no Referer header when none is given');
  assert.strictEqual(init.headers['X-Title'], 'Dukaan.AI');
  ok('a missing referer does not produce a bogus header');
}

{
  const { init } = buildUpstreamRequest();
  assert.doesNotThrow(() => JSON.parse(init.body), 'an empty request still builds a valid body');
  assert.strictEqual(init.headers.Authorization, 'Bearer ', 'an unconfigured key yields an empty bearer, not a crash');
  ok('an empty body and a missing key are handled without throwing');
}

// ── OpenCode Go & typo catalog matching ─────────────────────────────────────
{
  const oc = resolveOpenCodeConfig({ OPENCODE_API_KEY: 'oc_test', OPENCODE_MODEL: 'deepseek-v4.1-flash-free' });
  assert.strictEqual(oc.baseUrl, OPENCODE_GO_BASE_URL);
  assert.strictEqual(oc.model, DEFAULT_OPENCODE_MODEL, 'Go endpoint normalizes -free alias to live Go model id');

  const req = buildOpenCodeRequest({
    body: { model: 'attacker/expensive', api_key: 'bad', messages: [{ role: 'user', content: 'hi' }] },
    apiKey: 'oc_test',
    sessionId: 'sess-123',
  });
  assert.strictEqual(req.url, `${OPENCODE_GO_BASE_URL}/chat/completions`);
  assert.strictEqual(req.init.headers['x-opencode-session'], 'sess-123');
  const sent = JSON.parse(req.init.body);
  assert.strictEqual(sent.model, DEFAULT_OPENCODE_MODEL);
  assert.strictEqual(sent.api_key, undefined);
  assert.strictEqual(sent.reasoning_effort, 'low');

  const imgCandidates = buildAiCandidateRequests({
    body: {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'bill' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
      ],
    },
    env: { OPENCODE_API_KEY: 'oc_test', OPENCODE_MODEL: 'deepseek-v4-pro', OPENROUTER_API_KEY: 'sk-or-test' },
  });
  assert.strictEqual(imgCandidates[0].provider, 'OpenCode Go');
  assert.strictEqual(imgCandidates[0].model, 'deepseek-v4.1-flash', 'text-only model swaps to vision-capable Go model for bill images');

  const typoHits = searchInCatalog(
    [{ id: 'p1', name: 'Maggi 2-Minute Noodles', price: 15, inStock: true, keywords: ['maggi'] }],
    'Magiie'
  );
  assert.strictEqual(typoHits.length, 1, 'typo "Magiie" fuzzy-matches Maggi');
  ok('OpenCode Go routing, session header, vision routing, and typo matching verified');
}

// ── AI proxy request body sanitizer ──────────────────────────────────────────
{
  const badRole = sanitizeAiProxyBody({ messages: [{ role: 'tool', content: 'x' }] });
  assert.strictEqual(badRole.ok, false, 'disallowed message role must be rejected');

  const clean = sanitizeAiProxyBody({
    messages: [{ role: 'user', content: 'hello' }],
    model: 'attacker/model',
    api_key: 'sk-attacker',
    tools: [{ type: 'function' }],
    max_tokens: 999999,
    temperature: 7,
    stream: true,
  });
  assert.strictEqual(clean.ok, true);
  assert.strictEqual(clean.body.model, undefined);
  assert.strictEqual(clean.body.api_key, undefined);
  assert.strictEqual(clean.body.tools, undefined);
  assert.strictEqual(clean.body.max_tokens, MAX_AI_PROXY_TOKENS);
  assert.strictEqual(clean.body.temperature, 2);
  assert.strictEqual(clean.body.stream, true);
  ok('AI proxy sanitizer strips arbitrary fields and bounds tokens/temperature');
}

// ── vision deny policy (M15): free models never forced to allow ─────────────
{
  const imgBody = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'bill' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
    ],
  };
  const orCandidate = (env) =>
    buildAiCandidateRequests({ body: imgBody, env }).find((c) => c.provider === 'OpenRouter');
  const dataCollectionOf = (candidate) => JSON.parse(candidate.init.body).provider.data_collection;

  // Default deny + only an OpenRouter key: the free vision default must be
  // skipped entirely (no OpenCode key, Groq is text-only for images), so the
  // caller fails closed instead of uploading the bill photo under 'allow'.
  const deniedFree = buildAiCandidateRequests({ body: imgBody, env: { OPENROUTER_API_KEY: 'sk-or-test' } });
  assert.strictEqual(orCandidate({ OPENROUTER_API_KEY: 'sk-or-test' }), undefined,
    'under deny, the default :free vision candidate is skipped, not forced with allow');
  assert.strictEqual(deniedFree.length, 0, 'no usable candidate remains — the route answers its existing 503 shape');

  // A free-only fallback list under deny is likewise skipped.
  assert.strictEqual(
    orCandidate({ OPENROUTER_API_KEY: 'sk-or-test', AI_MODEL_FALLBACKS: 'some/vendor-vl:free' }),
    undefined,
    'a configured :free vision fallback is also skipped under deny'
  );

  // A paid vision model in the fallbacks is used, still under deny.
  const paid = orCandidate({
    OPENROUTER_API_KEY: 'sk-or-test',
    AI_MODEL_FALLBACKS: 'google/gemini-2.0-flash-001,some/vendor-vl:free',
  });
  assert.ok(paid, 'a non-free vision fallback gives a deny-compliant candidate');
  assert.strictEqual(paid.model, 'google/gemini-2.0-flash-001');
  assert.strictEqual(dataCollectionOf(paid), 'deny', 'paid vision candidate keeps data_collection=deny');
  assert.ok(!(JSON.parse(paid.init.body).models || []).some((m) => /:free$/.test(m)),
    'free fallbacks are stripped from the models list under deny');

  // Allow mode is unchanged: the free vision default runs with allow.
  const allowed = orCandidate({ OPENROUTER_API_KEY: 'sk-or-test', AI_DATA_COLLECTION: 'allow' });
  assert.ok(allowed, 'AI_DATA_COLLECTION=allow keeps the free vision candidate');
  assert.match(allowed.model, /:free$/, 'allow mode still defaults to the free vision model');
  assert.strictEqual(dataCollectionOf(allowed), 'allow', 'allow mode sends data_collection=allow for the free model');
  ok('vision deny policy: free candidates are skipped under deny, paid vision honoured, allow mode unchanged');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} AI PROXY TESTS PASSED 🎉`);
console.log('========================================');
