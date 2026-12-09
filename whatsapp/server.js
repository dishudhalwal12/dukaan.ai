import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { Transform } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'fs';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import pino from 'pino';
import { store } from './store.js';
import { dukanCatalog } from './dukanCatalog.js';
import { dukanOrders, selectOrders, ordersQueryFor } from './dukanOrders.js';
import { dukanBot, resolvePhoneNumber, resetAllContext } from './dukanBot.js';
import { sendNewOrderPush } from './pushNotifications.js';
import { createCloudStatusBridge } from './statusBridge.js';
import {
  registryStatus,
  mirrorOrder,
  fetchRecentOrdersForBridge,
  verifyOwnerHasBusinessProfile,
} from './dukanCloud.js';
import { installPosRoutes } from './posStatic.js';
import { createApiAuth } from './apiAuth.js';
import { corsOptionsFor, parseOrigins, FIRST_PARTY_ORIGINS } from './corsPolicy.js';
import {
  buildAiCandidateRequests,
  resolveModelConfig,
  sanitizeAiProxyBody,
  sanitizeAiRawText,
  sanitizeAiSseLine,
  createDailyAiQuotaLimiter,
  AI_UPSTREAM_TIMEOUT_MS,
} from './aiProxy.js';
import { resolveLocation } from './locationFetcher.js';
import { transcribeAudioMessage } from './audioTranscriber.js';
import {
  securityHeadersMiddleware,
  resolveAndValidateWebhookUrl,
  httpsRequestWithPinnedDns,
  createRateLimiter,
} from './security.js';
import { registerDukanOrderRoutes } from './routes/dukanOrders.js';
import { registerWhatsappOpsRoutes } from './routes/whatsappOps.js';

// Load Baileys from cloned directory
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
  isJidBroadcast,
  isJidNewsletter,
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ONE environment file for the whole app, at the repository root rather than
// beside this file, so every key the bot or the frontend needs lives in a single
// place a human can edit. Existing environment variables WIN over .env (dotenv's
// default) — see the note in dukanBot.js.
const ROOT_ENV_PATH = path.resolve(__dirname, '..', '.env');
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const app = express();
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
app.set('trust proxy', Number.isFinite(trustProxyHops) ? trustProxyHops : 1);
const PORT = process.env.PORT || 5001;
const AUTH_DIR = path.resolve(__dirname, process.env.AUTH_DIR || './auth_info');
// The Vite build of the POS, served from this same origin (see posStatic.js).
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
let n8nWebhookUrl = process.env.N8N_WEBHOOK_URL || '';

app.use(securityHeadersMiddleware);
const corsOrigins = [...new Set([...FIRST_PARTY_ORIGINS, ...parseOrigins(process.env.CORS_ORIGINS)])];
app.use(cors(corsOptionsFor({ allowedOrigins: corsOrigins })));
// 2mb (L4, down from 10mb): the largest legitimate payloads are the POS
// catalog sync (the whole products array — hundreds of KB for a few hundred
// products with URL image refs) and AI proxy turns with base64 bill photos.
// Parsing still happens before auth on /api; moving the parser behind
// apiAuth would be the fuller fix and is deliberately deferred (route
// ordering churn) — the tighter limit bounds unauthenticated parse cost.
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

const apiAuth = createApiAuth({
  supabaseUrl: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
  supabaseKey:
    process.env.SUPABASE_SERVICE_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    '',
  operatorIds: new Set(
    String(process.env.OPERATOR_USER_IDS || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  ),
});
app.use('/api', apiAuth.run);

const publicStatusRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 60,
  keyGenerator: (req) => `ip:${req.ip || req.socket?.remoteAddress || 'anon'}`,
});
const apiRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 180,
  keyGenerator: (req) => `user:${req.auth.userId}`,
});
const aiRateLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 30,
  keyGenerator: (req) => `user:${req.auth.userId}`,
});
const gateAuthedApiRateLimit = (req, res, next) =>
  (req.auth?.userId ? apiRateLimiter(req, res, next) : next());
const gateAuthedAiRateLimit = (req, res, next) =>
  (req.auth?.userId ? aiRateLimiter(req, res, next) : next());
app.use('/api', gateAuthedApiRateLimit);
app.use('/api/ai', gateAuthedAiRateLimit);
app.use('/api/dukan/ai-test', gateAuthedAiRateLimit);

// Erase all previous chatbot memory & carts on server start/restart
resetAllContext();

// The bot stamps each order with the owner of the shop that fulfils it, so it
// reaches exactly one account. With Supabase configured the owner comes from the
// matched shop's row; without it, the single local shop uses
// DUKAN_DEFAULT_OWNER_ID. Without ANY owner source bot orders reach nobody, so
// fail loud rather than let them vanish silently.
if (registryStatus() === 'configured') {
  console.log('[Cloud] Shop registry: Supabase (owner comes from the matched shop).');
} else if (!process.env.DUKAN_DEFAULT_OWNER_ID) {
  console.warn(
    '\n⚠️  No order owner configured (Supabase unset and DUKAN_DEFAULT_OWNER_ID unset).\n' +
    "    Bot-created orders will have no owner and will NOT appear in any shopkeeper's app.\n" +
    '    Set SUPABASE_URL + SUPABASE_SERVICE_KEY (multi-shop), or DUKAN_DEFAULT_OWNER_ID in\n' +
    '    whatsapp/.env for a single local shop, to route orders to an account.\n'
  );
} else {
  console.log(`[Cloud] Single-shop dev mode: orders are owned by ${process.env.DUKAN_DEFAULT_OWNER_ID}.`);
}

// State variables
let sock = null;
let connectionStatus = 'disconnected'; // 'disconnected' | 'connecting' | 'qr_ready' | 'connected'
let currentQR = null;
let currentQRDataUrl = null;
let currentQrUpdatedAt = null;
let lastDisconnectCode = null;
let userInfo = null;
let sseClients = new Set();
let webhookLogs = []; // recent 50 logs of webhook deliveries
let httpServer = null; // captured from app.listen() below, for graceful shutdown
let bridgeInterval = null; // cloud status-bridge poll interval, cleared on shutdown
let shuttingDown = false; // guards reconnect timers + makes shutdown idempotent

