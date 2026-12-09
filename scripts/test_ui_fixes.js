import assert from 'assert';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeAuthFailure, isInvalidCredentialsCode } from '../src/utils/authMessages.ts';
import {
  shouldAbandonPendingOAuth,
  shouldIgnoreFocusSession,
  urlCarriesOAuthCallback,
} from '../src/utils/oauthState.ts';
import {
  OWNERSHIP_REBOOT_COOLDOWN_MS,
  shouldReloadForOwnership,
} from '../src/utils/localStore.ts';
import {
  LANGUAGES,
  isSupportedLanguage,
  shouldAdoptRemoteLanguage,
} from '../src/data/languages.ts';
import { languageInstruction, languageName } from '../src/utils/languageName.ts';
import { normalizeStock, normalizeQuantity, isValidStockInput, validateProductFormInput } from '../src/utils/stock.ts';
import { toWhatsAppDigits, isPlausibleWhatsAppNumber } from '../src/utils/phone.ts';
import {
  makeImportOrderId,
  normalizeImportOrderId,
  prependOrdersUnique,
  parseImportDate,
  parseImportPrice,
  validateAiNormalizedOrders,
} from '../src/utils/importOrders.ts';
import { sseReconnectDelayMs, SSE_RECONNECT_BASE_MS, SSE_RECONNECT_MAX_MS } from '../src/services/apiClient.ts';
import { isSalesAlertSoundEnabled } from '../src/utils/audioAlert.ts';
import { resolveTabsFromBusinessType } from '../src/utils/tabResolver.ts';
import { localizedFallbackQuestions } from '../src/data/onboardingQuestions.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let n = 0;
const ok = (message) => console.log(`✓ ${++n}: ${message}`);

console.log('--- RUNNING UI-FIX REGRESSION TESTS ---');

// ── 1. Supabase's raw sign-in string never reaches the screen ────────────────
console.log('\nTest 1: sign-in failure copy');
{
  const wrongPassword = describeAuthFailure({
    message: 'Invalid login credentials',
    code: 'invalid_credentials',
    status: 400,
  });
  assert.ok(!/invalid login credentials/i.test(wrongPassword.text), 'the provider string must not be shown');
  assert.ok(!/supabase/i.test(wrongPassword.text), 'the provider name must not be shown either');
  assert.strictEqual(wrongPassword.action, 'sign-up', 'an unknown address gets a one-tap route to sign up');

  // Same failure, but the code is the only signal (no English message).
  assert.strictEqual(
    describeAuthFailure({ code: 'invalid_credentials' }).action,
    'sign-up',
    'the decision is made on the code, not on English text matching'
  );
  assert.ok(isInvalidCredentialsCode('INVALID_CREDENTIALS'), 'the code comparison is case-insensitive');

  // A rate limit must not be mistaken for a wrong password.
  const limited = describeAuthFailure({ message: 'Request rate limit reached', status: 429 });
  assert.ok(/wait/i.test(limited.text), 'a rate limit tells the user to wait');
  assert.strictEqual(limited.action, 'none', 'and does not suggest creating a second account');

  // Offline is a different problem with different advice.
  assert.ok(/internet/i.test(describeAuthFailure({ message: 'Failed to fetch' }).text));

  // Sign-up keeps its own wording, and an existing address is named.
  assert.strictEqual(describeAuthFailure({ isSignUp: true }).action, 'none');
  assert.ok(/already exists/i.test(describeAuthFailure({ isSignUp: true, code: 'account_exists' }).text));

  // Nothing to go on: still no jargon, still no claim about the account.
  const unknown = describeAuthFailure({ message: 'Something the provider invented' });
  assert.ok(!/invalid login/i.test(unknown.text));
  ok('provider errors are translated into plain words');
}

