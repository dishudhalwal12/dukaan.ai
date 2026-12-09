import './test_setup_orders_file.js'; // isolate store files + use the default catalog
import assert from 'assert';

// Pin the phrasing picker: the assertions below compare exact wording.
// Randomisation itself is covered by test_messages.js.
const { setMessageRandom } = await import('./messages.js');
setMessageRandom(() => 0);

// Dev-mode owner: with no Supabase registry wired, the single local fallback
// shop is owned by this account. Without it, a pin would (correctly) match no
// shop and the bot would refuse to order.
process.env.DUKAN_DEFAULT_OWNER_ID = process.env.DUKAN_DEFAULT_OWNER_ID || 'dev-owner';

import {
  isBotTrigger,
  stripBotTrigger,
  shouldEngage,
  activateSession,
  isSessionActive,
  endSession,
  resetAllContext,
  isAwaitingLocation,
  activeShops,
  customerCarts,
  completeLocationHandshake,
  SESSION_IDLE_TTL_MS,
  WELCOME_REPLY,
  LOCATION_HOWTO_REPLY,
  stripModelCartBlock,
  formatOrderConfirmation,
  extractStatedQuantity,
  looksLikeAddress,
  mentionsProduct,
  asksPermissionAboutChange,
  deterministicReplyFallback,
  validateReply,
  cartDeliveryAddress,
  reconcileMissedActions,
  dukanBot,
} from './dukanBot.js';
import { dukanCatalog } from './dukanCatalog.js';

console.log('--- RUNNING TRIGGER GATE & SESSION WINDOW TESTS ---');

let passed = 0;
function ok(label, fn) {
  fn();
  passed++;
  console.log(`✓ ${label}`);
}

const JID = (n) => `${n}@s.whatsapp.net`;
const MIN = 60 * 1000;

// Test 1: "/hey" trigger detection
ok('Test 1: only "/hey" triggers, plain greetings do not', () => {
  ['/hey', '/HEY', '  /hey  ', '/hey 2 maggi please', '/hey, need milk'].forEach(t =>
    assert.strictEqual(isBotTrigger(t), true, `"${t}" must trigger`)
  );
  ['hey', 'Hey there', 'hello', 'hi', 'hello /hey', '', '   ', '/heyyy', '/help'].forEach(t =>
    assert.strictEqual(isBotTrigger(t), false, `"${t}" must NOT trigger`)
  );
});

// Test 2: trigger stripping keeps the request that follows "/hey"
ok('Test 2: stripBotTrigger removes only the "/hey" token', () => {
  assert.strictEqual(stripBotTrigger('/hey'), '');
  assert.strictEqual(stripBotTrigger('/hey  '), '');
  assert.strictEqual(stripBotTrigger('/hey 2 maggi'), '2 maggi');
  assert.strictEqual(stripBotTrigger('/hey, need milk'), ', need milk');
});

// Test 3: an untouched chat is never engaged (this is the whole point of the fix)
ok('Test 3: fresh chat + non-trigger message => not engaged', () => {
  const jid = JID('gate-fresh');
  assert.strictEqual(shouldEngage(jid, 'hello bhai'), false);
  assert.strictEqual(shouldEngage(jid, 'kya haal hai'), false);
});

// Test 4: "/hey" engages, even with no prior session
ok('Test 4: "/hey" engages a brand-new chat', () => {
  const jid = JID('gate-trigger');
  assert.strictEqual(shouldEngage(jid, '/hey'), true);
});

// Test 5: after activation, follow-up messages stay engaged
ok('Test 5: an activated session keeps follow-ups engaged', () => {
  const jid = JID('gate-active');
  const t0 = 1_000_000_000;
  activateSession(jid, t0);
  assert.strictEqual(shouldEngage(jid, 'add 2 maggi', t0 + 5 * MIN), true);
  assert.strictEqual(shouldEngage(jid, 'confirm', t0 + 11 * MIN), true);
});

