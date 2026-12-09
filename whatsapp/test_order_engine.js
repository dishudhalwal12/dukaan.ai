import './test_setup_orders_file.js';
import assert from 'assert';
import { dukanCatalog } from './dukanCatalog.js';
import { dukanOrders } from './dukanOrders.js';
import {
  resolveAndPriceItems,
  extractOrderFromSummaryText,
  parseOpenRouterReply,
  extractStatedQuantity,
  executeModelActions,
  composeGatedNarrative,
  matchCartItem,
  formatOrderConfirmation,
  withGatedNote,
  customerCarts,
  activeShops,
  customerLocations,
  activateSession,
  beginLocationHandshake,
  isAwaitingLocation,
  sweepIdleBotState,
  SESSION_IDLE_TTL_MS,
} from './dukanBot.js';

console.log('--- RUNNING ORDER ENGINE & CATALOG VALIDATION TESTS ---');

// Test 1: Catalog Search & Aliasing
console.log('Test 1: Catalog Search & Aliases');
const searchParleG = dukanCatalog.search('parle-g');
assert(searchParleG.length > 0, 'Failed to find parle-g in catalog');
assert.strictEqual(searchParleG[0].price, 10, 'Parle-G price in catalog must be ₹10');

const searchParleSpaces = dukanCatalog.search('parle g');
assert(searchParleSpaces.length > 0, 'Failed to find "parle g"');

const searchBiscuit = dukanCatalog.search('biscuit');
assert(searchBiscuit.length > 0, 'Failed to find item by keyword "biscuit"');
console.log('✓ Test 1 Passed: Catalog search correctly matches aliases and returns ₹10 for Parle-G');

// Test 2: Deterministic Item Pricing (Overriding AI Price Hallucination)
console.log('\nTest 2: Deterministic Item Pricing & Total Calculation');
const hallucinatedInput = [
  { name: 'Parle-G Biscuits (product_parle_g)', quantity: 10, price: 80 }
];

const pricedResult = resolveAndPriceItems(hallucinatedInput);
assert.strictEqual(pricedResult.items.length, 1, 'Should resolve 1 item');
assert.strictEqual(pricedResult.items[0].price, 10, 'Price must be overridden to catalog price ₹10');
assert.strictEqual(pricedResult.items[0].quantity, 10, 'Quantity must be 10');
assert.strictEqual(pricedResult.items[0].total, 100, 'Total must be 10 * 10 = 100, not 800');
assert.strictEqual(pricedResult.totalAmount, 100, 'Order totalAmount must be 100');
console.log('✓ Test 2 Passed: resolveAndPriceItems successfully crushed AI price hallucination and computed ₹100');

// Test 3: Natural Language Summary Extraction with Deterministic Math
console.log('\nTest 3: Natural Language Summary Extraction');
const summaryText = `
*Order Summary*
- Item: Parle-G Biscuits
- Quantity: 10 packs
- Price: ₹80 per pack
- Total: ₹800
- Delivery Address: Jaipur Street No. 17
`;

const extracted = extractOrderFromSummaryText(summaryText, 'Jaipur Street No. 17');
assert(extracted !== null, 'Failed to extract summary');
assert.strictEqual(extracted.deliveryAddress, 'Jaipur Street No. 17');
assert.strictEqual(extracted.items[0].price, 10, 'Extracted price must be normalized to catalog price ₹10');
assert.strictEqual(extracted.items[0].quantity, 10, 'Extracted quantity must be 10');
assert.strictEqual(extracted.totalAmount, 100, 'Extracted totalAmount must be ₹100');
console.log('✓ Test 3 Passed: Summary text with hallucinated ₹800 correctly parsed to authoritative ₹100');

// Test 4: OpenRouter Reply Parser (Layer 1 JSON) with Location Data
console.log('\nTest 4: OpenRouter Reply Layer 1 JSON & Location Pin Integration');
const fakeAIReply = `
Order confirmed! 🎉
\`\`\`json
{
  "action": "CREATE_ORDER",
  "customerName": "Pulkit Khowal",
  "deliveryAddress": "Jaipur Street No. 17",
  "items": [
    { "name": "Parle-G Biscuits", "quantity": 10, "price": 80, "total": 800 }
  ],
  "totalAmount": 800
}
\`\`\`
`;