// --- Single-flight socket lifecycle (H-B1) -----------------------------------
// Baileys must never have two live sockets sharing one auth dir: double
// refresh-qr/logout calls used to race initWhatsApp() into credential
// corruption and kicks. Design:
//   * socketGeneration is bumped whenever the current socket is invalidated
//     (restart, logout, shutdown). Event handlers capture their generation
//     and ignore events once stale, so a dying socket's close handler can
//     never schedule a competing init.
//   * socketInitInFlight coalesces concurrent initWhatsApp() calls: a call
//     made while an init is running only marks socketReinitPending, and the
//     running init re-queues itself if it ends up with no socket.
//   * Every reconnect goes through scheduleSocketReconnect(), the ONE
//     cancellable timer (a new schedule replaces the old), replacing the
//     scattered setTimeout(init) calls. Logout's timer and the logged-out
//     close handler therefore collapse into a single init.
//   * endCurrentSocket() always sock.end()s and awaits a close-ish wait
//     (the underlying ws reaching CLOSED, bounded) before callers wipe
//     AUTH_DIR or re-init, so files are never pulled from under a live socket.
let socketGeneration = 0;
let socketInitInFlight = false;
let socketReinitPending = false;
let socketRestartInFlight = false;
let socketRestartWipePending = false;
let reconnectTimer = null;

function cancelScheduledReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleSocketReconnect(delayMs) {
  if (shuttingDown) return;
  cancelScheduledReconnect();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void initWhatsApp();
  }, delayMs);
  reconnectTimer.unref?.();
}

async function waitForSocketClose(oldSock, timeoutMs = 1200) {
  if (!oldSock) return;
  const deadline = Date.now() + timeoutMs;
  // Baileys exposes the live ws as sock.ws; readyState 3 is CLOSED. Sockets
  // without a ws (or already ended) are given a short grace poll only.
  while (Date.now() < deadline) {
    const ws = oldSock.ws;
    if (!ws || ws.readyState === 3) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function endCurrentSocket() {
  socketGeneration += 1;
  const oldSock = sock;
  sock = null;
  if (!oldSock) return;
  try {
    oldSock.end?.();
  } catch {}
  await waitForSocketClose(oldSock);
}

const WORK_DIR = path.resolve(__dirname, '..', '.work');
const LIVE_QR_JSON_PATH = path.join(WORK_DIR, 'whatsapp-live-qr.json');
const LIVE_QR_PNG_PATH = path.join(WORK_DIR, 'whatsapp-qr.png');
const LOCAL_OPS_TOKEN_PATH = path.join(WORK_DIR, 'local-ops-token');
const OPS_ENABLED = process.env.ENABLE_OPS_CONSOLE === '1';
const localOpsToken = OPS_ENABLED ? crypto.randomBytes(24).toString('hex') : '';
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

if (OPS_ENABLED) {
  try {
    fs.mkdirSync(WORK_DIR, { recursive: true });
    fs.writeFileSync(LOCAL_OPS_TOKEN_PATH, localOpsToken, { mode: 0o600 });
  } catch (err) {
    console.warn('[Ops Local] Could not write local ops token:', err?.message || err);
  }
}

function persistLocalQrSnapshot() {
  if (!OPS_ENABLED) return;
  try {
    fs.mkdirSync(WORK_DIR, { recursive: true });
    const payload = {
      status: connectionStatus,
      qr: currentQRDataUrl,
      raw: currentQR,
      user: userInfo,
      updatedAt: currentQrUpdatedAt || new Date().toISOString(),
      lastDisconnectCode,
    };
    const tmpJson = `${LIVE_QR_JSON_PATH}.tmp`;
    fs.writeFileSync(tmpJson, JSON.stringify(payload));
    fs.renameSync(tmpJson, LIVE_QR_JSON_PATH);

    if (typeof currentQRDataUrl === 'string' && currentQRDataUrl.startsWith('data:image/png;base64,')) {
      const b64 = currentQRDataUrl.slice('data:image/png;base64,'.length);
      const tmpPng = `${LIVE_QR_PNG_PATH}.tmp`;
      fs.writeFileSync(tmpPng, Buffer.from(b64, 'base64'));
      fs.renameSync(tmpPng, LIVE_QR_PNG_PATH);
    }
  } catch (err) {
    console.warn('[Ops Local] Could not update live QR snapshot:', err?.message || err);
  }
}

async function restartWhatsAppPairing({ wipeAuth = false } = {}) {
  // Coalesce concurrent restarts (double refresh-qr): a second call while one
  // is running only records that a wipe was asked for, then we re-run once.
  if (socketRestartInFlight) {
    if (wipeAuth) socketRestartWipePending = true;
    return;
  }
  socketRestartInFlight = true;
  try {
    cancelScheduledReconnect();
    // Always end the current socket and await its close before touching
    // AUTH_DIR — even a connected socket, which the old code left running
    // while its credential files were deleted underneath it.
    await endCurrentSocket();
    // An init that is still between awaits holds no `sock` yet but captured
    // the pre-bump generation and will abort; wait for it to settle so its
    // auth-state read can't race the wipe below.
    const initDeadline = Date.now() + 3000;
    while (socketInitInFlight && Date.now() < initDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (wipeAuth) {
      userInfo = null;
      currentQR = null;
      currentQRDataUrl = null;
      currentQrUpdatedAt = null;
      try {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      } catch {}
    } else {
      try {
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (fs.existsSync(credsPath)) {
          const credsData = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
          if (!credsData.registered) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
        }
      } catch {}
    }
    persistLocalQrSnapshot();
  } finally {
    socketRestartInFlight = false;
  }
  void initWhatsApp();
  if (socketRestartWipePending) {
    socketRestartWipePending = false;
    void restartWhatsAppPairing({ wipeAuth: true });
  }
}

if (OPS_ENABLED) {
  const requireLocalOps = (req, res, next) => {
    const addr = String(req.socket?.remoteAddress || '').trim();
    const provided = String(req.headers['x-local-ops-token'] || '');
    const expectedBuf = Buffer.from(localOpsToken, 'utf8');
    const providedBuf = Buffer.from(provided, 'utf8');
    const tokenMatch =
      expectedBuf.length > 0 &&
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);
    if (!LOOPBACK_ADDRS.has(addr) || !tokenMatch) {
      return res.status(403).json({ error: 'forbidden_local_ops_only' });
    }
    return next();
  };

  app.get('/ops/local/qr', requireLocalOps, (req, res) => {
    res.json({
      status: connectionStatus,
      qr: currentQRDataUrl,
      raw: currentQR,
      user: userInfo,
      updatedAt: currentQrUpdatedAt,
      lastDisconnectCode,
    });
  });

  app.post('/ops/local/refresh-qr', requireLocalOps, async (req, res) => {
    await restartWhatsAppPairing({ wipeAuth: false });
    res.json({ success: true, message: 'Refreshing QR code...' });
  });

  app.post('/ops/local/reset-auth', requireLocalOps, async (req, res) => {
    await restartWhatsAppPairing({ wipeAuth: true });
    res.json({ success: true, message: 'Cleared session and restarted pairing...' });
  });

  app.post('/ops/local/pairing-code', requireLocalOps, async (req, res) => {
    const cleanNumber = String(req.body?.phoneNumber || '').replace(/\D/g, '');
    if (cleanNumber.length < 8) {
      return res.status(400).json({ error: 'Enter full phone number with country code (e.g. 919876543210)' });
    }
    if (!sock) {
      return res.status(503).json({ error: 'WhatsApp socket not initialized yet; retry in 2 seconds' });
    }
    try {
      const code = await sock.requestPairingCode(cleanNumber);
      console.log(`[Baileys] Local-ops pairing code for ${cleanNumber}: ${code}`);
      res.json({ success: true, code });
    } catch (err) {
      console.error('[Baileys] Local-ops pairing code error:', err?.message || err);
      res.status(500).json({ error: 'Failed to request pairing code' });
    }
  });
}

const logger = pino({ level: 'warn' });
const rawMessageMap = new Map();
const processedInboundIds = new Set();
const recentTriggerReplies = new Map();
const customerTurnQueues = new Map();

function markInboundSeen(msgId) {
  if (!msgId) return true;
  if (processedInboundIds.has(msgId)) return false;
  processedInboundIds.add(msgId);
  if (processedInboundIds.size > 2000) {
    const oldest = processedInboundIds.values().next().value;
    processedInboundIds.delete(oldest);
  }
  return true;
}

function enqueueCustomerTurn(key, fn) {
  const prev = customerTurnQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (customerTurnQueues.get(key) === next) {
      customerTurnQueues.delete(key);
    }
  });
  customerTurnQueues.set(key, next);
  return next;
}

