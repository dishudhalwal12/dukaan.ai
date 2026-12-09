import './test_setup_orders_file.js'; // pin the stores, blank the live credentials
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-gate-'));
process.env.DUKAN_ORDERS_FILE = path.join(tmpDir, 'orders.json');
process.env.DUKAN_CATALOG_FILE = path.join(tmpDir, 'catalog.json');
process.env.DUKAN_DEFAULT_OWNER_ID = 'owner-gate';

const { dukanCatalog, searchInCatalog, resolveCatalogItem } = await import('./dukanCatalog.js');
// Pin the phrasing picker: these assertions compare exact wording, so the reply
// must be the same every run. Randomisation itself is covered by test_messages.js.
const { setMessageRandom } = await import('./messages.js');
setMessageRandom(() => 0);
const {
  resolveAndPriceItems,
  executeModelActions,
  composeGatedNarrative,
  resolvePhoneNumber,
  activeShops,
  customerCarts,
  resetAllContext,
} = await import('./dukanBot.js');

console.log('--- RUNNING CATALOG GATE TESTS (T3) ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

// A small shop catalog, deliberately DIFFERENT from the global one:
// Parle-G costs ₹12 here (₹10 globally) and there is no Coca-Cola at all.
const SHOP = [
  { id: 's1', name: 'Parle-G Biscuits', category: 'Biscuits', price: 12, unit: 'pack', inStock: true, keywords: ['parle-g', 'parleg', 'biscuit'] },
  { id: 's2', name: 'Maggi 2-Minute Noodles', category: 'Snacks', price: 15, unit: 'packet', inStock: true, keywords: ['maggi', 'noodles'] },
  { id: 's3', name: 'Maggi Special Masala Noodles', category: 'Snacks', price: 20, unit: 'packet', inStock: true, keywords: ['maggi', 'masala'] },
  { id: 's4', name: 'Amul Taaza Milk', category: 'Dairy', price: 27, unit: '500ml', inStock: true, keywords: ['milk', 'amul'] },
];

// ── searchInCatalog is pure ───────────────────────────────────────────────────
assert.strictEqual(searchInCatalog([], 'parle-g').length, 0, 'an empty catalog matches nothing');
assert.strictEqual(searchInCatalog(SHOP, 'parle-g')[0].price, 12, 'search reads the catalog it is given');
assert.strictEqual(dukanCatalog.search('parle-g')[0].price, 10, 'the global catalog is untouched by a scoped search');
ok('searchInCatalog searches only the catalog it is given');

// ── resolveCatalogItem ────────────────────────────────────────────────────────
assert.strictEqual(resolveCatalogItem(SHOP, 'parle-g').status, 'ok');
assert.strictEqual(resolveCatalogItem(SHOP, 'parle-g').product.price, 12);
assert.strictEqual(resolveCatalogItem(SHOP, 'unobtainium').status, 'missing');
const amb = resolveCatalogItem(SHOP, 'maggi');
assert.strictEqual(amb.status, 'ambiguous', 'two distinct Maggi variants → ask, never guess');
assert(amb.options.length >= 2, 'the options are offered back');
ok('resolveCatalogItem returns ok / missing / ambiguous');

// ── zero-quantity items are unavailable even on an exact-name match ──────────
// Regression: the exact-name shortcut used to bypass searchInCatalog's stock
// filter, so adding "Coca-Cola" by its exact name skipped the inStock check.
const OUT_OF_STOCK = [
  { id: 'o1', name: 'Coca-Cola', category: 'Beverages', price: 45, unit: 'bottle', inStock: false, stock: 0, keywords: ['coke'] },
  { id: 'o2', name: 'Parle-G Biscuits', category: 'Biscuits', price: 12, unit: 'pack', inStock: true, stock: 0, keywords: ['parle-g'] },
  { id: 'o3', name: 'Good Day Cookies', category: 'Biscuits', price: 20, unit: 'pack', inStock: true, stock: 7, keywords: ['good day'] },
];
assert.strictEqual(resolveCatalogItem(OUT_OF_STOCK, 'Coca-Cola').status, 'missing', 'inStock:false is never resolvable by exact name');
assert.strictEqual(resolveCatalogItem(OUT_OF_STOCK, 'Parle-G Biscuits').status, 'missing', 'stock 0 is never resolvable by exact name');
assert.strictEqual(resolveCatalogItem(OUT_OF_STOCK, 'Good Day Cookies').status, 'ok', 'a positive stock still resolves');
ok('resolveCatalogItem refuses exact-name matches with zero quantity');

// ── resolveAndPriceItems is scoped ────────────────────────────────────────────
const scoped = resolveAndPriceItems([{ name: 'Parle-G Biscuits', quantity: 2 }], SHOP);
assert.strictEqual(scoped.items[0].price, 12, 'priced from the given catalog, not the global one');
ok('resolveAndPriceItems uses the supplied catalog');

const dropped = resolveAndPriceItems([{ name: 'Coca-Cola', quantity: 1 }], SHOP);
assert.strictEqual(dropped.items.length, 0, 'an item the shop does not stock is dropped, never priced');
assert.strictEqual(dropped.totalAmount, 0);
ok('resolveAndPriceItems drops what the shop does not stock');

assert.strictEqual(resolveAndPriceItems([{ name: 'Parle-G Biscuits', quantity: 1 }]).items[0].price, 10, 'no catalog argument → the global catalog (back-compat)');
ok('resolveAndPriceItems defaults to the global catalog');

// ── the gate drops out-of-catalog items and never invents a price ────────────
resetAllContext();
const jid = '911111111111@s.whatsapp.net';
const shop = { shopId: 'u-shop', userId: 'u-shop', shopName: 'Scoped Store', latitude: 26.9, longitude: 75.7, catalog: SHOP };
activeShops.set(jid, shop);

let res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 2 } }], jid, 'Cust', '911111111111', null);
assert.strictEqual(res.cart.items.length, 1, 'a stocked item is added');
assert.strictEqual(res.cart.items[0].price, 12, 'at the shop price, not the global ₹10');
assert.strictEqual(res.cart.totalAmount, 24);
assert.deepStrictEqual(res.unavailable, []);
ok('a stocked item is added at the shop price');