const locationData = {
  latitude: 26.9124,
  longitude: 75.7873,
  mapsUrl: 'https://maps.google.com/?q=26.9124,75.7873',
  fullDescription: 'Jaipur Street No. 17'
};

const jid4 = '917300372323@s.whatsapp.net';
// An order requires a matched shop and that shop's own catalog, so connect one.
activeShops.set(jid4, {
  shopId: 'shop-1',
  shopName: 'Test Store',
  userId: 'owner-engine',
  latitude: 26.9124,
  longitude: 75.7873,
  catalog: [{ id: 'p1', name: 'Parle-G Biscuits', category: 'Biscuits', price: 10, unit: 'pack', inStock: true, keywords: ['parle-g', 'parleg', 'biscuit'] }],
});

const parseResult = parseOpenRouterReply(
  fakeAIReply,
  jid4,
  '917300372323',
  'Pulkit Khowal',
  'yes',
  locationData
);

assert(parseResult.newOrder !== null, 'Failed to create order from Layer 1');
const order = parseResult.newOrder;
assert.strictEqual(order.totalAmount, 100, `Order totalAmount must be 100, was: ${order.totalAmount}`);
assert.strictEqual(order.items[0].price, 10, `Item unit price must be 10, was: ${order.items[0].price}`);
assert.strictEqual(order.items[0].total, 100, `Item total must be 100, was: ${order.items[0].total}`);
assert(order.location !== null, 'Location data should be preserved on order');
assert.strictEqual(order.location.mapsUrl, locationData.mapsUrl, 'Maps URL should match');
assert(parseResult.reply.includes('₹100'), 'Authoritative confirmation reply must cite ₹100');
assert(!parseResult.reply.includes('₹800'), 'Confirmation reply must not cite hallucinated ₹800');
console.log('✓ Test 4 Passed: Order # ' + order.id + ' created with exact total ₹100 and mapsUrl');

// Test 5: Order Lifecycle Transitions & Status Monotonicity
console.log('\nTest 5: Order Lifecycle Transitions (Accept -> Ready -> Delivered)');
const readyOrder = dukanOrders.updateStatus(order.id, 'OUT_FOR_DELIVERY');
assert.strictEqual(readyOrder.status, 'OUT_FOR_DELIVERY');

const deliveredOrder = dukanOrders.updateStatus(order.id, 'DELIVERED');
assert.strictEqual(deliveredOrder.status, 'DELIVERED');
console.log('✓ Test 5 Passed: Order successfully progressed from PENDING -> OUT_FOR_DELIVERY -> DELIVERED');

// Test 6: Order ID Monotonicity
console.log('\nTest 6: Order ID Monotonicity Check');
const nextOrder = dukanOrders.createOrder({
  customerJid: '919876543210@s.whatsapp.net',
  customerPhone: '919876543210',
  customerName: 'Test Next',
  deliveryAddress: 'Delhi',
  items: [{ name: 'Parle-G Biscuits', price: 10, quantity: 2, total: 20 }],
  totalAmount: 20
});
const curNum = parseInt(order.id.replace('DKN-', ''), 10);
const nextNum = parseInt(nextOrder.id.replace('DKN-', ''), 10);
assert(nextNum > curNum, `Next order ID number (${nextNum}) must be strictly greater than previous (${curNum})`);
console.log(`✓ Test 6 Passed: Monotonic IDs confirmed (${order.id} -> ${nextOrder.id})`);