// Test 6: idle window boundary (12 min)
ok('Test 6: session expires only after the 12-min idle window', () => {
  const jid = JID('gate-ttl');
  const t0 = 2_000_000_000;
  activateSession(jid, t0);
  assert.strictEqual(isSessionActive(jid, t0 + SESSION_IDLE_TTL_MS), true, 'active AT the boundary');
  assert.strictEqual(isSessionActive(jid, t0 + SESSION_IDLE_TTL_MS + 1), false, 'expired just past the boundary');
  assert.strictEqual(shouldEngage(jid, 'hello', t0 + SESSION_IDLE_TTL_MS + 1), false, 'expired chat ignores non-trigger');
  assert.strictEqual(shouldEngage(jid, '/hey', t0 + SESSION_IDLE_TTL_MS + 1), true, '/hey always re-engages');
});

// Test 7: the window slides on each engaged message
ok('Test 7: each engaged message slides the window forward', () => {
  const jid = JID('gate-slide');
  const t0 = 3_000_000_000;
  activateSession(jid, t0);
  const t1 = t0 + 11 * MIN;
  assert.strictEqual(isSessionActive(jid, t1), true);
  activateSession(jid, t1); // what handleMessage does per engaged message
  assert.strictEqual(isSessionActive(jid, t1 + 11 * MIN), true, 'window moved with activity');
  assert.strictEqual(isSessionActive(jid, t0 + SESSION_IDLE_TTL_MS + 1), true, 'no longer bound to the old start');
});

// Test 8: endSession revokes immediately
ok('Test 8: endSession revokes the chat at once', () => {
  const jid = JID('gate-end');
  activateSession(jid);
  assert.strictEqual(shouldEngage(jid, 'hello'), true);
  endSession(jid);
  assert.strictEqual(shouldEngage(jid, 'hello'), false);
});

// Test 9: server restart wipes all sessions
ok('Test 9: resetAllContext clears every session', () => {
  const jid = JID('gate-reset');
  activateSession(jid);
  assert.strictEqual(shouldEngage(jid, 'hello'), true);
  resetAllContext();
  assert.strictEqual(shouldEngage(jid, 'hello'), false);
});

// Test 10: a bare "/hey" returns the welcome message without calling the AI
const welcome = await dukanBot.handleMessage({
  remoteJid: JID('gate-welcome'),
  text: '/hey',
  pushName: 'Tester',
  from: '919999999999',
});
assert.strictEqual(welcome.reply, WELCOME_REPLY, '"/hey" must return the welcome reply verbatim');
assert.strictEqual(welcome.newOrder, null, '"/hey" must not create an order');
assert.strictEqual(isSessionActive(JID('gate-welcome')), true, '"/hey" must open a live session');
passed++;
console.log('✓ Test 10: bare "/hey" returns WELCOME_REPLY and opens a session');

// Test 11: the exact call site server.js uses (dukanBot.shouldEngage)
ok('Test 11: dukanBot.shouldEngage gates the server entry point', () => {
  const jid = JID('gate-server');
  assert.strictEqual(typeof dukanBot.shouldEngage, 'function', 'dukanBot.shouldEngage must exist');
  assert.strictEqual(dukanBot.shouldEngage(jid, 'random contact message'), false);
  assert.strictEqual(dukanBot.shouldEngage(jid, '/hey'), true);
  activateSession(jid);
  assert.strictEqual(dukanBot.shouldEngage(jid, 'now engaged'), true);
});

