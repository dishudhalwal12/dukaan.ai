import assert from 'assert';
import fs from 'node:fs';
import {
  buildUpiQrUrl,
  DEMO_UPI_ID,
  DEMO_UPI_NAME,
  isValidUpiId,
} from '../src/utils/upi.ts';

console.log('--- RUNNING UPI QR TESTS ---');

const paramsOf = (url) => {
  assert.ok(url.startsWith('https://api.qrserver.com/v1/create-qr-code/'), 'the QR comes from the image service');
  const encoded = new URL(url).searchParams.get('data');
  assert.ok(encoded, 'the QR encodes a payload');
  assert.ok(encoded.startsWith('upi://pay?'), 'the payload is a UPI payment intent');
  return new URLSearchParams(encoded.slice('upi://pay?'.length));
};

// Shop B's QR carries shop B's own payee — not anybody else's.
const shopB = { upiId: 'kirana-shop-b@okbank', upiPayeeName: 'Kirana Shop B' };
const url = buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, shopB);
const params = paramsOf(url);
assert.strictEqual(params.get('pa'), 'kirana-shop-b@okbank', 'payee is the shop configured UPI id');
assert.strictEqual(params.get('pn'), 'Kirana Shop B', 'payee name is the shop configured payee name');
assert.strictEqual(params.get('am'), '580.00', 'the order total is fixed to two decimals');
assert.strictEqual(params.get('cu'), 'INR');
assert.strictEqual(params.get('tid'), 'DKN1001', 'the transaction id is alphanumeric');
assert.ok(params.get('tn').includes('DKN-1001'), 'the note names the order');

// A different shop produces a different payee in its QR.
const shopAParams = paramsOf(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, { upiId: 'tea-stall-a@ybl' }));
assert.strictEqual(shopAParams.get('pa'), 'tea-stall-a@ybl', 'each shop QR pays its own account');
assert.strictEqual(shopAParams.get('pn'), null, 'no configured payee name means no pn param, not a default name');

// The bare-string shorthand is the shop UPI id.
assert.strictEqual(
  paramsOf(buildUpiQrUrl({ id: 'DKN-2', total: 10 }, 'shop-c@paytm')).get('pa'),
  'shop-c@paytm',
);

// A shop with no (or an unusable) UPI ID gets no QR at all — the live modal
// shows its collect-cash fallback instead of a QR paying a default account.
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }), '', 'no shop details means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, null), '', 'null shop means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, {}), '', 'empty shop details means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, { upiId: '' }), '', 'blank UPI id means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, { upiId: '   ' }), '', 'whitespace UPI id means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, { upiId: 'not a upi id' }), '', 'a handle with spaces means no QR');
assert.strictEqual(buildUpiQrUrl({ id: 'DKN-1001', total: 580 }, { upiId: 'no-at-sign' }), '', 'a handle without @ means no QR');
assert.strictEqual(buildUpiQrUrl(null, shopB), '', 'no order means no QR');

// Surrounding whitespace is trimmed before the QR is built.
assert.strictEqual(
  paramsOf(buildUpiQrUrl({ id: 'DKN-3', total: 1 }, { upiId: '  padded@okaxis  ' })).get('pa'),
  'padded@okaxis',
);

// Handle validation bounds (shared by the builder and the Settings field).
assert.ok(isValidUpiId(DEMO_UPI_ID), 'the demo handle is well-formed');
assert.ok(isValidUpiId('a@bc'));
assert.ok(!isValidUpiId(''));
assert.ok(!isValidUpiId('@okbank'), 'something must precede @');
assert.ok(!isValidUpiId('shop@'), 'something must follow @');
assert.ok(!isValidUpiId('two@at@signs'));
assert.ok(!isValidUpiId('has space@okbank'));
assert.ok(!isValidUpiId(`${'a'.repeat(60)}@okbank`), 'over 64 chars is rejected');

// The walkthrough demo passes its clearly-demo payee explicitly, so it still
// produces a real code — and that payee appears nowhere on the live path.
const demo = buildUpiQrUrl(
  { id: 'DKN-DEMO-0001', total: 580 },
  { upiId: DEMO_UPI_ID, upiPayeeName: DEMO_UPI_NAME },
);
assert.notStrictEqual(demo, '', 'the demo has a QR');
const demoParams = paramsOf(demo);
assert.strictEqual(demoParams.get('pa'), DEMO_UPI_ID);
assert.ok(demo.includes(encodeURIComponent('am=580.00')) || demoParams.get('am') === '580.00');

const readSrc = (rel) => fs.readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');
for (const liveFile of ['components/UpiQrCodeModal.tsx', 'components/OrderDetailsModal.tsx', 'screens/OrdersScreen.tsx']) {
  const source = readSrc(liveFile);
  assert.ok(!source.includes('DEMO_UPI_ID'), `${liveFile} must not use the demo payee`);
  assert.ok(!source.includes('STORE_UPI_ID'), `${liveFile} must not use a hardcoded payee`);
}
assert.ok(
  readSrc('components/Walkthrough/VirtualDemoOrderCard.tsx').includes('DEMO_UPI_ID'),
  'the walkthrough demo is the one place the demo payee is used',
);
assert.ok(!readSrc('utils/upi.ts').includes('divyarth12'), 'the old hardcoded payee is gone from the builder');

console.log('UPI QR tests passed.');
