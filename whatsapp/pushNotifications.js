import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudConfig, isNewSupabaseApiKey } from './dukanCloud.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

let cachedMessaging = undefined;
// After a real initialization failure (file present but unusable) don't
// re-attempt and re-warn on every order: back off briefly, then allow the
// next push to retry. A merely *missing* file gets no backoff at all.
let firebaseRetryAfterMs = 0;
let firebaseWarnedMissing = false;

function firebaseServiceAccountPath(env = process.env) {
  const saRaw = (env.FIREBASE_SERVICE_ACCOUNT_PATH || './.secrets/firebase-admin.json').trim();
  return path.isAbsolute(saRaw) ? saRaw : path.resolve(ROOT_DIR, saRaw);
}

async function getFirebaseMessaging() {
  // Success is cached forever, as before.
  if (cachedMessaging) return cachedMessaging;
  const saPath = firebaseServiceAccountPath();
  if (cachedMessaging === null) {
    // A previous attempt failed/was missing (L7): it used to poison the
    // cache for the life of the process, so installing the service-account
    // file after boot never enabled push. Re-check existence cheaply on
    // every call and retry init when the file has appeared.
    if (!fs.existsSync(saPath)) return null;
    if (Date.now() < firebaseRetryAfterMs) return null;
  }
  try {
    if (!fs.existsSync(saPath)) {
      cachedMessaging = null;
      if (!firebaseWarnedMissing) {
        firebaseWarnedMissing = true;
        console.warn(`[Push] Firebase service account not found at ${saPath}; push disabled until it appears.`);
      }
      return null;
    }
    const serviceAccount = JSON.parse(fs.readFileSync(saPath, 'utf8'));
    const [{ initializeApp, cert, getApps }, { getMessaging }] = await Promise.all([
      import('firebase-admin/app'),
      import('firebase-admin/messaging'),
    ]);
    const app = getApps().length > 0 ? getApps()[0] : initializeApp({ credential: cert(serviceAccount) });
    cachedMessaging = getMessaging(app);
    firebaseRetryAfterMs = 0;
    return cachedMessaging;
  } catch (err) {
    console.warn('[Push] Firebase Admin initialization skipped:', err?.message || err);
    cachedMessaging = null;
    firebaseRetryAfterMs = Date.now() + 60_000;
    return null;
  }
}

export function buildNewOrderPushPayload({ tokens = [], order = {} } = {}) {
  const customerName = order.customer?.name || order.customerName || 'Customer';
  const items = Array.isArray(order.items) ? order.items : [];
  const summaryParts = items.slice(0, 2).map((item) => {
    const qty = Number(item.quantity) || 1;
    const name = String(item.name || 'Item').trim();
    return `${qty}x ${name}`;
  });
  if (items.length > 2) {
    summaryParts.push(`+${items.length - 2} more`);
  }
  const itemSummary = summaryParts.length > 0 ? summaryParts.join(', ') : `Order #${order.id || ''}`;
  const total = Number(order.totalAmount ?? order.total ?? 0);
  const orderId = String(order.id || '');

  return {
    tokens,
    notification: {
      title: `New Order · ${customerName}`,
      body: `${itemSummary} · ₹${total}`,
    },
    android: {
      priority: 'high',
      notification: {
        channelId: 'dukaan_orders_v3',
        icon: 'ic_stat_dukaan',
        color: '#000000',
        sound: 'dukaan_order_chime',
        visibility: 'public',
        notificationPriority: 'PRIORITY_MAX',
      },
    },
    data: {
      type: 'new_order',
      tab: 'orders',
      orderId,
    },
  };
}

async function supabaseRest(queryPath, { method = 'GET', body, fetchImpl = globalThis.fetch } = {}) {
  const { url, key, configured } = cloudConfig();
  if (!configured) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const headers = {
      apikey: key,
      ...(isNewSupabaseApiKey(key) ? {} : { Authorization: `Bearer ${key}` }),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    const res = await fetchImpl(`${url}/rest/v1/${queryPath}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    if (method === 'GET') return await res.json();
    return true;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchMerchantPushTokens(userId, { fetchImpl = globalThis.fetch } = {}) {
  if (!userId) return [];
  const tokens = new Set();

  const pushRows = await supabaseRest(
    `user_push_tokens?select=fcm_token,is_active&user_id=eq.${encodeURIComponent(userId)}&is_active=eq.true`,
    { fetchImpl }
  );
  if (Array.isArray(pushRows)) {
    for (const row of pushRows) {
      const tok = String(row?.fcm_token || '').trim();
      if (tok) tokens.add(tok);
    }
  }

  const prefRows = await supabaseRest(
    `merchant_preferences?select=extra&user_id=eq.${encodeURIComponent(userId)}`,
    { fetchImpl }
  );
  if (Array.isArray(prefRows)) {
    for (const row of prefRows) {
      const tok = String(row?.extra?.fcm_token || '').trim();
      if (tok) tokens.add(tok);
    }
  }

  return [...tokens];
}

export async function sendNewOrderPush(
  order,
  { messagingImpl = null, fetchImpl = globalThis.fetch, tokens: explicitTokens = null } = {}
) {
  try {
    if (!order || !order.id) return { ok: false, sent: 0, failed: 0, skippedReason: 'missing_order' };
    if (!explicitTokens && !order.userId) {
      return { ok: false, sent: 0, failed: 0, skippedReason: 'missing_owner' };
    }

    const tokens = Array.isArray(explicitTokens)
      ? explicitTokens.filter(Boolean)
      : await fetchMerchantPushTokens(order.userId, { fetchImpl });

    if (tokens.length === 0) {
      return { ok: true, sent: 0, failed: 0, skippedReason: 'no_tokens' };
    }

    const messaging = messagingImpl || (await getFirebaseMessaging());
    if (!messaging) {
      return { ok: false, sent: 0, failed: 0, skippedReason: 'firebase_not_configured' };
    }

    const payload = buildNewOrderPushPayload({ tokens, order });
    const response = await messaging.sendEachForMulticast(payload);

    const staleTokens = [];
    let sent = 0;
    let failed = 0;
    (response?.responses || []).forEach((resp, idx) => {
      if (resp.success) {
        sent += 1;
      } else {
        failed += 1;
        const code = resp.error?.code || '';
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          staleTokens.push(tokens[idx]);
        }
      }
    });

    if (staleTokens.length > 0 && !explicitTokens) {
      const inList = staleTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(',');
      await supabaseRest(`user_push_tokens?fcm_token=in.(${encodeURIComponent(inList)})`, {
        method: 'PATCH',
        body: { is_active: false, updated_at: new Date().toISOString() },
        fetchImpl,
      });
    }

    return { ok: sent > 0, sent, failed };
  } catch (err) {
    console.warn('[Push] sendNewOrderPush failed:', err?.message || err);
    return { ok: false, sent: 0, failed: 0, error: err?.message || String(err) };
  }
}
