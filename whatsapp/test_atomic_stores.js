import './test_setup_orders_file.js'; // pin the stores, blank the live credentials (must be first)
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ── Hermetic setup ────────────────────────────────────────────────────────────
// Every store module reads its DUKAN_*_FILE env var ONCE, at import time, so
// the paths are pinned here — before any store module is imported (all store
// imports below are dynamic for exactly this reason) — into one throwaway
// directory. Nothing in this run touches the real whatsapp/store/.
//
// A "restart" is simulated with a cache-busting query import
// (`./dukanOrders.js?x=1`): Node treats a distinct query as a distinct module
// instance, which re-reads the file from disk — the same code path a real
// process restart takes. Query instances are separate in-memory copies
// sharing the same on-disk files, so each part below uses ONE instance at a
// time and never mixes writes across instances.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-atomic-'));
const ordersFile = path.join(tmpDir, 'orders.json');
const catalogFile = path.join(tmpDir, 'catalog.json');
const chatsFile = path.join(tmpDir, 'chats.json');
const messagesFile = path.join(tmpDir, 'messages.json');
const bridgeFile = path.join(tmpDir, 'notified_statuses.json');
process.env.DUKAN_ORDERS_FILE = ordersFile;
process.env.DUKAN_CATALOG_FILE = catalogFile;
process.env.DUKAN_CHATS_FILE = chatsFile;
process.env.DUKAN_MESSAGES_FILE = messagesFile;
process.env.DUKAN_STATUS_BRIDGE_FILE = bridgeFile;
process.env.DUKAN_DEFAULT_OWNER_ID = 'owner-atomic';

const { dukanOrders } = await import('./dukanOrders.js');
const { dukanCatalog } = await import('./dukanCatalog.js');
const bot = await import('./dukanBot.js');
const { store } = await import('./store.js');
const { createStatusNotificationTracker } = await import('./statusBridge.js');

console.log('--- RUNNING ATOMIC STORE TESTS (Batch 1C+1D) ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

const issuedOrderNums = [];
const orderNum = (id) => parseInt(String(id).replace('DKN-', ''), 10);

// ── 1: stale cart total — ADD_TO_CART + CONFIRM_ORDER in the same turn ───────
// executeModelActions only refreshed cart.totalAmount AFTER its action loop,
// but CONFIRM_ORDER returns early — so items added earlier in the same turn
// were missing from the created order's total. finalizeCartTotal must run
// before the order is created.
bot.resetAllContext();
const SHOP = [
  { id: 'pr1', name: 'Parle-G Biscuits', category: 'Biscuits', price: 12, unit: 'pack', inStock: true, keywords: ['parle-g'] },
  { id: 'pr2', name: 'Amul Taaza Milk', category: 'Dairy', price: 27, unit: '500ml', inStock: true, keywords: ['milk', 'amul'] },
];
const jid1 = '919111111111@s.whatsapp.net';
bot.activeShops.set(jid1, { shopId: 's-atomic', shopName: 'Atomic Store', userId: 'owner-atomic', catalog: SHOP });

const sameTurn = bot.executeModelActions([
  { type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 2 } }, // 2 × ₹12 = 24
  { type: 'ADD_TO_CART', args: { name: 'Amul Taaza Milk', qty: 1 } }, //  1 × ₹27 = 27
  { type: 'CONFIRM_ORDER', args: {} },
  // Batch 3B (M11): CONFIRM_ORDER now refuses with no address anywhere, so
  // this stale-total scenario carries its pin address like a real order.
], jid1, 'Cust', '919111111111', { fullDescription: '1 Atomic Lane' });

assert(sameTurn.orderCreated, 'same-turn CONFIRM_ORDER creates an order');
assert.strictEqual(sameTurn.orderCreated.items.length, 2, 'both same-turn items are on the order');
assert.strictEqual(sameTurn.orderCreated.totalAmount, 51, `order total must be 24 + 27 = 51, was ${sameTurn.orderCreated.totalAmount}`);
assert.strictEqual(
  sameTurn.orderCreated.totalAmount,
  sameTurn.orderCreated.items.reduce((s, it) => s + it.total, 0),
  'order total equals the sum of its items'
);
issuedOrderNums.push(orderNum(sameTurn.orderCreated.id));
ok('ADD_TO_CART + CONFIRM_ORDER in one turn bills the full cart (finalizeCartTotal)');

