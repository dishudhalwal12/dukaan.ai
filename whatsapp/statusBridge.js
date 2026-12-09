import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { notifyCustomer } from './orderNotifications.js';
import { atomicWriteJson, readJsonWithBackup } from './atomicJson.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BRIDGE_FILE = path.resolve(__dirname, 'store', 'notified_statuses.json');

export function statusToNotificationKind(status) {
  const norm = String(status || '').trim().toUpperCase();
  if (norm === 'ACCEPTED' || norm === 'PREPARING') return 'accepted';
  if (norm === 'OUT_FOR_DELIVERY' || norm === 'READY_FOR_PICKUP') return 'atPickup';
  if (norm === 'DELIVERED' || norm === 'COMPLETED') return 'delivered';
  if (norm === 'REJECTED') return 'rejected';
  return null;
}

export function statusToEngineStatus(status) {
  const norm = String(status || '').trim().toUpperCase();
  if (norm === 'PREPARING' || norm === 'ACCEPTED') return 'ACCEPTED';
  if (norm === 'READY_FOR_PICKUP' || norm === 'OUT_FOR_DELIVERY') return 'OUT_FOR_DELIVERY';
  if (norm === 'COMPLETED' || norm === 'DELIVERED') return 'DELIVERED';
  if (norm === 'REJECTED') return 'REJECTED';
  if (norm === 'CANCELLED') return 'CANCELLED';
  return 'PENDING';
}

const isValidBridgeState = (v) =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v) &&
  Boolean(v.notified) && typeof v.notified === 'object' && !Array.isArray(v.notified);

export function createStatusNotificationTracker(filePath = process.env.DUKAN_STATUS_BRIDGE_FILE || DEFAULT_BRIDGE_FILE) {
  // Missing file = fresh dedupe state. Corrupt file recovers from the .bak
  // copy; if that is unusable too, readJsonWithBackup throws — failing
  // closed here rather than losing every dedupe record and re-notifying
  // customers about old status changes.
  let state = { notified: {} };
  if (filePath) {
    state = readJsonWithBackup(filePath, () => ({ notified: {} }), isValidBridgeState);
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const keys = Object.keys(state.notified);
      if (keys.length > 2000) {
        const trimmed = {};
        for (const k of keys.slice(-1500)) trimmed[k] = state.notified[k];
        state.notified = trimmed;
      }
      atomicWriteJson(filePath, state);
    } catch (err) {
      console.warn('[StatusBridge] Failed to persist notified state:', err?.message || err);
    }
  }

  return {
    keyFor(orderId, kind) {
      return `${String(orderId || '').trim()}:${String(kind || '').trim()}`;
    },
    hasNotified(orderId, kind) {
      return Boolean(state.notified[this.keyFor(orderId, kind)]);
    },
    markNotified(orderId, kind) {
      state.notified[this.keyFor(orderId, kind)] = new Date().toISOString();
      persist();
    },
  };
}

export const defaultStatusTracker = createStatusNotificationTracker();

/**
 * Dispatches the WhatsApp customer status update once per (order.id, kind).
 * Falls back to looking up localOrder by id when `order.customerJid` is missing
 * on cloud-synced rows.
 */
export async function sendCustomerStatusOnce({
  sock,
  order,
  kind,
  extra = {},
  localOrders = null,
  notifyFn = notifyCustomer,
  tracker = defaultStatusTracker,
} = {}) {
  if (!order || !order.id || !kind) return { sent: false, skipped: 'invalid_args' };
  if (tracker.hasNotified(order.id, kind)) {
    return { sent: false, duplicate: true };
  }
  if (!sock) {
    return { sent: false, skipped: 'socket_unavailable' };
  }

  const localMatch = localOrders?.getById ? localOrders.getById(order.id) : null;
  const resolvedOrder = localMatch
    ? {
        ...order,
        customerJid: order.customerJid || localMatch.customerJid,
        customerPhone: order.customerPhone || localMatch.customerPhone,
        customer: order.customer || localMatch.customer,
        totalAmount: order.totalAmount ?? localMatch.totalAmount ?? order.total,
      }
    : order;

  const text = await notifyFn(sock, resolvedOrder, kind, extra);
  if (!text) {
    return { sent: false, skipped: 'no_recipient_or_text' };
  }

  tracker.markNotified(order.id, kind);
  return { sent: true, text };
}

