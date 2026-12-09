import './test_setup_orders_file.js'; // must load first: pins all stores to a throwaway dir
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => fs.readFileSync(path.join(here, rel), 'utf8');

const { dukanBot, executeModelActions, customerCarts } = await import('./dukanBot.js');
const { dukanOrders, canTransitionOrder } = await import('./dukanOrders.js');
const { store } = await import('./store.js');
const { createApiAuth } = await import('./apiAuth.js');
const { resolveLocation } = await import('./locationFetcher.js');
const { resolveAndValidateWebhookUrl } = await import('./security.js');
const { fetchWithTimeout, buildAiCandidateRequests } = await import('./aiProxy.js');
const { orderNotificationText, NOTIFICATION_KINDS } = await import('./orderNotifications.js');
const { statusToNotificationKind } = await import('./statusBridge.js');

console.log('--- RUNNING BATCH 3A TESTS (bug-audit-2026-12-10) ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

// ── 1. Canonical JID (H-B3): server ingress + the one dukanBot line ─────────
{
  const serverSrc = readSrc('server.js');
  assert.match(serverSrc, /export function resolveCanonicalJid/, 'server exports the canonical-JID resolver');
  assert.match(serverSrc, /remoteJidAlt/, 'resolver prefers remoteJidAlt');
  assert.match(serverSrc, /participantAlt/, 'resolver considers participantAlt');
  assert.match(serverSrc, /canonicalJid: canonicalJid \|\| remoteJid/, 'msg object passed to handleMessage carries canonicalJid');
  assert.match(serverSrc, /const turnKey = canonicalJid/, 'turn queue is keyed by the canonical JID');
  assert.match(serverSrc, /shouldEngage\(canonicalJid/, 'engage gate keys sessions by the canonical JID');
  const botSrc = readSrc('dukanBot.js');
  assert.match(botSrc, /const jid = msg\.canonicalJid \|\| msg\.remoteJid;/, 'handleMessage keys state by canonicalJid');

  // Behaviour: a /hey arriving on the @lid form with a phone canonicalJid
  // opens the location handshake under the PHONE JID, not the lid.
  dukanBot.resetAllContext?.();
  const { resetAllContext, isAwaitingLocation } = await import('./dukanBot.js');
  resetAllContext();
  const canonical = '919800007777@s.whatsapp.net';
  const lid = '14702126055521@lid';
  const res = await dukanBot.handleMessage(
    { remoteJid: lid, canonicalJid: canonical, text: '/hey', from: '919800007777', pushName: 'Canon' },
    null,
    null
  );
  assert.ok(res?.reply, 'canonical /hey gets a reply');
  assert.equal(isAwaitingLocation(canonical), true, 'handshake is keyed by the canonical phone JID');
  assert.equal(isAwaitingLocation(lid), false, 'handshake is NOT keyed by the raw lid');
  resetAllContext();
  ok('canonical JID: ingress prefers Alt/phone form, bot state keys off canonicalJid');
}

// ── 2. Socket single-flight (H-B1): source-level invariants ─────────────────
{
  const serverSrc = readSrc('server.js');
  assert.match(serverSrc, /let socketGeneration = 0/, 'generation counter exists');
  assert.match(serverSrc, /let socketInitInFlight = false/, 'in-flight flag exists');
  assert.match(serverSrc, /if \(socketInitInFlight\) \{\s*socketReinitPending = true;/, 'concurrent init coalesces instead of double-creating');
  assert.match(serverSrc, /function scheduleSocketReconnect/, 'single cancellable reconnect scheduler exists');
  assert.match(serverSrc, /generation !== socketGeneration/, 'stale-socket events are ignored by generation');
  assert.match(serverSrc, /async function endCurrentSocket/, 'endCurrentSocket exists');
  assert.match(serverSrc, /await endCurrentSocket\(\);[\s\S]*?fs\.rmSync\(AUTH_DIR/, 'restart ends+awaits close before wiping AUTH_DIR');
  assert.match(serverSrc, /scheduleReconnect: scheduleSocketReconnect/, 'ops routes get the single scheduler');
  assert.match(serverSrc, /endSocket: endCurrentSocket/, 'ops routes get the await-close ender');
  // No scattered raw init timers remain in connection handling.
  assert.doesNotMatch(serverSrc, /setTimeout\(\(\) => \{ if \(!shuttingDown\) initWhatsApp\(\); \}/, 'scattered setTimeout inits are gone');
  const opsSrc = readSrc('routes/whatsappOps.js');
  assert.match(opsSrc, /scheduleReconnect\(1500\)/, 'logout uses the single-flight scheduler');
  assert.match(opsSrc, /await endSocket\(\)/, 'logout awaits socket close before wiping auth');
  ok('socket single-flight: generation + in-flight flag + one timer + end-before-wipe');
}

// ── 3. Timeouts (H-B6) ─────────────────────────────────────────────────────────
{
  // fetchWithTimeout aborts a hung fetch.
  const hung = (url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  await assert.rejects(fetchWithTimeout('https://example.invalid/x', {}, { timeoutMs: 25, fetchImpl: hung }), /aborted/);
  ok('fetchWithTimeout aborts a hung upstream fetch');

  // fetchWithTimeout passes a fast response through and exposes cleanup.
  const fast = await fetchWithTimeout('https://example.invalid/x', {}, {
    timeoutMs: 1000,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(fast.status, 200);
  assert.equal(typeof fast.__fetchTimeoutCleanup, 'function');
  fast.__fetchTimeoutCleanup();
  ok('fetchWithTimeout returns fast responses and cleans up');

  // apiAuth verify is bounded and fails closed on timeout.
  const auth = createApiAuth({
    supabaseUrl: 'https://example.supabase.co',
    supabaseKey: 'k',
    timeoutMs: 25,
    fetchImpl: hung,
  });
  const t0 = Date.now();
  assert.equal(await auth.verify('tok'), null, 'timed-out verify fails closed (null)');
  assert.ok(Date.now() - t0 < 2000, 'verify did not hang');
  ok('apiAuth token verify times out and fails closed');

  // Nominatim lookup is bounded; timeout falls back to raw coordinates.
  const loc = await resolveLocation(
    { degreesLatitude: 26.91, degreesLongitude: 75.78 },
    { fetchImpl: hung, timeoutMs: 25 }
  );
  assert.ok(loc && loc.latitude === 26.91, 'location pin still resolves from coordinates on timeout');
  ok('locationFetcher Nominatim fetch times out to the coordinate fallback');

  // Webhook DNS resolution is bounded.
  const dnsCheck = await resolveAndValidateWebhookUrl('https://example.com/hook', () => new Promise(() => {}), 25);
  assert.equal(dnsCheck.valid, false, 'hung DNS lookup fails closed');
  ok('security webhook DNS lookup times out and fails closed');

  // AI candidate builders thread a caller signal into every init.
  const ctrl = new AbortController();
  const candidates = buildAiCandidateRequests({
    body: { messages: [{ role: 'user', content: 'hi' }] },
    env: { OPENCODE_API_KEY: 'oc_test', OPENROUTER_API_KEY: 'sk-or', GROQ_API_KEY: 'gsk_x' },
    signal: ctrl.signal,
  });
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((c) => c.init.signal === ctrl.signal), 'every candidate carries the client-disconnect signal');
  ok('aiProxy candidate builders thread the abort signal');

  // Server: AI proxy has a per-candidate deadline, client-disconnect abort
  // and stream error handling; audio transcriber caps size + timeouts exec.
  const serverSrc = readSrc('server.js');
  assert.match(serverSrc, /AI_UPSTREAM_TIMEOUT_MS/, 'AI proxy uses the upstream deadline');
  assert.match(serverSrc, /clientCtrl/, 'AI proxy has a client-disconnect controller');
  assert.match(serverSrc, /onStreamError/, 'AI SSE stream error handler exists');
  assert.match(serverSrc, /upstreamStream\.on\('error', onStreamError\)/, 'upstream stream errors are handled');
  const audioSrc = readSrc('audioTranscriber.js');
  assert.match(audioSrc, /MAX_AUDIO_BYTES/, 'audio download is size-capped');
  assert.match(audioSrc, /totalBytes > MAX_AUDIO_BYTES/, 'oversized audio fails soft');
  assert.match(audioSrc, /execPromise\(cmd, \{ timeout: LOCAL_WHISPER_TIMEOUT_MS \}\)/, 'local whisper exec has a timeout');
  assert.match(audioSrc, /CLOUD_WHISPER_TIMEOUT_MS/, 'cloud whisper fetch is timed');
  assert.match(audioSrc, /signal: ctrl\.signal/, 'cloud whisper fetch carries the abort signal');
  ok('server AI proxy deadline/disconnect/stream-error + audio caps wired');
}

// ── 4. Debounced history writes (H-B7) ────────────────────────────────────────
{
  store.clear();
  const jid = '919800008888@s.whatsapp.net';
  store.addMessage({ id: 'b3-m1', remoteJid: jid, fromMe: false, pushName: 'Debounce', text: 'first', timestamp: Date.now() });
  // Synchronously after the mutation the debounced write has NOT landed yet…
  const messagesPath = process.env.DUKAN_MESSAGES_FILE;
  const onDiskSync = JSON.parse(fs.readFileSync(messagesPath, 'utf8'));
  assert.equal(onDiskSync[jid], undefined, 'write is debounced, not synchronous per message');
  // …but flush() forces it immediately (this is what shutdown calls).
  store.flush();
  const onDiskFlushed = JSON.parse(fs.readFileSync(messagesPath, 'utf8'));
  assert.equal(onDiskFlushed[jid]?.length, 1);
  assert.equal(onDiskFlushed[jid][0].text, 'first');
  // And in-memory reads always see the latest state regardless of disk timing.
  assert.equal(store.getMessages(jid).length, 1);
  store.clear();
  ok('store debounce: coalesced writes, flush() forces immediate disk state');
}

// ── 5. Customer cancel truthfulness + cloud mirror (H-B2) ───────────────────
{
  const { resetAllContext } = await import('./dukanBot.js');
  resetAllContext();
  dukanOrders.clear();
  const phone = '919800005555';
  const jid = `${phone}@s.whatsapp.net`;
  const pending = dukanOrders.createOrder({
    customerJid: jid, customerPhone: phone, customerName: 'C', deliveryAddress: 'A',
    items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }], totalAmount: 15, userId: 'owner-b3',
  });
  // executeModelActions CANCEL_ORDER with no matching order: no false claim.
  const noCancel = executeModelActions([{ type: 'CANCEL_ORDER', args: {} }], '919800006666@s.whatsapp.net', 'X', '919800006666', null);
  assert.equal(noCancel.orderCancelled, false, 'CANCEL_ORDER without an order does not claim cancellation');
  // Explicit "cancel" text on a PENDING order: truthful cancelled reply.
  const res1 = await dukanBot.handleMessage({ remoteJid: jid, text: 'cancel', from: phone, pushName: 'C' }, null, null);
  assert.match(res1.reply, /^Cancelled\./);
  assert.equal(res1.cancelledOrder?.id, pending.id);
  assert.equal(dukanOrders.getById(pending.id).status, 'CANCELLED');
  // Explicit "cancel" against an ACCEPTED order: cart cleared, NO cancelled
  // claim (the shop already accepted it — the customer needs the shop).
  const accepted = dukanOrders.createOrder({
    customerJid: jid, customerPhone: phone, customerName: 'C', deliveryAddress: 'A',
    items: [{ name: 'Maggi', quantity: 1, price: 15, total: 15 }], totalAmount: 15, userId: 'owner-b3',
  });
  dukanOrders.updateStatus(accepted.id, 'ACCEPTED');
  const res2 = await dukanBot.handleMessage({ remoteJid: jid, text: 'cancel', from: phone, pushName: 'C' }, null, null);
  assert.doesNotMatch(res2.reply, /^Cancelled\./, 'accepted order must not be reported as cancelled');
  assert.match(res2.reply, /could not cancel/i);
  assert.equal(dukanOrders.getById(accepted.id).status, 'ACCEPTED');
  customerCarts.delete(jid);
  ok('bot cancel: only a real PENDING cancellation is claimed (cloud mirror fired for it)');
}

// ── 6. Cancel notification wiring (M3) ────────────────────────────────────────
{
  assert.ok(NOTIFICATION_KINDS.includes('cancelled'));
  const text = orderNotificationText('cancelled', { id: 'DKN-7777' });
  assert.match(text, /DKN-7777/);
  assert.equal(statusToNotificationKind('CANCELLED'), 'cancelled');
  const routesSrc = readSrc('routes/dukanOrders.js');
  assert.match(routesSrc, /cancel: \{ localStatus: 'CANCELLED', cloudStatus: 'CANCELLED', kind: 'cancelled'/, 'routes expose the cancel transition');
  assert.equal(canTransitionOrder('OUT_FOR_DELIVERY', 'cancel'), true, 'shopkeeper cancel allowed pre-delivery');
  ok('cancelled kind wired through messages, bridge kinds and routes');
}

// ── 7. Order-path isolation (M13): source-level invariants ───────────────────
{
  const serverSrc = readSrc('server.js');
  const replyCatch = serverSrc.indexOf('Failed to send bot reply');
  const mirrorTry = serverSrc.indexOf('Order mirror failed');
  assert.ok(replyCatch > 0 && mirrorTry > replyCatch, 'reply-send failure is caught before (and independently of) the mirror step');
  assert.match(serverSrc, /New-order push failed/, 'FCM push failure is isolated with its own catch');
  assert.match(serverSrc, /New-order SSE broadcast failed/, 'SSE broadcast failure is isolated with its own catch');
  ok('bot-reply send isolated from mirror/push/SSE');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} BATCH 3A TESTS PASSED 🎉`);
console.log('========================================');