// ── 2. Returning from Google is not a sign-out ──────────────────────────────
console.log('\nTest 2: OAuth focus handling');
{
  assert.strictEqual(urlCarriesOAuthCallback('https://app.example/?code=abc'), true);
  assert.strictEqual(urlCarriesOAuthCallback('https://app.example/#access_token=abc&type=signup'), true);
  assert.strictEqual(urlCarriesOAuthCallback('https://app.example/'), false);
  assert.strictEqual(urlCarriesOAuthCallback('https://app.example/?error=access_denied'), false, 'a refused callback is not a success callback');

  // The bug behind the "refresh loop": a session-less answer read while the
  // exchange is in flight was treated as a sign-out.
  assert.strictEqual(
    shouldIgnoreFocusSession({ pending: true, callbackInUrl: false, hasSession: false }),
    true,
    'a pending Google sign-in suppresses the focus check'
  );
  assert.strictEqual(
    shouldIgnoreFocusSession({ pending: false, callbackInUrl: true, hasSession: false }),
    true,
    'a callback still in the URL suppresses it too'
  );
  assert.strictEqual(
    shouldIgnoreFocusSession({ pending: false, callbackInUrl: false, hasSession: false }),
    false,
    'an ordinary focus with no sign-in in flight is still checked'
  );

  // A consent window that was closed is written off, so the button recovers.
  assert.strictEqual(
    shouldAbandonPendingOAuth({ pending: true, callbackInUrl: false, hasSession: false }),
    true,
    'closing the consent window abandons the attempt'
  );
  assert.strictEqual(
    shouldAbandonPendingOAuth({ pending: true, callbackInUrl: true, hasSession: false }),
    false,
    'but never while the callback is being exchanged'
  );
  assert.strictEqual(
    shouldAbandonPendingOAuth({ pending: true, callbackInUrl: false, hasSession: true }),
    false,
    'and never when it actually signed in'
  );
  ok('a closed Google window no longer looks like a sign-out');
}

// ── 3. The ownership reload is a one-shot ───────────────────────────────────
console.log('\nTest 3: ownership reload guard');
{
  const now = 1_000_000;
  assert.strictEqual(shouldReloadForOwnership(0, now), true, 'a first drop reloads');
  assert.strictEqual(shouldReloadForOwnership(now - 1_000, now), false, 'a second drop moments later does not');
  assert.strictEqual(
    shouldReloadForOwnership(now - OWNERSHIP_REBOOT_COOLDOWN_MS - 1, now),
    true,
    'the guard expires, so a genuine later drop still reloads'
  );
  assert.strictEqual(shouldReloadForOwnership(Number.NaN, now), true, 'an unreadable timestamp does not wedge the app');
  assert.strictEqual(shouldReloadForOwnership(now, Number.NaN), false, 'and a broken clock does not hammer the reload');
  ok('the reload that dropped cached data cannot re-arm itself');
}

// ── 4. Language: which one wins, this device or the account ─────────────────
console.log('\nTest 4: language precedence');
{
  assert.strictEqual(shouldAdoptRemoteLanguage('hi', false), true, 'a device with no choice adopts the account language');
  assert.strictEqual(shouldAdoptRemoteLanguage('hi', true), false, 'a choice made here is never overwritten');
  assert.strictEqual(shouldAdoptRemoteLanguage(null, false), false, 'nothing stored changes nothing');
  assert.strictEqual(shouldAdoptRemoteLanguage('klingon', false), false, 'an unsupported code is not applied');

  assert.strictEqual(isSupportedLanguage('HI'), true, 'codes are compared case-insensitively');
  assert.strictEqual(isSupportedLanguage('en-GB'), false, 'a regional tag is not a shipped locale');

  // Every advertised language must have a translation file, or the picker offers
  // a language that renders as an empty app.
  for (const option of LANGUAGES) {
    const file = join(root, 'public', 'i18n', 'locales', `${option.code}.json`);
    assert.ok(fs.existsSync(file), `missing locale file for ${option.code}`);
    const keys = Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.ok(keys.includes('nav_dashboard'), `locale ${option.code} has no nav labels`);
  }
  assert.strictEqual(new Set(LANGUAGES.map((l) => l.code)).size, LANGUAGES.length, 'no duplicate language codes');
  ok('the account language is restored only when this device has no choice');
}

