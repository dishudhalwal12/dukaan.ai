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
  if (norm === 'CANCELLED') return 'cancelled';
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

  // In-flight claims live only in memory (never persisted): they stop two
  // concurrent sends for the same (order, kind) from both passing the
  // dedupe check while the first send is still awaiting the socket. A claim
  // is rolled back if the send fails, so a later poll can retry; only a
  // committed markNotified is persisted.
  const inFlight = new Set();

  return {
    keyFor(orderId, kind) {
      return `${String(orderId || '').trim()}:${String(kind || '').trim()}`;
    },
    hasNotified(orderId, kind) {
      const key = this.keyFor(orderId, kind);
      return Boolean(state.notified[key]) || inFlight.has(key);
    },
    tryMarkInFlight(orderId, kind) {
      const key = this.keyFor(orderId, kind);
      if (state.notified[key] || inFlight.has(key)) return false;
      inFlight.add(key);
      return true;
    },
    isInFlight(orderId, kind) {
      return inFlight.has(this.keyFor(orderId, kind));
    },
    rollbackInFlight(orderId, kind) {
      inFlight.delete(this.keyFor(orderId, kind));
    },
    markNotified(orderId, kind) {
      const key = this.keyFor(orderId, kind);
      state.notified[key] = new Date().toISOString();
      inFlight.delete(key);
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

  // Claim the (order, kind) slot BEFORE awaiting the send so a concurrent
  // caller cannot also pass the dedupe check and double-send (TOCTOU). The
  // persisted dedupe mark is still written only after a successful send;
  // any failure rolls the claim back so the next poll can retry. Trackers
  // without the in-flight API (older/test fakes) fall back to mark-after-send.
  const claimed =
    typeof tracker.tryMarkInFlight === 'function'
      ? tracker.tryMarkInFlight(order.id, kind)
      : false;
  if (typeof tracker.tryMarkInFlight === 'function' && !claimed) {
    return { sent: false, duplicate: true };
  }
  const rollback = () => {
    if (claimed && typeof tracker.rollbackInFlight === 'function') {
      tracker.rollbackInFlight(order.id, kind);
    }
  };

  let text;
  try {
    text = await notifyFn(sock, resolvedOrder, kind, extra);
  } catch (err) {
    rollback();
    throw err;
  }
  if (!text) {
    rollback();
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

      // Per-order isolation: a throw while handling one order (socket send,
      // local sync, callbacks) must never abort the rest of the snapshot.
      try {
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
        if (!prevRawStatus) {
          // First sighting after seeding: baseline only, never notify.
          lastStatusByOrderId.set(orderId, currRawStatus);
          continue;
        }
        if (prevRawStatus === currRawStatus) continue;

        const kind = statusToNotificationKind(currRawStatus);

        // Sync the local order BEFORE the no-kind early continue, so a cloud
        // CANCELLED (or any status without a customer message) still lands
        // locally instead of resurrecting on the next poll.
        if (localOrders?.getById && localOrders?.updateStatus) {
          const localExisting = localOrders.getById(orderId);
          if (localExisting && localExisting.status !== normalized.status) {
            localOrders.updateStatus(orderId, normalized.status, {
              ...(currRawStatus === 'REJECTED' ? { rejectReason: row?.notes || 'Rejected by store' } : {}),
              ...(currRawStatus === 'CANCELLED' ? { rejectReason: row?.notes || 'Cancelled' } : {}),
            });
          }
        }

        if (!kind) {
          // No customer message exists for this status, so there is nothing
          // to retry: advancing here is safe and stops re-syncing every poll.
          lastStatusByOrderId.set(orderId, currRawStatus);
          continue;
        }

        let res;
        try {
          res = await sendCustomerStatusOnce({
            sock,
            order: normalized,
            kind,
            extra: kind === 'rejected' ? { reason: row?.notes || undefined } : {},
            localOrders,
            notifyFn,
            tracker,
          });
        } catch (sendErr) {
          // Do NOT advance lastStatusByOrderId: the next poll must retry this
          // transition instead of treating it as already handled.
          console.warn(`[StatusBridge] Customer notify failed for ${orderId} (${kind}): ${sendErr?.message || sendErr}`);
          continue;
        }

        if (res.sent) {
          lastStatusByOrderId.set(orderId, currRawStatus);
          notifiedCount += 1;
          if (onOrderUpdated) {
            try {
              const updatedLocal = localOrders?.getById ? localOrders.getById(orderId) : normalized;
              onOrderUpdated(updatedLocal || normalized);
            } catch (cbErr) {
              console.warn(`[StatusBridge] onOrderUpdated failed for ${orderId}: ${cbErr?.message || cbErr}`);
            }
          }
        } else if (res.duplicate) {
          // Already notified (e.g. by the direct route): handled, advance.
          lastStatusByOrderId.set(orderId, currRawStatus);
        }
        // Skipped (socket unavailable / no recipient): leave the marker
        // unadvanced so a later poll retries instead of losing the update.
      } catch (perOrderErr) {
        console.warn(`[StatusBridge] Skipping order ${orderId}: ${perOrderErr?.message || perOrderErr}`);
        continue;
      }
    }

    return { notifiedCount, pushedCount, seeded: false };
  }

  return { processSnapshot };
}