// ── Batch 3B: quantity caps (M4), extraction (M5), cart matching (M6),
//    same-turn confirm notes (M10) and the address requirement (M11) ────────
const SHOP2 = [
  { id: 'e1', name: 'Parle-G Biscuits', category: 'Biscuits', price: 12, unit: 'pack', inStock: true, stock: 50, keywords: ['parle-g', 'biscuit'] },
  { id: 'e2', name: 'Maggi 2-Minute Noodles', category: 'Snacks', price: 15, unit: 'packet', inStock: true, stock: 3, keywords: ['maggi', 'noodles'] },
  { id: 'e3', name: 'Maggi Special Masala Noodles', category: 'Snacks', price: 20, unit: 'packet', inStock: true, stock: 10, keywords: ['maggi', 'masala'] },
  { id: 'e4', name: 'Amul Taaza Milk', category: 'Dairy', price: 27, unit: '500ml', inStock: true, keywords: ['milk', 'doodh', 'amul'] },
];
const lineOf = (cart, id) => cart.items.find((it) => it.id === id);

// Test 7: resolveAndPriceItems clamps to 20/line and to known stock; the
// model's own price stays discarded.
console.log('\nTest 7: Quantity caps in resolveAndPriceItems (20/line, then stock)');
{
  const huge = resolveAndPriceItems([{ name: 'Parle-G Biscuits', quantity: 99999, price: 80 }], SHOP2);
  assert.strictEqual(huge.items.length, 1);
  assert.strictEqual(huge.items[0].quantity, 20, 'qty 99999 must clamp to the 20-per-line cap');
  assert.strictEqual(huge.items[0].price, 12, 'catalog price still wins over the model price');
  assert.strictEqual(huge.totalAmount, 240, 'total follows the clamped quantity');
  assert.deepStrictEqual(huge.clamped, [{ name: 'Parle-G Biscuits', requested: 99999, applied: 20, limit: 20 }]);

  const stocked = resolveAndPriceItems([{ name: 'Maggi 2-Minute Noodles', quantity: 10 }], SHOP2);
  assert.strictEqual(stocked.items[0].quantity, 3, 'known finite stock caps below 20');
  assert.strictEqual(stocked.items[0].total, 45);
  assert.strictEqual(stocked.clamped[0].limit, 3);
  console.log('✓ Test 7 Passed: 99999 -> 20, stock 3 -> 3, clamps reported, prices authoritative');
}

// Test 8: ADD_TO_CART / UPDATE_QTY clamp in the cart engine, surfaced in prose.
console.log('\nTest 8: Quantity caps in executeModelActions + narrative surfacing');
{
  const jid = '919800001008@s.whatsapp.net';
  activeShops.set(jid, { shopId: 'b3-shop', shopName: 'Batch3B Store', userId: 'owner-b3e', catalog: SHOP2 });

  let res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 99999 } }], jid, 'Cust', '919800001008', null);
  assert.strictEqual(lineOf(res.cart, 'e1').quantity, 20, 'ADD clamps the line to 20');
  assert.strictEqual(res.cart.totalAmount, 240);
  assert.strictEqual(res.clamped[0].applied, 20);
  const narrative = composeGatedNarrative('Added Parle-G Biscuits for you.', { clamped: res.clamped });
  assert.ok(/quantity limited to 20/i.test(narrative), 'the clamp is told to the customer, not silent');
  assert.ok(/Parle-G/i.test(narrative));

  res = executeModelActions([{ type: 'ADD_TO_CART', args: { name: 'Maggi 2-Minute Noodles', qty: 10 } }], jid, 'Cust', '919800001008', null);
  assert.strictEqual(lineOf(res.cart, 'e2').quantity, 3, 'ADD clamps to known stock');
  assert.strictEqual(res.clamped[res.clamped.length - 1].limit, 3);

  res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'Parle-G Biscuits', qty: 999 } }], jid, 'Cust', '919800001008', null);
  assert.strictEqual(lineOf(res.cart, 'e1').quantity, 20, 'UPDATE_QTY clamps too');

  customerCarts.delete(jid);
  activeShops.delete(jid);
  console.log('✓ Test 8 Passed: ADD/UPDATE clamp to cap and stock, narrative says so');
}

