import assert from 'assert';
import {
  mergePolledOrders,
  electPopupCandidates,
  parseSeenOrderIds,
  selectPersistedSeenIds,
  MAX_PERSISTED_SEEN_ORDER_IDS,
} from '../src/utils/orderPolling.ts';

console.log('--- RUNNING ORDER-POLLING TESTS ---');

const order = (over = {}) => ({
  id: 'DKN-1',
  status: 'PREPARING',
  total: 30,
  items: [{ name: 'Maggi', quantity: 1 }],
  ...over,
});

// ── Test 1: a no-op poll changes nothing and keeps the existing array order ──
console.log('\nTest 1: mergePolledOrders is a no-op when nothing moved');
{
  const a = order({ id: 'A', status: 'PREPARING' });
  const b = order({ id: 'B', status: 'NEW', total: 10 });
  const prev = [a, b];
  const result = mergePolledOrders(prev, [{ ...a }, { ...b }]);
  assert.strictEqual(result.changed, false, 'nothing moved → changed false');
  assert.deepStrictEqual(result.orders.map((o) => o.id), ['A', 'B'], 'existing order preserved');
  assert.deepStrictEqual(result.appeared, [], 'nothing appeared');
}
console.log('✓ Test 1 Passed');

// ── Test 2: a status or total move is reported as a change ──────────────────
console.log('\nTest 2: mergePolledOrders reports a real move');
{
  const prev = [order({ id: 'A', status: 'PREPARING', total: 30 })];
  const moved = mergePolledOrders(prev, [order({ id: 'A', status: 'READY_FOR_PICKUP', total: 30 })]);
  assert.strictEqual(moved.changed, true, 'status move → changed');
  assert.strictEqual(moved.orders[0].status, 'READY_FOR_PICKUP', 'fresh status wins');
  assert.strictEqual(moved.orders[0].total, 30);

  const reTotaled = mergePolledOrders(prev, [order({ id: 'A', status: 'PREPARING', total: 45 })]);
  assert.strictEqual(reTotaled.changed, true, 'total move → changed');
  assert.strictEqual(reTotaled.orders[0].total, 45, 'a positive fresh total wins');
}
console.log('✓ Test 2 Passed');

// ── Test 3: a zero total / empty items never erases what the client has ─────
console.log('\nTest 3: mergePolledOrders never blanks a known value');
{
  const prev = [order({ id: 'A', total: 30, items: [{ name: 'Maggi', quantity: 1 }] })];
  const result = mergePolledOrders(prev, [order({ id: 'A', total: 0, items: [] })]);
  assert.strictEqual(result.orders[0].total, 30, 'zero fresh total keeps the stored one');
  assert.deepStrictEqual(result.orders[0].items, prev[0].items, 'empty fresh items keep the stored ones');
}
console.log('✓ Test 3 Passed');

// ── Test 4: COMPLETED never regresses to an earlier status ──────────────────
console.log('\nTest 4: mergePolledOrders holds COMPLETED');
{
  const prev = [order({ id: 'A', status: 'COMPLETED' })];
  const result = mergePolledOrders(prev, [order({ id: 'A', status: 'PREPARING' })]);
  assert.strictEqual(result.orders[0].status, 'COMPLETED', 'a completed order stays completed');
}
console.log('✓ Test 4 Passed');

// ── Test 5: local-only orders survive, new ones land in front ───────────────
console.log('\nTest 5: mergePolledOrders keeps local rows and fronts new ones');
{
  const local = order({ id: 'LOCAL', status: 'NEW' });
  const prev = [order({ id: 'A' }), local];
  const fresh = [order({ id: 'B', status: 'NEW' }), order({ id: 'A' })];
  const result = mergePolledOrders(prev, fresh);
  assert.deepStrictEqual(result.orders.map((o) => o.id), ['B', 'A', 'LOCAL'], 'new first, prior order kept');
  assert.deepStrictEqual(result.appeared.map((o) => o.id), ['B'], 'only the unseen id appeared');
  assert.strictEqual(result.changed, true);
}
console.log('✓ Test 5 Passed');