const jid2 = '912222222222@s.whatsapp.net';
activeShops.set(jid2, shop);
res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Coca-Cola', qty: 1 } }], jid2, 'Cust', '912222222222', null);
assert.strictEqual(res.cart.items.length, 0, 'an out-of-catalog item is never added');
assert.strictEqual(res.cart.items.find((i) => i.price === 30), undefined, 'no invented ₹30 line');
assert.deepStrictEqual(res.unavailable, ['Coca-Cola'], 'the dropped item is reported');
ok('an out-of-catalog item is dropped, not invented at ₹30');

const jid4 = '914444444444@s.whatsapp.net';
activeShops.set(jid4, { ...shop, shopId: 'u-zero', userId: 'u-zero', catalog: OUT_OF_STOCK });
res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Coca-Cola', qty: 1 } }], jid4, 'Cust', '914444444444', null);
assert.strictEqual(res.cart.items.length, 0, 'a zero-stock item is never added by exact name');
assert.deepStrictEqual(res.unavailable, ['Coca-Cola'], 'the zero-stock item is reported as unavailable');
res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 1 } }], jid4, 'Cust', '914444444444', null);
assert.strictEqual(res.cart.items.length, 0, 'stock 0 is never added even when inStock is stale-true');
ok('a zero-quantity item is dropped at the cart gate');

