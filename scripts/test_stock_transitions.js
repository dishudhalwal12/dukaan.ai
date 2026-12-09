import assert from 'assert';
import {
  canonicalOrderStatus,
  stockDeltaForTransition,
  resolveMonotonicOrderStatus,
  isStockDeductedStatus,
} from '../src/utils/stockTransitions.ts';
import { mergePolledOrders } from '../src/utils/orderPolling.ts';

console.log('--- RUNNING STOCK-TRANSITION TESTS ---');

// ── Test 1: both vocabularies canonicalise onto the UI names ─────────────────
console.log('\nTest 1: canonicalOrderStatus maps engine + UI spellings');
assert.strictEqual(canonicalOrderStatus('NEW'), 'NEW');
assert.strictEqual(canonicalOrderStatus('PENDING'), 'NEW');
assert.strictEqual(canonicalOrderStatus('PREPARING'), 'PREPARING');
assert.strictEqual(canonicalOrderStatus('ACCEPTED'), 'PREPARING');
assert.strictEqual(canonicalOrderStatus('READY_FOR_PICKUP'), 'READY_FOR_PICKUP');
assert.strictEqual(canonicalOrderStatus('OUT_FOR_DELIVERY'), 'READY_FOR_PICKUP');
assert.strictEqual(canonicalOrderStatus('COMPLETED'), 'COMPLETED');
assert.strictEqual(canonicalOrderStatus('DELIVERED'), 'COMPLETED');
assert.strictEqual(canonicalOrderStatus('REJECTED'), 'REJECTED');
assert.strictEqual(canonicalOrderStatus('CANCELLED'), 'CANCELLED');
assert.strictEqual(canonicalOrderStatus('garbage'), null);
assert.strictEqual(canonicalOrderStatus(null), null);
assert.strictEqual(canonicalOrderStatus(undefined), null);
console.log('✓ Test 1 Passed');

// ── Test 2: deduct exactly once, on entering the PREPARING family from NEW ───
console.log('\nTest 2: stockDeltaForTransition deducts on NEW -> PREPARING-family');
assert.strictEqual(stockDeltaForTransition('NEW', 'PREPARING'), -1, 'UI accept deducts');
assert.strictEqual(stockDeltaForTransition('PENDING', 'ACCEPTED'), -1, 'engine accept deducts');
assert.strictEqual(stockDeltaForTransition('NEW', 'READY_FOR_PICKUP'), -1, 'skipping straight to READY deducts once');
assert.strictEqual(stockDeltaForTransition('NEW', 'OUT_FOR_DELIVERY'), -1);
console.log('✓ Test 2 Passed');

// ── Test 3: no movement inside the family or onwards to COMPLETED ────────────
console.log('\nTest 3: moves within PREPARING-family and to COMPLETED move no stock');
assert.strictEqual(stockDeltaForTransition('PREPARING', 'READY_FOR_PICKUP'), 0);
assert.strictEqual(stockDeltaForTransition('ACCEPTED', 'OUT_FOR_DELIVERY'), 0);
assert.strictEqual(stockDeltaForTransition('PREPARING', 'COMPLETED'), 0, 'completion keeps the deduction');
assert.strictEqual(stockDeltaForTransition('READY_FOR_PICKUP', 'COMPLETED'), 0);
assert.strictEqual(stockDeltaForTransition('NEW', 'NEW'), 0);
assert.strictEqual(stockDeltaForTransition('PREPARING', 'PREPARING'), 0);
assert.strictEqual(stockDeltaForTransition('COMPLETED', 'PREPARING'), 0, 'a regression must not deduct again');
console.log('✓ Test 3 Passed');

