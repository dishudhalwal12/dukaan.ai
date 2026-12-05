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
} from './statusBridge.js';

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

  console.log('\n🎉 ALL ORDER PUSH & BAILEYS BRIDGE TESTS PASSED 🎉');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
