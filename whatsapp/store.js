import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteJson, readJsonWithBackup } from './atomicJson.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, 'store');
// Overridable (like DUKAN_ORDERS_FILE / DUKAN_CATALOG_FILE) so tests can pin
// these stores to a throwaway directory instead of the live store. Read once
// at import time, so the override must be set before this module loads.
const CHATS_FILE = process.env.DUKAN_CHATS_FILE
  ? path.resolve(process.env.DUKAN_CHATS_FILE)
  : path.join(DATA_DIR, 'chats.json');
const MESSAGES_FILE = process.env.DUKAN_MESSAGES_FILE
  ? path.resolve(process.env.DUKAN_MESSAGES_FILE)
  : path.join(DATA_DIR, 'messages.json');

// Ensure store directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// In-memory caches. Load fail-closed: a missing file is a fresh install, but
// a corrupt file recovers from the .bak copy written by atomicWriteJson —
// and if that is unusable too, readJsonWithBackup throws at import rather
// than silently starting from an empty chat/message history.
let chats = readJsonWithBackup(CHATS_FILE, () => [], (v) => Array.isArray(v));
let messages = readJsonWithBackup(
  MESSAGES_FILE,
  () => ({}),
  (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
); // jid -> array of message objects

function saveChats() {
  try {
    atomicWriteJson(CHATS_FILE, chats);
  } catch (err) {
    console.error('Failed to save chats to disk:', err.message);
  }
}

function saveMessages() {
  try {
    atomicWriteJson(MESSAGES_FILE, messages);
  } catch (err) {
    console.error('Failed to save messages to disk:', err.message);
  }
}

// --- Debounced persistence (H-B7) -------------------------------------------
// Policy: keep ALL chats/messages in memory and on disk (no per-chat cap or
// truncation). export_training_data.js and the ops chat readers consume the
// full JSON files, so dropping history would silently change their input; a
// JSONL append would change the on-disk format those readers expect. The cost
// that actually hurt was rewriting both whole files synchronously on EVERY
// message (O(n^2) over a burst, event-loop stalls inside messages.upsert).
// Instead, mutations only mark their file dirty and schedule one coalesced
// atomic write 250ms later; a burst of N messages costs one rewrite. The
// trade-off is a <=250ms window where the newest messages exist only in
// memory — flush() (wired into graceful shutdown in server.js) forces the
// pending write immediately, so a clean shutdown loses nothing.
export const STORE_SAVE_DEBOUNCE_MS = 250;
let chatsDirty = false;
let messagesDirty = false;
let saveTimer = null;

function flushPendingWrites() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (chatsDirty) {
    chatsDirty = false;
    saveChats();
  }
  if (messagesDirty) {
    messagesDirty = false;
    saveMessages();
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(flushPendingWrites, STORE_SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

export const store = {
  getChats() {
    return [...chats].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  },

  getMessages(jid) {
    return messages[jid] || [];
  },

  addMessage(msg) {
    const jid = msg.remoteJid;
    if (!jid) return;

    if (!messages[jid]) {
      messages[jid] = [];
    }

    // Check if message already exists by id
    const existingIndex = messages[jid].findIndex((m) => m.id === msg.id);
    if (existingIndex >= 0) {
      const merged = { ...messages[jid][existingIndex], ...msg };
      // WhatsApp echoes our own sent messages back through the socket, and that
      // echo carries source:'human'. Never let it overwrite a reply the bot
      // recorded itself, or training exports would lose every bot turn.
      if (messages[jid][existingIndex].source === 'bot' || msg.source === 'bot') {
        merged.source = 'bot';
      }
      messages[jid][existingIndex] = merged;
    } else {
      messages[jid].push(msg);
      // Preserve all precious customer message history (no truncation)
    }

    // Update or insert chat entry
    let chat = chats.find((c) => c.jid === jid);
    const lastText = msg.text || (msg.mediaType ? `[${msg.mediaType}]` : '');
    const jidLocal = (() => { const at = String(jid || '').indexOf('@'); return at === -1 ? String(jid || '') : String(jid).slice(0, at); })();
    const displayName = msg.pushName || chat?.name || jidLocal;

    if (chat) {
      chat.lastMessage = lastText;
      chat.timestamp = msg.timestamp || Date.now();
      if (msg.pushName && (!chat.name || chat.name === jidLocal)) {
        chat.name = msg.pushName;
      }
      if (!msg.fromMe) {
        chat.unread = (chat.unread || 0) + 1;
      }
    } else {
      chat = {
        jid,
        name: displayName,
        lastMessage: lastText,
        timestamp: msg.timestamp || Date.now(),
        unread: msg.fromMe ? 0 : 1,
      };
      chats.push(chat);
    }

    chatsDirty = true;
    messagesDirty = true;
    scheduleSave();
    return chat;
  },

  markChatRead(jid) {
    const chat = chats.find((c) => c.jid === jid);
    if (chat) {
      chat.unread = 0;
      chatsDirty = true;
      scheduleSave();
    }
  },

  // Forces any pending debounced write to disk immediately. Graceful
  // shutdown calls this, so the debounce window never survives a clean stop.
  flush() {
    flushPendingWrites();
  },

  clear() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    chats = [];
    messages = {};
    chatsDirty = false;
    messagesDirty = false;
    saveChats();
    saveMessages();
  }
};