// Test 12: a fresh cart keeps the chat engaged even after the idle window lapses,
// so a customer who built a cart is not silently ignored when they later confirm.
ok('Test 12: a fresh cart engages the chat; a stale cart does not', () => {
  const jid = JID('gate-cart');
  const t0 = 4_000_000_000;
  customerCarts.set(jid, {
    items: [{ id: 'p1', name: 'Maggi', price: 15, quantity: 2, total: 30 }],
    totalAmount: 30,
    customerName: 'Tester',
    deliveryAddress: '',
    location: null,
    updatedAt: t0,
    status: 'staged',
  });
  assert.strictEqual(shouldEngage(jid, 'confirm', t0 + 11 * MIN), true, 'fresh cart must stay engaged');
  assert.strictEqual(
    shouldEngage(jid, 'confirm', t0 + SESSION_IDLE_TTL_MS + 1),
    false,
    'stale cart must not hold the chat open forever'
  );
  customerCarts.delete(jid);
});

// Test 13: cancelling must not kill the session — the customer may want to reorder.
const keepJid = JID('gate-keep');
activateSession(keepJid);
const cancelReply = await dukanBot.handleMessage({
  remoteJid: keepJid,
  text: 'cancel',
  pushName: 'Tester',
  from: '000000000000000',
});
assert.ok(cancelReply && cancelReply.reply, 'cancel must still produce a reply');
assert.strictEqual(isSessionActive(keepJid), true, 'cancel must not close the session');
passed++;
console.log('✓ Test 13: cancelling keeps the session alive for a reorder');

// Test 14: "/hey" starts the location handshake instead of ordering straight away
const flowJid = JID('flow-location');
const heyReply = await dukanBot.handleMessage({
  remoteJid: flowJid,
  text: '/hey',
  pushName: 'Tester',
  from: '000000000000001',
});
assert.strictEqual(heyReply.reply, WELCOME_REPLY, '/hey must return the location-first welcome');
assert.strictEqual(isAwaitingLocation(flowJid), true, '/hey must put the chat in the location handshake');
passed++;
console.log('✓ Test 14: "/hey" asks for the location pin first');

// Test 15: a text message instead of a pin gets the walkthrough (no AI call)
const howtoReply = await dukanBot.handleMessage({
  remoteJid: flowJid,
  text: '2 maggi dena',
  pushName: 'Tester',
  from: '000000000000001',
});
assert.strictEqual(howtoReply.reply, LOCATION_HOWTO_REPLY, 'text before a pin must return the walkthrough');
assert.strictEqual(isAwaitingLocation(flowJid), true, 'still waiting for the pin');
passed++;
console.log('✓ Test 15: texting before the pin returns the walkthrough, not an AI reply');

// Test 16: the location pin completes the handshake and connects a shop
const ackReply = await dukanBot.handleMessage(
  { remoteJid: flowJid, text: '', pushName: 'Tester', from: '000000000000001' },
  null,
  { latitude: 26.9124, longitude: 75.7873, name: 'Model Town', address: 'Model Town, Jaipur', fullDescription: 'Model Town, Jaipur' }
);
assert.ok(/connected to/.test(ackReply.reply), 'location must produce a "connected to <shop>" reply');
assert.strictEqual(isAwaitingLocation(flowJid), false, 'handshake complete after the pin');
assert.ok(activeShops.has(flowJid), 'the matched shop must be remembered for this customer');
assert.strictEqual(activeShops.get(flowJid).shopName, 'Dukaan Store', 'dev fallback shop when no Supabase registry is wired');
passed++;
console.log('✓ Test 16: the location pin connects a shop and ends the handshake');

// Test 17: the engine strips any cart block the MODEL wrote itself.
// This is the fix for "2x ₹28 in the words, 4x ₹56 in the footer".
ok('Test 17: stripModelCartBlock removes the model-written cart, keeps the narrative', () => {
  const modelReply = 'Added 2 Maggi for you.\n\n*Current Cart:*\n• 4x Maggi @ ₹14 = ₹56\n\n*Cart Total:* ₹56\n\nReply CONFIRM to place the order.';
  assert.strictEqual(stripModelCartBlock(modelReply), 'Added 2 Maggi for you.');
  const plain = 'We do not stock Coke, but Bisleri water is available.';
  assert.strictEqual(stripModelCartBlock(plain), plain, 'normal replies must pass through untouched');
  assert.strictEqual(stripModelCartBlock(''), '');
});