// ── Test 6: the first poll after a fresh load elects nobody ─────────────────
console.log('\nTest 6: electPopupCandidates — priming swallows the backlog');
{
  const appeared = [order({ id: 'old-1' }), order({ id: 'old-2' })];
  assert.deepStrictEqual(
    electPopupCandidates(appeared, new Set(), false),
    [],
    'unprimed poll elects nothing — no storm of chimes for pre-existing orders',
  );
}
console.log('✓ Test 6 Passed');

// ── Test 7: afterwards an order is elected once, never twice ────────────────
console.log('\nTest 7: electPopupCandidates — one election per order');
{
  const appeared = [order({ id: 'new-1' }), order({ id: 'new-2' })];
  assert.deepStrictEqual(
    electPopupCandidates(appeared, new Set(), true),
    ['new-1', 'new-2'],
    'each freshly appeared order is elected, in order',
  );

  const seen = new Set(['new-1']);
  assert.deepStrictEqual(
    electPopupCandidates(appeared, seen, true),
    ['new-2'],
    'an order already recorded as seen is never elected again',
  );

  assert.deepStrictEqual(electPopupCandidates([], new Set(), true), [], 'nothing appeared → nobody elected');
}
console.log('✓ Test 7 Passed');

// ── Test 8: the whole lifecycle is monotonic, not just COMPLETED ─────────────
console.log('\nTest 8: mergePolledOrders never regresses PREPARING/READY to an earlier status');
{
  const prep = mergePolledOrders(
    [order({ id: 'A', status: 'PREPARING' })],
    [order({ id: 'A', status: 'NEW' })],
  );
  assert.strictEqual(prep.orders[0].status, 'PREPARING', 'a stale NEW poll cannot undo an accept');
  assert.deepStrictEqual(prep.transitions, [], 'a held regression reports no transition (no phantom stock move)');

  const ready = mergePolledOrders(
    [order({ id: 'A', status: 'READY_FOR_PICKUP' })],
    [order({ id: 'A', status: 'PREPARING' })],
  );
  assert.strictEqual(ready.orders[0].status, 'READY_FOR_PICKUP', 'READY cannot fall back to PREPARING');

  const engine = mergePolledOrders(
    [order({ id: 'A', status: 'ACCEPTED' })],
    [order({ id: 'A', status: 'PENDING' })],
  );
  assert.strictEqual(engine.orders[0].status, 'ACCEPTED', 'the engine vocabulary is monotonic too');
}
console.log('✓ Test 8 Passed');

// ── Test 9: backend REJECTED/CANCELLED may land from any live status ──────────
console.log('\nTest 9: mergePolledOrders accepts REJECTED/CANCELLED from the backend');
{
  const cancelled = mergePolledOrders(
    [order({ id: 'A', status: 'PREPARING' })],
    [order({ id: 'A', status: 'CANCELLED' })],
  );
  assert.strictEqual(cancelled.orders[0].status, 'CANCELLED', 'customer-cancelled accepted order lands as CANCELLED');
  assert.deepStrictEqual(
    cancelled.transitions.map((t) => [t.orderId, t.prevStatus, t.nextStatus]),
    [['A', 'PREPARING', 'CANCELLED']],
    'the cancellation is reported so the caller can restore stock',
  );

  const rejected = mergePolledOrders(
    [order({ id: 'A', status: 'NEW' })],
    [order({ id: 'A', status: 'REJECTED' })],
  );
  assert.strictEqual(rejected.orders[0].status, 'REJECTED', 'a backend rejection lands from NEW');
}
console.log('✓ Test 9 Passed');

// ── Test 10: forward moves and dead finals stick against later stale polls ────
console.log('\nTest 10: mergePolledOrders — a landed final state cannot be undone by a stale poll');
{
  const cancelled = mergePolledOrders(
    [order({ id: 'A', status: 'CANCELLED' })],
    [order({ id: 'A', status: 'PREPARING' })],
  );
  assert.strictEqual(cancelled.orders[0].status, 'CANCELLED', 'a cancelled order does not resurrect');

  const rejected = mergePolledOrders(
    [order({ id: 'A', status: 'REJECTED' })],
    [order({ id: 'A', status: 'NEW' })],
  );
  assert.strictEqual(rejected.orders[0].status, 'REJECTED', 'a rejected order does not resurrect');
}
console.log('✓ Test 10 Passed');