// ── 5. The AI questionnaire is asked for in the chosen language ─────────────
console.log('\nTest 5: questionnaire localisation');
{
  assert.ok(/Hindi/.test(languageInstruction('hi')), 'a Hindi user is asked for Hindi');
  assert.ok(/Devanagari/.test(languageInstruction('hi')), 'and for the right script');
  assert.ok(/Do not answer in English/.test(languageInstruction('hi')), 'and it explicitly rules English out');
  assert.strictEqual(languageInstruction('en'), 'Write in simple English.');
  assert.strictEqual(languageName('ta'), 'Tamil');
  assert.strictEqual(languageName('xx'), 'English', 'an unknown code falls back to English');

  // Hindi has its own offline question set; every question must be answerable.
  const hindi = localizedFallbackQuestions('hi');
  assert.ok(Array.isArray(hindi) && hindi.length >= 3, 'Hindi has a fallback set');
  for (const question of hindi) {
    assert.ok(question.title.trim().length > 0, 'every question has a title');
    assert.ok(typeof question.intent === 'string' && /^[a-z_]+$/.test(question.intent), 'intent stays a machine-readable code');
    if (question.type === 'select') {
      assert.ok(question.options && question.options.length > 0, 'a select question has options');
    }
  }
  // Every shipped language has its own offline set, so the fallback question is
  // never English in a non-English UI.
  for (const { code } of LANGUAGES) {
    const fallback = localizedFallbackQuestions(code);
    assert.ok(Array.isArray(fallback) && fallback.length >= 3, `${code} has a fallback set`);
    assert.deepStrictEqual(
      fallback.map((question) => question.intent),
      hindi.map((question) => question.intent),
      `${code} asks the same intents as Hindi`,
    );
  }
  assert.deepStrictEqual(
    localizedFallbackQuestions('xx').map((question) => question.title),
    localizedFallbackQuestions('en').map((question) => question.title),
    'an unknown code falls back to English',
  );
  ok('the questionnaire follows the chosen language, with English intents');
}

// ── 6. Stock and quantity can never go below their floor ────────────────────
console.log('\nTest 6: stock clamps');
{
  assert.strictEqual(normalizeStock(-5), 0, 'a typed negative stock becomes 0');
  assert.strictEqual(normalizeStock('-5'), 0, 'the form hands over a string, not a number');
  assert.strictEqual(normalizeStock('12'), 12);
  assert.strictEqual(normalizeStock(''), 0);
  assert.strictEqual(normalizeStock(null), 0);
  assert.strictEqual(normalizeStock(undefined), 0);
  assert.strictEqual(normalizeStock('abc'), 0);
  assert.strictEqual(normalizeStock(Number.NaN), 0, 'NaN must not reach the database');
  assert.strictEqual(normalizeStock(Infinity), 0);
  assert.strictEqual(normalizeStock(3.9), 3, 'a stock count is a whole number');
  assert.strictEqual(normalizeStock(0), 0, 'zero is a valid count');

  assert.strictEqual(normalizeQuantity(-3), 1, 'a negative order line becomes one unit');
  assert.strictEqual(normalizeQuantity('0'), 1, 'ordering zero of something is not a line');
  assert.strictEqual(normalizeQuantity(''), 1);
  assert.strictEqual(normalizeQuantity('abc'), 1);
  assert.strictEqual(normalizeQuantity(4), 4);
  assert.strictEqual(normalizeQuantity(4.8), 4);

  // The form can tell the difference between "0, which is sold out" and "-5,
  // which is not a count".
  assert.strictEqual(isValidStockInput('0'), true);
  assert.strictEqual(isValidStockInput('-5'), false);
  assert.strictEqual(isValidStockInput('2.5'), false);
  assert.strictEqual(isValidStockInput('abc'), false);
  assert.strictEqual(isValidStockInput(''), false);
  assert.strictEqual(isValidStockInput(' 7 '), true);
  ok('negative stock and negative quantities are impossible at every entry point');
}

