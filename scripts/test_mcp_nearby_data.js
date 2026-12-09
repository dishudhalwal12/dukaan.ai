import assert from 'assert';
import { findShopsNearby, searchNearbyProducts, loadShopCatalog, countShopCatalog } from '../mcp/data.js';

/**
 * The two scale functions are the only way the server should look at shops once
 * there are thousands of them. This pins the call shape (argument names must match
 * the SQL signature) and the row normalisation (PostgREST returns numerics as
 * strings for `numeric` columns, and a string distance would break every
 * comparison downstream).
 */
console.log('--- RUNNING MCP NEARBY DATA TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

function stubClient(result) {
  const calls = [];
  return {
    calls,
    rpc(name, args) {
      calls.push({ name, args });
      return Promise.resolve(result);
    },
  };
}

const shopRows = [{
  shop_id: 'shop_one', user_id: 'u-shop', name: 'Ramu General Store',
  latitude: 26.9092, longitude: 75.1846, distance_km: '0.12', delivery_radius_km: '5',
  item_count: '13', orders_paused: false,
}];
const shopClient = stubClient({ data: shopRows, error: null });
const shops = await findShopsNearby(shopClient, { lat: 26.9, lng: 75.18, radiusKm: 5, query: null, limit: 7 });
assert.deepStrictEqual(shopClient.calls[0], {
  name: 'mcp_find_shops',
  args: { p_lat: 26.9, p_lng: 75.18, p_radius_km: 5, p_query: null, p_limit: 7, p_ignore_radius: false },
});
assert.strictEqual(shops.length, 1);
assert.strictEqual(shops[0].shopId, 'shop_one');
assert.strictEqual(shops[0].userId, 'u-shop');
assert.strictEqual(shops[0].distanceKm, 0.12, 'numeric distance is a number, not a string');
assert.strictEqual(shops[0].catalogItemCount, 13);
assert.strictEqual(shops[0].deliveryRadiusKm, 5);
const probeClient = stubClient({ data: [], error: null });
await findShopsNearby(probeClient, { lat: 1, lng: 2, radiusKm: 500, ignoreRadius: true, limit: 1 });
assert.strictEqual(probeClient.calls[0].args.p_ignore_radius, true, 'the nearest-shop probe skips the radius filter');
ok('findShopsNearby calls the RPC by signature and normalises numeric strings');

const productRows = [{
  shop_id: 'shop_one', user_id: 'u-shop', name: 'Ramu General Store',
  latitude: 26.9092, longitude: 75.1846, distance_km: '0.12',
  product_id: 'prod_soap', product_name: 'Lifeboy Soap', price: '₹40', unit: 'units', stock: 3,
}, {
  // A merchant row quoting at zero: stock 5, so SQL returns it, but it cannot be
  // sold. It must never reach the assistant's card.
  shop_id: 'shop_one', user_id: 'u-shop', name: 'Ramu General Store',
  latitude: 26.9092, longitude: 75.1846, distance_km: '0.12',
  product_id: 'prod_free', product_name: 'Zero Price Soap', price: '₹0', unit: 'units', stock: 5,
}];
const productClient = stubClient({ data: productRows, error: null });
const rows = await searchNearbyProducts(productClient, { lat: 26.9, lng: 75.18, radiusKm: 5, tokens: ['soap', 'sabun'], limit: 40 });
assert.deepStrictEqual(productClient.calls[0], {
  name: 'mcp_search_nearby_products',
  args: { p_lat: 26.9, p_lng: 75.18, p_radius_km: 5, p_tokens: ['soap', 'sabun'], p_limit: 40 },
});
assert.strictEqual(rows.length, 1, 'an unpriceable row is dropped before it reaches a customer');
assert.strictEqual(rows[0].productId, 'prod_soap');
assert.strictEqual(rows[0].productName, 'Lifeboy Soap');
assert.strictEqual(rows[0].distanceKm, 0.12);
assert.strictEqual(rows[0].shopId, 'shop_one');
assert.strictEqual(rows[0].unit, 'unit', 'the unit vocabulary is normalised here too');
assert.strictEqual(rows[0].price, '₹40');
assert.strictEqual(rows[0].pricePaise, 4000);
ok('searchNearbyProducts passes the token list and maps the joined rows');

// ── Batch 4: a full page of unpriceable rows triggers ONE widened refetch ──
{
  const invalid = (id) => ({
    shop_id: 'shop_one', user_id: 'u-shop', name: 'Ramu General Store',
    latitude: 26.9092, longitude: 75.1846, distance_km: '0.12',
    product_id: id, product_name: 'Mystery Soap', price: '₹40 for 2', unit: 'units', stock: 5,
  });
  const calls = [];
  const client = {
    rpc(name, args) {
      calls.push({ name, args });
      if (calls.length === 1) return Promise.resolve({ data: [invalid('p1'), invalid('p2')], error: null });
      return Promise.resolve({ data: [productRows[0]], error: null });
    },
  };
  const widened = await searchNearbyProducts(client, { lat: 26.9, lng: 75.18, radiusKm: 5, tokens: ['soap'], limit: 2 });
  assert.strictEqual(calls.length, 2, 'one bounded refetch when the whole page was dropped');
  assert.strictEqual(calls[1].args.p_limit, 100, 'the refetch uses the RPC cap');
  assert.strictEqual(widened.length, 1);
  assert.strictEqual(widened[0].productId, 'prod_soap');

  const shortCalls = [];
  const shortClient = {
    rpc(name, args) {
      shortCalls.push(args);
      return Promise.resolve({ data: [invalid('p1')], error: null });
    },
  };
  const none = await searchNearbyProducts(shortClient, { lat: 26.9, lng: 75.18, radiusKm: 5, tokens: ['soap'], limit: 40 });
  assert.deepStrictEqual(none, []);
  assert.strictEqual(shortCalls.length, 1, 'a short page is a genuine empty, not a refetch trigger');
  ok('searchNearbyProducts refetches once at the cap only when a full page was all-invalid');
}

// ── Batch 4: catalog pagination past the 1,000-row PostgREST cap ───────────
{
  const all = Array.from({ length: 2500 }, (_, i) => ({
    external_id: `p_${i}`, name: `Item ${i}`, price: '₹10', stock: 1, stock_unit: 'pcs', attributes: {}, image_url: null,
  }));
  const ranges = [];
  const client = {
    from() {
      const api = {
        select() { return api; },
        eq() { return api; },
        range(from, to) {
          ranges.push([from, to]);
          return Promise.resolve({ data: all.slice(from, to + 1), error: null });
        },
      };
      return api;
    },
  };
  const catalog = await loadShopCatalog(client, 'u-shop');
  assert.strictEqual(catalog.length, 2500, 'every row past the cap is loaded');
  assert.deepStrictEqual(ranges, [[0, 999], [1000, 1999], [2000, 2999]]);

  const countClient = {
    from() {
      const seen = {};
      const api = {
        select(columns, options) { seen.columns = columns; seen.options = options; return api; },
        eq(column, value) { seen.filter = [column, value]; return Promise.resolve({ count: 2500, error: null }); },
      };
      countClient.seen = seen;
      return api;
    },
  };
  assert.strictEqual(await countShopCatalog(countClient, 'u-shop'), 2500);
  assert.deepStrictEqual(countClient.seen.options, { count: 'exact', head: true }, 'get_shop counts without downloading rows');
  ok('loadShopCatalog paginates with .range() and countShopCatalog uses an exact head count');
}

const failing = { rpc: () => Promise.resolve({ data: null, error: { message: 'boom' } }) };
await assert.rejects(() => findShopsNearby(failing, { lat: 1, lng: 1 }), (error) => error.code === 'registry_unavailable');
await assert.rejects(() => searchNearbyProducts(failing, { lat: 1, lng: 1, tokens: ['x'] }), (error) => error.code === 'catalog_unavailable');
ok('a database error keeps its tool-facing code');

console.log(`\nAll ${n} nearby data checks passed.`);