const jid3 = '913333333333@s.whatsapp.net';
activeShops.set(jid3, shop);
res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'maggi', qty: 1 } }], jid3, 'Cust', '913333333333', null);
assert.strictEqual(res.cart.items.length, 0, 'an ambiguous item is not guessed into the cart');
assert.strictEqual(res.clarifications.length, 1, 'the customer is asked to disambiguate');
assert(res.clarifications[0].options.length >= 2);
ok('an ambiguous item asks one question instead of guessing');

// ── the reply is rebuilt from the real cart ───────────────────────────────────
let out = composeGatedNarrative('Added 1 Coca-Cola for you.', { unavailable: ['Coca-Cola'], clarifications: [] });
assert(!/added 1 coca-cola/i.test(out), 'the false "added" claim is removed');
assert(/does not have/i.test(out) && /coca-cola/i.test(out), 'the customer is told it is not stocked');
ok('a dropped item removes the model\'s false claim and says so');

out = composeGatedNarrative('Which Maggi would you like?', { unavailable: [], clarifications: [{ name: 'maggi', options: amb.options }] });
assert(/maggi 2-minute/i.test(out), 'the clarification lists the real options');
ok('an ambiguous item produces a concrete either/or question');

out = composeGatedNarrative('Added 2 Parle-G for you.', { unavailable: [], clarifications: [] });
assert.strictEqual(out, 'Added 2 Parle-G for you.', 'a clean turn passes through untouched');
ok('a clean turn is untouched');

// ── updateProduct validation (M7): allowlist + types, null on invalid ───────
{
  const widget = dukanCatalog.addProduct({ name: 'Gate Widget', price: 10, category: 'Test' }, 'gate-owner');
  const stored = () => dukanCatalog.getById(widget.id);

  // Invalid values reject the whole update with null and mutate nothing —
  // the convention existing callers already handle (route -> 404).
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { keywords: 'maggi,noodles' }), null, 'string keywords rejected');
  assert.ok(Array.isArray(stored().keywords), 'stored keywords remain an array (search cannot throw)');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { price: -1 }), null, 'negative price rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { price: '12' }), null, 'string price rejected (number required)');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { price: NaN }), null, 'NaN price rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { stock: -2 }), null, 'negative stock rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { stock: '5' }), null, 'string stock rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { inStock: 'yes' }), null, 'non-boolean inStock rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { name: '   ' }), null, 'blank name rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { keywords: ['ok', 7] }), null, 'non-string keyword rejected');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { unit: 5 }), null, 'non-string unit rejected');
  assert.strictEqual(stored().price, 10, 'no invalid update mutated the row');
  assert.strictEqual(stored().name, 'Gate Widget');

  // Valid updates apply, including a legitimate price of 0.
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { price: 0 }).price, 0, 'price 0 is valid');
  const stocked = dukanCatalog.updateProduct(widget.id, { price: 25, stock: 4 });
  assert.strictEqual(stocked.price, 25);
  assert.strictEqual(stocked.stock, 4);
  assert.strictEqual(stocked.inStock, true, 'stock-only update derives availability');
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { stock: 0 }).inStock, false);
  assert.strictEqual(dukanCatalog.updateProduct(widget.id, { inStock: true }).inStock, true);
  const renamed = dukanCatalog.updateProduct(widget.id, { name: '  Renamed Widget  ', category: 'Gadgets', unit: 'box', keywords: ['renamed', 'widget'] });
  assert.strictEqual(renamed.name, 'Renamed Widget', 'name stored trimmed');
  assert.strictEqual(renamed.category, 'Gadgets');
  assert.strictEqual(renamed.unit, 'box');
  assert.deepStrictEqual(renamed.keywords, ['renamed', 'widget']);

  // Identity/ownership fields and unknown fields are stripped by the allowlist.
  const guarded = dukanCatalog.updateProduct(widget.id, { userId: 'attacker', id: 'hacked', evil: true, price: 30 });
  assert.strictEqual(guarded.price, 30);
  assert.strictEqual(guarded.userId, 'gate-owner', 'owner cannot be reassigned');
  assert.strictEqual(guarded.id, widget.id, 'id cannot be reassigned');
  assert.strictEqual(guarded.evil, undefined, 'unknown fields are dropped');
  ok('updateProduct allowlists fields, type-checks, and rejects invalid with null');
}

