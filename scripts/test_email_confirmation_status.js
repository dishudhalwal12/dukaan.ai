import assert from 'assert';
import {
  normalizeEmail,
  isLikelyEmail,
  parseConfirmedFlag,
  callerKey,
  extractBearerToken,
  doesAuthenticatedUserMatchEmail,
  createWindowLimiter,
} from '../supabase/functions/email-confirmation-status/logic.ts';

console.log('--- RUNNING EMAIL-CONFIRMATION STATUS TESTS ---');

const ok = (message) => console.log(`✓ ${message}`);

// ── Test 1: emails are normalised to a comparable key ───────────────────────
console.log('\nTest 1: normalizeEmail');
assert.strictEqual(normalizeEmail('  Foo@Example.COM '), 'foo@example.com', 'trimmed and lowercased');
assert.strictEqual(normalizeEmail('a@b.co'), 'a@b.co', 'already normal');
assert.strictEqual(normalizeEmail(null), '', 'null is not an email');
assert.strictEqual(normalizeEmail(undefined), '', 'undefined is not an email');
assert.strictEqual(normalizeEmail(42), '', 'a number is not an email');
ok('one casing and one trim, so the lookup matches auth.users');

// ── Test 2: obviously-broken input never reaches the database ───────────────
console.log('\nTest 2: isLikelyEmail rejects');
for (const value of ['', '   ', 'a', 'a@b', 'a@b.', '@b.co', 'a@@b.com', 'a b@c.com', null, undefined, 42, {}]) {
  assert.strictEqual(isLikelyEmail(value), false, `not an email: ${JSON.stringify(value)}`);
}
ok('malformed input is rejected before any lookup');

// ── Test 3: real addresses pass, including awkward but valid ones ───────────
console.log('\nTest 3: isLikelyEmail accepts');
for (const value of ['a@b.co', 'first.last+tag@sub.example.com', '  Mixed.Case@Example.COM  ']) {
  assert.strictEqual(isLikelyEmail(value), true, `is an email: ${value}`);
}
ok('plus tags, subdomains, case and padding are accepted');

// ── Test 4: only a real boolean true is a confirmation ─────────────────────
console.log('\nTest 4: parseConfirmedFlag');
assert.strictEqual(parseConfirmedFlag(true), true, 'the RPC returns a boolean');
for (const value of [false, 'true', 1, 0, null, undefined, {}, []]) {
  assert.strictEqual(parseConfirmedFlag(value), false, `not a confirmation: ${JSON.stringify(value)}`);
}
ok('only a boolean true confirms');

// ── Test 5: the throttle key is not something the caller chooses ────────────
console.log('\nTest 5: callerKey');
assert.strictEqual(
  callerKey('1.2.3.4, 5.6.7.8'),
  '5.6.7.8',
  'only the hop the platform appended may key the throttle — a client can prepend anything to x-forwarded-for'
);
assert.strictEqual(callerKey('5.6.7.8'), '5.6.7.8', 'a single hop is its own key');
assert.strictEqual(callerKey('1.2.3.4, 5.6.7.8, '), '5.6.7.8', 'trailing padding is ignored');
for (const value of ['', '   ', null, undefined]) {
  assert.strictEqual(callerKey(value), 'unknown', `unusable header: ${JSON.stringify(value)}`);
}
ok('the throttle keys on the platform-appended hop, not a client-supplied one');

// ── Test 6: bearer helpers retained as pure functions (Batch 4, H-M4) ───────
// The endpoint no longer requires a bearer token: the device it serves has no
// session by definition, so the ownership gate made the intended caller always
// get 401. These helpers stay (and stay tested) but no longer gate access;
// the endpoint's bounds are the one-bit answer + the capped throttle (Test 7).
console.log('\nTest 6: extractBearerToken & doesAuthenticatedUserMatchEmail');
assert.strictEqual(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
assert.strictEqual(extractBearerToken('Basic xyz'), '');
assert.strictEqual(extractBearerToken(null), '');
assert.deepStrictEqual(
  doesAuthenticatedUserMatchEmail({ email: 'Owner@Example.com', email_confirmed_at: '2026-01-01T00:00:00Z' }, 'owner@example.com'),
  { authorized: true, confirmed: true }
);
assert.deepStrictEqual(
  doesAuthenticatedUserMatchEmail({ email: 'other@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' }, 'owner@example.com'),
  { authorized: false, confirmed: false },
  'caller must never query confirmation status of a foreign email'
);
ok('bearer helpers still behave as pure functions (retained, no longer gating)');

// ── Test 7: the throttle is capped and evicts oldest (Batch 4, H-M4/M8) ─────
console.log('\nTest 7: createWindowLimiter caps the key map');
{
  let now = 1_000_000;
  const limited = createWindowLimiter({ maxPerWindow: 2, windowMs: 60_000, maxKeys: 3 }, () => now);
  assert.strictEqual(limited('ip:a'), false);
  assert.strictEqual(limited('ip:a'), false);
  assert.strictEqual(limited('ip:a'), true, 'the third hit in the window is over the limit');
  assert.strictEqual(limited('ip:b'), false, 'keys are independent');
  // Spray distinct keys past the cap: oldest entries are evicted, so the map
  // cannot grow without bound in a warm instance. Eviction is observable:
  // 'ip:a' (already over its limit) loses its history and is allowed again.
  limited('ip:c');
  limited('ip:d');
  assert.strictEqual(limited('ip:a'), false, 'evicted keys start fresh — the map stays bounded at maxKeys');
  now += 61_000;
  assert.strictEqual(limited('ip:b'), false, 'the window slides');
  const production = createWindowLimiter();
  for (let i = 0; i < 6000; i += 1) production(`ip:${i}`);
  assert.strictEqual(production('ip:5999'), false, 'a fresh key is admitted after 6000 distinct keys');
  ok('limiter enforces the window, isolates keys, and evicts oldest past the cap');
}

console.log('\n========================================');
console.log('🎉 ALL EMAIL-CONFIRMATION STATUS TESTS PASSED! 🎉');
console.log('========================================');