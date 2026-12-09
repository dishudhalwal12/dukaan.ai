import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteJson, atomicWriteText, readJsonWithBackup } from './atomicJson.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, 'store');
// Tests point this at a throwaway file so a run never rewrites the live store.
// Read once at import time, so the env must be set before this module loads.
const ORDERS_FILE = process.env.DUKAN_ORDERS_FILE
  ? path.resolve(process.env.DUKAN_ORDERS_FILE)
  : path.join(DATA_DIR, 'orders.json');
// Monotonic order-ID floor, kept next to the orders file: it records the
// NEXT number to hand out, so an ID is never reused even if orders.json is
// truncated back to an older .bak (or wiped) where the max surviving ID is
// lower than an ID already issued.
const SEQ_FILE = `${ORDERS_FILE}.seq`;

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

let orders = [];

/** Local part of a JID (before '@'). Linear scan; see dukanBot.js. */
function stripAtDomain(value) {
  const s = String(value ?? '');
  const at = s.indexOf('@');
  return at === -1 ? s : s.slice(0, at);
}

const FINAL_STATUSES = ['DELIVERED', 'COMPLETED', 'REJECTED', 'CANCELLED'];

// Status vocabulary comes in equivalent pairs across the two writers: the
// bot engine uses PENDING/ACCEPTED/OUT_FOR_DELIVERY, the shopkeeper app and
// Supabase use NEW/PREPARING/READY_FOR_PICKUP for the same states. Every
// action must accept both spellings or a cloud-source order stuck in `NEW`
// could never be accepted/rejected here. Final statuses stay final for all
// actions (enforced in canTransitionOrder below).
const ORDER_ACTION_ALLOWED_FROM = {
  accept: new Set(['PENDING', 'NEW']),
  ready: new Set(['ACCEPTED', 'PREPARING']),
  delivered: new Set(['OUT_FOR_DELIVERY', 'READY_FOR_PICKUP']),
  reject: new Set(['PENDING', 'NEW', 'ACCEPTED', 'PREPARING']),
  // Shopkeeper-initiated cancel (routes/dukanOrders.js): any non-final order.
  // This is deliberately wider than cancelOrderByCustomer below, which is the
  // CUSTOMER cancelling their own not-yet-accepted order and stays PENDING-only.
  cancel: new Set(['PENDING', 'NEW', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'READY_FOR_PICKUP']),
};

export function isFinalStatus(status) {
  return FINAL_STATUSES.includes(String(status || '').toUpperCase());
}

export function canTransitionOrder(currentStatus, actionKey) {
  const current = String(currentStatus || '').toUpperCase();
  if (!current || isFinalStatus(current)) return false;
  const allowedFrom = ORDER_ACTION_ALLOWED_FROM[actionKey];
  return Boolean(allowedFrom && allowedFrom.has(current));
}

// Load fail-closed: a missing file is a fresh install ([]), a corrupt file
// recovers from the .bak copy, and if that is unusable too this throws at
// import rather than silently starting from zero orders.
orders = readJsonWithBackup(ORDERS_FILE, () => [], (v) => Array.isArray(v));

function saveOrders() {
  try {
    atomicWriteJson(ORDERS_FILE, orders);
  } catch (err) {
    console.error('Failed to save orders:', err.message);
  }
}

function maxExistingOrderNum() {
  let maxNum = 1000;
  for (const o of orders) {
    if (o.id && o.id.startsWith('DKN-')) {
      const num = parseInt(o.id.slice('DKN-'.length), 10);
      if (!isNaN(num) && num > maxNum) {
        maxNum = num;
      }
    }
  }
  return maxNum;
}

