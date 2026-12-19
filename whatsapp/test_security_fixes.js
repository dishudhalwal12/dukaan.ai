import './test_setup_orders_file.js';
import assert from 'assert';
import http from 'node:http';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const routeSource = fs.readFileSync(join(here, 'server.js'), 'utf8');

const { dukanCatalog } = await import('./dukanCatalog.js');
const { dukanOrders } = await import('./dukanOrders.js');
const { buildOrderEventRow, buildOrderRow } = await import('./dukanCloud.js');
const { createRateLimiter, postWebhook, validateWebhookUrl } = await import('./security.js');

console.log('--- RUNNING WHATSAPP SECURITY FIX TESTS (#46-#65) ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

// ── #54/#55: per-shop catalog scope + update allowlist ───────────────────────
{
  const shopA = 'shop-a';
  const shopB = 'shop-b';
  const productsA = [
    { id: 'shared-id', name: 'Shared Soap', category: 'Personal', price: 30, stock: 10, unit: 'bar' },
    { id: 'only-a', name: 'Only A Item', category: 'Personal', price: 12, stock: 5, unit: 'bar' },
  ];
  const productsB = [
    { id: 'shared-id', name: 'Shared Soap', category: 'Personal', price: 55, stock: 3, unit: 'bar' },
  ];
  dukanCatalog.syncFromStore(productsA, shopA);
  dukanCatalog.syncFromStore(productsB, shopB);

  const listA = dukanCatalog.getAll(shopA);
  const listB = dukanCatalog.getAll(shopB);
  assert.strictEqual(listA.length, 2);
  assert.strictEqual(listB.length, 1);
  const soapA = listA.find((p) => p.name === 'Shared Soap');
  const soapB = listB.find((p) => p.name === 'Shared Soap');
  assert.strictEqual(soapA.price, 30, 'shop A keeps its own price');
  assert.strictEqual(soapB.price, 55, 'shop B keeps its own price');
  assert.strictEqual(soapA.userId, shopA);
  assert.strictEqual(soapB.userId, shopB);

  assert.strictEqual(
    dukanCatalog.updateProduct('only-a', { price: 99 }, { userId: shopB }),
    null,
    'cross-owner update is refused'
  );
  assert.strictEqual(dukanCatalog.getAll(shopA).find((p) => p.id === 'only-a').price, 12, 'shop A price unchanged');
  assert.strictEqual(dukanCatalog.deleteProduct('only-a', { userId: shopB }), false);
  assert.strictEqual(dukanCatalog.getAll(shopA).length, 2);

  const updated = dukanCatalog.updateProduct(
    'shared-id',
    {
      id: 'stolen-id',
      userId: shopA,
      price: '42.5',
      name: 'Renamed Soap',
      inStock: false,
      extra: 'drop-me',
      keywords: 'soap, bath',
    },
    { userId: shopA }
  );
  assert.ok(updated);
  assert.strictEqual(updated.id, 'shared-id', 'id cannot be changed by an update');
  assert.strictEqual(updated.userId, shopA, 'owner cannot be changed by an update');
  assert.strictEqual(updated.price, 42.5);
  assert.strictEqual(updated.inStock, false);
  assert.strictEqual(updated.extra, undefined, 'unknown fields are dropped');
  assert.deepStrictEqual(updated.keywords, ['soap', 'bath']);
  assert.strictEqual(dukanCatalog.updateProduct('shared-id', { price: -5 }, { userId: shopA }), null, 'negative price refused');
  assert.strictEqual(dukanCatalog.getAll(shopB)[0].price, 55, 'shop A edits never touch shop B');
  ok('#54/#55 catalog reads/writes are per-owner and updates use an allowlist');
}

// ── #65: status changes record actor, previous/new status and timestamp ─────
{
  const order = dukanOrders.createOrder({
    userId: 'owner-1',
    customerName: 'Asha',
    customerPhone: '919999999999',
    items: [{ name: 'Milk', quantity: 1, price: 27 }],
    totalAmount: 27,
  });
  const moved = dukanOrders.updateStatus(order.id, 'ACCEPTED', {}, 'actor-7');
  assert.strictEqual(moved.status, 'ACCEPTED');
  assert.strictEqual(moved.updatedBy, 'actor-7');
  const events = dukanOrders.getEvents(order.id);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].orderId, order.id);
  assert.strictEqual(events[0].actorId, 'actor-7');
  assert.strictEqual(events[0].previousStatus, 'PENDING');
  assert.strictEqual(events[0].newStatus, 'ACCEPTED');
  assert.ok(events[0].timestamp && !Number.isNaN(Date.parse(events[0].timestamp)));
  const row = buildOrderEventRow(events[0], moved);
  assert.strictEqual(row.order_id, order.id);
  assert.strictEqual(row.actor_id, 'actor-7');
  assert.strictEqual(row.previous_status, 'PENDING');
  assert.strictEqual(row.new_status, 'ACCEPTED');
  assert.strictEqual(buildOrderRow(moved).updated_by, 'actor-7');
  assert.match(routeSource, /updateStatus\(req\.params\.id, 'ACCEPTED', \{\}, req\.auth\.userId\)/, 'accept passes the actor');
  assert.match(routeSource, /mirrorOrderQuietly\(order, order\.lastStatusEvent\)/, 'event is mirrored');
  ok('#65 each status change records actor, previous/new state and timestamp');
}

