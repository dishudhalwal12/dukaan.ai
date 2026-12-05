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
} from './security.js';
import {
  createAdminServer,
  ADMIN_SESSION_TOKEN,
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
        'X-Admin-Token': ADMIN_SESSION_TOKEN,
      },
    });
    assert.equal(nullOrigin.status, 403, 'Origin: null must return 403');

    // 3. Missing X-Admin-Token on API -> 401
    const unauthApi = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(unauthApi.status, 401, 'Missing X-Admin-Token must return 401');

    // 4. GET / injects token meta + hardening headers -> 200
    const dashboardRes = await rawHttpRequest({
      port,
      path: '/',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(dashboardRes.status, 200);
    assert.equal(dashboardRes.headers['cache-control'], 'no-store');
    assert.equal(dashboardRes.headers['x-frame-options'], 'DENY');
    assert.ok(
      dashboardRes.text.includes(`<meta name="dukaan-admin-token" content="${ADMIN_SESSION_TOKEN}" />`),
      'Dashboard HTML must inject per-process X-Admin-Token meta tag'
    );

    // 5. Wrong Content-Type POST -> 415
    const wrongCt = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/push/send',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Admin-Token': ADMIN_SESSION_TOKEN,
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongCt.status, 415, 'Non-JSON POST content-type must return 415');

    // 6. Valid token on /api/admin/health -> 200
    const okHealth = await rawHttpRequest({
      port,
      path: '/api/admin/health',
      headers: {
        Host: `127.0.0.1:${port}`,
        'X-Admin-Token': ADMIN_SESSION_TOKEN,
      },
    });
    assert.equal(okHealth.status, 200);

    // 7. Healthcheck /api/admin/ping -> 200 with valid Host, 403 with spoofed Host
    const okPing = await rawHttpRequest({
      port,
      path: '/api/admin/ping',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(okPing.status, 200);
    assert.equal(JSON.parse(okPing.text).ok, true);

    const badPing = await rawHttpRequest({
      port,
      path: '/api/admin/ping',
      headers: { Host: 'evil.example:5055' },
    });
    assert.equal(badPing.status, 403);

    // 8. Docker bridge socket check stays disabled outside ADMIN_IN_DOCKER=1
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
await testDnsRebindingAndEnvControlGuards();
await testCatalogOwnershipIsolation();
await testAdminServerHardening();
console.log('test_security_hardening: ALL PASSED');