// The on-disk sequence floor (next number to hand out), or null when it is
// missing/corrupt. Anything other than a clean positive integer is reported
// loudly and the caller falls back to max-existing + 1.
function readSeqFloor() {
  try {
    const raw = fs.readFileSync(SEQ_FILE, 'utf8');
    const num = parseInt(String(raw).trim(), 10);
    if (Number.isFinite(num) && num > 0) return num;
    console.error(
      `[dukanOrders] Order sequence file ${SEQ_FILE} is corrupt (content: ${JSON.stringify(String(raw).slice(0, 40))}); ` +
      'falling back to max existing order id + 1. An ID already handed out may be reused if it is in neither file.'
    );
    return null;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // Normal on a genuinely new install; worth a loud warning only when
      // orders already exist (i.e. the floor file was lost, not never made).
      if (orders.length > 0) {
        console.warn(
          `[dukanOrders] Order sequence file ${SEQ_FILE} is missing but ${orders.length} order(s) exist; ` +
          'falling back to max existing order id + 1.'
        );
      }
      return null;
    }
    console.error(
      `[dukanOrders] Could not read order sequence file ${SEQ_FILE}: ${err.message}; ` +
      'falling back to max existing order id + 1.'
    );
    return null;
  }
}

function persistSeqFloor(nextNum) {
  try {
    atomicWriteText(SEQ_FILE, `${nextNum}\n`);
  } catch (err) {
    console.error('Failed to persist order sequence floor:', err.message);
  }
}

// Monotonic floor for the next order number: never below the on-disk
// sequence, never at or below any surviving order, never below 1001. This
// only ever moves forward — clear() deliberately does not reset it.
let nextOrderNum = Math.max(readSeqFloor() || 0, maxExistingOrderNum() + 1, 1001);

function getNextOrderId() {
  return `DKN-${Math.max(nextOrderNum, maxExistingOrderNum() + 1, 1001)}`;
}

function allocateOrderId() {
  const num = Math.max(nextOrderNum, maxExistingOrderNum() + 1, 1001);
  nextOrderNum = num + 1;
  // Advance the on-disk floor BEFORE the order itself is saved: a crash in
  // between wastes one number (a harmless gap) instead of reusing an ID
  // that was already handed to a customer.
  persistSeqFloor(nextOrderNum);
  return `DKN-${num}`;
}

