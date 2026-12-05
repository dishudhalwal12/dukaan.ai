/**
 * Pure helpers for Dukaan Boss Admin Push Studio:
 *   - Per-user template personalization ({{owner_name}}, {{shop_name}}, {{city}})
 *   - Rich Interactive (data-only) vs Max Wake (notification + android.notification + data) FCM payloads
 *   - Push media upload validation (PNG/JPG/WebP <= 1 MB, GIF <= 500 KB + magic-byte checks)
 */

export const ALLOWED_PUSH_TABS = new Set([
  'orders',
  'dashboard',
  'catalog',
  'sales',
  'insights',
  'settings',
]);

export const SOUND_STYLE_CONFIG = {
  order: {
    soundStyle: 'order',
    channelId: 'dukaan_orders_v3',
    androidSound: 'dukaan_order_chime',
    label: 'Order Chime',
  },
  deal: {
    soundStyle: 'deal',
    channelId: 'dukaan_deals_v3',
    androidSound: 'dukaan_deal_alert',
    label: 'Deal Alert',
  },
  vip: {
    soundStyle: 'vip',
    channelId: 'dukaan_vip_v3',
    androidSound: 'dukaan_vip_chime',
    label: 'VIP Sparkle',
  },
  default: {
    soundStyle: 'default',
    channelId: 'dukaan_general_v3',
    androidSound: 'default',
    label: 'Default',
  },
};

export const MAX_PUSH_IMAGE_BYTES = 1024 * 1024; // 1 MB (PNG/JPG/WebP)
export const MAX_PUSH_GIF_BYTES = 500 * 1024; // 500 KB (GIF)

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const PERSONALIZATION_REGEX = /\{\{\s*(owner_name|shop_name|city)\s*\}\}/gi;

function cleanText(val) {
  if (typeof val !== 'string') return '';
  return val.trim();
}

export function resolveSoundConfig(rawSoundStyle) {
  const key = cleanText(String(rawSoundStyle || 'order')).toLowerCase();
  return SOUND_STYLE_CONFIG[key] || SOUND_STYLE_CONFIG.order;
}

export function normalizePushTab(rawTab, fallback = 'orders') {
  const candidate = cleanText(String(rawTab || '')).toLowerCase();
  return ALLOWED_PUSH_TABS.has(candidate) ? candidate : fallback;
}

export function normalizeHexColor(rawColor, fallback = '#F59E0B') {
  const candidate = cleanText(String(rawColor || ''));
  return /^#[0-9a-fA-F]{6}$/.test(candidate) ? candidate.toUpperCase() : fallback;
}

export function sanitizePushActions(rawActions, defaultTab = 'orders') {
  if (!Array.isArray(rawActions)) return [];
  const out = [];
  for (const item of rawActions) {
    if (!item || typeof item !== 'object') continue;
    const label = cleanText(String(item.label || '')).slice(0, 28);
    if (!label) continue;
    const action = cleanText(String(item.action || '')).toLowerCase() === 'dismiss' ? 'dismiss' : 'open';
    const tab = action === 'dismiss' ? 'dismiss' : normalizePushTab(item.tab, defaultTab);
    out.push({ label, action, tab });
    if (out.length >= 2) break;
  }
  return out;
}

export function hasPersonalizationTokens(text) {
  return /\{\{\s*(owner_name|shop_name|city)\s*\}\}/i.test(String(text || ''));
}

export function resolveTemplateVariables(user = {}) {
  const rawFirst = cleanText(user.owner_first_name);
  const rawOwnerName = cleanText(user.owner_name);
  const usableOwner =
    rawFirst ||
    (rawOwnerName && rawOwnerName.toLowerCase() !== 'store owner' ? rawOwnerName : '') ||
    'Partner';

  const rawStore = cleanText(user.store_name);
  const usableStore =
    rawStore && rawStore.toLowerCase() !== 'unconfigured store' ? rawStore : 'your store';

  const session = user.latest_session && typeof user.latest_session === 'object' ? user.latest_session : {};
  const usableCity =
    cleanText(user.city) ||
    cleanText(session.ip_derived_city) ||
    cleanText(session.geo_city) ||
    'your area';

  return {
    owner_name: usableOwner,
    shop_name: usableStore,
    city: usableCity,
  };
}

export function renderPersonalizedText(template, vars = {}) {
  const source = String(template || '');
  return source.replace(PERSONALIZATION_REGEX, (_match, rawKey) => {
    const key = String(rawKey || '').toLowerCase();
    return vars[key] != null && String(vars[key]).trim() ? String(vars[key]).trim() : '';
  });
}

