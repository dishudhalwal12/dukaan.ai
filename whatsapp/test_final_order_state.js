import './test_setup_orders_file.js';
import assert from 'assert';
import { dukanOrders, isFinalStatus, canTransitionOrder } from './dukanOrders.js';

console.log('--- RUNNING FINAL ORDER STATE TESTS ---');

dukanOrders.clear();
const order = dukanOrders.createOrder({
  customerJid: '919999999999@s.whatsapp.net',
  customerPhone: '919999999999',
  customerName: 'Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});

assert.strictEqual(isFinalStatus('DELIVERED'), true);
assert.strictEqual(isFinalStatus('REJECTED'), true);
assert.strictEqual(isFinalStatus('CANCELLED'), true);
assert.strictEqual(isFinalStatus('PENDING'), false);
assert.strictEqual(isFinalStatus('ACCEPTED'), false);
console.log('✓ final-status predicate');

const delivered = dukanOrders.updateStatus(order.id, 'DELIVERED');
assert.strictEqual(delivered.status, 'DELIVERED');

const rejectedAfterDelivery = dukanOrders.updateStatus(order.id, 'REJECTED', {
  rejectReason: 'Item temporarily unavailable',
});
assert.strictEqual(rejectedAfterDelivery, null, 'a delivered order cannot be rejected later');
assert.strictEqual(dukanOrders.getById(order.id).status, 'DELIVERED', 'the stored status must not change');

const acceptedAfterDelivery = dukanOrders.updateStatus(order.id, 'ACCEPTED');
assert.strictEqual(acceptedAfterDelivery, null, 'no transition out of a final status is allowed');
assert.strictEqual(dukanOrders.getById(order.id).status, 'DELIVERED');
console.log('✓ delivered orders are immutable');

const rejected = dukanOrders.createOrder({
  customerJid: '918888888888@s.whatsapp.net',
  customerPhone: '918888888888',
  customerName: 'Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});
dukanOrders.updateStatus(rejected.id, 'REJECTED');
assert.strictEqual(dukanOrders.updateStatus(rejected.id, 'DELIVERED'), null, 'rejected is final too');
assert.strictEqual(dukanOrders.getById(rejected.id).status, 'REJECTED');
console.log('✓ rejected orders are immutable');

const pending = dukanOrders.createOrder({
  customerJid: '917777777777@s.whatsapp.net',
  customerPhone: '917777777777',
  customerName: 'Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});
assert.strictEqual(dukanOrders.updateStatus(pending.id, 'ACCEPTED').status, 'ACCEPTED');
assert.strictEqual(dukanOrders.updateStatus(pending.id, 'DELIVERED').status, 'DELIVERED');
console.log('✓ a live order still moves through its normal statuses');

// ── Batch 3A: transition vocabulary pairs (M1) ──────────────────────────────
// NEW<->PENDING, PREPARING<->ACCEPTED, READY_FOR_PICKUP<->OUT_FOR_DELIVERY:
// cloud-source orders carry the app vocabulary and must transition exactly
// like engine-source ones. Final states stay final for every action.
assert.strictEqual(canTransitionOrder('NEW', 'accept'), true, 'cloud NEW can be accepted');
assert.strictEqual(canTransitionOrder('PENDING', 'accept'), true);
assert.strictEqual(canTransitionOrder('NEW', 'reject'), true, 'cloud NEW can be rejected');
assert.strictEqual(canTransitionOrder('PREPARING', 'reject'), true);
assert.strictEqual(canTransitionOrder('PREPARING', 'ready'), true, 'cloud PREPARING can go ready');
assert.strictEqual(canTransitionOrder('ACCEPTED', 'ready'), true);
assert.strictEqual(canTransitionOrder('READY_FOR_PICKUP', 'delivered'), true, 'cloud READY_FOR_PICKUP can be delivered');
assert.strictEqual(canTransitionOrder('OUT_FOR_DELIVERY', 'delivered'), true);
assert.strictEqual(canTransitionOrder('PENDING', 'ready'), false, 'PENDING cannot skip to ready');
assert.strictEqual(canTransitionOrder('PENDING', 'delivered'), false);
// Shopkeeper cancel: any non-final status, never a final one.
for (const s of ['PENDING', 'NEW', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'READY_FOR_PICKUP']) {
  assert.strictEqual(canTransitionOrder(s, 'cancel'), true, `${s} is cancellable`);
}
for (const s of ['DELIVERED', 'COMPLETED', 'REJECTED', 'CANCELLED']) {
  assert.strictEqual(canTransitionOrder(s, 'cancel'), false, `${s} is final, not cancellable`);
  assert.strictEqual(canTransitionOrder(s, 'accept'), false, `${s} cannot be accepted`);
}
console.log('✓ transition vocabulary pairs (NEW/PENDING, PREPARING/ACCEPTED, READY_FOR_PICKUP/OUT_FOR_DELIVERY) + cancel');

// ── Batch 3A: customer cancel exactness (H-B2) ──────────────────────────────
const cancelTarget = dukanOrders.createOrder({
  customerJid: '919876543210@s.whatsapp.net',
  customerPhone: '919876543210',
  customerName: 'Cancel Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});
// '' used to match everything (String.includes('') === true); short suffixes
// are an impersonation vector, not an identity.
assert.strictEqual(dukanOrders.cancelOrderByCustomer(''), null, 'empty candidate cancels nothing');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('@s.whatsapp.net'), null, 'JID domain alone cancels nothing');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('987654321'), null, '9-digit suffix is too short');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('876543210'), null, 'suffix attack cancels nothing');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('919999999999'), null, 'a different customer cancels nothing');
assert.strictEqual(dukanOrders.getById(cancelTarget.id).status, 'PENDING', 'failed cancels leave the order untouched');
// Same subscriber without the country code (last-10 exact) DOES match.
const cancelled = dukanOrders.cancelOrderByCustomer('+91 98765 43210');
assert.strictEqual(cancelled?.id, cancelTarget.id, 'last-10 exact match cancels the pending order');
assert.strictEqual(cancelled.status, 'CANCELLED');
// … and a second cancel finds nothing left to cancel.
assert.strictEqual(dukanOrders.cancelOrderByCustomer('919876543210'), null, 'already-cancelled order is not re-cancelled');

// JID-side matching when the stored phone field is unusable.
const jidOnly = dukanOrders.createOrder({
  customerJid: '919111222333@s.whatsapp.net',
  customerPhone: 'not-a-phone',
  customerName: 'Jid Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});
assert.strictEqual(dukanOrders.cancelOrderByCustomer('111222333'), null, 'short JID suffix cancels nothing');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('919111222333@s.whatsapp.net')?.id, jidOnly.id, 'full JID digits match the JID side');

// Only PENDING is customer-cancellable: accepted/out-for-delivery refuse.
const acceptedOrder = dukanOrders.createOrder({
  customerJid: '917654321098@s.whatsapp.net',
  customerPhone: '917654321098',
  customerName: 'Accepted Tester',
  deliveryAddress: 'Test address',
  items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }],
  totalAmount: 15,
  userId: 'owner-1',
});
dukanOrders.updateStatus(acceptedOrder.id, 'ACCEPTED');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('917654321098'), null, 'ACCEPTED is not customer-cancellable');
assert.strictEqual(dukanOrders.getById(acceptedOrder.id).status, 'ACCEPTED');
dukanOrders.updateStatus(acceptedOrder.id, 'OUT_FOR_DELIVERY');
assert.strictEqual(dukanOrders.cancelOrderByCustomer('917654321098'), null, 'OUT_FOR_DELIVERY is not customer-cancellable');
assert.strictEqual(dukanOrders.getById(acceptedOrder.id).status, 'OUT_FOR_DELIVERY');
console.log('✓ customer cancel: exact last-10, >=10 digits, PENDING-only');

console.log('\n========================================');
console.log('🎉 ALL FINAL ORDER STATE TESTS PASSED 🎉');
console.log('========================================');