// ── search survives a malformed legacy row (M7 defensive keywords) ───────────
{
  const bad = { id: 'bad-keywords-row', name: 'Broken Row Product', price: 5, unit: 'pc', inStock: true, keywords: 'broken' };
  dukanCatalog.getAll().push(bad);
  try {
    assert.doesNotThrow(() => dukanCatalog.search('broken'), 'string keywords must not throw in search');
    assert.doesNotThrow(() => searchInCatalog([bad], 'product'));
    assert.ok(dukanCatalog.search('broken').some((p) => p.id === 'bad-keywords-row'), 'name match still works without keywords');
  } finally {
    const idx = dukanCatalog.getAll().findIndex((p) => p.id === 'bad-keywords-row');
    if (idx !== -1) dukanCatalog.getAll().splice(idx, 1);
  }
  ok('search() degrades gracefully on a malformed keywords field');
}

// ── syncFromStore (M8): full-field upsert, collision-proof ids, tombstones ───
// Caller contract: the POS sends its FULL product list per shop
// (ProductContext -> syncCatalog), so absence means "deleted from the shop".
{
  const byId = (id) => dukanCatalog.getById(id);

  dukanCatalog.syncFromStore(
    [{ id: 'w1', name: 'Sync Widget', price: 33, stock: 4, stockUnit: 'box', category: 'Widgets' }],
    'sync-owner'
  );
  assert.strictEqual(byId('w1').price, 33);
  assert.strictEqual(byId('w1').unit, 'box', 'POS stockUnit maps to unit');
  assert.strictEqual(byId('w1').inStock, true);
  assert.strictEqual(byId('w1').stock, 4);

  // Full-field upsert of an existing row — including a legitimate price of 0.
  dukanCatalog.syncFromStore(
    [{ id: 'w1', name: 'Sync Widget Deluxe', price: 0, stock: 0, stockUnit: 'crate', keywords: ['deluxe'] }],
    'sync-owner'
  );
  assert.strictEqual(byId('w1').name, 'Sync Widget Deluxe', 'name upserted');
  assert.strictEqual(byId('w1').price, 0, 'an explicit valid 0 overwrites the stale price');
  assert.strictEqual(byId('w1').unit, 'crate', 'unit upserted');
  assert.strictEqual(byId('w1').inStock, false, 'stock 0 -> out of stock');
  assert.ok(byId('w1').keywords.includes('deluxe') && byId('w1').keywords.includes('widget'), 'keywords rebuilt from name + payload');

  // An invalid price leaves the stored one alone; a name-only match upserts.
  dukanCatalog.syncFromStore([{ id: 'w1', name: 'Sync Widget Deluxe', price: -5, stock: 2 }], 'sync-owner');
  assert.strictEqual(byId('w1').price, 0, 'invalid negative price does not overwrite');
  assert.strictEqual(byId('w1').inStock, true, 'valid stock still applies');
  dukanCatalog.syncFromStore([{ name: 'sync widget deluxe', price: 44, inStock: true }], 'sync-owner');
  assert.strictEqual(byId('w1').price, 44, 'matched by (case-insensitive) name when no id is sent');
  assert.strictEqual(byId('w1').id, 'w1', 'identity preserved on name match');

  // Ids minted inside one sync batch can never collide (was Date.now()).
  dukanCatalog.syncFromStore(
    [{ name: 'No Id Alpha', price: 1 }, { name: 'No Id Beta', price: 1 }, { name: 'No Id Gamma', price: 1 }],
    'sync-owner-2'
  );
  const minted = dukanCatalog.getForOwner('sync-owner-2');
  assert.strictEqual(minted.length, 3);
  assert.strictEqual(new Set(minted.map((p) => p.id)).size, 3, 'three same-millisecond rows, three distinct ids');
  assert.ok(minted.every((p) => p.id && String(p.id).length > 1));

  // Tombstone-by-absence: w1 is gone from the next full snapshot...
  dukanCatalog.syncFromStore([{ id: 'w2', name: 'Replacement Widget', price: 9, stock: 2 }], 'sync-owner');
  assert.strictEqual(byId('w1').inStock, false, 'absent row is tombstoned out of stock');
  assert.strictEqual(byId('w1').stock, 0);
  assert.strictEqual(
    resolveCatalogItem([byId('w1')], 'Sync Widget Deluxe').status,
    'missing',
    'a tombstoned row can no longer be ordered'
  );
  assert.strictEqual(byId('w2').inStock, true);
  assert.ok(
    dukanCatalog.getForOwner('sync-owner-2').every((p) => p.inStock === true),
    "another shop's rows are never tombstoned by this shop's snapshot"
  );

  // ...and reappearing in a snapshot revives it; string prices parse (POS sends strings).
  dukanCatalog.syncFromStore([
    { id: 'w1', name: 'Sync Widget Deluxe', price: 44, stock: 5 },
    { id: 'w2', name: 'Replacement Widget', price: '₹7', stock: 2 },
    { id: 'w3', name: 'String Price Widget', price: '0', stock: 0 },
  ], 'sync-owner');
  assert.strictEqual(byId('w1').inStock, true, 're-added row revives');
  assert.strictEqual(byId('w2').price, 7, 'POS string price parsed');
  assert.strictEqual(byId('w3').price, 0);
  assert.strictEqual(byId('w3').inStock, false);
  ok('syncFromStore upserts fully, mints unique ids, tombstones absences per owner');
}