// ── Test 11: transitions are reported for genuine moves only ──────────────────
console.log('\nTest 11: mergePolledOrders reports transitions only when the status actually moves');
{
  const result = mergePolledOrders(
    [order({ id: 'A', status: 'NEW' }), order({ id: 'B', status: 'PREPARING' })],
    [order({ id: 'A', status: 'PREPARING' }), order({ id: 'B', status: 'PREPARING', total: 99 })],
  );
  assert.deepStrictEqual(
    result.transitions.map((t) => [t.orderId, t.prevStatus, t.nextStatus]),
    [['A', 'NEW', 'PREPARING']],
    'a total-only change is not a status transition',
  );
  assert.strictEqual(result.transitions[0].order.status, 'PREPARING', 'transition carries the merged order');
}
console.log('✓ Test 11 Passed');

// ── Test 12: a non-array fresh `items` never destroys the stored list ────────
console.log('\nTest 12: mergePolledOrders guards non-array items');
{
  const prev = [order({ id: 'A', items: [{ name: 'Maggi', quantity: 1 }] })];
  const corrupt = mergePolledOrders(prev, [order({ id: 'A', items: 'broken-items' })]);
  assert.deepStrictEqual(corrupt.orders[0].items, prev[0].items, 'stored items survive a corrupt fresh payload');

  const bothBad = mergePolledOrders(
    [order({ id: 'A', items: null })],
    [order({ id: 'A', items: 42 })],
  );
  assert.deepStrictEqual(bothBad.orders[0].items, [], 'non-arrays on both sides settle to []');
}
console.log('✓ Test 12 Passed');

// ── Test 13: seen-id persistence parse guard + prune to recent orders ────────
console.log('\nTest 13: parseSeenOrderIds + selectPersistedSeenIds');
{
  assert.deepStrictEqual(parseSeenOrderIds(null), []);
  assert.deepStrictEqual(parseSeenOrderIds(undefined), []);
  assert.deepStrictEqual(parseSeenOrderIds(''), []);
  assert.deepStrictEqual(parseSeenOrderIds('{corrupt json'), [], 'corrupt JSON settles to empty, never throws');
  assert.deepStrictEqual(parseSeenOrderIds('{"a":1}'), [], 'non-array payload settles to empty');
  assert.deepStrictEqual(parseSeenOrderIds('["a", 42, "", null, "b"]'), ['a', 'b'], 'only non-empty strings survive');
  assert.strictEqual(parseSeenOrderIds(JSON.stringify(Array.from({ length: 900 }, (_, i) => `id-${i}`))).length,
    MAX_PERSISTED_SEEN_ORDER_IDS, 'parse caps at the persisted bound');

  const seen = new Set(['old-1', 'A', 'B', 'C', 'gone']);
  assert.deepStrictEqual(
    selectPersistedSeenIds(seen, ['C', 'B', 'A', 'unseen']),
    ['C', 'B', 'A'],
    'persisted ids follow recent-order order and drop ids no longer recent',
  );
  assert.deepStrictEqual(selectPersistedSeenIds(seen, ['A', 'A', 'B']), ['A', 'B'], 'duplicates collapse');
  assert.deepStrictEqual(selectPersistedSeenIds(seen, [], 2), [], 'no recent orders → nothing persisted');
  const bigSeen = new Set(Array.from({ length: 600 }, (_, i) => `o-${i}`));
  const bigRecent = Array.from({ length: 600 }, (_, i) => `o-${i}`);
  assert.strictEqual(selectPersistedSeenIds(bigSeen, bigRecent).length, MAX_PERSISTED_SEEN_ORDER_IDS,
    'persisted set is capped even when history is longer');
}
console.log('✓ Test 13 Passed');

console.log('\n========================================');
console.log('🎉 ALL ORDER-POLLING TESTS PASSED 🎉');
console.log('========================================');