// Helper to push Server-Sent Events to authorized connected browser clients (fail-closed)
const OPERATOR_ONLY_SSE_TYPES = new Set(['qr', 'config', 'webhook_log', 'new_message']);

function canReceiveSseEvent(client, data) {
  if (client.isOperator) return true;
  if (!data || !data.type || OPERATOR_ONLY_SSE_TYPES.has(data.type)) {
    return false;
  }
  if (data.type === 'status') {
    return true;
  }
  if ((data.type === 'dukan_new_order' || data.type === 'dukan_order_updated') && data.order) {
    return Boolean(data.order.userId && client.userId && String(data.order.userId) === String(client.userId));
  }
  if (data.type === 'dukan_catalog_updated' && data.userId) {
    return Boolean(client.userId && String(data.userId) === String(client.userId));
  }
  return false;
}

function serializeSseForClient(client, data) {
  if (!client.isOperator && data && Object.prototype.hasOwnProperty.call(data, 'user')) {
    return `data: ${JSON.stringify({ ...data, user: null })}\n\n`;
  }
  return `data: ${JSON.stringify(data)}\n\n`;
}

function broadcastSSE(data) {
  for (const client of sseClients) {
    if (!canReceiveSseEvent(client, data)) continue;
    try {
      client.res.write(serializeSseForClient(client, data));
    } catch (e) {
      sseClients.delete(client);
      if (client.heartbeat) { try { clearInterval(client.heartbeat); } catch {} }
    }
  }
}

/**
 * Mirrors an order (or a status change) to Supabase so the shopkeeper app sees
 * it. Never throws and never blocks the shopkeeper's own response.
 */
async function mirrorOrderQuietly(order) {
  const result = await mirrorOrder(order);
  if (!result.ok && !result.skipped) {
    console.warn(`[Cloud] Supabase mirror failed for #${order?.id}: ${result.error}`);
  }
  return result;
}

// Clean phone number to WhatsApp JID format
function formatJid(number) {
  if (!number) return null;
  let clean = number.toString().trim();
  if (clean.includes('@s.whatsapp.net') || clean.includes('@g.us')) {
    return clean;
  }
  // Remove non-digit characters
  clean = clean.replace(/\D/g, '');
  if (!clean) return null;
  return `${clean}@s.whatsapp.net`;
}

/**
 * Canonical customer JID for one inbound key (H-B3).
 *
 * Baileys v7 delivers the same conversation alternately as `<phone>@s.whatsapp.net`
 * and as an opaque `<id>@lid`; keying carts/sessions by the raw remoteJid lost
 * the cart whenever the form flipped mid-conversation. The key carries the
 * other form as remoteJidAlt (and participantAlt for group senders), so the
 * canonical JID is: the first @s.whatsapp.net candidate in
 * [remoteJidAlt, participantAlt, remoteJid, participant] order — Alt forms are
 * preferred when they are the phone form, but a phone remoteJid always beats a
 * lid Alt. Device suffixes (`:12`) are stripped. Failing a phone form, a
 * mapped lid resolves through resolvePhoneNumber's auth-dir mapping; groups
 * keep their @g.us JID; otherwise the raw remoteJid is the fallback (lid-only
 * world, still consistent within itself).
 */
/** Local part of a JID (before '@'). Linear scan; see dukanBot.js. */
function stripAtDomain(value) {
  const s = String(value ?? '');
  const at = s.indexOf('@');
  return at === -1 ? s : s.slice(0, at);
}

export function resolveCanonicalJid(key, authDir = AUTH_DIR) {
  if (!key) return null;
  const stripDevice = (jid) => {
    const s = String(jid || '').trim();
    const at = s.indexOf('@');
    if (at === -1) return s;
    return `${s.slice(0, at).split(':')[0]}${s.slice(at)}`;
  };
  const candidates = [key.remoteJidAlt, key.participantAlt, key.remoteJid, key.participant]
    .filter(Boolean)
    .map(stripDevice);
  const phoneJid = candidates.find((jid) => jid.endsWith('@s.whatsapp.net'));
  if (phoneJid) return phoneJid;
  const remote = stripDevice(key.remoteJid || '');
  if (remote.endsWith('@g.us')) return remote;
  for (const candidate of candidates) {
    if (!candidate.endsWith('@lid')) continue;
    const resolved = resolvePhoneNumber(candidate, authDir);
    const lidLocal = stripAtDomain(candidate);
    if (resolved && resolved !== lidLocal && /^\d{8,}$/.test(resolved)) {
      return `${resolved}@s.whatsapp.net`;
    }
  }
  return remote || candidates[0] || null;
}

// Recursively unwrap ephemeral, view-once, and edited message wrappers
export function unwrapMessage(msg) {
  let m = msg;
  while (m) {
    if (m.ephemeralMessage?.message) {
      m = m.ephemeralMessage.message;
    } else if (m.viewOnceMessage?.message) {
      m = m.viewOnceMessage.message;
    } else if (m.viewOnceMessageV2?.message) {
      m = m.viewOnceMessageV2.message;
    } else if (m.documentWithCaptionMessage?.message) {
      m = m.documentWithCaptionMessage.message;
    } else if (m.editedMessage?.message?.protocolMessage?.editedMessage) {
      m = m.editedMessage.message.protocolMessage.editedMessage;
    } else {
      break;
    }
  }
  return m;
}