// ── 2: stale cart total — explicit "confirm" turn via handleMessage ──────────
// The other order-creation path that reads cart.totalAmount: a short
// "confirm" message. Seed a cart whose cached total is deliberately wrong;
// the created order's total must still equal the sum of its items.
const jid2 = '919222222222@s.whatsapp.net';
bot.activeShops.set(jid2, { shopId: 's-atomic', shopName: 'Atomic Store', userId: 'owner-atomic', catalog: SHOP });
bot.customerCarts.set(jid2, {
  items: [{ id: 'pr1', name: 'Parle-G Biscuits', category: 'Biscuits', price: 12, unit: 'pack', quantity: 3, total: 36 }],
  totalAmount: 999, // stale/wrong on purpose
  customerName: 'Cust',
  deliveryAddress: '1 Atomic Lane',
  location: null,
  updatedAt: Date.now(),
  status: 'staged',
});
const confirmResult = await bot.dukanBot.handleMessage(
  { remoteJid: jid2, text: 'confirm', from: '919222222222', pushName: 'Cust' },
  null,
  null
);
assert(confirmResult.newOrder, 'explicit confirm creates an order');
assert.strictEqual(confirmResult.newOrder.totalAmount, 36, `explicit-confirm total must be recomputed to 36, was ${confirmResult.newOrder.totalAmount}`);
issuedOrderNums.push(orderNum(confirmResult.newOrder.id));
ok('explicit "confirm" turn recomputes the cart total before ordering');

// ── 3: orders — truncated main file recovers from .bak; IDs never reused ─────
const o3 = dukanOrders.createOrder({ customerJid: 'a@x', customerName: 'A', items: [{ name: 'x', price: 10, quantity: 1, total: 10 }], totalAmount: 10, userId: 'owner-atomic' });
const o4 = dukanOrders.createOrder({ customerJid: 'b@x', customerName: 'B', items: [{ name: 'y', price: 20, quantity: 1, total: 20 }], totalAmount: 20, userId: 'owner-atomic' });
issuedOrderNums.push(orderNum(o3.id), orderNum(o4.id));
const maxIssued = Math.max(...issuedOrderNums);
assert(fs.existsSync(`${ordersFile}.bak`), 'a .bak of the previous orders state exists');
assert(fs.existsSync(`${ordersFile}.seq`), 'the order sequence floor file exists');

// Simulate a crash-truncated write: keep only the first half of the JSON.
const ordersRaw = fs.readFileSync(ordersFile, 'utf8');
fs.writeFileSync(ordersFile, ordersRaw.slice(0, Math.floor(ordersRaw.length / 2)));

// Fresh instance = process restart. It must load the .bak copy (which holds
// everything except the last order) instead of starting from [].
const recoveredOrders = (await import('./dukanOrders.js?atomic=recovery1')).dukanOrders;
const recoveredIds = recoveredOrders.getAll().map((o) => o.id);
assert(recoveredIds.includes(o3.id), 'orders recovered from .bak are intact');
assert(!recoveredIds.includes(o4.id), 'the last (un-backed-up) order is the only loss');
ok('truncated orders.json recovers from .bak on reload');

// The seq floor survives the truncation, so the next ID cannot reuse o4's.
const o5 = recoveredOrders.createOrder({ customerJid: 'c@x', customerName: 'C', items: [], totalAmount: 0, userId: 'owner-atomic' });
assert.strictEqual(orderNum(o5.id), maxIssued + 1, `next order id must continue past the floor (${o5.id}), not reuse ${o4.id}`);
assert.strictEqual(parseInt(fs.readFileSync(`${ordersFile}.seq`, 'utf8').trim(), 10), maxIssued + 2, 'seq floor advanced on disk');
ok('order ID after truncation-recovery does not reuse an issued ID (seq floor)');

// Both copies corrupt -> fail closed at load, never silently zero orders.
fs.writeFileSync(ordersFile, '{corrupt');
fs.writeFileSync(`${ordersFile}.bak`, '{also-corrupt');
await assert.rejects(
  import('./dukanOrders.js?atomic=corrupt1'),
  /corrupt.*unusable|Refusing to start/i,
  'corrupt orders + corrupt backup must throw at load'
);
ok('corrupt orders.json AND .bak fails closed (throws) instead of emptying the store');

// ── 4: catalog — .bak recovery; defaults never served over a corrupt file ────
const defaultCount = dukanCatalog.getAll().length;
const p1 = dukanCatalog.addProduct({ name: 'Atomic Widget', price: 11, category: 'Test' });
const p2 = dukanCatalog.addProduct({ name: 'Atomic Gadget', price: 22, category: 'Test' });
assert(fs.existsSync(`${catalogFile}.bak`), 'a .bak of the previous catalog state exists');

