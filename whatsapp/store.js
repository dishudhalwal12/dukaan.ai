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
    const displayName = msg.pushName || chat?.name || jid.replace(/@.*$/, '');

    if (chat) {
      chat.lastMessage = lastText;
      chat.timestamp = msg.timestamp || Date.now();
      if (msg.pushName && (!chat.name || chat.name === jid.replace(/@.*$/, ''))) {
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

    saveChats();
    saveMessages();
    return chat;
  },

  markChatRead(jid) {
    const chat = chats.find((c) => c.jid === jid);
    if (chat) {
      chat.unread = 0;
      saveChats();
    }
  },

  // Re-writes the in-memory state to disk. Every mutation already saves
  // synchronously, so this is a belt-and-braces no-op for async buffering —
  // it exists so graceful shutdown has an explicit flush point.
  flush() {
    saveChats();
    saveMessages();
  },

  clear() {
    chats = [];
    messages = {};
    saveChats();
    saveMessages();
  }
};