/**
 * Watches Supabase `orders` rows for mobile/cloud status changes and new cloud
 * orders (`MCP-`) so the customer still receives Baileys WhatsApp messages even
 * if the POS phone wrote directly to Supabase while the local tunnel was offline.
 */
export function createCloudStatusBridge({
  localOrders = null,
  tracker = defaultStatusTracker,
  notifyFn = notifyCustomer,
  onNewOrderPush = null,
  onOrderUpdated = null,
} = {}) {
  let seeded = false;
  const lastStatusByOrderId = new Map();
  const knownCloudOrderIds = new Set();

  function normalizeCloudOrder(row) {
    const customerObj = row?.customer && typeof row.customer === 'object' ? row.customer : {};
    const phone = String(row?.customer_phone || customerObj.whatsappNumber || '').replace(/\D/g, '');
    return {
      id: String(row?.external_id || row?.id || ''),
      userId: row?.user_id || null,
      customerPhone: phone,
      customerName: row?.customer_name || customerObj.name || 'Customer',
      customer: customerObj,
      totalAmount: Number(row?.total) || 0,
      items: Array.isArray(row?.items) ? row.items : [],
      status: statusToEngineStatus(row?.status),
      rawStatus: String(row?.status || ''),
      notes: row?.notes || '',
      createdAt: row?.created_at || new Date().toISOString(),
    };
  }

  async function processSnapshot({ rows = [], sock = null } = {}) {
    if (!Array.isArray(rows)) return { notifiedCount: 0, pushedCount: 0 };
    let notifiedCount = 0;
    let pushedCount = 0;

    if (!seeded) {
      seeded = true;
      for (const row of rows) {
        const orderId = String(row?.external_id || '');
        if (!orderId) continue;
        knownCloudOrderIds.add(orderId);
        lastStatusByOrderId.set(orderId, String(row?.status || '').toUpperCase());
      }
      return { notifiedCount, pushedCount, seeded: true };
    }

    for (const row of rows) {
      const orderId = String(row?.external_id || '');
      if (!orderId) continue;

      const currRawStatus = String(row?.status || '').toUpperCase();
      const normalized = normalizeCloudOrder(row);

      if (!knownCloudOrderIds.has(orderId)) {
        knownCloudOrderIds.add(orderId);
        if (onNewOrderPush && (currRawStatus === 'NEW' || currRawStatus === 'PENDING')) {
          const localExists = localOrders?.getById ? Boolean(localOrders.getById(orderId)) : false;
          if (!localExists) {
            pushedCount += 1;
            await Promise.resolve(onNewOrderPush(normalized)).catch(() => {});
          }
        }
      }

      const prevRawStatus = lastStatusByOrderId.get(orderId);
      lastStatusByOrderId.set(orderId, currRawStatus);

      if (!prevRawStatus || prevRawStatus === currRawStatus) continue;

      const kind = statusToNotificationKind(currRawStatus);
      if (!kind) continue;

      if (localOrders?.getById && localOrders?.updateStatus) {
        const localExisting = localOrders.getById(orderId);
        if (localExisting && localExisting.status !== normalized.status) {
          localOrders.updateStatus(orderId, normalized.status, {
            ...(kind === 'rejected' ? { rejectReason: row?.notes || 'Rejected by store' } : {}),
          });
        }
      }

      const res = await sendCustomerStatusOnce({
        sock,
        order: normalized,
        kind,
        extra: kind === 'rejected' ? { reason: row?.notes || undefined } : {},
        localOrders,
        notifyFn,
        tracker,
      });

      if (res.sent) {
        notifiedCount += 1;
        if (onOrderUpdated) {
          const updatedLocal = localOrders?.getById ? localOrders.getById(orderId) : normalized;
          onOrderUpdated(updatedLocal || normalized);
        }
      }
    }

    return { notifiedCount, pushedCount, seeded: false };
  }

  return { processSnapshot };
}
