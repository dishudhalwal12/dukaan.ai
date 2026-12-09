import assert from 'assert';

console.log('--- RUNNING AI FALLBACK GATE TESTS ---');

// Two shipped bugs are guarded here:
//   * the client used to dial OpenRouter directly with a key injected at build
//     time — the live key ended up in the public bundle. The client must now
//     dial the bot's own proxy, which holds the key server-side;
//   * the local-SLM fallback used to fall through to a hardcoded
//     'http://127.0.0.1:8080/v1/chat/completions'. With no local model running,
//     every production browser dialled its OWN loopback, hung for the full 10 s
//     timeout, then threw, and Vite baked that literal into the bundle.
process.env.OPENROUTER_API_KEY = '';
process.env.LLM_BASE_URL = '';
delete process.env.VITE_LLM_BASE_URL;

const { callOpenRouter, streamOpenRouter, AI_CHAT_ENDPOINT } = await import('../src/utils/openrouterClient.ts');

const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  calls.push(String(url));
  throw new Error('network disabled in test');
};

try {
  // ── Test 1: no local URL → only the bot proxy is dialled ───────────────────
  console.log('\nTest 1: no local URL → only the bot proxy is dialled, never a loopback');
  let threw = null;
  try {
    await callOpenRouter({ prompt: 'hello' });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw, 'callOpenRouter must reject when every path is unavailable');
  assert.deepStrictEqual(
    calls,
    [AI_CHAT_ENDPOINT],
    'the only call the client may make is to the bot proxy'
  );
  assert.ok(
    !calls.some((u) => u.includes('127.0.0.1')),
    'nothing may dial a hardcoded loopback when no local server is configured'
  );
  assert.ok(
    !String(threw.message).includes('127.0.0.1'),
    'the failure must not be about an unconfigured local hop'
  );

  // ── Test 2: a configured local URL is still tried ──────────────────────────
  console.log('\nTest 2: a configured local URL is still attempted');
  process.env.LLM_BASE_URL = 'http://127.0.0.1:9/v1/chat/completions';
  calls.length = 0;
  try {
    await callOpenRouter({ prompt: 'hello' });
  } catch {
    /* expected: the configured server is down */
  }
  assert.deepStrictEqual(
    calls,
    [AI_CHAT_ENDPOINT, 'http://127.0.0.1:9/v1/chat/completions'],
    'an explicitly configured local server must still be used as the fallback'
  );

  // ── Test 3: the timeout stays armed while the JSON body is consumed ────────
  // Headers arrive instantly but the body never does: with the timer disarmed
  // at header time (the old bug) this hung forever; now it aborts at timeoutMs.
  console.log('\nTest 3: a hung JSON body is aborted by the timeout');
  process.env.LLM_BASE_URL = '';
  delete process.env.VITE_LLM_BASE_URL;
  globalThis.fetch = async (url, init) => ({
    ok: true,
    status: 200,
    json: () => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const startedAt = Date.now();
  let bodyThrew = null;
  try {
    await callOpenRouter({ prompt: 'hello', timeoutMs: 50 });
  } catch (err) {
    bodyThrew = err;
  }
  assert.ok(bodyThrew, 'callOpenRouter must reject when the body hangs past the timeout');
  assert.ok(Date.now() - startedAt < 3000, 'the timeout fires instead of spinning on the body forever');

  // ── Test 4: a caller signal aborts a live stream mid-read ──────────────────
  console.log('\nTest 4: an external AbortSignal stops streamOpenRouter');
  let notifyFetchStarted;
  const fetchStartedPromise = new Promise((resolve) => { notifyFetchStarted = resolve; });
  globalThis.fetch = async (url, init) => {
    notifyFetchStarted();
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/event-stream' },
      body: {
        getReader: () => ({
          read: () => new Promise((_, reject) => {
            const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            if (init.signal.aborted) fail();
            else init.signal.addEventListener('abort', fail);
          }),
          releaseLock: () => {},
        }),
      },
    };
  };
  const controller = new AbortController();
  const stream = streamOpenRouter({ prompt: 'hi', timeoutMs: 30000, signal: controller.signal });
  const firstRead = stream.next();
  await fetchStartedPromise;
  controller.abort();
  let streamThrew = null;
  try {
    await firstRead;
  } catch (err) {
    streamThrew = err;
  }
  assert.ok(streamThrew, 'the pending read rejects once the caller aborts');

  console.log('\n========================================');
  console.log('🎉 ALL AI FALLBACK GATE TESTS PASSED 🎉');
  console.log('========================================');
} finally {
  globalThis.fetch = realFetch;
}