// ── Test 4: restore only when a deducted order dies ───────────────────────────
console.log('\nTest 4: stockDeltaForTransition restores on PREPARING-family -> REJECTED/CANCELLED only');
assert.strictEqual(stockDeltaForTransition('PREPARING', 'CANCELLED'), 1, 'customer-cancelled accepted order restores');
assert.strictEqual(stockDeltaForTransition('PREPARING', 'REJECTED'), 1);
assert.strictEqual(stockDeltaForTransition('READY_FOR_PICKUP', 'CANCELLED'), 1);
assert.strictEqual(stockDeltaForTransition('ACCEPTED', 'CANCELLED'), 1, 'engine vocabulary restores too');
assert.strictEqual(stockDeltaForTransition('NEW', 'REJECTED'), 0, 'never deducted → nothing to restore');
assert.strictEqual(stockDeltaForTransition('NEW', 'CANCELLED'), 0, 'never deducted → nothing to restore');
assert.strictEqual(stockDeltaForTransition('COMPLETED', 'CANCELLED'), 0, 'completed is not a deducted live state here');
console.log('✓ Test 4 Passed');

// ── Test 4b: MCP channel — RPC deducted at placement, POS must not deduct again ──
console.log('\nTest 4b: MCP orders deduct at placement (RPC), so accept moves 0 and death restores +1');
assert.strictEqual(stockDeltaForTransition('NEW', 'PREPARING', 'mcp'), 0, 'MCP accept must not double-deduct');
assert.strictEqual(stockDeltaForTransition('PENDING', 'ACCEPTED', 'mcp'), 0);
assert.strictEqual(stockDeltaForTransition('NEW', 'CANCELLED', 'mcp'), 1, 'MCP cancel from NEW restores placement deduction');
assert.strictEqual(stockDeltaForTransition('NEW', 'REJECTED', 'mcp'), 1);
assert.strictEqual(stockDeltaForTransition('PREPARING', 'CANCELLED', 'mcp'), 1);
assert.strictEqual(stockDeltaForTransition('PREPARING', 'COMPLETED', 'mcp'), 0);
assert.strictEqual(stockDeltaForTransition('NEW', 'PREPARING', 'whatsapp'), -1, 'non-MCP channels unchanged');
assert.strictEqual(stockDeltaForTransition('NEW', 'CANCELLED', 'whatsapp'), 0, 'non-MCP channels unchanged');
console.log('✓ Test 4b Passed');

// ── Test 5: unknown / junk statuses move no stock ─────────────────────────────
console.log('\nTest 5: unknown statuses are inert');
assert.strictEqual(stockDeltaForTransition(null, 'PREPARING'), 0);
assert.strictEqual(stockDeltaForTransition('NEW', null), 0);
assert.strictEqual(stockDeltaForTransition('garbage', 'CANCELLED'), 0);
assert.strictEqual(stockDeltaForTransition('PREPARING', 'garbage'), 0);
assert.strictEqual(isStockDeductedStatus('ACCEPTED'), true);
assert.strictEqual(isStockDeductedStatus('OUT_FOR_DELIVERY'), true);
assert.strictEqual(isStockDeductedStatus('NEW'), false);
assert.strictEqual(isStockDeductedStatus('COMPLETED'), false);
console.log('✓ Test 5 Passed');

// ── Test 6: monotonic lifecycle — never regress, except into dead finals ─────
console.log('\nTest 6: resolveMonotonicOrderStatus walks NEW->PREPARING->READY->COMPLETED only');
assert.strictEqual(resolveMonotonicOrderStatus('NEW', 'PREPARING'), 'PREPARING');
assert.strictEqual(resolveMonotonicOrderStatus('PREPARING', 'NEW'), 'PREPARING', 'PREPARING must not regress to NEW');
assert.strictEqual(resolveMonotonicOrderStatus('PREPARING', 'PENDING'), 'PREPARING', 'engine NEW must not regress either');
assert.strictEqual(resolveMonotonicOrderStatus('READY_FOR_PICKUP', 'PREPARING'), 'READY_FOR_PICKUP');
assert.strictEqual(resolveMonotonicOrderStatus('READY_FOR_PICKUP', 'ACCEPTED'), 'READY_FOR_PICKUP');
assert.strictEqual(resolveMonotonicOrderStatus('COMPLETED', 'PREPARING'), 'COMPLETED');
assert.strictEqual(resolveMonotonicOrderStatus('PREPARING', 'READY_FOR_PICKUP'), 'READY_FOR_PICKUP');
assert.strictEqual(resolveMonotonicOrderStatus('NEW', 'COMPLETED'), 'COMPLETED', 'skipping ahead is allowed');
console.log('✓ Test 6 Passed');