// Test 18: one canonical order confirmation for every engine path
ok('Test 18: formatOrderConfirmation is the single order-placed message', () => {
  const text = formatOrderConfirmation({
    id: 'DKN-1947',
    items: [{ quantity: 2, name: 'Maggi 2-Minute Masala Noodles (70g)', price: 14, total: 28 }],
    totalAmount: 28,
    deliveryAddress: 'House 12, Test Street, Model Town, Jaipur',
  });
  assert.ok(text.includes('#DKN-1947'), 'carries the order id');
  assert.ok(text.includes('₹28'), 'carries the total');
  assert.ok(text.includes('House 12'), 'carries the address');
  assert.strictEqual(formatOrderConfirmation(null), '');
});

// Test 19: quantity parsing must never mistake a price for a quantity
ok('Test 19: extractStatedQuantity reads the real quantity, not the price', () => {
  const maggi = { name: 'Maggi 2-Minute Masala Noodles (70g)', keywords: ['maggi', 'noodles'] };
  assert.strictEqual(extractStatedQuantity('add 2 maggi ₹14 pack', maggi), 2);
  assert.strictEqual(extractStatedQuantity('maggi 2 kar do', maggi), 2);
  assert.strictEqual(extractStatedQuantity('maggi ₹14 wali', maggi), 0, '₹14 is a price, not a quantity');
  assert.strictEqual(extractStatedQuantity('ye maggi hata do', maggi), 0);
});

// Test 20: address detection separates addresses from chat
ok('Test 20: looksLikeAddress spots a real address and ignores chat', () => {
  assert.strictEqual(looksLikeAddress('House 12, Test Street, Model Town, Jaipur'), true);
  assert.strictEqual(looksLikeAddress('Jaipur 302001'), true);
  assert.strictEqual(looksLikeAddress('2 maggi please'), false);
  assert.strictEqual(looksLikeAddress('kya haal hai'), false);
});

// Test 21: THE doubling guarantee. The model drops the tag, so the safety net
// must settle on 2 — not 4 — and must not fire when the model is only asking.
ok('Test 21: reconcileMissedActions settles quantity instead of doubling it', () => {
  const maggi = dukanCatalog.search('maggi')[0];
  assert.ok(maggi, 'catalog must contain Maggi for this test');

  const jid = JID('reconcile-double');
  // The reconciler searches the SERVED shop's catalog (never the global one), so
  // connect the local shop — exactly as Test 24 does.
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  customerCarts.set(jid, {
    items: [{ id: maggi.id, name: maggi.name, price: maggi.price, unit: maggi.unit, quantity: 2, total: maggi.price * 2 }],
    totalAmount: maggi.price * 2,
    customerName: 'Tester',
    deliveryAddress: '',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });

  const result = reconcileMissedActions(
    'you said cart empty but showed items. anyway yes add 2 maggi ₹14 pack',
    'Adding 2 *Maggi 2-Minute Masala Noodles (70g)*.',
    [],
    jid,
    'Tester',
    '000000000000002',
    null
  );
  const line = result.cart.items.find(it => it.id === maggi.id);
  assert.strictEqual(line.quantity, 2, 'stated quantity must SET the final count, not add to it');
  assert.strictEqual(result.cart.totalAmount, maggi.price * 2, 'total must match the final quantity');

  // A question is not an action.
  assert.strictEqual(
    reconcileMissedActions('maggi chahiye', 'Shall I add 2 Maggi to your cart?', [], JID('reconcile-q'), 'T', '0', null),
    null,
    'asking permission must not change the cart'
  );

  customerCarts.delete(jid);
  activeShops.delete(jid);
});