// ── #46/#47: order ownership and scoped live feed (source + route guards) ───
{
  assert.match(routeSource, /function isOrderOwner\(req, order\)/, 'ownership helper exists');
  const checks = routeSource.match(/!isOrderOwner\(req, existing\)/g) || [];
  assert.ok(checks.length >= 4, 'all four order-action routes enforce owner/operator access');
  assert.match(routeSource, /req\.auth\.userId,?\s*\)/);
  assert.match(routeSource, /if \(operatorOnly && !client\.isOperator\) continue;/, 'chat/session events are operator-only');
  assert.match(routeSource, /String\(owner\) !== String\(client\.userId/, 'order events are scoped to the owner');
  assert.match(routeSource, /const initPayload = client\.isOperator/, 'opening frame is scoped');
  assert.match(routeSource, /: \{ type: 'init', status: connectionStatus \}/, 'non-operators get no phone/QR/webhook');
  ok('#46/#47 order actions are owner-scoped and live feed events are per-account');
}

// ── #58: per-IP limiter refuses after the cap ────────────────────────────────
{
  let now = 0;
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 2,
    now: () => now,
    keyGenerator: () => 'ip-1',
  });
  const mkRes = () => ({
    statusCode: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  });
  let passed = 0;
  const next = () => { passed += 1; };
  limiter({}, mkRes(), next);
  limiter({}, mkRes(), next);
  assert.strictEqual(passed, 2);
  const res = mkRes();
  limiter({}, res, next);
  assert.strictEqual(res.statusCode, 429);
  assert.match(res.headers['Retry-After'], /\d+/);
  now += 60_001;
  limiter({}, mkRes(), next);
  assert.strictEqual(passed, 3, 'window slides');
  ok('#58 the API limiter refuses bursts with 429 and Retry-After');
}

// ── #59: pinned outbound webhook refuses redirects and private targets ──────
{
  let status = 200;
  let redirectTo = false;
  const server = http.createServer((req, res) => {
    if (redirectTo) {
      res.statusCode = 302;
      res.setHeader('Location', 'http://127.0.0.1/internal');
      res.end();
      return;
    }
    res.statusCode = status;
    res.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const target = {
    valid: true,
    url: `http://127.0.0.1:${port}/hook`,
    host: '127.0.0.1',
    addresses: ['127.0.0.1'],
  };
  try {
    const good = await postWebhook(target, { payload: { hello: 'world' }, allowPrivatePinnedForTest: true });
    assert.strictEqual(good.ok, true);
    assert.strictEqual(good.status, 200);
    redirectTo = true;
    await assert.rejects(
      () => postWebhook(target, { payload: {}, allowPrivatePinnedForTest: true }),
      /redirect blocked/i
    );
    assert.strictEqual(validateWebhookUrl('https://127.0.0.1/hook').valid, false);
    ok('#59 webhook delivery pins DNS, blocks redirects, and rejects private targets');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} WHATSAPP SECURITY-FIX TESTS PASSED 🎉`);
console.log('========================================');