// Test 9: quantity extraction — price readings and address numbers are never
// quantities; a bare number or a product-only message still counts.
console.log('\nTest 9: extractStatedQuantity fences (rs prices, addresses, bare numbers)');
{
  const maggi = { name: 'Maggi 2-Minute Noodles', keywords: ['maggi', 'noodles'] };
  assert.strictEqual(extractStatedQuantity('14 rs wali maggi', maggi), 0, '"14 rs wali" is the ₹14 listing, qty 1');
  assert.strictEqual(extractStatedQuantity('maggi 14 rs wali', maggi), 0);
  assert.strictEqual(extractStatedQuantity('maggi 14 rupaye wali', maggi), 0);
  assert.strictEqual(extractStatedQuantity('maggi ₹14 wali', maggi), 0);
  assert.strictEqual(extractStatedQuantity('house is 42', maggi), 0, 'an address number is not a quantity');
  assert.strictEqual(extractStatedQuantity('maggi, house is 42', maggi), 0);
  assert.strictEqual(extractStatedQuantity('maggi wala pin 302001', maggi), 0, 'a pin code is not a quantity');
  assert.strictEqual(extractStatedQuantity('add 2 maggi ₹14 pack', maggi), 2, 'the real quantity before the item still counts');
  assert.strictEqual(extractStatedQuantity('2 maggi please', maggi), 2);
  assert.strictEqual(extractStatedQuantity('42', maggi), 42, 'a bare number is the quantity (capped later at the cart gate)');
  assert.strictEqual(extractStatedQuantity('maggi 2 kar do', maggi), 2);
  console.log('✓ Test 9 Passed: rs/₹ prices and address/pin numbers excluded, real quantities kept');
}