// Test 22: a headless receipt line the model wrote is dropped too
ok('Test 22: stripModelCartBlock drops orphan receipt lines', () => {
  const messy = 'Adding 2 *Maggi*.\n\n• 2x Maggi 2-Minute Masala Noodles (70g) @ ₹14 = ₹28';
  assert.strictEqual(stripModelCartBlock(messy), 'Adding 2 *Maggi*.');
});

// Test 23: the address safety net saves what the model only claimed to save
ok('Test 23: reconcileMissedActions saves an address the model forgot to save', () => {
  const maggi = dukanCatalog.search('maggi')[0];
  const jid = JID('reconcile-addr');
  customerCarts.set(jid, {
    items: [{ id: maggi.id, name: maggi.name, price: maggi.price, unit: maggi.unit, quantity: 2, total: maggi.price * 2 }],
    totalAmount: maggi.price * 2,
    customerName: 'Tester',
    deliveryAddress: '',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });

  const res = reconcileMissedActions(
    'House 12, Test Street, Model Town, Jaipur',
    'Address saved. Ready to place your order?',
    [],
    jid,
    'Tester',
    '000000000000003',
    null
  );
  assert.strictEqual(res.cart.deliveryAddress, 'House 12, Test Street, Model Town, Jaipur');

  customerCarts.delete(jid);
});

// Test 24: the safety net only ever touches products the customer named.
// "just 2 maggi total" must not match "Lifebuoy *Total* 10 Soap".
ok('Test 24: the safety net ignores products the customer never named', () => {
  const jid = JID('reconcile-brand');
  // An order requires a matched shop and its catalog, so connect the local one.
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  const res = reconcileMissedActions('add 2 maggi, that is the total', 'Adding 2 Maggi.', [], jid, 'T', '0', null);
  assert.strictEqual(res.cart.items.length, 1, 'only Maggi may be added');
  assert.ok(/maggi/i.test(res.cart.items[0].name));
  assert.strictEqual(res.cart.totalAmount, res.cart.items[0].price * 2);
  customerCarts.delete(jid);
  activeShops.delete(jid);

  // "You're all set" is not an action claim.
  assert.strictEqual(
    reconcileMissedActions('just 2 maggi total', "You're all set with 2 Maggi.", [], JID('reconcile-set'), 'T', '0', null),
    null
  );
});

ok('Test 25: mentionsProduct requires the brand token', () => {
  const soap = {
    name: 'Lifebuoy Total 10 Germ Protection Soap (125g)',
    keywords: ['lifebuoy total 10 germ protection soap (125g)', 'lifebuoy', 'soap'],
  };
  assert.strictEqual(mentionsProduct('add 2 lifebuoy soap', soap), true);
  assert.strictEqual(mentionsProduct('just 2 maggi total, remove nothing', soap), false);
});

ok('Test 26: closeConversation silences a post-delivery "thank you"', () => {
  const jid = JID('gate-closed-order');
  activateSession(jid);
  completeLocationHandshake(jid, { shopName: 'Test shop', userId: 'owner-1' });
  customerCarts.set(jid, {
    items: [{ id: 'p1', name: 'Maggi', price: 15, quantity: 1, total: 15 }],
    totalAmount: 15,
    customerName: 'Tester',
    deliveryAddress: 'Somewhere',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });

  dukanBot.closeConversation(jid);

  assert.strictEqual(activeShops.has(jid), false, 'the matched shop must be cleared');
  assert.strictEqual(customerCarts.has(jid), false, 'the cart must be cleared');
  assert.strictEqual(dukanBot.shouldEngage(jid, 'Thank you'), false, 'a thank-you must not re-engage');
  assert.strictEqual(dukanBot.shouldEngage(jid, 'ok'), false, 'nothing else may re-engage either');
  assert.strictEqual(dukanBot.shouldEngage(jid, '/hey'), true, '"/hey" still starts a new order');
});