// Extract message text from Baileys message object
export function extractMessageText(rawMessage) {
  const message = unwrapMessage(rawMessage);
  if (!message) return '';
  if (message.conversation) return message.conversation;
  if (message.extendedTextMessage?.text) return message.extendedTextMessage.text;
  if (message.imageMessage?.caption) return message.imageMessage.caption;
  if (message.videoMessage?.caption) return message.videoMessage.caption;
  if (message.documentMessage?.caption) return message.documentMessage.caption;
  if (message.templateButtonReplyMessage?.selectedId) return message.templateButtonReplyMessage.selectedId;
  if (message.buttonsResponseMessage?.selectedButtonId) return message.buttonsResponseMessage.selectedButtonId;
  if (message.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return message.listResponseMessage.singleSelectReply.selectedRowId;
  }
  if (message.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(message.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      return parsed.id || parsed.title || '';
    } catch (e) {}
  }
  return '';
}

// Forward incoming message to n8n webhook
async function forwardToN8n(messageData) {
  if (!n8nWebhookUrl) return;
  const check = await resolveAndValidateWebhookUrl(n8nWebhookUrl);
  if (!check.valid || !check.url) {
    console.warn(`[Webhook -> n8n] Blocked unsafe webhook URL: ${check.error || 'invalid'}`);
    return;
  }

  const logEntry = {
    id: Date.now().toString(),
    timestamp: new Date().toISOString(),
    event: 'message.received',
    from: messageData.from,
    name: messageData.name,
    text: messageData.text,
    status: 'pending',
    responseCode: null,
    error: null,
  };

  try {
    // Pinned-DNS delivery (M14): the connection goes to the exact address
    // resolveAndValidateWebhookUrl just approved, so a rebinding resolver
    // cannot answer public for validation and loopback for the fetch.
    const response = await httpsRequestWithPinnedDns(check, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Baileys-n8n-Bridge/1.0',
      },
      body: JSON.stringify({
        event: 'message.received',
        ...messageData,
      }),
      timeoutMs: 8000,
    });
    response.__fetchTimeoutCleanup?.();

    logEntry.status = response.ok ? 'success' : 'failed';
    logEntry.responseCode = response.status;
    console.log(`[Webhook -> n8n] Dispatched message from ${messageData.from} - HTTP ${response.status}`);
  } catch (err) {
    logEntry.status = 'error';
    logEntry.error = err.message;
    console.error(`[Webhook -> n8n] Failed to send to ${n8nWebhookUrl}:`, err.message);
  }

  webhookLogs.unshift(logEntry);
  if (webhookLogs.length > 50) webhookLogs.pop();
  broadcastSSE({ type: 'webhook_log', log: logEntry });
}