// ── 7. The bottom bar follows the language ──────────────────────────────────
console.log('\nTest 7: navigation labels');
{
  // A translator that records which key it was asked for.
  const seen = [];
  const translate = (key) => {
    seen.push(key);
    return `<${key}>`;
  };

  const grocery = resolveTabsFromBusinessType('Kirana / General Store', null, translate);
  assert.deepStrictEqual(grocery.map((tab) => tab.key), ['DASHBOARD', 'SALES', 'ORDERS', 'CATALOG', 'SETTINGS']);
  assert.deepStrictEqual(grocery.map((tab) => tab.label), [
    '<nav_dashboard>', '<nav_sales>', '<nav_orders>', '<nav_catalog>', '<nav_settings>',
  ]);
  assert.ok(!grocery.some((tab) => /Dashboard|Sales|Orders|Catalog|Settings/.test(tab.label)), 'no English literals survive');

  // A greengrocer keeps the friendlier word, still through the translator.
  assert.strictEqual(resolveTabsFromBusinessType('Fruits & Vegetables', null, translate)[3].label, '<nav_produce>');
  assert.strictEqual(resolveTabsFromBusinessType('Dairy & Milk Booth', null, translate)[3].label, '<nav_dairy>');

  // Without a translator the resolver still returns stable keys, so a caller
  // that has no language (a test, a script) is not broken.
  assert.strictEqual(resolveTabsFromBusinessType('Kirana / General Store', null)[0].label, 'nav_dashboard');
  assert.ok(seen.length > 0);
  ok('nav labels come from translation keys, per business type');
}

// ── 8. Phone normalization: one rule for supplier numbers and wa.me links ────
console.log('\nTest 8: WhatsApp digit normalization');
{
  assert.strictEqual(toWhatsAppDigits('+91 98765 43210'), '919876543210', '+ and spaces stripped');
  assert.strictEqual(toWhatsAppDigits('9876543210'), '919876543210', 'bare 10-digit Indian number gains 91');
  assert.strictEqual(toWhatsAppDigits('09876543210'), '919876543210', 'trunk 0 dropped');
  assert.strictEqual(toWhatsAppDigits('0091 98765 43210'), '919876543210', '00 international prefix dropped');
  assert.strictEqual(toWhatsAppDigits('(91)-98765-43210'), '919876543210');
  assert.strictEqual(toWhatsAppDigits(''), '', 'empty stays empty (walk-in/imported orders)');
  assert.strictEqual(toWhatsAppDigits(null), '');
  assert.strictEqual(toWhatsAppDigits(undefined), '');
  assert.strictEqual(toWhatsAppDigits('12345'), '12345', 'short junk passes through digits-only');

  assert.strictEqual(isPlausibleWhatsAppNumber('9876543210'), true);
  assert.strictEqual(isPlausibleWhatsAppNumber('+91 98765 43210'), true);
  assert.strictEqual(isPlausibleWhatsAppNumber(''), false, 'a walk-in order has no chat target');
  assert.strictEqual(isPlausibleWhatsAppNumber('12345'), false, 'too short to dial');
  assert.strictEqual(isPlausibleWhatsAppNumber(null), false);
  ok('10-digit numbers normalize to 91…, empty/short are not plausible');
}