// Test 27 (H-B5): permission suppression needs a permission phrase ABOUT the
// change in the same sentence — a bare "?" anywhere no longer suppresses.
ok('Test 27: asksPermissionAboutChange only fires for permission about the change', () => {
  assert.strictEqual(asksPermissionAboutChange('Shall I add 2 Maggi to your cart?'), true);
  assert.strictEqual(asksPermissionAboutChange('Would you like me to add it?'), true);
  assert.strictEqual(asksPermissionAboutChange('Want me to add 2 Maggi?'), true);
  assert.strictEqual(asksPermissionAboutChange('Adding 2 Maggi for you. Anything else?'), false, 'a bare trailing question is not permission');
  assert.strictEqual(asksPermissionAboutChange('Added 2 Maggi. Would you like anything else?'), false);
  assert.strictEqual(asksPermissionAboutChange('I have added the Maggi. Should I place your order?'), false, 'asking about placement is not asking about the add');
  assert.strictEqual(asksPermissionAboutChange('Added 2 Maggi for you.'), false);
  assert.strictEqual(asksPermissionAboutChange(''), false);
});

// Test 28 (H-B5): the safety net now fires behind a bare "?" but still stands
// down when the model genuinely asks before adding (shop connected both ways).
ok('Test 28: reconcile fires despite a bare "?", not despite a real permission ask', () => {
  resetAllContext();
  const jid = JID('reconcile-bare-q');
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  const fired = reconcileMissedActions('add 2 maggi please', 'Adding 2 Maggi for you. Anything else?', [], jid, 'T', '0', null);
  assert.ok(fired && fired.cart, 'a bare "?" must not suppress the safety net');
  assert.strictEqual(fired.cart.items.length, 1);
  assert.strictEqual(fired.cart.items[0].quantity, 2);

  const asked = reconcileMissedActions('2 maggi please', 'Shall I add 2 Maggi to your cart?', [], jid, 'T', '0', null);
  assert.strictEqual(asked, null, 'a real permission question must not change the cart');
  assert.strictEqual(customerCarts.get(jid).items[0].quantity, 2, 'cart untouched by the suppressed turn');

  customerCarts.delete(jid);
  activeShops.delete(jid);
});

// Test 29 (H-B5): mentionsProduct checks every name token and the item
// keywords (incl. multi-word phrases), while generic descriptors still name
// nothing — the no-invented-products guard from Test 24/25 is preserved.
ok('Test 29: mentionsProduct matches name tokens and keywords, not generic words', () => {
  const amul = { name: 'Amul Taaza Milk', keywords: ['milk', 'doodh', 'amul', 'taaza'] };
  assert.strictEqual(mentionsProduct('taaza doodh dena', amul), true, 'second name token counts');
  assert.strictEqual(mentionsProduct('doodh bhej do', amul), true, 'keyword counts');
  const tea = { name: 'Red Label Tea (Chai Patti)', keywords: ['tea', 'chai', 'chai patti', 'red label'] };
  assert.strictEqual(mentionsProduct('chai patti dena', tea), true, 'multi-word keyword phrase counts');
  const eggs = { name: 'Farm Fresh Eggs', keywords: ['egg', 'eggs', 'ande'] };
  assert.strictEqual(mentionsProduct('ande dena', eggs), true, 'non-first keyword counts');
  const soap = {
    name: 'Lifebuoy Total 10 Germ Protection Soap (125g)',
    keywords: ['lifebuoy total 10 germ protection soap (125g)', 'lifebuoy', 'soap'],
  };
  assert.strictEqual(mentionsProduct('just 2 maggi total, remove nothing', soap), false, 'generic "total" still names nothing');
  assert.strictEqual(mentionsProduct('add 2 lifebuoy soap', soap), true);
  assert.strictEqual(mentionsProduct('anything', null), false);
});