// Initialize WhatsApp Socket (single-flight, H-B1: see the lifecycle block
// near the top of this file). A call while an init is already running only
// marks a re-init pending; the running init re-queues if it finishes with no
// socket, and drops the request if it produced one — either way exactly one
// socket is ever created per generation.
async function initWhatsApp() {
  if (shuttingDown) return;
  if (socketInitInFlight) {
    socketReinitPending = true;
    return;
  }
  cancelScheduledReconnect();
  socketInitInFlight = true;
  const generation = ++socketGeneration;
  let mySock = null;
  try {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    connectionStatus = 'connecting';
    broadcastSSE({ type: 'status', status: connectionStatus });

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    if (generation !== socketGeneration || shuttingDown) return;
    const { version, isLatest } = await fetchLatestBaileysVersion();
    if (generation !== socketGeneration || shuttingDown) return;
    console.log(`[Baileys] Connecting using WhatsApp Web v${version.join('.')} (isLatest: ${isLatest})`);

    mySock = makeWASocket({
      version,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      generateHighQualityLinkPreview: true,
      syncFullHistory: false,
      shouldIgnoreJid: (jid) => isJidBroadcast(jid) || isJidNewsletter(jid),
      getMessage: async (key) => {
        return rawMessageMap.get(key.id) || undefined;
      },
    });

    if (generation !== socketGeneration || shuttingDown) {
      try { mySock.end?.(); } catch {}
      return;
    }
    sock = mySock;

    mySock.ev.process(async (events) => {
      // A superseded socket (restart/logout bumped the generation) must not
      // touch shared state or schedule reconnects.
      if (generation !== socketGeneration || shuttingDown) return;
      // Credentials updated
      if (events['creds.update']) {
        await saveCreds();
      }

      // Connection state changes
      if (events['connection.update']) {
        const update = events['connection.update'];
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          currentQR = qr;
          currentQrUpdatedAt = new Date().toISOString();
          lastDisconnectCode = null;
          try {
            currentQRDataUrl = await QRCode.toDataURL(qr, { width: 560, margin: 2 });
          } catch (e) {
            console.error('Failed to generate QR data URL:', e);
          }

          connectionStatus = 'qr_ready';
          persistLocalQrSnapshot();
          console.log('\n================ WhatsApp QR Code ================');
          console.log('Scan this QR code with WhatsApp on your phone:');
          qrcodeTerminal.generate(qr, { small: true });
          console.log('Or view the QR code in your browser at: http://localhost:' + PORT + '/ops');
          console.log('==================================================\n');

          broadcastSSE({
            type: 'qr',
            qr: currentQRDataUrl,
            status: connectionStatus,
          });
        }

        if (connection === 'open') {
          connectionStatus = 'connected';
          currentQR = null;
          currentQRDataUrl = null;
          currentQrUpdatedAt = new Date().toISOString();
          lastDisconnectCode = null;

          userInfo = {
            id: mySock.user?.id || '',
            phone: stripAtDomain(mySock.user?.id || '').replace(/:\d+/, ''),
            name: mySock.user?.name || mySock.user?.notify || 'WhatsApp User',
          };
          persistLocalQrSnapshot();

          console.log(`\n🎉 [Baileys] Successfully connected as ${userInfo.phone} (${userInfo.name})!\n`);
          broadcastSSE({
            type: 'status',
            status: connectionStatus,
            // SSE is authenticated, so this may carry the linked account. Send
            // the number explicitly rather than the JID: the UI wants the
            // number, and a JID is a strange thing to publish.
            user: { name: userInfo.name, phone: userInfo.phone },
          });
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          lastDisconnectCode = statusCode || null;
          console.log(`[Baileys] Connection closed. Status Code: ${statusCode}`);

          // This socket is done: detach it and invalidate its generation so
          // no second close event (e.g. from our own end() call) re-enters.
          if (sock === mySock) sock = null;
          socketGeneration += 1;
          try { mySock.end?.(); } catch {}

          if (statusCode === DisconnectReason.loggedOut) {
            console.log('[Baileys] Logged out. Clearing credentials...');
            connectionStatus = 'disconnected';
            userInfo = null;
            currentQR = null;
            currentQRDataUrl = null;
            persistLocalQrSnapshot();
            try {
              fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            } catch (e) {}
            broadcastSSE({ type: 'status', status: 'disconnected', reason: 'logged_out' });
            scheduleSocketReconnect(2000);
          } else {
            connectionStatus = 'connecting';
            persistLocalQrSnapshot();
            broadcastSSE({ type: 'status', status: 'connecting' });
            console.log('[Baileys] Reconnecting in 3 seconds...');
            scheduleSocketReconnect(3000);
          }
        }
      }

      // Incoming messages
      if (events['messages.upsert']) {
        const upsert = events['messages.upsert'];
        const isHistorySync = upsert.type && upsert.type !== 'notify';
        for (const msg of upsert.messages) {
          if (!msg.message) continue;
          const msgId = msg.key?.id;
          if (msgId && !markInboundSeen(msgId)) {
            continue;
          }

          // Cache raw message for retries
          if (msgId) {
            rawMessageMap.set(msgId, msg.message);
            if (rawMessageMap.size > 500) {
              const firstKey = rawMessageMap.keys().next().value;
              rawMessageMap.delete(firstKey);
            }
          }

          const remoteJid = msg.key.remoteJid;
          if (!remoteJid || isJidBroadcast(remoteJid) || isJidNewsletter(remoteJid)) continue;
          // Canonical phone JID (H-B3): prefer the Alt forms Baileys carries
          // so @lid and @s.whatsapp.net turns of one conversation key alike.
          const canonicalJid = resolveCanonicalJid(msg.key, AUTH_DIR);

          const unwrappedMsg = unwrapMessage(msg.message);
          let text = extractMessageText(unwrappedMsg);
          let locationData = null;
          let isVoiceNote = false;

          // 1. Process Voice Note / Audio Message — live inbound INDIVIDUAL
          // messages only (M16): history-sync replays and the shopkeeper's own
          // fromMe audio must never burn a transcription (seconds of CPU/API
          // each) nor inject text into chats the bot does not serve; group
          // audio is likewise left alone here since the bot only engages in
          // individual chats. isVoiceNote still records what arrived.
          if (unwrappedMsg?.audioMessage) {
            isVoiceNote = true;
            const needsTranscription =
              !isHistorySync && !msg.key.fromMe && !remoteJid.endsWith('@g.us') && !text;
            if (needsTranscription) {
              try {
                const transcribed = await transcribeAudioMessage(unwrappedMsg.audioMessage);
                if (transcribed) {
                  text = transcribed;
                  console.log(`[Voice Note -> Text]: "${transcribed}"`);
                }
              } catch (audioErr) {
                console.error('[Voice Note Error]:', audioErr.message);
              }
            }
          }

          // 2. Process WhatsApp Location Pin
          if (unwrappedMsg?.locationMessage || unwrappedMsg?.liveLocationMessage) {
            try {
              const loc = await resolveLocation(unwrappedMsg.locationMessage || unwrappedMsg.liveLocationMessage);
              if (loc) {
                locationData = loc;
                text = loc.displayText;
                console.log(`[Location Pin]: ${loc.fullDescription}`);
              }
            } catch (locErr) {
              console.error('[Location Pin Error]:', locErr.message);
            }
          }

          const fromMe = Boolean(msg.key.fromMe);
          const isGroup = remoteJid.endsWith('@g.us');
          const pushName = msg.pushName || '';
          const timestamp = Number(msg.messageTimestamp) * 1000 || Date.now();
          const customerPhone =
            resolvePhoneNumber(canonicalJid || remoteJid, AUTH_DIR) ||
            resolvePhoneNumber(remoteJid, AUTH_DIR);

          const messageRecord = {
            id: msg.key.id,
            remoteJid,
            // Passed through to dukanBot.handleMessage, which keys all
            // cart/session/shop state by this instead of the raw remoteJid.
            canonicalJid: canonicalJid || remoteJid,
            from: customerPhone || stripAtDomain(remoteJid),
            fromMe,
            senderJid: msg.key.participant || remoteJid,
            pushName,
            text,
            isVoiceNote,
            location: locationData,
            timestamp,
            isGroup,
            status: fromMe ? 'SENT' : 'RECEIVED',
            // Why this field exists: the bot shares the shopkeeper's own number, so
            // anything typed on that phone also arrives as fromMe:true. Without a
            // source, a human's private chat is indistinguishable from a bot reply
            // in the log (that is exactly how a dev conversation once landed in the
            // customer record). 'customer' = they wrote to us, 'human' = the phone
            // owner wrote it themselves.
            source: fromMe ? 'human' : 'customer',
          };

          // Save to store
          store.addMessage(messageRecord);

          // Broadcast to connected web browsers
          broadcastSSE({
            type: 'new_message',
            message: messageRecord,
          });

          // Forward to n8n webhook if it's an incoming live message
          if (!fromMe && !isHistorySync && (text || locationData)) {
            forwardToN8n(messageRecord);

            // Dukan AI Bot order automation (for individual customer chats)
            if (!isGroup) {
              const turnKey = canonicalJid || customerPhone || remoteJid;
              void enqueueCustomerTurn(turnKey, async () => {
                // Guard against Baileys delivering an identical /hey trigger twice across @lid and @s.whatsapp.net
                const normText = String(text || '').trim().toLowerCase();
                if (/^\/hey\b/.test(normText)) {
                  const prevAt = recentTriggerReplies.get(turnKey) || 0;
                  if (Date.now() - prevAt < 4000) {
                    console.log(`[Dukan Bot] Suppressed duplicate /hey for ${turnKey} (${remoteJid})`);
                    return;
                  }
                  recentTriggerReplies.set(turnKey, Date.now());
                }

                // A location pin is itself an engagement signal (L2 partial):
                // a customer who pinned their address means to order there,
                // even if they never sent "/hey". The idle session sweeper in
                // dukanBot remains deferred to the 3B follow-up.
                if (!locationData && !dukanBot.shouldEngage(canonicalJid || remoteJid, text)) {
                  // Not engaged: the bot only answers after the customer sends "/hey".
                  // Personal contacts messaging the shopkeeper's number are left untouched.
                  console.log(`[Dukan Bot] Ignored (no "/hey" trigger): ${remoteJid}`);
                  return;
                }
                // Order-path isolation (M13): the bot reply, the cloud mirror,
                // the FCM push and the SSE broadcast each get their own
                // try/catch, so a failed WhatsApp reply send can no longer
                // skip mirroring/pushing an order that was already created.
                let botResult = null;
                try {
                  botResult = await dukanBot.handleMessage(messageRecord, mySock, locationData);
                } catch (botErr) {
                  console.error('[Dukan Bot Error]:', botErr);
                  return;
                }

                if (botResult?.reply) {
                  try {
                    const replyResult = await mySock.sendMessage(remoteJid, { text: botResult.reply });
                    const botReplyRecord = {
                      id: replyResult?.key?.id || ('bot-' + Date.now()),
                      remoteJid,
                      canonicalJid: canonicalJid || remoteJid,
                      from: customerPhone || stripAtDomain(remoteJid),
                      fromMe: true,
                      pushName: 'Dukan Assistant',
                      text: botResult.reply,
                      timestamp: Date.now(),
                      isGroup: false,
                      status: 'SENT',
                      source: 'bot',
                    };
                    store.addMessage(botReplyRecord);
                    broadcastSSE({ type: 'new_message', message: botReplyRecord });
                  } catch (replyErr) {
                    console.error('[Dukan Bot] Failed to send bot reply:', replyErr?.message || replyErr);
                  }
                }

                if (botResult?.newOrder) {
                  console.log(`\n🛎️ [Dukan] NEW ORDER CREATED & BROADCAST!`);
                  console.log(`   Order ID: #${botResult.newOrder.id}`);
                  console.log(`   Customer: ${botResult.newOrder.customerName} (${botResult.newOrder.customerPhone})`);
                  console.log(`   Address:  ${botResult.newOrder.deliveryAddress}`);
                  console.log(`   Items:    ${(botResult.newOrder.items || []).map(it => `${it.quantity}x ${it.name} (₹${it.price || 0})`).join(', ')}`);
                  console.log(`   Total:    ₹${botResult.newOrder.totalAmount}\n`);
                  try {
                    // Mirror into Supabase so the shopkeeper's app sees it too.
                    const mirror = await mirrorOrder(botResult.newOrder);
                    if (mirror.ok) console.log(`   Mirrored to Supabase (shop ${botResult.newOrder.userId}).`);
                    else if (!mirror.skipped) console.warn(`   ⚠️ Supabase mirror failed: ${mirror.error}`);
                  } catch (mirrorErr) {
                    console.error('[Dukan Bot] Order mirror failed:', mirrorErr?.message || mirrorErr);
                  }
                  try {
                    // Trigger real high-priority FCM push alert to the shopkeeper's phone(s).
                    void sendNewOrderPush(botResult.newOrder)
                      .then((pushRes) => {
                        if (pushRes.sent > 0) {
                          console.log(`   📲 FCM Push sent to ${pushRes.sent} device(s) for Order #${botResult.newOrder.id}`);
                        }
                      })
                      .catch((pushErr) => console.error('[Dukan Bot] New-order push failed:', pushErr?.message || pushErr));
                  } catch (pushErr) {
                    console.error('[Dukan Bot] New-order push failed:', pushErr?.message || pushErr);
                  }
                  try {
                    broadcastSSE({
                      type: 'dukan_new_order',
                      order: botResult.newOrder,
                    });
                  } catch (sseErr) {
                    console.error('[Dukan Bot] New-order SSE broadcast failed:', sseErr?.message || sseErr);
                  }
                }
              });
            }
          }
        }
      }
    });
  } catch (err) {
    console.error('[Baileys] Error starting socket:', err);
    if (generation === socketGeneration) {
      if (sock === mySock) sock = null;
      connectionStatus = 'disconnected';
      broadcastSSE({ type: 'status', status: connectionStatus, error: err.message });
      scheduleSocketReconnect(5000);
    }
  } finally {
    socketInitInFlight = false;
    if (socketReinitPending) {
      socketReinitPending = false;
      // A re-init was requested mid-flight: drop it if this init produced a
      // socket (that init IS the request), otherwise re-queue immediately.
      if (!sock && !reconnectTimer && !shuttingDown) scheduleSocketReconnect(0);
    }
  }
}