// ── 9. Import ids, dedup, CSV dates and prices ───────────────────────────────
console.log('\nTest 9: import order helpers');
{
  const ids = new Set(Array.from({ length: 200 }, () => makeImportOrderId(1700000000000, () => 0.5)));
  assert.strictEqual(ids.size, 200, 'ids minted in the same millisecond with the same random still differ (counter)');
  assert.ok(!/^B2C-\d{4}$/.test(makeImportOrderId()), 'no more 4-digit B2C ids');
  assert.strictEqual(normalizeImportOrderId('ORD-7'), 'B2C-ORD-7');
  assert.strictEqual(normalizeImportOrderId('B2C-ORD-7'), 'B2C-ORD-7', 'already-prefixed id kept verbatim');
  assert.ok(normalizeImportOrderId('').startsWith('B2C-'), 'blank gets a generated id');

  const prev = [{ id: 'B2C-1' }, { id: 'B2C-2' }];
  const merged = prependOrdersUnique(prev, [{ id: 'B2C-2' }, { id: 'B2C-3' }, { id: 'B2C-3' }, { id: 'B2C-4' }]);
  assert.deepStrictEqual(merged.map((o) => o.id), ['B2C-3', 'B2C-4', 'B2C-1', 'B2C-2'],
    'incoming prepended, existing ids and intra-batch dupes dropped');
  assert.deepStrictEqual(prependOrdersUnique(null, null), [], 'null sides merge to empty');

  // Dates: day-first Indian sheets, explicit shapes, invalid calendar dates.
  assert.ok(parseImportDate('05/01/2026').startsWith('2026-01-05'), 'DD/MM/YYYY is day-first, not US');
  assert.ok(parseImportDate('05-01-2026 14:30').startsWith('2026-01-05T14:30'), 'DD-MM-YYYY with time kept');
  assert.ok(parseImportDate('2026-01-05').startsWith('2026-01-05'), 'ISO date kept');
  assert.ok(parseImportDate('2026-01-05T14:30:00.000Z').startsWith('2026-01-05T14:30'), 'ISO timestamp kept');
  assert.ok(parseImportDate('20260105').startsWith('2026-01-05'), 'compact YYYYMMDD string kept');
  assert.ok(parseImportDate(20260105).startsWith('2026-01-05'), 'compact YYYYMMDD number kept, not epoch seconds');
  assert.strictEqual(parseImportDate('31/02/2026'), null, 'nonexistent calendar date refused');
  assert.strictEqual(parseImportDate(''), null);
  assert.strictEqual(parseImportDate('not a date'), null, 'unusable cell falls back to now at the caller');
  const timeOnly = parseImportDate('14:30');
  assert.ok(timeOnly && timeOnly.includes('T14:30'), 'bare time lands on today at that time');

  assert.strictEqual(parseImportPrice('₹1,250.50'), 1250.5);
  assert.strictEqual(parseImportPrice('-5'), 0, 'a negative price is not laundered into +5 by stripping the minus');
  assert.strictEqual(parseImportPrice(''), 0);
  assert.strictEqual(parseImportPrice('abc'), 0);
  ok('collision-resistant ids, dedup-on-prepend, preserved day-first dates, signed prices');
}