// ── Test 7: REJECTED/CANCELLED from the backend may land from any live state ──
console.log('\nTest 7: resolveMonotonicOrderStatus accepts backend REJECTED/CANCELLED');
assert.strictEqual(resolveMonotonicOrderStatus('NEW', 'REJECTED'), 'REJECTED');
assert.strictEqual(resolveMonotonicOrderStatus('PREPARING', 'CANCELLED'), 'CANCELLED', 'customer cancellation lands');
assert.strictEqual(resolveMonotonicOrderStatus('READY_FOR_PICKUP', 'CANCELLED'), 'CANCELLED');
assert.strictEqual(resolveMonotonicOrderStatus('ACCEPTED', 'CANCELLED'), 'CANCELLED');
assert.strictEqual(resolveMonotonicOrderStatus('COMPLETED', 'CANCELLED'), 'CANCELLED', 'backend final state wins over completed');
console.log('✓ Test 7 Passed');

// ── Test 8: a stored final state never regresses back to a live one ──────────
console.log('\nTest 8: stored COMPLETED/REJECTED/CANCELLED hold against live statuses');
assert.strictEqual(resolveMonotonicOrderStatus('REJECTED', 'NEW'), 'REJECTED');
assert.strictEqual(resolveMonotonicOrderStatus('CANCELLED', 'PREPARING'), 'CANCELLED');
assert.strictEqual(resolveMonotonicOrderStatus('DELIVERED', 'ACCEPTED'), 'DELIVERED', 'stored spelling is kept verbatim');
assert.strictEqual(resolveMonotonicOrderStatus('PREPARING', 'garbage'), 'PREPARING', 'unknown incoming never overwrites');
assert.strictEqual(resolveMonotonicOrderStatus('', 'NEW'), 'NEW');
assert.strictEqual(resolveMonotonicOrderStatus('NEW', ''), 'NEW');
console.log('✓ Test 8 Passed');

// ── Test 9: mergePolledOrders reports the transitions a remote arrival caused ─
console.log('\nTest 9: mergePolledOrders exposes prev->next transitions for stock handling');
const prev = [
  { id: 'A', status: 'PREPARING', total: 30, items: [{ name: 'Maggi', quantity: 2 }] },
  { id: 'B', status: 'NEW', total: 10, items: [{ name: 'Tea', quantity: 1 }] },
];
const merged = mergePolledOrders(prev, [
  { id: 'A', status: 'CANCELLED', total: 30, items: [{ name: 'Maggi', quantity: 2 }] },
  { id: 'B', status: 'PREPARING', total: 10, items: [{ name: 'Tea', quantity: 1 }] },
]);
assert.deepStrictEqual(
  merged.transitions.map((t) => [t.orderId, t.prevStatus, t.nextStatus]),
  [['A', 'PREPARING', 'CANCELLED'], ['B', 'NEW', 'PREPARING']],
  'both remote moves are reported, in stored-list order',
);
assert.strictEqual(stockDeltaForTransition(merged.transitions[0].prevStatus, merged.transitions[0].nextStatus), 1, 'A restores');
assert.strictEqual(stockDeltaForTransition(merged.transitions[1].prevStatus, merged.transitions[1].nextStatus), -1, 'B deducts');
assert.strictEqual(merged.orders.find((o) => o.id === 'A').status, 'CANCELLED');
console.log('✓ Test 9 Passed');

// ── Test 10: a regressed poll reports no transition at all ────────────────────
console.log('\nTest 10: mergePolledOrders stays silent when a stale poll tries to regress');
{
  const items = [{ name: 'Maggi', quantity: 1 }];
  const stale = mergePolledOrders(
    [{ id: 'A', status: 'PREPARING', total: 30, items }],
    [{ id: 'A', status: 'NEW', total: 30, items }],
  );
  assert.strictEqual(stale.orders[0].status, 'PREPARING', 'stale NEW cannot undo an accept');
  assert.deepStrictEqual(stale.transitions, [], 'no phantom transition → no double stock movement');
  assert.strictEqual(stale.changed, false);
}
console.log('✓ Test 10 Passed');

console.log('\n========================================');
console.log('🎉 ALL STOCK-TRANSITION TESTS PASSED 🎉');
console.log('========================================');