const catalogRaw = fs.readFileSync(catalogFile, 'utf8');
fs.writeFileSync(catalogFile, catalogRaw.slice(0, Math.floor(catalogRaw.length / 2)));
const recoveredCatalog = (await import('./dukanCatalog.js?atomic=recovery1')).dukanCatalog;
assert(recoveredCatalog.getAll().some((p) => p.id === p1.id), 'catalog recovered from .bak intact');
assert(!recoveredCatalog.getAll().some((p) => p.id === p2.id), 'only the last save is lost');
assert.strictEqual(recoveredCatalog.getAll().length, defaultCount + 1);
ok('truncated catalog.json recovers from .bak on reload');

fs.writeFileSync(catalogFile, '{corrupt');
fs.writeFileSync(`${catalogFile}.bak`, '{also-corrupt');
await assert.rejects(
  import('./dukanCatalog.js?atomic=corrupt1'),
  /corrupt.*unusable|Refusing to start/i,
  'corrupt catalog + corrupt backup must throw, not serve defaults'
);
ok('corrupt catalog AND .bak fails closed (throws) instead of serving defaults');

// ── 5: status bridge — dedupe state survives via .bak, fails closed ──────────
const tracker = createStatusNotificationTracker(bridgeFile);
tracker.markNotified('DKN-9001', 'accepted');
tracker.markNotified('DKN-9002', 'accepted');
const bridgeRaw = fs.readFileSync(bridgeFile, 'utf8');
fs.writeFileSync(bridgeFile, bridgeRaw.slice(0, Math.floor(bridgeRaw.length / 2)));
const recoveredTracker = createStatusNotificationTracker(bridgeFile);
assert.strictEqual(recoveredTracker.hasNotified('DKN-9001', 'accepted'), true, 'first dedupe record recovered from .bak');
assert.strictEqual(recoveredTracker.hasNotified('DKN-9002', 'accepted'), false, 'only the last persist is lost');
ok('truncated notified_statuses.json recovers from .bak');

fs.writeFileSync(bridgeFile, '{corrupt');
fs.writeFileSync(`${bridgeFile}.bak`, '{also-corrupt');
assert.throws(() => createStatusNotificationTracker(bridgeFile), /corrupt.*unusable|Refusing to start/i);
ok('corrupt bridge state AND .bak fails closed (throws)');

// ── 6: chat store — chats.json recovers from .bak, fails closed ──────────────
const jid = '919888888888@s.whatsapp.net';
store.addMessage({ id: 'm1', remoteJid: jid, fromMe: false, pushName: 'Atomic Cust', text: 'hello', timestamp: Date.now() });
// History writes are debounced (Batch 3A, H-B7): flush() forces the pending
// write so each state below is actually on disk before it is snapshotted.
store.flush();
store.addMessage({ id: 'm2', remoteJid: jid, fromMe: false, pushName: 'Atomic Cust', text: 'again', timestamp: Date.now() });
store.flush();
assert(fs.existsSync(`${chatsFile}.bak`), 'a .bak of the previous chats state exists');

const chatsRaw = fs.readFileSync(chatsFile, 'utf8');
fs.writeFileSync(chatsFile, chatsRaw.slice(0, Math.floor(chatsRaw.length / 2)));
const recoveredStore = (await import('./store.js?atomic=recovery1')).store;
const recoveredChats = recoveredStore.getChats();
assert.strictEqual(recoveredChats.length, 1, 'chat recovered from .bak');
assert.strictEqual(recoveredChats[0].lastMessage, 'hello', 'recovered chat is the .bak (previous) state');
ok('truncated chats.json recovers from .bak on reload');

fs.writeFileSync(chatsFile, '{corrupt');
fs.writeFileSync(`${chatsFile}.bak`, '{also-corrupt');
await assert.rejects(
  import('./store.js?atomic=corrupt1'),
  /corrupt.*unusable|Refusing to start/i,
  'corrupt chats + corrupt backup must throw at load'
);
ok('corrupt chats.json AND .bak fails closed (throws) instead of emptying history');

// ── 7: no tmp debris; real store untouched ────────────────────────────────────
const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp-'));
assert.deepStrictEqual(leftovers, [], `atomic writes must not leave tmp files behind: ${leftovers.join(', ')}`);
ok('no .tmp- debris left behind by atomic writes');

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('\n========================================');
console.log(`🎉 ALL ${n} ATOMIC STORE TESTS PASSED 🎉`);
console.log('========================================');