// ── 10. AI normalization of a CSV import: validate-or-drop ───────────────────
console.log('\nTest 10: validateAiNormalizedOrders');
{
  const originals = [{
    id: 'B2C-ORD-1',
    customer: { name: 'Walk-in Customer', whatsappNumber: '', address: 'Local Store' },
    items: [
      { productId: 'csv-1', name: 'Milk 500ml', quantity: 2, price: '30' },
      { productId: 'csv-2', name: 'Bread', quantity: 1, price: '40' },
    ],
    total: 100,
    paymentMethod: 'COD',
    status: 'COMPLETED',
    timestamp: '2026-01-05T00:00:00.000Z',
  }];
  const clone = () => JSON.parse(JSON.stringify(originals));

  // A pure rename (typos fixed) validates; quantity/price tampering that
  // still recomputes to the parsed total is the only accepted change class.
  const renamed = clone();
  renamed[0].items[0].name = 'Milk 500 ml';
  renamed[0].customer = { name: 'Forged', whatsappNumber: '+910000000000', address: 'Elsewhere' };
  renamed[0].timestamp = '2030-01-01T00:00:00.000Z';
  const accepted = validateAiNormalizedOrders(originals, renamed);
  assert.ok(accepted, 'rename-only normalization validates');
  assert.strictEqual(accepted[0].items[0].name, 'Milk 500 ml');
  assert.strictEqual(accepted[0].customer.name, 'Walk-in Customer', 'customer always from the parsed original');
  assert.strictEqual(accepted[0].timestamp, '2026-01-05T00:00:00.000Z', 'timestamp always from the parsed original');
  assert.strictEqual(accepted[0].total, 100);

  const tamperedTotal = clone();
  tamperedTotal[0].items[0].price = '999';
  assert.strictEqual(validateAiNormalizedOrders(originals, tamperedTotal), null,
    'a total that no longer matches the parsed order drops the whole AI pass');

  const negativeQty = clone();
  negativeQty[0].items[0].quantity = -5;
  assert.strictEqual(validateAiNormalizedOrders(originals, negativeQty), null,
    'normalizeQuantity turns -5 into 1, the recomputed total then mismatches, and the pass is dropped');

  const missingId = clone();
  delete missingId[0].id;
  assert.strictEqual(validateAiNormalizedOrders(originals, missingId), null, 'missing id rejected (no .replace throw)');

  const numericId = clone();
  numericId[0].id = 123;
  assert.strictEqual(validateAiNormalizedOrders(originals, numericId), null, 'non-string id rejected');

  const wrongCount = clone();
  wrongCount[0].items = wrongCount[0].items.slice(1);
  assert.strictEqual(validateAiNormalizedOrders(originals, wrongCount), null, 'item count must match the parsed order');

  assert.strictEqual(validateAiNormalizedOrders(originals, []), null, 'empty output rejected');
  assert.strictEqual(validateAiNormalizedOrders(originals, 'nope'), null, 'non-array output rejected');
  assert.strictEqual(validateAiNormalizedOrders(originals, [...clone(), ...clone()]), null, 'invented extra order rejected');
  ok('ids/counts/totals must match the parsed original, or the originals are kept');
}

// ── 11. Product form validation (name / price / stock) ───────────────────────
console.log('\nTest 11: validateProductFormInput');
{
  assert.strictEqual(validateProductFormInput({ name: 'Milk', price: '30', stock: '5' }), null);
  assert.strictEqual(validateProductFormInput({ name: '  Milk  ', price: '30.50', stock: '0' }), null, 'padded name and zero stock are fine');
  assert.ok(/name/i.test(validateProductFormInput({ name: '   ', price: '30', stock: '5' })), 'whitespace-only name refused');
  assert.ok(/name/i.test(validateProductFormInput({ name: '', price: '30', stock: '5' })));
  assert.ok(/price/i.test(validateProductFormInput({ name: 'Milk', price: '0', stock: '5' })), 'zero price refused');
  assert.ok(/price/i.test(validateProductFormInput({ name: 'Milk', price: '-5', stock: '5' })), 'negative price refused');
  assert.ok(/price/i.test(validateProductFormInput({ name: 'Milk', price: 'abc', stock: '5' })), 'non-numeric price refused');
  assert.ok(/price/i.test(validateProductFormInput({ name: 'Milk', price: '', stock: '5' })));
  assert.ok(/stock/i.test(validateProductFormInput({ name: 'Milk', price: '30', stock: '-1' })), 'negative stock refused as before');
  ok('name/price/stock each refuse visibly instead of saving garbage');
}

