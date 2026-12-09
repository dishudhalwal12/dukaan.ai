import assert from 'assert';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServerFactory } from '../mcp/server.js';
import { createQuote, DataError } from '../mcp/data.js';

/**
 * Task 7 makes a dead socket retryable. That is only safe if the retried tool
 * call cannot create a second row. `place_order` is already idempotent through
 * the quote RPC; `quote_order` was not: a retry after a lost response created a
 * second quote, which consumes the customer's hourly preview budget and leaves
 * the assistant holding a quote id nobody will use.
 *
 * The same basket for the same shop and address while the first quote is
 * still live (its whole 10-minute lifetime, not just a minute) returns the
 * quote that already exists, marked `reused: true`. Once that quote has
 * expired, re-quoting the same basket must create a fresh quote instead of
 * failing on the unique index: data.createQuote expires the dead row and
 * retries the insert once. A different basket is a different request, and a
 * quote the customer already turned into an order is never resurrected.
 */
console.log('--- RUNNING MCP QUOTE IDEMPOTENCY TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

const T0 = Date.UTC(2026, 9, 26, 18, 0, 0);
// Mutable so a block can stand at T0+61s or T0+11min. Every block that does
// not move the clock relies on it being reset to T0 first (see block 4).
let now = T0;
const userId = '11111111-1111-4111-8111-111111111111';
const shopUserId = '33333333-3333-4333-8333-333333333333';
const addressId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const config = {
  supabaseUrl: 'http://localhost:54321',
  serviceKey: 'service',
  anonKey: 'anon',
  publicUrl: 'http://localhost:8787/mcp',
  issuer: 'http://localhost:54321/auth/v1',
  googleKey: '',
  geocoderProvider: 'nominatim',
  enabled: true,
  allowInsecure: true,
  documentationUrl: '',
  expectedResource: '',
  allowedOrigins: [],
};

const shop = {
  shopId: 'shop_one',
  userId: shopUserId,
  name: 'Ramu General Store',
  latitude: 26.9092,
  longitude: 75.1846,
  catalogItemCount: 1,
  deliveryRadiusKm: 5,
  mcpEnabled: true,
  ordersPaused: false,
};
const catalog = [
  { productId: 'prod_soap', name: 'Lifeboy Soap', pricePaise: 4000, price: '₹40', unit: 'bars', category: 'General', inStock: true, stock: 9 },
];
const address = {
  id: addressId,
  line1: '29, infront of hospital',
  city: 'Sambhar',
  pincode: '303604',
  lat: 26.9091549,
  lng: 75.1845856,
  accuracy_m: 43,
  match_type: 'street',
  source: 'map_pin',
  precision_source: 'app_location',
  geocode_verified: false,
};

function makeRepo() {
  const stored = [];
  const calls = { created: 0, looked: 0 };
  return {
    calls,
    stored,
    userId,
    getShop: async () => shop,
    getCatalog: async () => catalog,
    getProfile: async () => ({ full_name: 'Raj Sharma', phone: '+917678798767' }),
    getAddressRow: async (id) => (id === addressId ? address : null),
    listAddresses: async () => [],
    usageCounts: async () => ({ quotesLastHour: 0, ordersLastHour: 0, activeOrdersForShop: 0 }),
    // Mirrors data.findRecentQuote: unconsumed, unexpired, inside the window.
    findRecentQuote: async (hash, sinceIso) => {
      calls.looked += 1;
      const nowIso = new Date(now).toISOString();
      const match = stored.find(
        (row) =>
          row.request_hash === hash &&
          !row.consumed_at &&
          row.created_at >= sinceIso &&
          row.expires_at > nowIso
      );
      return match ? { ...match } : null;
    },
    // Mirrors data.createQuote against the unique partial index: an
    // unconsumed row with the same hash holds the slot even after it expires.
    // An expired holder is expired-and-retired here (consumed_at set), an
    // unexpired holder is returned as the winner.
    createQuote: async (row) => {
      const conflict = stored.find(
        (r) => r.request_hash === row.requestHash && !r.consumed_at
      );
      if (conflict) {
        if (conflict.expires_at > new Date(now).toISOString()) return { ...conflict };
        conflict.consumed_at = new Date(now).toISOString();
      }
      calls.created += 1;
      const saved = {
        id: `quote-${calls.created}`,
        user_id: userId,
        shop_user_id: shopUserId,
        request_hash: row.requestHash,
        address_snapshot: row.address,
        items: row.items,
        total: row.total,
        payment_method: row.paymentMethod,
        notes: row.notes,
        expires_at: row.expiresAt,
        consumed_at: null,
        created_at: new Date(now).toISOString(),
      };
      stored.push(saved);
      return saved;
    },
  };
}

async function connect(repo) {
  const server = createServerFactory(config, { repo, now: () => now })({
    authInfo: { token: 't', clientId: 'test', scopes: [], expiresAt: 9e9, extra: { userId } },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'idempotency-test', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

const basket = (quantity) => ({
  shop_id: shop.shopId,
  address_id: addressId,
  items: [{ product_id: 'prod_soap', quantity }],
});

// ── 1. The same basket twice is one quote ──────────────────────────────────
{
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const first = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  const second = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  assert.strictEqual(first.isError, undefined);
  assert.strictEqual(second.isError, undefined);
  assert.strictEqual(second.structuredContent.quote_id, first.structuredContent.quote_id, 'the retry reuses the quote');
  assert.strictEqual(second.structuredContent.reused, true);
  assert.strictEqual(first.structuredContent.reused, false);
  assert.strictEqual(repo.calls.created, 1, 'one row, not two');
  assert.strictEqual(second.structuredContent.total_display, '₹80');
  assert.match(second.structuredContent.confirmation, /Lifeboy Soap × 2/);
  await client.close();
  await server.close();
  ok('an identical retry returns the same quote instead of creating a second row');
}

// ── 2. A different basket is a different quote ─────────────────────────────
{
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const two = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  const three = await client.callTool({ name: 'quote_order', arguments: basket(3) });
  assert.notStrictEqual(three.structuredContent.quote_id, two.structuredContent.quote_id);
  assert.strictEqual(repo.calls.created, 2);
  await client.close();
  await server.close();
  ok('a different quantity creates a new quote');
}

// ── 2b. Duplicate lines hash as the merged basket (Batch 4, L8) ────────────
{
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const split = await client.callTool({
    name: 'quote_order',
    arguments: { shop_id: shop.shopId, address_id: addressId, items: [{ product_id: 'prod_soap', quantity: 1 }, { product_id: 'prod_soap', quantity: 1 }] },
  });
  const merged = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  assert.strictEqual(split.isError, undefined, split.content?.[0]?.text);
  assert.strictEqual(merged.structuredContent.quote_id, split.structuredContent.quote_id, 'split lines and merged lines are the same basket');
  assert.strictEqual(repo.calls.created, 1);
  await client.close();
  await server.close();
  ok('duplicate lines are merged before hashing, matching buildQuote');
}

// ── 3. A quote that became an order is never reused ────────────────────────
{
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const first = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  repo.stored[0].consumed_at = new Date(now).toISOString();
  const again = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  assert.notStrictEqual(again.structuredContent.quote_id, first.structuredContent.quote_id);
  assert.strictEqual(repo.calls.created, 2);
  assert.strictEqual(again.structuredContent.reused, false);
  await client.close();
  await server.close();
  ok('a consumed quote is not resurrected by a retry');
}

// ── 4. The reuse window is the quote lifetime, not 60 seconds ──────────────
{
  now = T0;
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const first = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  now = T0 + 61_000;
  const second = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  assert.strictEqual(second.isError, undefined, second.content?.[0]?.text);
  assert.strictEqual(second.structuredContent.quote_id, first.structuredContent.quote_id, 't+61s still reuses the live quote');
  assert.strictEqual(second.structuredContent.reused, true);
  assert.strictEqual(repo.calls.created, 1);
  await client.close();
  await server.close();
  now = T0;
  ok('re-quoting at t+61s returns the same still-live quote (window is the TTL, not 60s)');
}

// ── 5. After expiry, the same basket gets a fresh quote, not a failure ──────
{
  now = T0;
  const repo = makeRepo();
  const { client, server } = await connect(repo);
  const first = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  now = T0 + 11 * 60_000;
  const again = await client.callTool({ name: 'quote_order', arguments: basket(2) });
  assert.strictEqual(again.isError, undefined, again.content?.[0]?.text);
  assert.notStrictEqual(again.structuredContent.quote_id, first.structuredContent.quote_id);
  assert.strictEqual(again.structuredContent.reused, false);
  assert.strictEqual(repo.calls.created, 2);
  assert.strictEqual(repo.stored.length, 2);
  assert.ok(repo.stored[0].consumed_at, 'the expired holder was retired, freeing the index slot');
  await client.close();
  await server.close();
  now = T0;
  ok('re-quoting at t+11min expires the dead quote and creates a fresh one instead of failing');
}

// ── 6/7. data.createQuote itself: expire-and-retry, then give up ────────────
// A stateful stub that behaves like PostgREST plus the unique partial index,
// so the production createQuote/findRecentQuote code runs against it. Times
// are relative to the real clock because data.js reads Date.now().
function makeQuoteDb(seedRows) {
  const rows = seedRows.map((row) => ({ ...row }));
  const calls = { inserts: 0 };
  let seq = 0;
  const conflictError = {
    code: '23505',
    message: 'duplicate key value violates unique constraint "order_quotes_request_hash_idx"',
  };
  function builder() {
    const filters = [];
    let pendingInsert = null;
    let pendingUpdate = null;
    let newestFirst = false;
    let limitN = null;
    const matches = (row) =>
      filters.every(([op, column, value]) => {
        if (op === 'eq') return row[column] === value;
        if (op === 'is') return (row[column] ?? null) === value;
        if (op === 'gte') return row[column] >= value;
        if (op === 'gt') return row[column] > value;
        if (op === 'lte') return row[column] <= value;
        return true;
      });
    const api = {
      insert(payload) { pendingInsert = payload; return api; },
      update(payload) { pendingUpdate = payload; return api; },
      select() { return api; },
      eq(column, value) { filters.push(['eq', column, value]); return api; },
      is(column, value) { filters.push(['is', column, value]); return api; },
      gte(column, value) { filters.push(['gte', column, value]); return api; },
      gt(column, value) { filters.push(['gt', column, value]); return api; },
      lte(column, value) { filters.push(['lte', column, value]); return api; },
      order(_column, options) { newestFirst = !options?.ascending; return api; },
      limit(count) { limitN = count; return api; },
      single() {
        calls.inserts += 1;
        const conflict = rows.find(
          (row) =>
            pendingInsert.request_hash &&
            row.user_id === pendingInsert.user_id &&
            row.request_hash === pendingInsert.request_hash &&
            !row.consumed_at
        );
        if (conflict) return Promise.resolve({ data: null, error: conflictError });
        const saved = {
          id: `db-quote-${++seq}`,
          consumed_at: null,
          created_at: new Date().toISOString(),
          ...pendingInsert,
        };
        rows.push(saved);
        return Promise.resolve({ data: { ...saved }, error: null });
      },
      maybeSingle() {
        let found = rows.filter(matches);
        if (newestFirst) found.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        if (limitN) found = found.slice(0, limitN);
        return Promise.resolve({ data: found[0] ? { ...found[0] } : null, error: null });
      },
      // Awaiting an update builder with no terminal call, as data.js does.
      then(onFulfilled, onRejected) {
        if (pendingUpdate) {
          for (const row of rows) if (matches(row)) Object.assign(row, pendingUpdate);
        }
        return Promise.resolve({ data: null, error: null }).then(onFulfilled, onRejected);
      },
    };
    return api;
  }
  return { rows, calls, from() { return builder(); } };
}

// ── 6. An expired conflicting quote is retired and the insert retried ───────
{
  const realNow = Date.now();
  const db = makeQuoteDb([
    {
      id: 'db-expired', user_id: userId, shop_user_id: shopUserId, request_hash: 'hash-expired',
      address_snapshot: {}, items: [], total: 80, payment_method: 'COD', notes: null,
      expires_at: new Date(realNow - 60_000).toISOString(), consumed_at: null,
      created_at: new Date(realNow - 660_000).toISOString(),
    },
  ]);
  const saved = await createQuote(db, {
    userId, shopUserId, address: {}, items: [], total: 80, paymentMethod: 'COD',
    expiresAt: new Date(realNow + 600_000).toISOString(), requestHash: 'hash-expired',
  });
  assert.notStrictEqual(saved.id, 'db-expired', 'a fresh quote replaces the expired holder');
  assert.strictEqual(db.rows.length, 2);
  assert.ok(db.rows.find((row) => row.id === 'db-expired').consumed_at, 'the expired holder was retired');
  assert.strictEqual(db.calls.inserts, 2, 'one failed insert, one retry');
  ok('data.createQuote expires the conflicting dead quote and retries the insert once');
}

// ── 7. If the retry also conflicts, the failure surfaces as before ──────────
{
  const realNow = Date.now();
  // Unconsumed and unexpired, but created outside the reuse window: neither
  // findRecentQuote nor the expire update can free the slot, so the retry
  // conflicts too and the caller sees quote_save_failed.
  const db = makeQuoteDb([
    {
      id: 'db-stuck', user_id: userId, shop_user_id: shopUserId, request_hash: 'hash-stuck',
      address_snapshot: {}, items: [], total: 80, payment_method: 'COD', notes: null,
      expires_at: new Date(realNow + 600_000).toISOString(), consumed_at: null,
      created_at: new Date(realNow - 660_000).toISOString(),
    },
  ]);
  let thrown = null;
  try {
    await createQuote(db, {
      userId, shopUserId, address: {}, items: [], total: 80, paymentMethod: 'COD',
      expiresAt: new Date(realNow + 600_000).toISOString(), requestHash: 'hash-stuck',
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof DataError, 'the conflict surfaces as a DataError');
  assert.strictEqual(thrown.code, 'quote_save_failed');
  assert.strictEqual(db.calls.inserts, 2, 'the insert was retried exactly once');
  assert.strictEqual(db.rows.find((row) => row.id === 'db-stuck').consumed_at, null, 'the live holder was not consumed');
  ok('when the retry also conflicts, createQuote surfaces quote_save_failed');
}

console.log(`\nAll ${n} quote idempotency checks passed.`);