// ======================== REST API ROUTES ========================

// Health & Status. This route is PUBLIC — the watchdog, ngrok and the deploy
// script all use it as a health check — so it carries nothing about the shop.
// `user.id` used to be returned here, and a WhatsApp id is a JID: that
// published the shopkeeper's phone number to anyone who asked. The settings
// screen reads the linked number from the authenticated SSE `init` payload.
app.get('/api/status', publicStatusRateLimiter, (req, res) => {
  res.json({
    status: connectionStatus,
    timestamp: new Date().toISOString(),
  });
});

// Model calls are proxied through here so the provider key stays on the server
// and never reaches the browser. Non-streaming and streamed (SSE) both pass.
// The model and the data policy are the server's decisions (see aiProxy.js), so
// a caller's own `model` is dropped and cannot spend the shop's credit on a
// model it never chose.
let aiConfigWarned = false;
function aiConfig() {
  const cfg = resolveModelConfig(process.env);
  if (!aiConfigWarned && cfg.dataCollection === 'deny' && /:free$/.test(cfg.model)) {
    aiConfigWarned = true;
    console.warn(
      `[AI Proxy] OPENROUTER_MODEL=${cfg.model} is a free model but AI_DATA_COLLECTION=deny. ` +
        'OpenRouter serves free models only from endpoints that collect data, so every call ' +
        'will fail with "No endpoints found matching your data policy". Either set ' +
        'AI_DATA_COLLECTION=allow, or set OPENROUTER_MODEL to a paid model to keep the guarantee.'
    );
  }
  return cfg;
}

const checkDailyAiQuota = createDailyAiQuotaLimiter({
  env: process.env,
  isVerifiedAccount: (userId) => verifyOwnerHasBusinessProfile(userId),
});

// How long a streamed AI response may go quiet before the proxy aborts the
// upstream and ends the client response (L18). The 3A per-candidate deadline
// is cleared once headers arrive; without an idle bound a trickling or
// stalled upstream body could hold the client (and the quota slot) forever.
export const AI_SSE_IDLE_TIMEOUT_MS = 30_000;

function createSseRedactionStream(onChunk = null) {
  let buf = '';
  return new Transform({
    transform(chunk, _enc, cb) {
      if (typeof onChunk === 'function') { try { onChunk(); } catch {} }
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      const out = lines.map((line) => sanitizeAiSseLine(line)).join('\n');
      if (out) this.push(`${out}\n`);
      cb();
    },
    flush(cb) {
      if (buf) this.push(sanitizeAiSseLine(buf));
      cb();
    },
  });
}