// Test 10: UPDATE_QTY / REMOVE_ITEM resolve like ADD (fuzzy catalog logic),
// refuse single-char / ambiguous / unknown names without mutating.
console.log('\nTest 10: UPDATE_QTY/REMOVE_ITEM cart matching (fuzzy, no substring guesses)');
{
  const jid = '919800001010@s.whatsapp.net';
  activeShops.set(jid, { shopId: 'b3-shop', shopName: 'Batch3B Store', userId: 'owner-b3e', catalog: SHOP2 });
  executeModelActions([
    { type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 2 } },
    { type: 'ADD_TO_CART', args: { name: 'Maggi 2-Minute Noodles', qty: 1 } },
    { type: 'ADD_TO_CART', args: { name: 'Maggi Special Masala Noodles', qty: 1 } },
    { type: 'ADD_TO_CART', args: { name: 'Amul Taaza Milk', qty: 1 } },
  ], jid, 'Cust', '919800001010', null);
  const cartNow = () => customerCarts.get(jid);

  // Ambiguous "maggi": refuse, ask, mutate nothing.
  let res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'maggi', qty: 5 } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(res.unmatched[0].reason, 'ambiguous');
  assert.strictEqual(res.clarifications.length, 1);
  assert.ok(res.clarifications[0].options.length >= 2);
  assert.strictEqual(lineOf(cartNow(), 'e2').quantity, 1, 'ambiguous UPDATE mutates nothing');
  assert.strictEqual(lineOf(cartNow(), 'e3').quantity, 1);
  const ambNote = composeGatedNarrative('Updated.', { clarifications: res.clarifications, unmatched: res.unmatched });
  assert.ok(/Maggi 2-Minute/.test(ambNote), 'the either/or question lists the cart options');

  // Exact fast path, then a fuzzy (non-substring) resolution.
  res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'Parle-G Biscuits', qty: 4 } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(lineOf(cartNow(), 'e1').quantity, 4, 'exact name sets the quantity');
  res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'parle-g biscuit', qty: 6 } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(lineOf(cartNow(), 'e1').quantity, 6, 'fuzzy catalog-style match resolves (old substring test could not)');

  // Single-char and unknown names refuse without mutation.
  assert.deepStrictEqual(
    { status: matchCartItem(cartNow().items, 'x').status, reason: matchCartItem(cartNow().items, 'x').reason },
    { status: 'missing', reason: 'too-short' }
  );
  res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'x', qty: 9 } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(lineOf(cartNow(), 'e1').quantity, 6, 'single-char UPDATE mutates nothing');
  res = executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'unobtainium', qty: 9 } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(res.unmatched[0].reason, 'not-found');
  const notFoundNote = composeGatedNarrative('Updated.', { unmatched: res.unmatched });
  assert.ok(/could not identify "unobtainium" in your cart/i.test(notFoundNote), 'the refusal is narrated');

  // REMOVE: ambiguous refuses; exact and fuzzy remove exactly one line.
  res = executeModelActions([{ type: 'REMOVE_ITEM', args: { name: 'maggi' } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(cartNow().items.length, 4, 'ambiguous REMOVE removes nothing');
  res = executeModelActions([{ type: 'REMOVE_ITEM', args: { name: 'Maggi Special Masala Noodles' } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(cartNow().items.length, 3);
  assert.strictEqual(lineOf(cartNow(), 'e3'), undefined);
  res = executeModelActions([{ type: 'REMOVE_ITEM', args: { name: 'amul milk' } }], jid, 'Cust', '919800001010', null);
  assert.strictEqual(lineOf(cartNow(), 'e4'), undefined, 'fuzzy REMOVE resolves by name tokens');

  customerCarts.delete(jid);
  activeShops.delete(jid);
  console.log('✓ Test 10 Passed: fuzzy cart matching, ambiguous/short/unknown refuse with a note');
}

// Test 11: CONFIRM_ORDER refuses without an address (cart intact), a same-turn
// UPDATE is billed, and gated drops are prepended to the confirmation.
console.log('\nTest 11: Address-required confirm + gated note on the confirmation (M10/M11)');
{
  const { setMessageRandom } = await import('./messages.js');
  setMessageRandom(() => 0); // variant 0: "Sorry, this store does not have: …"

  const jid = '919800001011@s.whatsapp.net';
  activeShops.set(jid, { shopId: 'b3-shop', shopName: 'Batch3B Store', userId: 'owner-b3e', catalog: SHOP2 });

  let res = executeModelActions([
    { type: 'ADD_TO_CART', args: { name: 'Parle-G Biscuits', qty: 2 } },
    { type: 'ADD_TO_CART', args: { name: 'Coca-Cola', qty: 1 } },
    { type: 'CONFIRM_ORDER', args: {} },
  ], jid, 'Cust', '919800001011', null);
  assert.strictEqual(res.orderCreated, null, 'no address anywhere: no order');
  assert.strictEqual(res.addressRequired, true);
  assert.deepStrictEqual(res.unavailable, ['Coca-Cola']);
  assert.ok(customerCarts.has(jid), 'cart survives the refused confirm');
  assert.strictEqual(lineOf(customerCarts.get(jid), 'e1').quantity, 2, 'same-turn add is in the kept cart');

  executeModelActions([{ type: 'SET_ADDRESS', args: { address: 'House 9, Test Street, Jaipur' } }], jid, 'Cust', '919800001011', null);
  res = executeModelActions([
    { type: 'UPDATE_QTY', args: { name: 'Parle-G Biscuits', qty: 5 } },
    { type: 'CONFIRM_ORDER', args: {} },
  ], jid, 'Cust', '919800001011', null);
  assert.ok(res.orderCreated, 'with an address the confirm places the order');
  assert.strictEqual(res.orderCreated.totalAmount, 60, 'same-turn UPDATE is billed: 5 x ₹12');
  assert.strictEqual(res.orderCreated.deliveryAddress, 'House 9, Test Street, Jaipur');

  const noted = withGatedNote(formatOrderConfirmation(res.orderCreated), { unavailable: ['Coca-Cola'] });
  assert.ok(/does not have/i.test(noted) && /Coca-Cola/.test(noted), 'the dropped item is named before the confirmation');
  assert.ok(noted.includes(`#${res.orderCreated.id}`), 'the confirmation itself follows the note');
  assert.ok(noted.indexOf('Coca-Cola') < noted.indexOf(`#${res.orderCreated.id}`), 'note is prepended, not appended');

  // End-to-end through the reply parser: same-turn ADD + unavailable + CONFIRM.
  const jid2 = '919800001012@s.whatsapp.net';
  activeShops.set(jid2, { shopId: 'b3-shop', shopName: 'Batch3B Store', userId: 'owner-b3e', catalog: SHOP2 });
  const parsed = parseOpenRouterReply(
    '[ACTION: ADD_TO_CART name="Parle-G Biscuits" qty=2]\n[ACTION: ADD_TO_CART name="Coca-Cola" qty=1]\n[ACTION: CONFIRM_ORDER]\nOrder placed!',
    jid2,
    '919800001012',
    'Cust',
    'confirm please',
    { latitude: 26.9124, longitude: 75.7873, fullDescription: 'Jaipur Street No. 17' }
  );
  assert.ok(parsed.newOrder, 'parser path creates the order from the stocked item');
  assert.strictEqual(parsed.newOrder.items.length, 1);
  assert.strictEqual(parsed.newOrder.totalAmount, 24);
  assert.strictEqual(parsed.newOrder.deliveryAddress, 'Jaipur Street No. 17', 'pin address used, never the sentinel');
  assert.ok(/Coca-Cola/.test(parsed.reply), 'parser confirmation carries the gated note');
  assert.ok(parsed.reply.includes(`#${parsed.newOrder.id}`));

  customerCarts.delete(jid);
  customerCarts.delete(jid2);
  activeShops.delete(jid);
  activeShops.delete(jid2);
  console.log('✓ Test 11 Passed: address refusal keeps cart, gated note prepends, totals stay fresh');
}

// Test 12: idle-state sweeper expires stale session/cart/handshake/shop state (L2)
console.log('\nTest 12: sweepIdleBotState expires idle state, keeps fresh state');
{
  const staleJid = '919800002001@s.whatsapp.net';
  const freshJid = '919800002002@s.whatsapp.net';
  const now = Date.now();
  activateSession(staleJid, now - SESSION_IDLE_TTL_MS - 1000);
  activateSession(freshJid, now);
  beginLocationHandshake(staleJid, '2 maggi');
  customerLocations.set(staleJid, { value: { latitude: 1, longitude: 2 }, at: now - SESSION_IDLE_TTL_MS - 1000 });
  customerLocations.set(freshJid, { value: { latitude: 3, longitude: 4 }, at: now });
  customerCarts.set(staleJid, { items: [{ name: 'X', quantity: 1, price: 1 }], updatedAt: now - SESSION_IDLE_TTL_MS - 1000, totalAmount: 1 });
  customerCarts.set(freshJid, { items: [{ name: 'Y', quantity: 1, price: 1 }], updatedAt: now, totalAmount: 1 });
  activeShops.set(staleJid, { shopId: 'stale-shop' });
  activeShops.set(freshJid, { shopId: 'fresh-shop' });

  // Sweep 1 (clock near "now"): entries stamped beyond the TTL expire,
  // fresh entries survive. The handshake began in real time (~now), so it
  // survives sweep 1 and keeps staleJid's shop match alive via liveJids.
  const removed1 = sweepIdleBotState(now + 1000);
  assert.ok(removed1 >= 3, `sweeper removed stale session/location/cart (got ${removed1})`);
  assert.strictEqual(customerLocations.has(staleJid), false);
  assert.strictEqual(customerCarts.has(staleJid), false);
  assert.strictEqual(customerLocations.has(freshJid), true, 'fresh location kept');
  assert.strictEqual(customerCarts.has(freshJid), true, 'fresh cart kept');
  assert.strictEqual(activeShops.has(freshJid), true, 'fresh shop match kept');

  // Sweep 2 (clock advanced past the TTL): the handshake lapses too, and
  // once nothing live remains for either JID their shop matches sweep.
  sweepIdleBotState(now + SESSION_IDLE_TTL_MS + 2000);
  assert.strictEqual(isAwaitingLocation(staleJid), false, 'stale handshake expired');
  assert.strictEqual(activeShops.has(staleJid), false, 'orphaned shop match swept');
  assert.strictEqual(activeShops.has(freshJid), false, 'lapsed shop match swept');
  customerCarts.delete(freshJid);
  console.log('✓ Test 12 Passed: sweeper expires idle bot state');
}

// Test 13 (Batch 7, salvaged from scripts/test_hinglish_short_messages.js
// #3/#5/#6): the Hinglish behaviours that have deterministic counterparts —
// quantity phrases read by extractStatedQuantity, a two-item Hinglish cart
// built through the model-action gate (exact catalog names), a quantity
// update down to 1, and the gate refusing cooked/unstocked items by name.
// The NL-to-tag step itself is the model's job and stays uncovered here;
// "cold beer" is deliberately not asserted (the gate fuzzy-matches it to
// Coca-Cola via the "cold drink" keyword — probed, a mismatch worth a
// separate look, not an expectation to enshrine).
console.log('\nTest 13: Hinglish quantities, multi-item cart, cooked-item gate refusal');
{
  const { setMessageRandom } = await import('./messages.js');
  setMessageRandom(() => 0); // variant 0: "Sorry, this store does not have: …"

  const maggi = { name: 'Maggi 2-Minute Noodles', keywords: ['maggi', 'noodles'] };
  assert.strictEqual(extractStatedQuantity('2 packet maggi', maggi), 2, '"2 packet maggi" states quantity 2');
  assert.strictEqual(extractStatedQuantity('sirf 1 packet chahiye', maggi), 1, '"sirf 1 packet chahiye" states quantity 1');

  const jid = '919800001013@s.whatsapp.net';
  activeShops.set(jid, { shopId: 'b3-shop', shopName: 'Batch3B Store', userId: 'owner-b3e', catalog: SHOP2 });

  // The tag stream a model emits for "2 packet maggi aur 1 amul doodh bhej do".
  const parsed = parseOpenRouterReply(
    '[ACTION: ADD_TO_CART name="Maggi 2-Minute Noodles" qty=2]\n[ACTION: ADD_TO_CART name="Amul Taaza Milk" qty=1]\nAdding your items.',
    jid,
    '919800001013',
    'Cust',
    '2 packet maggi aur 1 amul doodh bhej do',
    null
  );
  assert.strictEqual(parsed.newOrder, null, 'adding items alone places no order');
  assert.strictEqual(customerCarts.get(jid).items.length, 2, 'both Hinglish items entered the cart');
  assert.strictEqual(lineOf(customerCarts.get(jid), 'e2').quantity, 2, 'maggi quantity is 2');
  assert.strictEqual(lineOf(customerCarts.get(jid), 'e4').quantity, 1, 'milk quantity is 1');
  assert.strictEqual(customerCarts.get(jid).totalAmount, 57, 'cart total is 2x15 + 27');

  // "sirf 1 packet chahiye" as an UPDATE_QTY to the final count of 1.
  executeModelActions([{ type: 'UPDATE_QTY', args: { name: 'Maggi 2-Minute Noodles', qty: 1 } }], jid, 'Cust', '919800001013', null);
  assert.ok(customerCarts.get(jid).items.every((it) => it.quantity === 1), 'every line settles to quantity 1');
  assert.strictEqual(customerCarts.get(jid).totalAmount, 42, 'total follows: 15 + 27');

  // Cooked/unstocked Hinglish requests are refused by name at the gate and
  // add nothing — the deterministic equivalent of the orphan's
  // "don't sell fresh cooked" model template, which exists in no prod string.
  const refused = executeModelActions([
    { type: 'ADD_TO_CART', args: { name: 'garam samosa', qty: 1 } },
    { type: 'ADD_TO_CART', args: { name: 'kimchi', qty: 1 } },
  ], jid, 'Cust', '919800001013', null);
  assert.deepStrictEqual(refused.unavailable, ['garam samosa', 'kimchi']);
  assert.strictEqual(customerCarts.get(jid).items.length, 2, 'refused items add no cart lines');
  const refusal = composeGatedNarrative('Adding it for you.', { unavailable: refused.unavailable, catalog: SHOP2 });
  assert.ok(/does not have: garam samosa, kimchi/i.test(refusal), 'the refusal names both refused items');

  customerCarts.delete(jid);
  activeShops.delete(jid);
  console.log('✓ Test 13 Passed: Hinglish quantities read, multi-item cart builds via tags, cooked items refused at the gate');
}

console.log('\n========================================');
console.log('🎉 ALL AUTOMATED ENGINE TESTS PASSED! 🎉');
console.log('========================================');
