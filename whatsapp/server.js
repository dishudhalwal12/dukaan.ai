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
} from './aiProxy.js';
import { resolveLocation } from './locationFetcher.js';
import { transcribeAudioMessage } from './audioTranscriber.js';
import {
  securityHeadersMiddleware,
  resolveAndValidateWebhookUrl,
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
app.use(express.json({ limit: '10mb' }));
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
  if (sock && connectionStatus !== 'connected') {
    try {
      sock.end();
    } catch {}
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
  initWhatsApp();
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
    const response = await fetch(check.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Baileys-n8n-Bridge/1.0',
      },
      body: JSON.stringify({
        event: 'message.received',
        ...messageData,
      }),
      redirect: 'error',
    });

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

// Initialize WhatsApp Socket
async function initWhatsApp() {
  try {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    connectionStatus = 'connecting';
    broadcastSSE({ type: 'status', status: connectionStatus });

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[Baileys] Connecting using WhatsApp Web v${version.join('.')} (isLatest: ${isLatest})`);

    sock = makeWASocket({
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

    sock.ev.process(async (events) => {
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
            id: sock.user?.id || '',
            phone: (sock.user?.id || '').replace(/@.*$/, '').replace(/:\d+/, ''),
            name: sock.user?.name || sock.user?.notify || 'WhatsApp User',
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
            setTimeout(() => { if (!shuttingDown) initWhatsApp(); }, 2000);
          } else {
            connectionStatus = 'connecting';
            persistLocalQrSnapshot();
            broadcastSSE({ type: 'status', status: 'connecting' });
            console.log('[Baileys] Reconnecting in 3 seconds...');
            setTimeout(() => { if (!shuttingDown) initWhatsApp(); }, 3000);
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

          const unwrappedMsg = unwrapMessage(msg.message);
          let text = extractMessageText(unwrappedMsg);
          let locationData = null;
          let isVoiceNote = false;

          // 1. Process Voice Note / Audio Message
          if (unwrappedMsg?.audioMessage) {
            isVoiceNote = true;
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
          const customerPhone = resolvePhoneNumber(remoteJid, AUTH_DIR);

          const messageRecord = {
            id: msg.key.id,
            remoteJid,
            from: customerPhone || remoteJid.replace(/@.*$/, ''),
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
              const turnKey = customerPhone || remoteJid;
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

                if (!dukanBot.shouldEngage(remoteJid, text)) {
                  // Not engaged: the bot only answers after the customer sends "/hey".
                  // Personal contacts messaging the shopkeeper's number are left untouched.
                  console.log(`[Dukan Bot] Ignored (no "/hey" trigger): ${remoteJid}`);
                  return;
                }
                try {
                  const botResult = await dukanBot.handleMessage(messageRecord, sock, locationData);
                  if (botResult?.reply) {
                    const replyResult = await sock.sendMessage(remoteJid, { text: botResult.reply });
                    const botReplyRecord = {
                      id: replyResult?.key?.id || ('bot-' + Date.now()),
                      remoteJid,
                      from: customerPhone || remoteJid.replace(/@.*$/, ''),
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
                  }

                  if (botResult?.newOrder) {
                    console.log(`\n🛎️ [Dukan] NEW ORDER CREATED & BROADCAST!`);
                    console.log(`   Order ID: #${botResult.newOrder.id}`);
                    console.log(`   Customer: ${botResult.newOrder.customerName} (${botResult.newOrder.customerPhone})`);
                    console.log(`   Address:  ${botResult.newOrder.deliveryAddress}`);
                    console.log(`   Items:    ${(botResult.newOrder.items || []).map(it => `${it.quantity}x ${it.name} (₹${it.price || 0})`).join(', ')}`);
                    console.log(`   Total:    ₹${botResult.newOrder.totalAmount}\n`);
                    // Mirror into Supabase so the shopkeeper's app sees it too.
                    const mirror = await mirrorOrder(botResult.newOrder);
                    if (mirror.ok) console.log(`   Mirrored to Supabase (shop ${botResult.newOrder.userId}).`);
                    else if (!mirror.skipped) console.warn(`   ⚠️ Supabase mirror failed: ${mirror.error}`);
                    // Trigger real high-priority FCM push alert to the shopkeeper's phone(s).
                    void sendNewOrderPush(botResult.newOrder).then((pushRes) => {
                      if (pushRes.sent > 0) {
                        console.log(`   📲 FCM Push sent to ${pushRes.sent} device(s) for Order #${botResult.newOrder.id}`);
                      }
                    });
                    broadcastSSE({
                      type: 'dukan_new_order',
                      order: botResult.newOrder,
                    });
                  }
                } catch (botErr) {
                  console.error('[Dukan Bot Error]:', botErr);
                }
              });
            }
          }
        }
      }
    });
  } catch (err) {
    console.error('[Baileys] Error starting socket:', err);
    connectionStatus = 'disconnected';
    broadcastSSE({ type: 'status', status: connectionStatus, error: err.message });
    setTimeout(() => { if (!shuttingDown) initWhatsApp(); }, 5000);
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

function createSseRedactionStream() {
  let buf = '';
  return new Transform({
    transform(chunk, _enc, cb) {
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
  const candidates = buildAiCandidateRequests({
    body: sanitized.body,
    env: process.env,
    referer: `${req.protocol}://${req.get('host')}`,
    title: 'Dukaan.AI',
    sessionId,
  });

  if (candidates.length === 0) {
    return res.status(503).json({ error: 'ai_not_configured' });
  }

  let lastStatus = 502;
  let lastText = '';
  let lastContentType = 'application/json';

  for (const candidate of candidates) {
    try {
      const upstream = await fetch(candidate.url, candidate.init);
      const contentType = upstream.headers.get('content-type') || 'application/json';

      if (sanitized.body.stream && upstream.ok && upstream.body) {
        res.status(upstream.status);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        Readable.fromWeb(upstream.body).pipe(createSseRedactionStream()).pipe(res);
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
    }
  }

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
});

registerDukanOrderRoutes(app, {
  getSock: () => sock,
  broadcastSSE,
  mirrorOrderQuietly,
});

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
  };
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

  // Heartbeat ping every 25s
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      clearInterval(heartbeat);
    }
  }, 25000);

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

// Graceful shutdown on SIGTERM/SIGINT: flush the synchronous stores, stop
// the status bridge, end the Baileys socket, close HTTP (ending SSE clients
// first so close() can complete), then exit. Idempotent — a second signal
// is ignored — and a forced exit after 3s guarantees the process goes away
// even if a socket or timer refuses to drain. Store writes are synchronous
// on every mutation, so flush() is belt-and-braces, not a buffer drain.
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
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
    sock?.end?.();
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