app.post('/api/ai/chat/completions', async (req, res) => {
  const quota = await checkDailyAiQuota({
    userId: req.auth?.userId,
    isOperator: Boolean(req.auth?.isOperator),
  });
  if (!quota.allowed) {
    res.setHeader('Retry-After', String(quota.retryAfterSec));
    return res.status(429).json({ error: 'daily_ai_quota_exceeded', limit: quota.limit });
  }
  const sanitized = sanitizeAiProxyBody(req.body);
  if (!sanitized.ok) {
    return res.status(400).json({ error: sanitized.error });
  }
  const hasServerAiKey = Boolean(
    process.env.OPENCODE_API_KEY || process.env.OPENROUTER_API_KEY || process.env.GROQ_API_KEY
  );
  if (!hasServerAiKey) {
    return res.status(503).json({ error: 'ai_not_configured' });
  }
  const sessionId = req.auth?.userId ? `pos-${req.auth.userId}` : 'dukaan-pos-proxy';
  // Client disconnect aborts whichever upstream attempt is in flight,
  // including a streaming response body (H-B6).
  const clientCtrl = new AbortController();
  const onClientClose = () => { try { clientCtrl.abort(); } catch {} };
  res.once('close', onClientClose);
  const candidates = buildAiCandidateRequests({
    body: sanitized.body,
    env: process.env,
    referer: `${req.protocol}://${req.get('host')}`,
    title: 'Dukaan.AI',
    sessionId,
    signal: clientCtrl.signal,
  });

  if (candidates.length === 0) {
    res.off('close', onClientClose);
    return res.status(503).json({ error: 'ai_not_configured' });
  }

  let lastStatus = 502;
  let lastText = '';
  let lastContentType = 'application/json';

  for (const candidate of candidates) {
    if (clientCtrl.signal.aborted) break;
    // Per-candidate deadline (AbortController+timer, restRequest pattern),
    // linked to the client-disconnect signal above.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('AI upstream timeout')), AI_UPSTREAM_TIMEOUT_MS);
    timer.unref?.();
    const onClientAbort = () => { try { ctrl.abort(clientCtrl.signal.reason); } catch {} };
    if (clientCtrl.signal.aborted) onClientAbort();
    else clientCtrl.signal.addEventListener('abort', onClientAbort, { once: true });
    let streamingHandedOff = false;
    try {
      const upstream = await fetch(candidate.url, { ...candidate.init, signal: ctrl.signal });
      const contentType = upstream.headers.get('content-type') || 'application/json';

      if (sanitized.body.stream && upstream.ok && upstream.body) {
        res.status(upstream.status);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        // Headers arrived inside the deadline; the body is now bounded by
        // the client-disconnect abort, the idle timer armed below (L18),
        // and the stream error handlers.
        clearTimeout(timer);
        const upstreamStream = Readable.fromWeb(upstream.body);
        // Idle bound on the body stream (L18): reset on every upstream chunk
        // (via the redaction transform); on expiry abort the upstream fetch
        // and end the client response. The 3A error handlers below are
        // preserved — a destroy may surface through them, which is fine.
        let idleTimer = null;
        let redactionStream;
        const armIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) stream idle for ${AI_SSE_IDLE_TIMEOUT_MS}ms; aborting upstream`);
            try { ctrl.abort(new Error('AI upstream stream idle timeout')); } catch {}
            try { upstreamStream.destroy(); } catch {}
            try { redactionStream?.destroy(); } catch {}
            if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch {} }
          }, AI_SSE_IDLE_TIMEOUT_MS);
          idleTimer.unref?.();
        };
        redactionStream = createSseRedactionStream(armIdleTimer);
        let streamCleaned = false;
        const cleanupStream = () => {
          if (streamCleaned) return;
          streamCleaned = true;
          clearTimeout(timer);
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          clientCtrl.signal.removeEventListener?.('abort', onClientAbort);
          res.off('error', onStreamError);
        };
        const onStreamError = (streamErr) => {
          console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) stream error:`, streamErr?.message || streamErr);
          cleanupStream();
          try { upstreamStream.destroy(); } catch {}
          try { redactionStream.destroy(); } catch {}
          if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch {} }
        };
        upstreamStream.on('error', onStreamError);
        redactionStream.on('error', onStreamError);
        res.on('error', onStreamError);
        const onResClose = () => {
          cleanupStream();
          try { ctrl.abort(); } catch {}
          try { upstreamStream.destroy(); } catch {}
        };
        res.once('close', onResClose);
        res.once('finish', () => {
          cleanupStream();
          res.off('close', onResClose);
        });
        armIdleTimer();
        upstreamStream.pipe(redactionStream).pipe(res);
        streamingHandedOff = true;
        return;
      }

      const rawText = await upstream.text();
      if (upstream.ok) {
        let hasUsableContent = true;
        try {
          const parsed = JSON.parse(rawText);
          const content = parsed?.choices?.[0]?.message?.content;
          if (typeof content === 'string' && !content.trim()) {
            hasUsableContent = false;
          }
        } catch {
          // Non-JSON ok response is passed through as-is
        }
        if (hasUsableContent) {
          res.status(upstream.status);
          res.setHeader('Content-Type', contentType);
          res.send(sanitizeAiRawText(rawText));
          return;
        }
        console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) returned empty content; trying fallback.`);
        lastStatus = 502;
        lastText = sanitizeAiRawText(rawText);
        lastContentType = contentType;
        continue;
      }

      console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) HTTP ${upstream.status}`);
      lastStatus = upstream.status;
      lastText = sanitizeAiRawText(rawText);
      lastContentType = contentType;
    } catch (err) {
      console.warn(`[AI Proxy] ${candidate.provider} (${candidate.model}) failed:`, err?.message || err);
      if (clientCtrl.signal.aborted) break;
    } finally {
      if (!streamingHandedOff) {
        clearTimeout(timer);
        clientCtrl.signal.removeEventListener?.('abort', onClientAbort);
      }
    }
  }

  res.off('close', onClientClose);
  if (!res.headersSent) {
    res.status(lastStatus);
    if (lastText) {
      res.setHeader('Content-Type', lastContentType);
      res.send(lastText);
    } else {
      res.json({ error: 'ai_upstream_failed' });
    }
  }
});

registerWhatsappOpsRoutes(app, {
  rootEnvPath: ROOT_ENV_PATH,
  authDir: AUTH_DIR,
  getSock: () => sock,
  getStatus: () => connectionStatus,
  getQr: () => ({ dataUrl: currentQRDataUrl, raw: currentQR }),
  getUserInfo: () => userInfo,
  getWebhookUrl: () => n8nWebhookUrl,
  setWebhookUrl: (url) => { n8nWebhookUrl = url; },
  getWebhookLogs: () => webhookLogs,
  clearSessionState: () => {
    connectionStatus = 'disconnected';
    userInfo = null;
    currentQR = null;
    currentQRDataUrl = null;
  },
  restartPairing: restartWhatsAppPairing,
  initWhatsApp,
  formatJid,
  broadcastSSE,
  evictAuthToken: apiAuth.evict,
  scheduleReconnect: scheduleSocketReconnect,
  endSocket: endCurrentSocket,
});