// ── LID mapping cache (L6): cached parse, new/changed files picked up ────────
{
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-lid-'));
  try {
    const fwd = (phone, lid) => fs.writeFileSync(path.join(authDir, `lid-mapping-${phone}.json`), JSON.stringify(lid));
    fwd('919812345678', '14702126055521');
    assert.strictEqual(resolvePhoneNumber('14702126055521@lid', authDir), '919812345678');

    // A mapping file Baileys writes mid-run is seen on the next lookup.
    fwd('919800000000', '14702126055522');
    assert.strictEqual(resolvePhoneNumber('14702126055522@lid', authDir), '919800000000', 'new file picked up without a restart');

    // A changed file (new lid, bumped mtime) replaces the stale mapping.
    const moved = path.join(authDir, 'lid-mapping-919812345678.json');
    fwd('919812345678', '14702126055599');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(moved, future, future);
    assert.strictEqual(resolvePhoneNumber('14702126055599@lid', authDir), '919812345678', 'changed file re-read');
    assert.strictEqual(resolvePhoneNumber('14702126055521@lid', authDir), '14702126055521', 'stale lid no longer resolves');

    // Reverse files keep working through the same cache.
    fs.writeFileSync(path.join(authDir, 'lid-mapping-14702126055577_reverse.json'), JSON.stringify('919877777777'));
    assert.strictEqual(resolvePhoneNumber('14702126055577@lid', authDir), '919877777777');
    assert.strictEqual(resolvePhoneNumber('919812345678@s.whatsapp.net', authDir), '919812345678', 'phone JIDs untouched');
    assert.strictEqual(resolvePhoneNumber('14702126000000@lid', authDir), '14702126000000', 'unknown lid falls back to itself');
    ok('resolvePhoneNumber caches LID mappings with mtime pickup of new/changed files');
  } finally {
    fs.rmSync(authDir, { recursive: true, force: true });
  }
}

resetAllContext();
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('\n========================================');
console.log(`🎉 ALL ${n} CATALOG GATE TESTS PASSED 🎉`);
console.log('========================================');
