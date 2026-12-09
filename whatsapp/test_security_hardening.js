import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  isOrderMutationAuthorized,
  validateWebhookUrl,
  resolveAndValidateWebhookUrl,
  hasControlChars,
  createRateLimiter,
  defaultRateLimitBypass,
  securityHeadersMiddleware,
  POS_CONTENT_SECURITY_POLICY,
  httpsRequestWithPinnedDns,
} from './security.js';
import { resolveWhisperBin, buildLocalWhisperCommand } from './audioTranscriber.js';
import {
  createAdminServer,
  ADMIN_PANEL_PASSCODE,
  isLoopbackAddress,
  isPrivateDockerBridgeAddress,
  isAllowedClientSocket,
} from '../scripts/admin-server.mjs';

function testOrderOwnershipAuthorization() {
  const orderOfB = { id: 'DKN-1002', userId: 'user-b' };
  const unownedOrder = { id: 'DKN-1003', userId: null };

  assert.equal(isOrderMutationAuthorized({}, orderOfB), false, 'unauthenticated request must be denied');
  assert.equal(
    isOrderMutationAuthorized({ auth: { userId: 'user-a', isOperator: false } }, orderOfB),
    false,
    'merchant A must NOT mutate merchant B order'
  );
  assert.equal(
    isOrderMutationAuthorized({ auth: { userId: 'user-a', isOperator: false } }, unownedOrder),
    false,
    'merchant A must NOT mutate unowned order'
  );
  assert.equal(
    isOrderMutationAuthorized({ auth: { userId: 'user-b', isOperator: false } }, orderOfB),
    true,
    'merchant B must be allowed to mutate own order'
  );
  assert.equal(
    isOrderMutationAuthorized({ auth: { userId: 'op-1', isOperator: true } }, orderOfB),
    true,
    'operator must be allowed to mutate any order'
  );
  assert.equal(
    isOrderMutationAuthorized({ auth: { userId: 'op-1', isOperator: true } }, unownedOrder),
    true,
    'operator must be allowed to mutate unowned order'
  );
}

function testWebhookUrlValidation() {
  const blockedUrls = [
    'http://127.0.0.1:5055/api/admin/health',
    'http://localhost:5001/api/send',
    'http://169.254.169.254/latest/meta-data',
    'http://192.168.1.10/hook',
    'http://10.0.0.5/hook',
    'https://[::1]:5055/',
    'https://example.com/hook\r\nX-Injected: 1',
    'file:///etc/passwd',
    // L10: special-purpose / non-routable ranges the validator used to accept.
    'http://198.18.0.1/hook', // benchmarking 198.18.0.0/15
    'http://198.19.0.1/hook',
    'http://224.0.0.1/hook', // multicast 224.0.0.0/4
    'http://239.255.255.255/hook',
    'http://240.0.0.1/hook', // reserved 240.0.0.0/4
    'http://255.255.255.255/hook', // broadcast
    'http://192.0.0.1/hook', // 192.0.0.0/24 IETF special-purpose
    'http://192.0.2.1/hook', // TEST-NET-1
    'http://198.51.100.1/hook', // TEST-NET-2
    'http://203.0.113.1/hook', // TEST-NET-3
    'http://192.31.196.1/hook', // AS112-v4 (audit-verified accepted)
    'https://[fec0::1]/hook', // site-local fec0::/10
    'https://[ff02::1]/hook', // IPv6 multicast
    'https://[2001:db8::1]/hook', // documentation 2001:db8::/32
  ];
  for (const url of blockedUrls) {
    const res = validateWebhookUrl(url);
    assert.equal(res.valid, false, `Expected blocked webhook URL to fail validation: ${url}`);
  }

  assert.deepEqual(validateWebhookUrl(''), { valid: true, url: '' });
  const allowed = validateWebhookUrl('https://n8n.example.com/webhook/orders');
  assert.equal(allowed.valid, true);
  assert.equal(allowed.url, 'https://n8n.example.com/webhook/orders');
}