export const dukanOrders = {
  getAll() {
    // Raw, unscoped view. The merchant app never calls this — it is the
    // operator console's explicit opt-in (see the server's ?scope=all).
    return [...orders].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  },

  /**
   * Orders belonging to one account. Rows with no owner (or a different owner)
   * are never returned, so a fresh account cannot inherit another shop's orders.
   * A missing/blank owner short-circuits to [] rather than falling back to "all".
   */
  getByOwner(userId) {
    if (typeof userId !== 'string' || userId.trim() === '') return [];
    return [...orders]
      .filter(o => o.userId === userId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  },

  getById(id) {
    return orders.find(o => o.id === id);
  },

  getPending() {
    return orders.filter(o => o.status === 'PENDING');
  },

  createOrder({ customerJid, customerPhone, customerName, deliveryAddress, items, totalAmount, notes, location, userId }) {
    const orderId = allocateOrderId();

    const newOrder = {
      id: orderId,
      // The account this order belongs to. Null when the fulfilling shop could
      // not be resolved — such an order is deliberately visible to no one
      // rather than to everyone.
      userId: userId || null,
      customerJid,
      customerPhone: customerPhone || (customerJid ? stripAtDomain(customerJid) : ''),
      customerName: customerName || 'Customer',
      deliveryAddress: deliveryAddress || 'Address not provided',
      location: location || null,
      items: items || [],
      totalAmount: Number(totalAmount) || 0,
      status: 'PENDING', // PENDING | ACCEPTED | PREPARING | OUT_FOR_DELIVERY | DELIVERED | REJECTED
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      notes: notes || '',
    };

    orders.unshift(newOrder);
    saveOrders();
    return newOrder;
  },

  getById(id) {
    return orders.find(o => o.id === id) || null;
  },

  isFinalStatus(status) {
    return isFinalStatus(status);
  },

  updateStatus(id, newStatus, extra = {}) {
    const order = orders.find(o => o.id === id);
    if (!order) return null;
    // A terminal order is immutable. Without this, a stale browser tab could
    // reject an order the shopkeeper already delivered.
    if (isFinalStatus(order.status)) return null;

    order.status = newStatus;
    order.updatedAt = new Date().toISOString();
    if (extra.notes) order.notes = extra.notes;
    if (extra.rejectReason) order.rejectReason = extra.rejectReason;

    saveOrders();
    return order;
  },

  getLatestByCustomer(customerPhoneOrJid) {
    const clean = stripAtDomain(customerPhoneOrJid || '').replace(/:\d+/, '');
    return orders.find(o => 
      (o.customerJid && o.customerJid.includes(clean)) ||
      (o.customerPhone && o.customerPhone.includes(clean))
    );
  },

  cancelOrderByCustomer(customerPhoneOrJid) {
    // Exact identity match (H-B2): the old substring test matched ANY order
    // when the candidate was '' (every string includes '') and let a short
    // suffix cancel a stranger's order. Normalize both sides to digits,
    // require at least 10, and compare the last 10 exactly so country-code
    // spelling differences (with/without `91`) still match the same customer
    // while partial numbers never do. The JID side is stripped of its
    // `@domain` and `:device` parts first so a device suffix can't pollute
    // the digit string.
    const digitsOf = (value) => String(value || '').split('@')[0].split(':')[0].replace(/\D/g, '');
    const candidate = digitsOf(customerPhoneOrJid);
    if (candidate.length < 10) return null;
    const candidateLast10 = candidate.slice(-10);
    const matches = (value) => {
      const digits = digitsOf(value);
      return digits.length >= 10 && digits.slice(-10) === candidateLast10;
    };
    // Only a not-yet-accepted order is customer-cancellable (the MCP contract
    // is pre-accept only): once the shop accepted it, the customer cannot
    // pull it back here. ACCEPTED and beyond (and any final status) refuse.
    const active = orders.find(o =>
      String(o.status || '').toUpperCase() === 'PENDING' &&
      (matches(o.customerPhone) || matches(o.customerJid))
    );
    if (!active) return null;
    active.status = 'CANCELLED';
    active.updatedAt = new Date().toISOString();
    active.rejectReason = 'Cancelled by customer';
    saveOrders();
    return active;
  },

  // Re-writes the in-memory orders to disk (see store.flush). Every mutation
  // already saves synchronously; this is the explicit shutdown flush point.
  flush() {
    saveOrders();
  },

  // NOTE: intentionally does NOT reset the order-ID sequence floor. IDs must
  // never be reused, even after the order list is wiped.
  clear() {
    orders = [];
    saveOrders();
  }
};

/**
 * What a request is allowed to read.
 *
 * `scope=all` is the operator console's explicit cross-shop view; every other
 * request is scoped to the account it names. An unnamed request is served
 * nothing rather than everything.
 */
export function selectOrders({ scope, userId } = {}) {
  return scope === 'all' ? dukanOrders.getAll() : dukanOrders.getByOwner(userId);
}

/**
 * The selector a request is entitled to, derived ONLY from the verified token.
 *
 * `?userId=` used to be trusted outright, so any caller could name any shop and
 * read its orders. The owner now comes from `req.auth` (set by apiAuth.js once
 * Supabase has verified the access token), and `?scope=all` — the operator's
 * cross-shop view — is honoured only for a requester who really is an operator.
 * An anonymous request names nobody and is therefore served nothing.
 */
export function ordersQueryFor(req = {}) {
  const auth = req.auth || {};
  const wantsAll = Boolean(req.query && req.query.scope === 'all');
  return {
    scope: wantsAll && auth.isOperator ? 'all' : undefined,
    userId: auth.userId,
  };
}
