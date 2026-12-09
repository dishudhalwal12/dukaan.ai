import { dukanCatalog, getAliasesForName } from './dukanCatalog.js';

/**
 * Supabase access for the WhatsApp backend, over the REST API with the service
 * key (server-side only — never shipped to the browser).
 *
 * Two directions:
 *   READ  — the shop registry (business_profiles + a product-count tally) and a
 *           shop's own catalog (products), so the bot can route and price.
 *   WRITE — mirror a confirmed order into `orders` so the shopkeeper's app sees
 *           it, upserted on (user_id, external_id) so a re-send never duplicates.
 *
 * FAIL CLOSED: reads throw so the caller can refuse to order; the order mirror
 * returns { ok:false } and never throws, because a mirror failure must not lose
 * an order the shopkeeper already accepted.
 */

const REST_TIMEOUT_MS = 8000;

/** Supabase connection details, read from the environment on every call. */
export function cloudConfig(env = process.env) {
  const url = String(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(env.SUPABASE_SERVICE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SECRET_KEY || '').trim();
  return { url, key, configured: Boolean(url && key) };
}

/** 'configured' when the backend can reach Supabase, else 'unconfigured' (dev). */
export function registryStatus(env = process.env) {
  return cloudConfig(env).configured ? 'configured' : 'unconfigured';
}

export function isNewSupabaseApiKey(key) {
  return typeof key === 'string' && (key.startsWith('sb_secret_') || key.startsWith('sb_publishable_'));
}

async function restRequest(pathAndQuery, { method = 'GET', body, prefer, fetchImpl = globalThis.fetch, timeoutMs = REST_TIMEOUT_MS } = {}) {
  const { url, key } = cloudConfig();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = {
      apikey: key,
      // New Supabase secret/publishable keys (sb_secret_...) are not JWTs; Supabase rejects them as Bearer tokens.
      ...(isNewSupabaseApiKey(key) ? {} : { Authorization: `Bearer ${key}` }),
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    };
    const res = await fetchImpl(`${url}/rest/v1/${pathAndQuery}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (method === 'GET') return await res.json();
    // HEAD (exact-count probes): the count is in the Content-Range header,
    // there is no body to parse.
    if (method === 'HEAD') return res.headers || null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The shop registry: every owner who has a store location, with the size of
 * their catalog as a tie-break. Returns [] when Supabase is not configured (dev
 * fallback); throws when the request fails, so a partial outage never looks like
 * an empty registry.
 */
export async function fetchShopRows(opts = {}) {
  if (!cloudConfig().configured) return [];

  const rows = await restRequest(
    'business_profiles?select=user_id,store_name,store_lat,store_lng&store_lat=not.is.null&store_lng=not.is.null',
    opts
  );

  // Catalog size is a tie-break only: a failure here must not hide the shops.
  // Per-owner exact counts (L8) instead of scanning the whole products table:
  // the old `products?select=user_id` pulled every row (and silently capped
  // at PostgREST's 1,000-row limit, undercounting big catalogs). The owner
  // list is small, so one HEAD count query per distinct owner is both exact
  // and cheaper than transferring the table.
  const shopRows = Array.isArray(rows) ? rows : [];
  const ownerIds = [...new Set(shopRows.map((r) => r?.user_id).filter(Boolean))];
  const counts = {};
  await Promise.all(ownerIds.map(async (ownerId) => {
    try {
      const headers = await restRequest(
        `products?select=user_id&user_id=eq.${encodeURIComponent(ownerId)}`,
        { ...opts, method: 'HEAD', prefer: 'count=exact' }
      );
      const contentRange = typeof headers?.get === 'function' ? headers.get('content-range') : null;
      // PostgREST reports "0-0/<count>" (or "*/<count>" for an empty range).
      const total = /\/(\d+)$/.exec(String(contentRange || '').trim())?.[1];
      counts[ownerId] = total === undefined ? 0 : Number(total) || 0;
    } catch (e) {
      console.warn(`[Cloud] Could not count products for owner ${ownerId}:`, e.message);
      counts[ownerId] = 0;
    }
  }));

  return shopRows.map((r) => ({ ...r, product_count: counts[r.user_id] || 0 }));
}

/** Maps a Supabase `products` row to the bot's product shape. */
export function toBotProduct(row) {
  if (!row || typeof row !== 'object') return null;
  const name = String(row.name || '').trim();
  if (!name) return null;
  return {
    id: String(row.external_id || row.id || name),
    name,
    category: row.attributes?.category || row.category || 'General',
    price: typeof row.price === 'number' ? row.price : (parseFloat(String(row.price || '').replace(/[^\d.]/g, '')) || 0),
    unit: row.stock_unit || row.unit || 'unit',
    inStock: row.stock == null ? row.inStock !== false : Number(row.stock) > 0,
    keywords: getAliasesForName(name),
  };
}

/**
 * One shop's catalog, keyed by its owner id.
 * Without Supabase configured, the single local shop uses the global catalog.
 */
export async function loadShopCatalog(userId, opts = {}) {
  if (!userId) return [];
  if (!cloudConfig().configured) return dukanCatalog.getAll();

  const rows = await restRequest(
    `products?select=external_id,name,price,stock,stock_unit,attributes&user_id=eq.${encodeURIComponent(userId)}`,
    opts
  );
  return (Array.isArray(rows) ? rows : []).map(toBotProduct).filter(Boolean);
}

/** The engine's order status → the shopkeeper app's status vocabulary. */
const STATUS_MAP = {
  PENDING: 'NEW',
  ACCEPTED: 'PREPARING',
  OUT_FOR_DELIVERY: 'READY_FOR_PICKUP',
  DELIVERED: 'COMPLETED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
};

export function mapOrderStatus(status) {
  return STATUS_MAP[String(status || 'PENDING').toUpperCase()] || 'NEW';
}

/** The schema only allows COD or UPI. */
export function mapPaymentMethod(order) {
  return /upi/i.test(String(order?.notes || '')) ? 'UPI' : 'COD';
}

/**
 * Builds the `orders` row for the shopkeeper app. The `customer` JSONB carries
 * both a nested location and flat coordinates, which is what the app's order
 * normaliser and details modal read.
 */
export function buildOrderRow(order) {
  const loc = (order && order.location) || {};
  const latitude = Number.isFinite(loc.latitude) ? loc.latitude : Number.isFinite(loc.lat) ? loc.lat : null;
  const longitude = Number.isFinite(loc.longitude) ? loc.longitude : Number.isFinite(loc.lng) ? loc.lng : null;

  return {
    user_id: order?.userId ?? null,
    external_id: order?.id ?? null,
    status: mapOrderStatus(order?.status),
    total: Number(order?.totalAmount) || 0,
    payment_method: mapPaymentMethod(order),
    customer: {
      name: order?.customerName || 'Customer',
      whatsappNumber: order?.customerPhone || '',
      address: order?.deliveryAddress || '',
      location: { latitude, longitude, mapsUrl: loc.mapsUrl || null },
      latitude,
      longitude,
    },
    items: Array.isArray(order?.items) ? order.items : [],
    // Flat copies of the customer fields, for dashboards that read a column rather
    // than digging into the JSONB (the client writer fills the same four).
    customer_phone: order?.customerPhone || null,
    customer_name: order?.customerName || 'Customer',
    delivery_address: order?.deliveryAddress || null,
    notes: order?.notes ?? null,
  };
}

/**
 * Mirrors one order into Supabase, upserting on (user_id, external_id).
 * @returns {Promise<{ok:boolean, error?:string, skipped?:boolean}>}
 *   Never throws.
 */
export async function mirrorOrder(order, { fetchImpl = globalThis.fetch, timeoutMs = REST_TIMEOUT_MS } = {}) {
  try {
    const { configured } = cloudConfig();
    if (!configured) return { ok: false, skipped: true, error: 'Supabase is not configured' };
    if (!order?.userId) return { ok: false, error: 'order has no owner' };
    if (!order?.id) return { ok: false, error: 'order has no id' };

    const row = buildOrderRow(order);
    try {
      await restRequest('orders?on_conflict=user_id,external_id', {
        method: 'POST',
        body: row,
        prefer: 'resolution=merge-duplicates,return=minimal',
        fetchImpl,
        timeoutMs,
      });
      return { ok: true };
    } catch (e) {
      // An older deployed table may carry only the JSONB and the base columns; the
      // optional flat columns then fail the whole upsert. Retry without them so the
      // order is saved rather than dropped.
      const { customer_phone, customer_name, delivery_address, notes, ...baseRow } = row;
      try {
        await restRequest('orders?on_conflict=user_id,external_id', {
          method: 'POST',
          body: baseRow,
          prefer: 'resolution=merge-duplicates,return=minimal',
          fetchImpl,
          timeoutMs,
        });
        return { ok: true };
      } catch (inner) {
        return { ok: false, error: inner.message };
      }
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

export async function fetchRecentOrdersForBridge(limit = 100, opts = {}) {
  try {
    if (!cloudConfig().configured) return null;
    return await restRequest(
      `orders?select=external_id,user_id,status,total,payment_method,customer,customer_phone,customer_name,items,notes,created_at,updated_at&order=updated_at.desc&limit=${limit}`,
      opts
    );
  } catch {
    return null;
  }
}

export async function verifyOwnerHasBusinessProfile(userId, opts = {}) {
  try {
    if (!cloudConfig().configured || !userId) return null;
    const rows = await restRequest(
      `business_profiles?select=user_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
      opts
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return null;
  }
}

export async function fetchCloudOrderByExternalId(externalId, opts = {}) {
  try {
    const { userId = null, isOperator = false, ...restOpts } = opts;
    if (!cloudConfig().configured || !externalId) return null;
    if (!isOperator && !userId) return null;
    const ownerFilter = isOperator ? '' : `&user_id=eq.${encodeURIComponent(userId)}`;
    const rows = await restRequest(
      `orders?select=id,external_id,user_id,status,total,payment_method,customer,customer_phone,customer_name,items,notes,created_at,updated_at&external_id=eq.${encodeURIComponent(externalId)}${ownerFilter}&order=created_at.desc&limit=1`,
      restOpts
    );
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  } catch {
    return null;
  }
}

export async function updateCloudOrderStatusService(externalId, status, notesPatch, opts = {}) {
  try {
    const { userId = null, isOperator = false, rowId = null, ...restOpts } = opts;
    if (!cloudConfig().configured || !externalId || !status) return false;
    if (!isOperator && !userId) return false;
    const ownerFilter = userId ? `&user_id=eq.${encodeURIComponent(userId)}` : '';
    const rowFilter = rowId ? `&id=eq.${encodeURIComponent(rowId)}` : '';
    const body = {
      status,
      updated_at: new Date().toISOString(),
      ...(notesPatch !== undefined ? { notes: notesPatch } : {}),
    };
    await restRequest(`orders?external_id=eq.${encodeURIComponent(externalId)}${ownerFilter}${rowFilter}`, {
      method: 'PATCH',
      body,
      prefer: 'return=minimal',
      ...restOpts,
    });
    return true;
  } catch {
    return false;
  }
}