function buildDataMap({
  title,
  body,
  soundCfg,
  color,
  subText,
  imageUrl,
  isGif,
  targetTab,
  actions,
  deliveryMode,
  extraData,
}) {
  const cleanSubText = cleanText(String(subText || '')).slice(0, 32);
  const cleanActions = sanitizePushActions(actions, targetTab);
  const gifFlag = Boolean(isGif || (imageUrl && /\.gif(?:[?#]|$)/i.test(imageUrl)));

  const out = {
    type: 'admin_push',
    title: String(title || ''),
    body: String(body || ''),
    channelId: soundCfg.channelId,
    soundStyle: soundCfg.soundStyle,
    color,
    tab: targetTab,
    deliveryMode,
  };

  if (cleanSubText) out.subText = cleanSubText;
  if (imageUrl) out.imageUrl = imageUrl;
  if (gifFlag) out.isGif = 'true';
  if (cleanActions.length > 0) out.actions = JSON.stringify(cleanActions);

  if (extraData && typeof extraData === 'object') {
    for (const [k, v] of Object.entries(extraData)) {
      if (v === undefined || v === null) continue;
      out[String(k)] = typeof v === 'string' ? v : JSON.stringify(v);
    }
  }

  return out;
}

export function buildAdminFcmPayload({
  token,
  tokens,
  title,
  body,
  deliveryMode = 'rich',
  soundStyle = 'order',
  color = '#F59E0B',
  subText = '',
  imageUrl = '',
  isGif = false,
  targetTab = 'orders',
  actions = [],
  extraData = null,
}) {
  const mode = cleanText(String(deliveryMode || 'rich')).toLowerCase() === 'max_wake' ? 'max_wake' : 'rich';
  const soundCfg = resolveSoundConfig(soundStyle);
  const accentColor = normalizeHexColor(color, '#F59E0B');
  const safeTab = normalizePushTab(targetTab, 'orders');

  const data = buildDataMap({
    title,
    body,
    soundCfg,
    color: accentColor,
    subText,
    imageUrl,
    isGif,
    targetTab: safeTab,
    actions,
    deliveryMode: mode,
    extraData,
  });

  const payload = {};
  if (Array.isArray(tokens)) {
    payload.tokens = tokens;
  } else if (token) {
    payload.token = token;
  }

  if (mode === 'max_wake') {
    payload.notification = {
      title: String(title || ''),
      body: String(body || ''),
      ...(imageUrl ? { imageUrl } : {}),
    };
    payload.android = {
      priority: 'high',
      notification: {
        channelId: soundCfg.channelId,
        icon: 'ic_stat_dukaan',
        color: accentColor,
        sound: soundCfg.androidSound,
        defaultVibrateTimings: true,
        visibility: 'public',
        notificationPriority: 'PRIORITY_MAX',
        ...(imageUrl ? { imageUrl } : {}),
      },
    };
  } else {
    // Rich Interactive mode sends a high-priority data-only payload so Android
    // always invokes DukaanFirebaseMessagingService.onMessageReceived even when
    // backgrounded/killed, enabling custom Action Buttons, SubText, BigPicture/GIF,
    // custom vibration patterns, and monochrome ic_stat_dukaan styling.
    payload.android = {
      priority: 'high',
    };
  }

  payload.data = data;
  return payload;
}

function hasMagicBytes(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (ext === 'png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (ext === 'jpg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (ext === 'gif') {
    const sig = buffer.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (ext === 'webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export function validatePushMediaUpload({ dataUrl, base64, mimeType } = {}) {
  let detectedMime = cleanText(String(mimeType || '')).toLowerCase();
  let rawBase64 = cleanText(String(base64 || ''));

  if (typeof dataUrl === 'string' && dataUrl.trim()) {
    const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
    if (!match) {
      return { ok: false, status: 400, error: 'Invalid base64 image dataUrl format.' };
    }
    detectedMime = match[1].trim().toLowerCase();
    rawBase64 = match[2].replace(/\s+/g, '');
  }

  if (detectedMime === 'image/jpg') detectedMime = 'image/jpeg';

  const ext = MIME_TO_EXT[detectedMime];
  if (!ext) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported image format. Allowed: PNG, JPG, WebP, or GIF.',
    };
  }

  if (!rawBase64) {
    return { ok: false, status: 400, error: 'Empty image payload.' };
  }

  const normalizedB64 = rawBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalizedB64) || normalizedB64.length % 4 === 1) {
    return { ok: false, status: 400, error: 'Malformed base64 image payload.' };
  }

  const buffer = Buffer.from(normalizedB64, 'base64');
  if (!buffer.length) {
    return { ok: false, status: 400, error: 'Decoded image is empty.' };
  }

  const isGif = ext === 'gif';
  const maxBytes = isGif ? MAX_PUSH_GIF_BYTES : MAX_PUSH_IMAGE_BYTES;
  if (buffer.length > maxBytes) {
    const limitLabel = isGif ? '500 KB' : '1 MB';
    return {
      ok: false,
      status: 400,
      error: `${isGif ? 'GIF' : 'Image'} exceeds ${limitLabel} limit (${Math.round(buffer.length / 1024)} KB).`,
    };
  }

  if (!hasMagicBytes(buffer, ext)) {
    return {
      ok: false,
      status: 400,
      error: 'Image file header does not match its declared MIME type.',
    };
  }

  return {
    ok: true,
    buffer,
    mimeType: detectedMime,
    ext,
    isGif,
    sizeBytes: buffer.length,
  };
}