// Test 30 (M9): the deterministic fallback is sendable and catalog-grounded.
ok('Test 30: deterministicReplyFallback is grounded, else the canned line', () => {
  const grounded = deterministicReplyFallback('maggi chahiye', dukanCatalog.getAll());
  assert.ok(/maggi/i.test(grounded), 'fallback lists real catalog matches');
  assert.strictEqual(validateReply(grounded).ok, true, 'fallback must pass the reply gate');
  const canned = deterministicReplyFallback('maggi chahiye', []);
  assert.strictEqual(canned, 'Got it. What else do you need?');
  assert.strictEqual(validateReply(canned).ok, true);
});

// Test 31 (M11): explicit confirm with no address anywhere refuses, keeps the
// cart, and prompts; once an address exists the same confirm places the order.
{
  assert.strictEqual(cartDeliveryAddress({ deliveryAddress: 'Address not specified' }), '', 'the old sentinel counts as missing');
  assert.strictEqual(cartDeliveryAddress({ deliveryAddress: '', location: { fullDescription: 'Model Town pin' } }), 'Model Town pin');
  assert.strictEqual(cartDeliveryAddress({ deliveryAddress: '  House 1  ' }), 'House 1');

  const maggi = dukanCatalog.search('maggi')[0];
  assert.ok(maggi);
  const jid = JID('confirm-no-address');
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  customerCarts.set(jid, {
    items: [{ id: maggi.id, name: maggi.name, price: maggi.price, unit: maggi.unit, quantity: 2, total: maggi.price * 2 }],
    totalAmount: maggi.price * 2,
    customerName: 'Tester',
    deliveryAddress: '',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });

  const refused = await dukanBot.handleMessage(
    { remoteJid: jid, text: 'confirm', from: '919999999901', pushName: 'Tester' },
    null,
    null
  );
  assert.strictEqual(refused.newOrder, null, 'no order may be created without an address');
  assert.ok(/delivery address/i.test(refused.reply), 'the customer is asked for the address');
  assert.ok(customerCarts.has(jid), 'the cart stays intact for the next turn');
  assert.strictEqual(customerCarts.get(jid).items.length, 1);

  customerCarts.get(jid).deliveryAddress = 'House 12, Test Street, Model Town, Jaipur';
  const placed = await dukanBot.handleMessage(
    { remoteJid: jid, text: 'confirm', from: '919999999901', pushName: 'Tester' },
    null,
    null
  );
  assert.ok(placed.newOrder, 'with an address saved the same confirm places the order');
  assert.strictEqual(placed.newOrder.deliveryAddress, 'House 12, Test Street, Model Town, Jaipur');
  assert.strictEqual(placed.newOrder.totalAmount, maggi.price * 2);

  customerCarts.delete(jid);
  activeShops.delete(jid);
  passed++;
  console.log('✓ Test 31: explicit confirm refuses without an address and keeps the cart');
}

// Test 32 (Batch 7, salvaged from scripts/test_hinglish_short_messages.js #2):
// Hinglish item queries resolve deterministically through the offline
// catalog fallback, with no AI call. Only items the default catalog actually
// stocks are asserted — the orphan's Amul Gold ₹66, tel/dahi/lal mirch/
// colgate/sugar-free queries target products the default catalog does not
// carry, so they were dropped with the file.
ok('Test 32: Hinglish queries ground in the catalog fallback (doodh/ande/chai patti)', () => {
  const catalog = dukanCatalog.getAll();
  const doodh = deterministicReplyFallback('doodh hai kya?', catalog);
  assert.ok(doodh.includes('Amul Taaza Milk') && doodh.includes('₹27'), '"doodh" resolves to Amul Taaza Milk ₹27');
  const ande = deterministicReplyFallback('ande hain kya?', catalog);
  assert.ok(ande.includes('Farm Fresh Eggs') && ande.includes('₹42'), '"ande" resolves to Farm Fresh Eggs ₹42');
  const chai = deterministicReplyFallback('chai patti ka rate batao', catalog);
  assert.ok(chai.includes('Red Label Tea') && chai.includes('₹110'), '"chai patti" resolves to Red Label Tea ₹110 first');
});