registerDukanOrderRoutes(app, {
  getSock: () => sock,
  broadcastSSE,
  mirrorOrderQuietly,
});

// Max simultaneous SSE connections per user (L3). Browsers/tabs reconnect;
// without a cap a buggy client (or a leaked tab farm) accumulates unbounded
// sockets + heartbeat intervals. Over the cap the OLDEST connection for
// that user is dropped (it reconnects and re-inits) rather than refusing
// the newest tab outright.
export const MAX_SSE_CLIENTS_PER_USER = 5;

function dropOldestSseClientFor(userKey) {
  for (const candidate of sseClients) {
    if (String(candidate.userId || 'anon') !== userKey) continue;
    sseClients.delete(candidate);
    if (candidate.heartbeat) { try { clearInterval(candidate.heartbeat); } catch {} }
    try { candidate.res?.end?.(); } catch {}
    return true;
  }
  return false;
}

// Server-Sent Events (SSE) for Real-Time Updates
app.get('/events', apiAuth.run, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const client = {
    res,
    userId: req.auth?.userId || null,
    isOperator: Boolean(req.auth?.isOperator),
    heartbeat: null,
  };
  const clientKey = String(client.userId || 'anon');
  let sameUserCount = 0;
  for (const other of sseClients) {
    if (String(other.userId || 'anon') === clientKey) sameUserCount += 1;
  }
  while (sameUserCount >= MAX_SSE_CLIENTS_PER_USER && dropOldestSseClientFor(clientKey)) {
    sameUserCount -= 1;
  }
  sseClients.add(client);

  // Only operators receive the linked WhatsApp user details, QR code, and webhook config.
  const operatorUser = userInfo ? { name: userInfo.name, phone: userInfo.phone } : null;
  res.write(
    `data: ${JSON.stringify({
      type: 'init',
      status: connectionStatus,
      user: client.isOperator ? operatorUser : null,
      qr: client.isOperator ? currentQRDataUrl : null,
      n8nWebhookUrl: client.isOperator ? n8nWebhookUrl : '',
    })}\n\n`
  );

  // Heartbeat ping every 25s. A failed write means the socket is gone:
  // clear the interval (stored on the client so the L3 cap-drop can clear
  // it too), drop the client, and end the response.
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
      if (client.heartbeat === heartbeat) client.heartbeat = null;
      sseClients.delete(client);
      try { res.end(); } catch {}
    }
  }, 25000);
  client.heartbeat = heartbeat;

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(client);
  });
});

// The POS, served last so every /api route and /events above stay unshadowed.
installPosRoutes(app, DIST_DIR);

// Start Server & WhatsApp Socket
httpServer = app.listen(PORT, () => {
  console.log(`\n======================================================`);
  console.log(`🚀 WhatsApp Baileys + n8n Bridge running!`);
  console.log(`📱 POS app:       http://localhost:${PORT}`);
  console.log(`🛠️  Ops console:   http://localhost:${PORT}/ops`);
  console.log(`⚡ API Send:      POST http://localhost:${PORT}/api/send`);
  console.log(`🔗 n8n Webhook:   ${n8nWebhookUrl || '(Not configured yet - set in UI)'}`);
  console.log(`======================================================\n`);

  initWhatsApp();

  // Background Supabase Order-Status Bridge: ensures mobile/MCP status changes
  // dispatch customer WhatsApp updates (and new MCP orders fire FCM pushes) even
  // when the mobile tunnel was temporarily unreachable during tap/swipe.
  if (process.env.NODE_ENV !== 'test' && registryStatus() === 'configured') {
    const cloudBridge = createCloudStatusBridge({
      localOrders: dukanOrders,
      onNewOrderPush: async (newCloudOrder) => {
        await sendNewOrderPush(newCloudOrder);
        broadcastSSE({ type: 'dukan_new_order', order: newCloudOrder });
      },
      onOrderUpdated: (updatedOrder) => {
        broadcastSSE({ type: 'dukan_order_updated', order: updatedOrder });
      },
    });
    let bridgeBusy = false;
    const pollBridge = async () => {
      if (shuttingDown || bridgeBusy || connectionStatus !== 'connected' || !sock) return;
      bridgeBusy = true;
      try {
        const rows = await fetchRecentOrdersForBridge(80);
        if (rows) {
          const out = await cloudBridge.processSnapshot({ rows, sock });
          if (out.notifiedCount > 0) {
            console.log(`[CloudBridge] Dispatched ${out.notifiedCount} customer WhatsApp status update(s).`);
          }
        }
      } catch (err) {
        console.warn('[CloudBridge] Poll warning:', err?.message || err);
      } finally {
        bridgeBusy = false;
      }
    };
    setTimeout(() => void pollBridge(), 3000);
    bridgeInterval = setInterval(() => void pollBridge(), 5000);
  }
});

// Graceful shutdown on SIGTERM/SIGINT: flush the stores (the chat/message
// store's flush forces its debounced write), stop the status bridge, end
// the Baileys socket, close HTTP (ending SSE clients first so close() can
// complete), then exit. Idempotent — a second signal is ignored — and a
// forced exit after 3s guarantees the process goes away even if a socket
// or timer refuses to drain.
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  cancelScheduledReconnect();
  socketGeneration += 1;
  console.log(`\n[Shutdown] ${signal} received — flushing stores and closing...`);
  const forceExit = setTimeout(() => {
    console.warn('[Shutdown] Graceful close timed out; forcing exit.');
    process.exit(0);
  }, 3000);

  for (const flushStore of [store, dukanOrders, dukanCatalog]) {
    try {
      flushStore.flush?.();
    } catch (err) {
      console.warn('[Shutdown] Store flush failed:', err?.message || err);
    }
  }

  if (bridgeInterval) {
    clearInterval(bridgeInterval);
    bridgeInterval = null;
  }

  try {
    const closingSock = sock;
    sock = null;
    closingSock?.end?.();
  } catch {}

  for (const client of [...sseClients]) {
    try { client.res.end(); } catch {}
  }
  sseClients.clear();

  if (!httpServer) {
    clearTimeout(forceExit);
    process.exit(0);
    return;
  }
  httpServer.close(() => {
    clearTimeout(forceExit);
    process.exit(0);
  });
  try {
    httpServer.closeIdleConnections?.();
  } catch {}
}
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