function testRateLimiter() {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, bypass: () => false });
  let statusCode = 200;
  let body = null;
  let nextCount = 0;

  const makeRes = () => ({
    setHeader() {},
    status(code) {
      statusCode = code;
      return {
        json(payload) {
          body = payload;
        },
      };
    },
  });

  const req = { auth: { userId: 'shop-1' }, ip: '127.0.0.1' };
  limiter(req, makeRes(), () => { nextCount += 1; });
  limiter(req, makeRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 2);

  limiter(req, makeRes(), () => { nextCount += 1; });
  assert.equal(nextCount, 2);
  assert.equal(statusCode, 429);
  assert.ok(body?.error);
}

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function testAdminServerHardening() {
  const server = createAdminServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 5055;

  try {
    // 0. Unauthenticated GET / serves login page without embedding any token in HTML
    const unauthLanding = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(unauthLanding.status, 200);
    assert.equal(unauthLanding.headers['cache-control'], 'no-store');
    assert.equal(unauthLanding.headers['x-frame-options'], 'DENY');
    assert.ok(
      !unauthLanding.text.includes('dukaan-admin-token'),
      'GET / must never embed any admin token in HTML'
    );

    // Sign in via POST /api/admin/login to obtain HttpOnly session cookie + CSRF token
    const loginRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/login',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: ADMIN_PANEL_PASSCODE }),
    });
    assert.equal(loginRes.status, 200, 'Valid admin password must authenticate');
    const setCookie = String(loginRes.headers['set-cookie']?.[0] || '');
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('SameSite=Strict'));
    const cookie = setCookie.split(';')[0];
    const { csrfToken } = JSON.parse(loginRes.text);
    assert.ok(csrfToken && csrfToken.length >= 32, 'Login must return CSRF token');

    // 1. Spoofed Host header -> 403 (DNS rebinding protection)
    const spoofedHost = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: 'attacker.com' },
    });
    assert.equal(spoofedHost.status, 403, 'Spoofed Host header must return 403');

    // 2. Origin: null -> 403
    const nullOrigin = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'null',
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
      },
    });
    assert.equal(nullOrigin.status, 403, 'Origin: null must return 403');

    // 3. Missing session/token on API -> 401
    const unauthApi = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(unauthApi.status, 401, 'Unauthenticated request must return 401');

    // 4. Authenticated GET / renders dashboard cleanly without leaking tokens into <meta>
    const dashboardRes = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookie },
    });
    assert.equal(dashboardRes.status, 200);
    assert.ok(!dashboardRes.text.includes('dukaan-admin-token'), 'Authenticated dashboard HTML must also contain no embedded token');

    // 5. Wrong Content-Type POST -> 415
    const wrongCt = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/push/send',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongCt.status, 415, 'Non-JSON POST content-type must return 415');

    // 6. Valid cookie + CSRF token on /api/admin/health -> 200
    const okHealth = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
      },
    });
    assert.equal(okHealth.status, 200);

    // 7. Healthcheck /api/admin/ping -> 200 minimal body, 403 with spoofed Host
    const okPing = await rawHttpRequest({
      port,
      path: '/api/admin/ping',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(okPing.status, 200);
    assert.deepStrictEqual(JSON.parse(okPing.text), { ok: true });

    const badPing = await rawHttpRequest({
      port,
      path: '/api/admin/ping',
      headers: { Host: 'evil.example:5055' },
    });
    assert.equal(badPing.status, 403);

    // 8. Logout invalidates the session cookie
    const logoutRes = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/logout',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookie, 'X-Admin-Token': csrfToken },
    });
    assert.equal(afterLogout.status, 401, 'Logged-out session must return 401');

    // 9. Docker bridge socket check stays disabled outside ADMIN_IN_DOCKER=1
    assert.equal(isLoopbackAddress('172.18.0.1'), false);
    assert.equal(isPrivateDockerBridgeAddress('172.18.0.1'), true);
    assert.equal(isPrivateDockerBridgeAddress('8.8.8.8'), false);
    assert.equal(isAllowedClientSocket('172.18.0.1', false), false);
    assert.equal(isAllowedClientSocket('172.18.0.1', true), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function testDnsRebindingAndEnvControlGuards() {
  assert.equal(hasControlChars('deepseek-v4.1-flash'), false);
  assert.equal(hasControlChars('model\nOPERATOR_USER_IDS=evil'), true);
  assert.equal(hasControlChars('key\0'), true);

  const rebindBlocked = await resolveAndValidateWebhookUrl(
    'https://rebind.example/hook',
    async () => [{ address: '127.0.0.1', family: 4 }]
  );
  assert.equal(rebindBlocked.valid, false, 'DNS resolution to loopback must be rejected');

  const metaBlocked = await resolveAndValidateWebhookUrl(
    'https://meta.example/hook',
    async () => [{ address: '169.254.169.254', family: 4 }]
  );
  assert.equal(metaBlocked.valid, false, 'DNS resolution to link-local metadata IP must be rejected');

  const emptyDns = await resolveAndValidateWebhookUrl('https://nx.example/hook', async () => []);
  assert.equal(emptyDns.valid, false, 'Empty DNS result must fail closed');

  const publicOk = await resolveAndValidateWebhookUrl(
    'https://n8n.example.com/webhook',
    async () => [{ address: '93.184.216.34', family: 4 }]
  );
  assert.equal(publicOk.valid, true);
  assert.deepEqual(publicOk.addresses, ['93.184.216.34'], 'validated addresses travel with the check for pinned delivery');

  // L10 ranges reached via DNS, not just as URL literals.
  for (const addr of ['198.18.0.1', '224.0.0.1', '240.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.1', 'fec0::1']) {
    const blocked = await resolveAndValidateWebhookUrl(
      'https://sneaky.example/hook',
      async () => [{ address: addr, family: addr.includes(':') ? 6 : 4 }]
    );
    assert.equal(blocked.valid, false, `DNS answer ${addr} (special-purpose range) must be rejected`);
  }
}

function testRateLimitBypassGate() {
  // The escape hatch is test-only now (Batch 5 gate): honored under
  // NODE_ENV=test, ignored (with one warning) everywhere else.
  assert.equal(defaultRateLimitBypass({ NODE_ENV: 'production', DUKAAN_DISABLE_RATE_LIMIT: '1' }), false,
    'DUKAAN_DISABLE_RATE_LIMIT=1 must be IGNORED outside NODE_ENV=test');
  assert.equal(defaultRateLimitBypass({ NODE_ENV: 'test', DUKAAN_DISABLE_RATE_LIMIT: '1' }), true,
    'the bypass is honored under NODE_ENV=test');
  assert.equal(defaultRateLimitBypass({ NODE_ENV: 'test' }), false, 'no bypass without the explicit opt-in');
  assert.equal(defaultRateLimitBypass({}), false);

  const prevNodeEnv = process.env.NODE_ENV;
  const prevDisable = process.env.DUKAAN_DISABLE_RATE_LIMIT;
  const mkRes = () => ({
    code: 200,
    setHeader() {},
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  });
  try {
    const req = { ip: '8.8.4.4' };
    process.env.NODE_ENV = 'production';
    process.env.DUKAAN_DISABLE_RATE_LIMIT = '1';
    const prodLimiter = createRateLimiter({ windowMs: 60_000, max: 2, keyGenerator: (r) => `ip:${r.ip}` });
    let prodNext = 0;
    prodLimiter(req, mkRes(), () => { prodNext += 1; });
    prodLimiter(req, mkRes(), () => { prodNext += 1; });
    const blocked = mkRes();
    prodLimiter(req, blocked, () => { prodNext += 1; });
    assert.equal(prodNext, 2, 'production limiter still counts hits despite DUKAAN_DISABLE_RATE_LIMIT=1');
    assert.equal(blocked.code, 429, 'production requests are still rate-limited (bypass var ignored)');

    process.env.NODE_ENV = 'test';
    const testLimiter = createRateLimiter({ windowMs: 60_000, max: 2, keyGenerator: (r) => `ip:${r.ip}` });
    let testNext = 0;
    for (let i = 0; i < 5; i++) testLimiter(req, mkRes(), () => { testNext += 1; });
    assert.equal(testNext, 5, 'under NODE_ENV=test the explicit opt-in bypasses the limiter');
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
    if (prevDisable === undefined) delete process.env.DUKAAN_DISABLE_RATE_LIMIT; else process.env.DUKAAN_DISABLE_RATE_LIMIT = prevDisable;
  }
}

function testResponseHeaders() {
  const run = (req) => {
    const headers = {};
    securityHeadersMiddleware(req, { setHeader: (k, v) => { headers[k.toLowerCase()] = v; } }, () => {});
    return headers;
  };

  const tls = run({ secure: true });
  assert.equal(tls['x-content-type-options'], 'nosniff');
  assert.equal(tls['x-frame-options'], 'DENY');
  assert.match(tls['strict-transport-security'] || '', /max-age=31536000/, 'HSTS is sent over TLS');
  assert.match(tls['content-security-policy'] || '', /default-src 'self'/);
  assert.match(POS_CONTENT_SECURITY_POLICY, /script-src 'self'/);
  assert.match(POS_CONTENT_SECURITY_POLICY, /connect-src 'self' https:\/\/\*\.supabase\.co wss:\/\/\*\.supabase\.co/);
  assert.match(POS_CONTENT_SECURITY_POLICY, /frame-ancestors 'none'/);
  assert.match(POS_CONTENT_SECURITY_POLICY, /object-src 'none'/);

  const plain = run({ secure: false, headers: {} });
  assert.equal(plain['strict-transport-security'], undefined, 'no HSTS on plain http (would brick local dev)');
  assert.ok(plain['content-security-policy'], 'CSP is sent regardless of scheme');

  const forwarded = run({ headers: { 'x-forwarded-proto': 'https, http' } });
  assert.ok(forwarded['strict-transport-security'], 'HSTS via first X-Forwarded-Proto hop');
  const forwardedGetter = run({ get: (n) => (n === 'x-forwarded-proto' ? 'https' : undefined) });
  assert.ok(forwardedGetter['strict-transport-security'], 'HSTS via req.get x-forwarded-proto');
}

async function testPinnedDnsDelivery() {
  const seen = [];
  let redirect = false;
  let hang = false;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, host: req.headers.host, body: Buffer.concat(chunks).toString('utf8') });
      if (hang) return; // never respond: the helper timeout must fire
      if (redirect) { res.writeHead(302, { location: 'http://127.0.0.1/elsewhere' }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    let lookupCalls = 0;
    const check = {
      valid: true,
      url: `http://hooks.example:${port}/hook?x=1`,
      host: 'hooks.example',
      addresses: ['127.0.0.1'],
    };
    const res = await httpsRequestWithPinnedDns(check, {
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":1}',
      timeoutMs: 2000,
      allowPrivatePinnedForTest: true,
      lookupFn: async () => { lookupCalls += 1; return [{ address: '127.0.0.1', family: 4 }]; },
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    assert.equal(lookupCalls, 0, 'pinned delivery reuses validated addresses — never re-resolves (no rebinding window)');
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].host, `hooks.example:${port}`, 'Host header carries the configured hostname, not the pinned IP');
    assert.equal(seen[0].url, '/hook?x=1');
    assert.equal(seen[0].body, '{"a":1}');

    hang = true;
    await assert.rejects(
      httpsRequestWithPinnedDns(check, { body: '{}', timeoutMs: 60, allowPrivatePinnedForTest: true }),
      /timed out/,
      'a hung webhook times out instead of hanging the caller'
    );
    hang = false;

    await assert.rejects(
      httpsRequestWithPinnedDns(check, { body: '{}' }),
      /private or loopback/,
      'without the test seam a loopback pinned address is refused'
    );
    await assert.rejects(
      httpsRequestWithPinnedDns('https://hooks.example/hook', {
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
      /private or loopback/,
      'string targets are validated before connecting'
    );

    redirect = true;
    await assert.rejects(
      httpsRequestWithPinnedDns(check, { body: '{}', timeoutMs: 2000, allowPrivatePinnedForTest: true }),
      /redirect blocked/,
      'redirects fail closed, matching the old redirect:error fetch semantics'
    );

    // The test seam must never reach production call sites.
    const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(read('./server.js'), /allowPrivatePinnedForTest/, 'server.js must not use the pinned-test seam');
    assert.doesNotMatch(read('./routes/whatsappOps.js'), /allowPrivatePinnedForTest/, 'whatsappOps must not use the pinned-test seam');
    assert.match(read('./server.js'), /httpsRequestWithPinnedDns\(check/, 'forwardToN8n delivers via pinned DNS');
    assert.match(read('./routes/whatsappOps.js'), /httpsRequestWithPinnedDns\(check/, 'webhook test delivers via pinned DNS');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

function testBatch3cInvariants() {
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

  // Voice notes (M16/L5): auto-detect language, module-anchored temp dir,
  // WHISPER_BIN env priority, transcription gate in server.js.
  const audioSrc = read('./audioTranscriber.js');
  assert.doesNotMatch(audioSrc, /--language en/, 'local whisper must not force English');
  assert.doesNotMatch(audioSrc, /'language',\s*'en'/, 'cloud whisper must omit language (auto-detect)');
  assert.match(audioSrc, /path\.resolve\(__dirname, 'store\/temp_audio'\)/, 'temp dir resolves against the module, not cwd');
  assert.match(audioSrc, /env\.WHISPER_BIN/, 'WHISPER_BIN env override is honored first');
  assert.equal(resolveWhisperBin({ WHISPER_BIN: ' /custom/whisper ' }, () => false), '/custom/whisper');
  assert.equal(resolveWhisperBin({}, () => false), 'whisper');
  assert.notEqual(resolveWhisperBin({}, () => true), 'whisper', 'existing whisper-path fallback preserved when present');
  const cmd = buildLocalWhisperCommand('/tmp/v.wav', { bin: 'whisper', tempDir: '/tmp/t' });
  assert.doesNotMatch(cmd, /--language/, 'local command carries no forced language');
  assert.match(cmd, /--model tiny/);
  assert.match(cmd, /--output_dir "\/tmp\/t"/);

  const serverSrc = read('./server.js');
  assert.match(serverSrc, /needsTranscription[\s\S]*!isHistorySync && !msg\.key\.fromMe && !remoteJid\.endsWith\('@g\.us'\)/,
    'transcription is gated to live inbound individual messages');
  assert.match(serverSrc, /!locationData && !dukanBot\.shouldEngage/, 'a location pin engages the bot');
  assert.match(serverSrc, /MAX_SSE_CLIENTS_PER_USER = 5/, 'SSE clients are capped per user');
  assert.match(serverSrc, /AI_SSE_IDLE_TIMEOUT_MS = 30_000/, 'AI streams have an idle bound');
  assert.match(serverSrc, /armIdleTimer/, 'idle timer is armed/reset per chunk');
  assert.match(serverSrc, /limit: '2mb'/, 'global JSON body limit lowered to 2mb');

  // .env rewrite (L9): $-safe replacer + atomic write + surfaced failures.
  const opsSrc = read('./routes/whatsappOps.js');
  assert.match(opsSrc, /replace\(pattern, \(\) => line\)/, 'replacement uses a function so $ patterns stay literal');
  assert.doesNotMatch(opsSrc, /content\.replace\(new RegExp/, 'old string-replacement .env rewrite is gone');
  assert.match(opsSrc, /atomicWriteText\(envPath, content\)/, '.env writes are atomic');
  assert.match(opsSrc, /Failed to persist webhook URL/, 'webhook save failures surface as errors');
  assert.match(opsSrc, /Failed to persist AI config/, 'AI config save failures surface as errors');

  // Firebase cache (L7): retry when the file appears, backoff after real failures.
  const pushSrc = read('./pushNotifications.js');
  assert.match(pushSrc, /existsSync\(saPath\)/, 'missing-file case rechecks existence per call');
  assert.match(pushSrc, /firebaseRetryAfterMs/, 'failed init backs off briefly instead of retrying every push');
}

async function testCatalogOwnershipIsolation() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-cat-sec-'));
  process.env.DUKAN_CATALOG_FILE = path.join(tmpDir, 'catalog.json');
  const { dukanCatalog } = await import('./dukanCatalog.js');
  try {
    const itemA = dukanCatalog.addProduct({ name: 'Shop A Milk', price: 30 }, 'shop-a');
    assert.equal(dukanCatalog.getForOwner('shop-b').some((p) => p.id === itemA.id), false);
    assert.equal(dukanCatalog.getForOwner('shop-a').some((p) => p.id === itemA.id), true);

    const updB = dukanCatalog.updateProduct(itemA.id, { price: 1 }, { userId: 'shop-b', isOperator: false });
    assert.equal(updB?.forbidden, true, 'tenant B must not overwrite tenant A catalog item');

    const delB = dukanCatalog.deleteProduct(itemA.id, { userId: 'shop-b', isOperator: false });
    assert.equal(delB?.forbidden, true, 'tenant B must not delete tenant A catalog item');

    const updA = dukanCatalog.updateProduct(itemA.id, { price: 32 }, { userId: 'shop-a', isOperator: false });
    assert.equal(updA?.price, 32);

    const delOp = dukanCatalog.deleteProduct(itemA.id, { userId: 'op-1', isOperator: true });
    assert.equal(delOp?.deleted, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

testOrderOwnershipAuthorization();
testWebhookUrlValidation();
testRateLimiter();
testRateLimitBypassGate();
testResponseHeaders();
await testDnsRebindingAndEnvControlGuards();
await testPinnedDnsDelivery();
testBatch3cInvariants();
await testCatalogOwnershipIsolation();
await testAdminServerHardening();
console.log('test_security_hardening: ALL PASSED');