// Test 33 (Batch 7, salvaged from test_hinglish_short_messages.js #7): the
// exact shortform "rehne do" is the deterministic cancel. The orphan's longer
// "rehne do bhai abhi nahi chahiye" does not match the explicit-cancel regex
// and falls to the model path, so it was dropped with the file.
{
  const jid = JID('hinglish-rehne-do');
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  customerCarts.set(jid, {
    items: [{ id: 'p1', name: 'Maggi 2-Minute Noodles', price: 15, quantity: 2, total: 30 }],
    totalAmount: 30,
    customerName: 'Tester',
    deliveryAddress: '',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });
  const res = await dukanBot.handleMessage(
    { remoteJid: jid, text: 'rehne do', from: '919999999932', pushName: 'Tester' },
    null,
    null
  );
  assert.strictEqual(res.newOrder, null, 'cancelling creates no order');
  assert.ok(res.reply.includes('cart is cleared'), 'the customer is told the cart is cleared');
  assert.strictEqual(customerCarts.has(jid), false, 'the staged cart is gone');
  activeShops.delete(jid);
  passed++;
  console.log('✓ Test 33: Hinglish "rehne do" clears the cart deterministically');
}

// Test 34 (Batch 7, salvaged from test_hinglish_short_messages.js #8/#9/#10):
// a hypothetical-cancel question must not cancel or order, a negative
// "nahi abhi confirm mat karna" must not order, and the exact affirmative
// "haan bhej do" places the order. The orphan's longer affirmative
// ("haan bhej do confirm hai") does not match the explicit-confirm regex and
// falls to the model path, so only the exact shortform is asserted; the
// "Policy Explanation" wording exists nowhere in production code.
{
  const jid = JID('hinglish-confirm');
  activeShops.set(jid, {
    shopId: 'local',
    shopName: 'Dukaan Store',
    userId: 'dev-owner',
    catalog: dukanCatalog.getAll(),
  });
  const maggi = dukanCatalog.search('maggi')[0];
  assert.ok(maggi);
  customerCarts.set(jid, {
    items: [{ id: maggi.id, name: maggi.name, price: maggi.price, unit: maggi.unit, quantity: 2, total: maggi.price * 2 }],
    totalAmount: maggi.price * 2,
    customerName: 'Tester',
    deliveryAddress: 'House 12, Test Street, Model Town, Jaipur',
    location: null,
    updatedAt: Date.now(),
    status: 'staged',
  });
  const send = (text) => dukanBot.handleMessage({ remoteJid: jid, text, from: '919999999933', pushName: 'Tester' }, null, null);

  const hypo = await send('agar order cancel karein to kya hota hai?');
  assert.strictEqual(hypo.newOrder, null, 'asking about cancelling places no order');
  assert.ok(customerCarts.has(jid), 'asking about cancelling keeps the cart');

  const negative = await send('nahi abhi confirm mat karna');
  assert.strictEqual(negative.newOrder, null, 'a negative confirmation places no order');
  assert.ok(customerCarts.has(jid), 'a negative confirmation keeps the cart');

  const placed = await send('haan bhej do');
  assert.ok(placed.newOrder, 'the exact affirmative places the order');
  assert.strictEqual(placed.newOrder.totalAmount, maggi.price * 2);
  assert.ok(placed.reply.includes(`#${placed.newOrder.id}`), 'the confirmation carries the order id');
  assert.strictEqual(customerCarts.has(jid), false, 'the cart is consumed by the order');

  activeShops.delete(jid);
  passed++;
  console.log('✓ Test 34: Hinglish hypo-cancel keeps the cart, negative confirm orders nothing, "haan bhej do" orders');
}

console.log(`\n✓✓ ALL ${passed} TRIGGER GATE TESTS PASSED`);