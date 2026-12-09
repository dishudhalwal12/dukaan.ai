import './test_setup_orders_file.js'; // must load first
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notifyCustomer, resolveCustomerWhatsappJid } from './orderNotifications.js';
import { buildNewOrderPushPayload, sendNewOrderPush } from './pushNotifications.js';
import {
  createCloudStatusBridge,
  createStatusNotificationTracker,
  sendCustomerStatusOnce,
  statusToNotificationKind,
} from './statusBridge.js';
import { dukanOrders } from './dukanOrders.js';
import { registerDukanOrderRoutes } from './routes/dukanOrders.js';
import express from 'express';

console.log('--- RUNNING ORDER PUSH & BAILEYS BRIDGE TESTS ---');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dukan-bridge-'));
const bridgeFile = path.join(tmpDir, 'notified_statuses.json');
const tracker = createStatusNotificationTracker(bridgeFile);

function makeFakeSock() {
  const sent = [];
  return {
    sent,
    async sendMessage(jid, content) {
      sent.push({ jid, text: content?.text || '' });
      return { key: { id: `msg-${sent.length}` } };
    },
  };
}

try {
  // 1. Direct API /accept and /ready send WhatsApp message once and resolve fallback phone JID cleanly
  {
    const sock = makeFakeSock();
    const orderWithoutJid = {
      id: 'DKN-2001',
      customerPhone: '919876543210',
      customerName: 'Ramesh',
      totalAmount: 145,
    };
    assert.equal(resolveCustomerWhatsappJid(orderWithoutJid), '919876543210@s.whatsapp.net');

    const r1 = await sendCustomerStatusOnce({ sock, order: orderWithoutJid, kind: 'accepted', tracker });
    const r2 = await sendCustomerStatusOnce({ sock, order: orderWithoutJid, kind: 'atPickup', tracker });
    // Calling /accept again must NEVER double-send
    const r1Dup = await sendCustomerStatusOnce({ sock, order: orderWithoutJid, kind: 'accepted', tracker });

    assert.equal(r1.sent, true);
    assert.equal(r2.sent, true);
    assert.equal(r1Dup.sent, false);
    assert.equal(r1Dup.duplicate, true);
    assert.equal(sock.sent.length, 2);
    assert.equal(sock.sent[0].jid, '919876543210@s.whatsapp.net');
    assert.match(sock.sent[0].text, /DKN-2001/);
    assert.match(sock.sent[1].text, /DKN-2001/);
    console.log('✓ 1: Direct accept & out-for-delivery notifyCustomer once (with fallback phone JID)');
  }

  // 2. Cloud status transition NEW -> PREPARING -> READY_FOR_PICKUP sends WhatsApp once & dedups direct sends
  {
    const sock = makeFakeSock();
    const pushed = [];
    const localMap = new Map([
      ['DKN-2002', { id: 'DKN-2002', customerJid: '14702126055521@lid', customerPhone: '919811112222', totalAmount: 95, status: 'PENDING' }],
    ]);
    const fakeLocalOrders = {
      getById: (id) => localMap.get(id) || null,
      updateStatus: (id, status) => {
        const cur = localMap.get(id);
        if (!cur) return null;
        cur.status = status;
        return cur;
      },
    };

    const bridge = createCloudStatusBridge({
      localOrders: fakeLocalOrders,
      tracker,
      onNewOrderPush: async (o) => pushed.push(o.id),
    });

    // Baseline seed snapshot (already-existing NEW order) -> 0 messages
    await bridge.processSnapshot({
      sock,
      rows: [{ external_id: 'DKN-2002', status: 'NEW', total: 95, customer_phone: '919811112222', created_at: '2026-12-05T08:00:00Z' }],
    });
    assert.equal(sock.sent.length, 0, 'Baseline seed must not notify old orders');

    // Phone moves DKN-2002 NEW -> PREPARING in Supabase while tunnel was offline
    await bridge.processSnapshot({
      sock,
      rows: [{ external_id: 'DKN-2002', status: 'PREPARING', total: 95, customer_phone: '919811112222' }],
    });
    assert.equal(sock.sent.length, 1, 'Cloud NEW->PREPARING sends customer accepted WhatsApp');
    assert.equal(sock.sent[0].jid, '14702126055521@lid', 'Prefers local @lid JID when present');

    // Simulate direct /ready route sending before next cloud poll
    const directReady = await sendCustomerStatusOnce({
      sock,
      order: localMap.get('DKN-2002'),
      kind: 'atPickup',
      localOrders: fakeLocalOrders,
      tracker,
    });
    assert.equal(directReady.sent, true);
    assert.equal(sock.sent.length, 2);

    // Next cloud poll sees PREPARING -> READY_FOR_PICKUP: must NOT double-send!
    const secondPoll = await bridge.processSnapshot({
      sock,
      rows: [{ external_id: 'DKN-2002', status: 'READY_FOR_PICKUP', total: 95, customer_phone: '919811112222' }],
    });
    assert.equal(secondPoll.notifiedCount, 0, 'Duplicate atPickup after direct /ready is suppressed');
    assert.equal(sock.sent.length, 2);

    // New cloud MCP- order inserted after seed -> triggers push callback once
    await bridge.processSnapshot({
      sock,
      rows: [
        { external_id: 'DKN-2002', status: 'READY_FOR_PICKUP', total: 95, customer_phone: '919811112222' },
        { external_id: 'MCP-5001', status: 'NEW', total: 220, customer_phone: '919800001111' },
      ],
    });
    assert.deepEqual(pushed, ['MCP-5001']);
    console.log('✓ 2: Cloud status transitions send WhatsApp once and deduplicate direct API sends');
  }

  // 3. New order creation triggers FCM payload with tab=orders, orderId, channelId=dukaan_orders_v3
  {
    let capturedPayload = null;
    const fakeMessaging = {
      async sendEachForMulticast(payload) {
        capturedPayload = payload;
        return { responses: payload.tokens.map(() => ({ success: true, messageId: 'fcm-1' })) };
      },
    };
    const newOrder = {
      id: 'DKN-3005',
      userId: 'shop-owner-1',
      customerName: 'Asha Devi',
      items: [
        { name: 'Maggi Noodles', quantity: 2 },
        { name: 'Amul Taaza Milk', quantity: 1 },
      ],
      totalAmount: 57,
    };

    const built = buildNewOrderPushPayload({ tokens: ['fcm-tok-1'], order: newOrder });
    assert.equal(built.notification.title, 'New Order · Asha Devi');
    assert.equal(built.notification.body, '2x Maggi Noodles, 1x Amul Taaza Milk · ₹57');
    assert.equal(built.android.notification.channelId, 'dukaan_orders_v3');
    assert.equal(built.android.notification.sound, 'dukaan_order_chime');
    assert.deepEqual(built.data, { type: 'new_order', tab: 'orders', orderId: 'DKN-3005' });

    const res = await sendNewOrderPush(newOrder, {
      tokens: ['fcm-tok-1'],
      messagingImpl: fakeMessaging,
    });
    assert.equal(res.ok, true);
    assert.equal(res.sent, 1);
    assert.equal(capturedPayload.data.tab, 'orders');
    assert.equal(capturedPayload.data.orderId, 'DKN-3005');
    console.log('✓ 3: New order builds & dispatches FCM payload with tab="orders" and dukaan_orders_v3');
  }

  // 4. Bridge reliability (M12): in-flight claim + mark only after success,
  //    rollback on failure, per-order isolation, retry on next poll.
  {
    const failTracker = createStatusNotificationTracker(path.join(tmpDir, 'notified_fail.json'));
    assert.equal(statusToNotificationKind('CANCELLED'), 'cancelled');

    // 4a. A throwing send rolls the in-flight claim back (no dedupe mark),
    //     so the very next attempt can succeed.
    const badSock = { async sendMessage() { throw new Error('socket boom'); } };
    const orderX = { id: 'DKN-4001', customerPhone: '919800004001', totalAmount: 10 };
    await assert.rejects(
      sendCustomerStatusOnce({ sock: badSock, order: orderX, kind: 'accepted', tracker: failTracker }),
      /socket boom/
    );
    assert.equal(failTracker.hasNotified('DKN-4001', 'accepted'), false, 'failed send leaves no dedupe mark');
    assert.equal(failTracker.isInFlight('DKN-4001', 'accepted'), false, 'failed send rolls back the in-flight claim');
    const goodSock = makeFakeSock();
    const retry = await sendCustomerStatusOnce({ sock: goodSock, order: orderX, kind: 'accepted', tracker: failTracker });
    assert.equal(retry.sent, true, 'retry after rollback sends');
    assert.equal(goodSock.sent.length, 1);

    // 4b. TOCTOU: two concurrent sends for the same order+kind produce one
    //     message; the loser sees the in-flight claim and reports duplicate.
    const slowTracker = createStatusNotificationTracker(path.join(tmpDir, 'notified_slow.json'));
    const slowSock = {
      sent: [],
      async sendMessage(jid, content) {
        await new Promise((r) => setTimeout(r, 30));
        this.sent.push({ jid, text: content?.text || '' });
        return { key: { id: 'slow-1' } };
      },
    };
    const orderY = { id: 'DKN-4002', customerPhone: '919800004002', totalAmount: 10 };
    const [c1, c2] = await Promise.all([
      sendCustomerStatusOnce({ sock: slowSock, order: orderY, kind: 'accepted', tracker: slowTracker }),
      sendCustomerStatusOnce({ sock: slowSock, order: orderY, kind: 'accepted', tracker: slowTracker }),
    ]);
    assert.equal(slowSock.sent.length, 1, 'concurrent sends produce exactly one WhatsApp message');
    assert.equal([c1, c2].filter((c) => c.sent).length, 1);
    assert.equal([c1, c2].filter((c) => c.duplicate).length, 1);

    // 4c. One order's send failure must not abort the snapshot, must not
    //     advance its status marker, and must retry on the next poll; the
    //     other order still notifies in the same snapshot.
    const isoTracker = createStatusNotificationTracker(path.join(tmpDir, 'notified_iso.json'));
    const localIso = new Map([
      ['DKN-4010', { id: 'DKN-4010', customerPhone: '919800004010', totalAmount: 10, status: 'PENDING' }],
      ['DKN-4011', { id: 'DKN-4011', customerPhone: '919800004011', totalAmount: 20, status: 'PENDING' }],
    ]);
    const fakeLocalIso = {
      getById: (id) => localIso.get(id) || null,
      updateStatus: (id, status) => { const cur = localIso.get(id); if (!cur) return null; cur.status = status; return cur; },
    };
    const isoSock = {
      sent: [],
      failFor: new Set(['919800004010@s.whatsapp.net']),
      async sendMessage(jid, content) {
        if (this.failFor.has(jid)) throw new Error('transient socket failure');
        this.sent.push({ jid, text: content?.text || '' });
        return { key: { id: `iso-${this.sent.length}` } };
      },
    };
    const isoBridge = createCloudStatusBridge({ localOrders: fakeLocalIso, tracker: isoTracker });
    const isoRows = (st4010, st4011) => [
      { external_id: 'DKN-4010', status: st4010, total: 10, customer_phone: '919800004010' },
      { external_id: 'DKN-4011', status: st4011, total: 20, customer_phone: '919800004011' },
    ];
    await isoBridge.processSnapshot({ sock: isoSock, rows: isoRows('NEW', 'NEW') });
    const poll1 = await isoBridge.processSnapshot({ sock: isoSock, rows: isoRows('PREPARING', 'PREPARING') });
    assert.equal(poll1.notifiedCount, 1, 'healthy order still notifies when a sibling send throws');
    assert.equal(isoTracker.hasNotified('DKN-4011', 'accepted'), true);
    assert.equal(isoTracker.hasNotified('DKN-4010', 'accepted'), false, 'failed order is not marked notified');
    isoSock.failFor.clear();
    const poll2 = await isoBridge.processSnapshot({ sock: isoSock, rows: isoRows('PREPARING', 'PREPARING') });
    assert.equal(poll2.notifiedCount, 1, 'unadvanced marker retries the failed order next poll');
    assert.equal(isoTracker.hasNotified('DKN-4010', 'accepted'), true);
    assert.equal(isoSock.sent.length, 2);

    // 4d. Cloud CANCELLED syncs the local order and notifies as 'cancelled'.
    const cancelTracker = createStatusNotificationTracker(path.join(tmpDir, 'notified_cancel.json'));
    const localCancel = new Map([
      ['DKN-4020', { id: 'DKN-4020', customerPhone: '919800004020', totalAmount: 10, status: 'PENDING' }],
    ]);
    const fakeLocalCancel = {
      getById: (id) => localCancel.get(id) || null,
      updateStatus: (id, status) => { const cur = localCancel.get(id); if (!cur) return null; cur.status = status; return cur; },
    };
    const cancelSock = makeFakeSock();
    const cancelBridge = createCloudStatusBridge({ localOrders: fakeLocalCancel, tracker: cancelTracker });
    await cancelBridge.processSnapshot({
      sock: cancelSock,
      rows: [{ external_id: 'DKN-4020', status: 'NEW', total: 10, customer_phone: '919800004020' }],
    });
    const cancelPoll = await cancelBridge.processSnapshot({
      sock: cancelSock,
      rows: [{ external_id: 'DKN-4020', status: 'CANCELLED', total: 10, customer_phone: '919800004020' }],
    });
    assert.equal(localCancel.get('DKN-4020').status, 'CANCELLED', 'cloud CANCELLED syncs locally');
    assert.equal(cancelPoll.notifiedCount, 1, 'cloud CANCELLED notifies the customer');
    assert.equal(cancelSock.sent.length, 1);
    assert.match(cancelSock.sent[0].text, /DKN-4020/);
    console.log('✓ 4: bridge mark-after-success, in-flight rollback, per-order isolation, cancelled sync+notify');
  }

  // 5. Persist-before-notify (M2) + POS cancel path (M3) through the routes.
  {
    dukanOrders.clear();
    const routeOrder = dukanOrders.createOrder({
      userId: 'owner-bridge',
      customerJid: '919812345678@s.whatsapp.net',
      customerPhone: '919812345678',
      customerName: 'Route Cust',
      deliveryAddress: '1 Bridge Lane',
      items: [{ name: 'Milk', quantity: 1, price: 30, total: 30 }],
      totalAmount: 30,
    });
    let mirrorResult = { ok: false, error: 'supabase down' };
    let cloudPersistResult = false;
    const notifyCalls = [];
    const sseEvents = [];
    const routeApp = express();
    routeApp.use(express.json());
    routeApp.use((req, _res, next) => { req.auth = { userId: 'owner-bridge', isOperator: false }; next(); });
    registerDukanOrderRoutes(routeApp, {
      getSock: () => makeFakeSock(),
      broadcastSSE: (e) => sseEvents.push(e),
      mirrorOrderQuietly: async () => mirrorResult,
      fetchCloudOrderByExternalId: async (externalId) => ({
        id: 'row-1',
        external_id: externalId,
        user_id: 'owner-bridge',
        status: 'NEW',
        total: 42,
        customer_phone: '919800009999',
        customer_name: 'Cloud Cust',
        customer: {},
        items: [],
        notes: '',
      }),
      updateCloudOrderStatusService: async () => cloudPersistResult,
      sendCustomerStatusOnce: async (args) => { notifyCalls.push(args); return { sent: true, text: 'notified' }; },
    });
    const srv = await new Promise((resolve) => { const s = routeApp.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${srv.address().port}`;
    const post = (path) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    try {
      // Local order, cloud mirror down: 502, no notify, no SSE, no local change.
      let res = await post(`/api/dukan/orders/${routeOrder.id}/accept`);
      assert.equal(res.status, 502, 'failed local mirror yields 502');
      assert.equal(notifyCalls.length, 0, 'customer is NOT notified before cloud persists');
      assert.equal(sseEvents.length, 0, 'no SSE before cloud persists');
      assert.equal(dukanOrders.getById(routeOrder.id).status, 'PENDING', 'local transition not applied on persist failure');

      // Mirror healthy: persist -> local transition -> notify, exactly once.
      mirrorResult = { ok: true };
      res = await post(`/api/dukan/orders/${routeOrder.id}/accept`);
      assert.equal(res.status, 200);
      assert.equal(dukanOrders.getById(routeOrder.id).status, 'ACCEPTED');
      assert.equal(notifyCalls.length, 1);
      assert.equal(notifyCalls[0].kind, 'accepted');
      assert.ok(sseEvents.length >= 1, 'SSE broadcasts after persist');

      // Cloud-only order: failed status PATCH -> 502 and no notify.
      notifyCalls.length = 0;
      cloudPersistResult = false;
      res = await post('/api/dukan/orders/MCP-9001/cancel');
      assert.equal(res.status, 502, 'failed cloud PATCH yields 502');
      assert.equal(notifyCalls.length, 0, 'cloud cancel does not notify on persist failure');

      // Cloud-only cancel path (M3): NEW -> CANCELLED persists then notifies
      // with the 'cancelled' kind.
      cloudPersistResult = true;
      res = await post('/api/dukan/orders/MCP-9001/cancel');
      assert.equal(res.status, 200, 'cloud NEW order can be cancelled via the backend path');
      assert.equal(notifyCalls.length, 1);
      assert.equal(notifyCalls[0].kind, 'cancelled');
      const body = await res.json();
      assert.equal(body.order.status, 'CANCELLED');
      console.log('✓ 5: persist-before-notify (502 + no notify on failure) and POS cancel path');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
      dukanOrders.clear();
    }
  }

  console.log('\n🎉 ALL ORDER PUSH & BAILEYS BRIDGE TESTS PASSED 🎉');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
