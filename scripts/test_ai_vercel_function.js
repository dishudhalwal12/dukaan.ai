import assert from 'assert';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createAiProxyHandler } from '../api/ai/chat/completions.js';

/**
 * The Vercel serverless AI proxy must behave like the bot's proxy route
 * (whatsapp/server.js POST /api/ai/chat/completions) without the bot:
 * Supabase-token auth, payload sanitising, server-chosen model/upstream
 * key, candidate fallback, SSE relay with billing redaction, daily quota.
 * All upstreams and token verification are injected fakes — no network.
 */

console.log('--- RUNNING VERCEL AI FUNCTION TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

class MockRes extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200;
    this.headers = {};
    this.chunks = [];
    this.headersSent = false;
    this.writableEnded = false;
  }
  setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; }
  write(chunk) {
    if (this.writableEnded) return false;
    this.headersSent = true;
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  }
  end(chunk) {
    if (chunk !== undefined && chunk !== null) this.write(chunk);
    this.writableEnded = true;
    this.headersSent = true;
    this.emit('finish');
    return this;
  }
  text() { return Buffer.concat(this.chunks).toString('utf8'); }
  json() { return JSON.parse(this.text()); }
}

function mockReq(body, { method = 'POST', token = 'good-token' } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = { host: 'dukaan-ai-hypnexis.vercel.app', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return req;
}

const verifyToken = async (t) => (t === 'good-token' ? 'user-1' : null);

function upstreamJson(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

const baseEnv = {
  OPENROUTER_API_KEY: 'server-key',
  OPENROUTER_MODEL: 'meta-llama/llama-3.1-8b-instruct',
};
const goodBody = { messages: [{ role: 'user', content: 'hi' }] };

// ── method + auth gates ──────────────────────────────────────────────────────
{
  const handler = createAiProxyHandler({ env: baseEnv, verifyToken, fetchImpl: async () => upstreamJson({}) });
  const res405 = new MockRes();
  await handler(mockReq(goodBody, { method: 'GET' }), res405);
  assert.strictEqual(res405.statusCode, 405, 'non-POST must be refused');

  const resNoToken = new MockRes();
  await handler(mockReq(goodBody, { token: null }), resNoToken);
  assert.strictEqual(resNoToken.statusCode, 401, 'no Bearer token must be refused');

  const resBad = new MockRes();
  await handler(mockReq(goodBody, { token: 'wrong' }), resBad);
  assert.strictEqual(resBad.statusCode, 401, 'an unverifiable token must be refused');
  ok('method and Supabase-token gates refuse before anything upstream is touched');
}

// ── payload validation + provider configuration ─────────────────────────────
{
  const handler = createAiProxyHandler({ env: baseEnv, verifyToken, fetchImpl: async () => upstreamJson({}) });
  const res400 = new MockRes();
  await handler(mockReq({ messages: [] }), res400);
  assert.strictEqual(res400.statusCode, 400);
  assert.strictEqual(res400.json().error, 'invalid_messages_count');

  const unconfigured = createAiProxyHandler({ env: {}, verifyToken, fetchImpl: async () => upstreamJson({}) });
  const res503 = new MockRes();
  await unconfigured(mockReq(goodBody), res503);
  assert.strictEqual(res503.statusCode, 503);
  assert.strictEqual(res503.json().error, 'ai_not_configured', 'no provider key in env must fail closed, not call out keyless');
  ok('malformed payloads are 400 and a keyless deployment is an honest 503');
}

// ── non-streaming success: server model/key, caller fields dropped, redaction ─
{
  const seen = [];
  const handler = createAiProxyHandler({
    env: baseEnv,
    verifyToken,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return upstreamJson({
        choices: [{ message: { content: 'hello shopkeeper' } }],
        usage: { total_tokens: 3, cost: 9.99 },
        credits: 42,
      });
    },
  });
  const res = new MockRes();
  await handler(
    mockReq({ ...goodBody, model: 'evil-model', api_key: 'caller-key' }),
    res,
  );
  assert.strictEqual(res.statusCode, 200);
  const out = res.json();
  assert.strictEqual(out.choices[0].message.content, 'hello shopkeeper');
  assert.strictEqual(out.usage.cost, undefined, 'billing fields must be redacted before reaching the browser');
  assert.strictEqual(out.credits, undefined);
  const sent = JSON.parse(seen[0].init.body);
  assert.strictEqual(sent.model, 'meta-llama/llama-3.1-8b-instruct', 'the model is the server env choice, never the caller’s');
  assert.strictEqual(sent.api_key, undefined, 'a caller-supplied key is dropped');
  assert.strictEqual(seen[0].init.headers.Authorization, 'Bearer server-key', 'the server key goes upstream');
  ok('success passes through sanitised, with the server’s model and key — not the caller’s');
}

// ── upstream fallback across candidates ──────────────────────────────────────
{
  let calls = 0;
  const handler = createAiProxyHandler({
    env: { ...baseEnv, OPENCODE_API_KEY: 'oc-key' },
    verifyToken,
    fetchImpl: async () => {
      calls += 1;
      // OpenCode Go candidates (primary + fallbacks) fail; OpenRouter answers.
      return calls <= 3 ? upstreamJson('boom', 500) : upstreamJson({ choices: [{ message: { content: 'from fallback' } }] });
    },
  });
  const res = new MockRes();
  await handler(mockReq(goodBody), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.json().choices[0].message.content, 'from fallback');
  assert.ok(calls >= 4, `expected OpenCode attempts then the OpenRouter fallback, got ${calls} call(s)`);
  ok('a failing primary upstream falls through to the next candidate');
}

// ── streaming relay ──────────────────────────────────────────────────────────
{
  const enc = new TextEncoder();
  const sseBody = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n'));
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"cost":1}}\n\n'));
      controller.enqueue(enc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  const handler = createAiProxyHandler({
    env: baseEnv,
    verifyToken,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'text/event-stream' : null) },
      body: sseBody,
    }),
  });
  const res = new MockRes();
  await handler(mockReq({ ...goodBody, stream: true }), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['content-type'], 'text/event-stream');
  const text = res.text();
  assert.ok(text.includes('"hel"') && text.includes('"lo"'), 'streamed deltas must reach the client');
  assert.ok(text.includes('[DONE]'));
  assert.ok(!text.includes('"cost":1'), 'streamed billing fields must be redacted');
  ok('streamed answers relay as SSE with redaction, which is what streamOpenRouter parses');
}

// ── daily quota (unverified cap) ─────────────────────────────────────────────
{
  const handler = createAiProxyHandler({
    env: { ...baseEnv, AI_DAILY_QUOTA_UNVERIFIED: '1' },
    verifyToken,
    fetchImpl: async () => upstreamJson({ choices: [{ message: { content: 'ok' } }] }),
  });
  const first = new MockRes();
  await handler(mockReq(goodBody), first);
  assert.strictEqual(first.statusCode, 200);
  const second = new MockRes();
  await handler(mockReq(goodBody), second);
  assert.strictEqual(second.statusCode, 429);
  assert.strictEqual(second.json().error, 'daily_ai_quota_exceeded');
  ok('the per-account daily quota applies on the serverless deployment too');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} VERCEL AI FUNCTION TESTS PASSED 🎉`);
console.log('========================================');