// ── 12. SSE reconnect backoff + the sales-alert chime gate ───────────────────
console.log('\nTest 12: sseReconnectDelayMs + sales alerts gate');
{
  const noJitter = () => 0;
  assert.strictEqual(sseReconnectDelayMs(0, noJitter), SSE_RECONNECT_BASE_MS, 'first retry at the 3s base');
  assert.strictEqual(sseReconnectDelayMs(1, noJitter), 6000);
  assert.strictEqual(sseReconnectDelayMs(2, noJitter), 12000);
  assert.strictEqual(sseReconnectDelayMs(3, noJitter), 24000);
  assert.strictEqual(sseReconnectDelayMs(10, noJitter), SSE_RECONNECT_MAX_MS, 'capped at 30s');
  assert.ok(sseReconnectDelayMs(0, () => 0.999) >= 3000 && sseReconnectDelayMs(0, () => 0.999) <= 3999, 'jitter is bounded');
  assert.strictEqual(sseReconnectDelayMs(-3, noJitter), SSE_RECONNECT_BASE_MS, 'negative attempts clamp to the base');

  const storageFrom = (value) => ({ getItem: () => value });
  assert.strictEqual(isSalesAlertSoundEnabled(storageFrom('true')), true);
  assert.strictEqual(isSalesAlertSoundEnabled(storageFrom('false')), false, 'sales-alerts off mutes the chime');
  assert.strictEqual(isSalesAlertSoundEnabled(storageFrom(null)), true, 'unset defaults on');
  assert.strictEqual(isSalesAlertSoundEnabled(storageFrom('{corrupt')), true, 'corrupt stored value defaults on, never throws');
  assert.strictEqual(isSalesAlertSoundEnabled(null), true);
  ok('backoff doubles 3s→30s with jitter; the sales toggle gates the chime');
}

// ── 13. Source-level guards for the Batch 6 sweep ────────────────────────────
console.log('\nTest 13: Batch 6 source guards');
{
  const read = (rel) => fs.readFileSync(join(root, rel), 'utf8');

  const parsers = read('src/utils/parsers.ts');
  const upload = read('src/services/uploadService.ts');
  assert.ok(!parsers.includes('generateRandomPhoneNumber') && !upload.includes('generateRandomPhoneNumber'),
    'no fabricated walk-in numbers anywhere in the import paths');
  assert.ok(parsers.includes("whatsappNumber: ''") && upload.includes("whatsappNumber: ''"),
    'imported orders carry an empty number');
  assert.ok(upload.includes('validateAiNormalizedOrders(distinctOrders, normalizedOrders)'),
    'CSV AI pass is validated before it may replace the parsed orders');
  assert.ok(upload.includes("parseImportDate(dateRaw)"), 'CSV date column is parsed and preserved');

  const orderDetails = read('src/components/OrderDetailsModal.tsx');
  assert.ok(orderDetails.includes('isPlausibleWhatsAppNumber'), 'WhatsApp action is gated on a plausible number');

  const manageStore = read('src/screens/settings/ManageStoreScreen.tsx');
  const onlineStore = read('src/screens/OnlineStoreScreen.tsx');
  assert.ok(!manageStore.includes('sunil-kirana') && !onlineStore.includes('sunil-kirana'),
    'the hardcoded shop URL is gone from both screens');

  const notifications = read('src/screens/settings/NotificationsScreen.tsx');
  assert.ok(!notifications.includes('id="inventory-alerts"') && !notifications.includes('id="ai-insights"') && !notifications.includes('id="promotions"'),
    'dead notification toggles removed');
  assert.ok(notifications.includes('readStoredToggle'), 'stored toggle parse is guarded');

  const language = read('src/contexts/LanguageContext.tsx');
  assert.ok(language.includes('loadGenerationRef'), 'language loader ignores stale generations');
  assert.ok(language.includes('LOADER_RETRY_TEXT'), 'failed language load offers a retry instead of a blank app');

  const authModal = read('src/components/AuthModal.tsx');
  assert.ok(authModal.includes('CONFIRMATION_POLL_MAX_ATTEMPTS'), 'confirmation polling is capped');
  assert.ok(authModal.includes("I've confirmed my email"), 'manual confirmed button exists');
  assert.ok(authModal.includes('getEmailConfirmationStatus'), 'panel prefers the status endpoint');

  const productContext = read('src/contexts/ProductContext.tsx');
  assert.ok(productContext.includes('insightsAbortRef.current?.abort()'), 'a new insights generation aborts the previous stream');

  const settings = read('src/screens/SettingsScreen.tsx');
  assert.ok(settings.includes('ResetConfirmModal'), 'logout/reset goes through a confirmation dialog');
  ok('imported numbers, fake URL, dead toggles, loader and poll guards are in place');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} UI-FIX REGRESSION TESTS PASSED 🎉`);
console.log('========================================');
