import fs from 'fs';
import { store } from '../store.js';
import { buildOpenCodeRequest, resolveOpenCodeConfig, fetchWithTimeout } from '../aiProxy.js';
import { hasControlChars, resolveAndValidateWebhookUrl, httpsRequestWithPinnedDns } from '../security.js';
import { atomicWriteText } from '../atomicJson.js';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function upsertRootEnv(envPath, updates) {
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  for (const [k, v] of Object.entries(updates)) {
    if (hasControlChars(k) || hasControlChars(v)) {
      throw new Error('Invalid control characters in environment value');
    }
    const line = `${k}=${v}`;
    const pattern = new RegExp(`^${escapeRegExp(k)}=.*`, 'gm');
    if (pattern.test(content)) {
      // Replacer FUNCTION (L9): a replacement *string* interprets $&, $', $$
      // and $1 patterns, so a value containing `$&` (plausible in a pasted
      // URL/key) would splice the matched line or other content into .env.
      content = content.replace(pattern, () => line);
    } else {
      content += `\n${line}\n`;
    }
  }
  // Atomic tmp+fsync+rename (with a .bak of the previous file) instead of an
  // in-place truncate: a crash mid-write can no longer leave a half-written
  // .env that dotenv then silently mis-parses on the next boot.
  atomicWriteText(envPath, content);
}

export function registerWhatsappOpsRoutes(app, state) {
  const {
    rootEnvPath,
    authDir,
    getSock,
    getStatus,
    getQr,
    getWebhookUrl,
    setWebhookUrl,
    getWebhookLogs,
    clearSessionState,
    restartPairing,
    initWhatsApp,
    formatJid,
    broadcastSSE,
    evictAuthToken,
    // Single-socket lifecycle helpers owned by server.js (Batch 3A, H-B1):
    // scheduleReconnect is the one cancellable reconnect timer, endSocket
    // ends the current socket and awaits its close before we wipe AUTH_DIR.
    scheduleReconnect,
    endSocket,
  } = state;

  app.get('/api/qr', (req, res) => {
    const qrState = getQr();
    res.json({ status: getStatus(), qr: qrState.dataUrl, raw: qrState.raw });
  });

  app.post('/api/refresh-qr', async (req, res) => {
    try {
      await restartPairing({ wipeAuth: false });
      res.json({ success: true, message: 'Refreshing QR code...' });
    } catch (err) {
      console.error('[Baileys] Failed to refresh QR:', err?.message || err);
      res.status(500).json({ error: 'Failed to refresh QR code' });
    }
  });

  app.post('/api/pairing-code', async (req, res) => {
    const { phoneNumber } = req.body || {};
    if (!phoneNumber) return res.status(400).json({ error: 'Missing phoneNumber' });
    const cleanNumber = phoneNumber.toString().replace(/\D/g, '');
    const sock = getSock();
    if (!sock) return res.status(500).json({ error: 'WhatsApp socket not initialized yet' });
    try {
      const code = await sock.requestPairingCode(cleanNumber);
      res.json({ success: true, code });
    } catch (err) {
      console.error('[Baileys] Failed to generate pairing code:', err);
      res.status(500).json({ error: 'Failed to request pairing code' });
    }
  });

  app.post('/api/send', async (req, res) => {
    const { to, message } = req.body || {};
    if (!to || !message) {
      return res.status(400).json({
        error: 'Missing required fields',
        required: { to: 'Phone number (e.g. 919876543210)', message: 'Text message string' },
      });
    }
    const sock = getSock();
    if (getStatus() !== 'connected' || !sock) {
      return res.status(503).json({
        error: 'WhatsApp is not connected. Scan QR code or pair device first.',
        status: getStatus(),
      });
    }
    const jid = formatJid(to);
    if (!jid) return res.status(400).json({ error: 'Invalid phone number / JID format' });

    try {
      const result = await sock.sendMessage(jid, { text: message.toString() });
      const messageRecord = {
        id: result.key.id,
        remoteJid: jid,
        from: jid.replace(/@.*$/, ''),
        fromMe: true,
        pushName: state.getUserInfo()?.name || 'Me',
        text: message.toString(),
        timestamp: Date.now(),
        isGroup: jid.endsWith('@g.us'),
        status: 'SENT',
      };
      store.addMessage(messageRecord);
      broadcastSSE({ type: 'new_message', message: messageRecord });
      res.json({ success: true, messageId: result.key.id, to: jid, timestamp: messageRecord.timestamp });
    } catch (err) {
      console.error(`[API Send] Failed to send message to ${jid}:`, err);
      res.status(500).json({ error: 'Failed to send message' });
    }
  });

  app.get('/api/chats', (req, res) => {
    res.json({ chats: store.getChats() });
  });

  app.get('/api/chats/:jid/messages', (req, res) => {
    const jid = req.params.jid;
    store.markChatRead(jid);
    res.json({ messages: store.getMessages(jid) });
  });

  app.post('/api/chats/:jid/read', (req, res) => {
    store.markChatRead(req.params.jid);
    res.json({ success: true });
  });

  app.get('/api/webhook', (req, res) => {
    res.json({ webhookUrl: getWebhookUrl() });
  });

  app.post('/api/webhook', async (req, res) => {
    const { webhookUrl } = req.body || {};
    const check = await resolveAndValidateWebhookUrl(webhookUrl);
    if (!check.valid) return res.status(400).json({ error: check.error });

    try {
      upsertRootEnv(rootEnvPath, { N8N_WEBHOOK_URL: check.url });
    } catch (err) {
      // Surface the failure (L9): the old code logged and still answered
      // success, so the operator believed the URL was saved while the next
      // restart silently reverted to the old one.
      console.error('Failed to write .env:', err.message);
      return res.status(500).json({ error: 'Failed to persist webhook URL' });
    }
    setWebhookUrl(check.url);
    broadcastSSE({ type: 'config', n8nWebhookUrl: check.url });
    res.json({ success: true, webhookUrl: check.url });
  });

  app.post('/api/webhook/test', async (req, res) => {
    const webhookUrl = getWebhookUrl();
    if (!webhookUrl) return res.status(400).json({ error: 'No n8n Webhook URL configured' });
    const check = await resolveAndValidateWebhookUrl(webhookUrl);
    if (!check.valid || !check.url) return res.status(400).json({ error: check.error || 'Invalid webhook URL' });

    const testPayload = {
      event: 'test.webhook',
      from: '919876543210',
      fromJid: '919876543210@s.whatsapp.net',
      name: 'WhatsApp Test Contact',
      text: 'Hello from WhatsApp Baileys! If you see this in n8n, your webhook is working perfectly.',
      timestamp: new Date().toISOString(),
      isTest: true,
    };

    try {
      const startTime = Date.now();
      // Pinned-DNS delivery (M14): connect to the address validated above,
      // never a second resolution a rebinder could flip to a private IP.
      const response = await httpsRequestWithPinnedDns(check, {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(testPayload),
        timeoutMs: 8000,
      });
      response.__fetchTimeoutCleanup?.();
      const duration = Date.now() - startTime;
      const logEntry = {
        id: Date.now().toString(),
        timestamp: new Date().toISOString(),
        event: 'test.webhook',
        from: 'Test Event',
        name: 'n8n Connectivity Test',
        text: testPayload.text,
        status: response.ok ? 'success' : 'failed',
        responseCode: response.status,
        durationMs: duration,
      };
      getWebhookLogs().unshift(logEntry);
      broadcastSSE({ type: 'webhook_log', log: logEntry });
      res.json({
        success: response.ok,
        status: response.status,
        statusText: response.statusText,
        durationMs: duration,
      });
    } catch (err) {
      console.error('[Webhook Test] Request failed:', err?.message || err);
      res.status(500).json({ success: false, error: 'Webhook test request failed' });
    }
  });

  app.get('/api/webhook/logs', (req, res) => {
    res.json({ logs: getWebhookLogs() });
  });

  app.post('/api/logout', async (req, res) => {
    if (typeof evictAuthToken === 'function' && req.auth?.token) {
      evictAuthToken(req.auth.token);
    }
    const sock = getSock();
    try {
      if (sock) {
        await sock.logout().catch(() => {});
      }
    } catch {}
    // End the socket and await its close BEFORE wiping the auth dir, via the
    // server-owned helper when available; the single-flight guard plus the
    // single reconnect timer in server.js ensure the logged-out close event
    // and this timer cannot double-initialize two sockets.
    try {
      if (typeof endSocket === 'function') {
        await endSocket();
      } else if (sock) {
        sock.end();
      }
    } catch {}
    try {
      fs.rmSync(authDir, { recursive: true, force: true });
    } catch {}
    clearSessionState();
    broadcastSSE({ type: 'status', status: 'disconnected', reason: 'manual_logout' });
    if (typeof scheduleReconnect === 'function') {
      scheduleReconnect(1500);
    } else {
      setTimeout(() => initWhatsApp(), 1500);
    }
    res.json({ success: true, message: 'Logged out. Initializing new QR code...' });
  });

  function currentAiSummary() {
    const oc = resolveOpenCodeConfig(process.env);
    const hasOpenCode = Boolean(oc.apiKey);
    const hasGroq = Boolean(process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim());
    const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim());
    return {
      hasApiKey: hasOpenCode || hasGroq || hasOpenRouter,
      model: hasOpenCode
        ? oc.model
        : hasGroq
          ? process.env.GROQ_MODEL || 'qwen/qwen3.8-27b'
          : process.env.OPENROUTER_MODEL || 'openrouter/free',
      provider: hasOpenCode ? 'OpenCode Go' : hasGroq ? 'Groq' : 'OpenRouter',
    };
  }

  app.get('/api/dukan/ai-config', (req, res) => {
    res.json(currentAiSummary());
  });

  app.post('/api/dukan/ai-config', (req, res) => {
    const { apiKey, model, provider } = req.body || {};
    if (hasControlChars(apiKey) || hasControlChars(model) || hasControlChars(provider)) {
      return res.status(400).json({ error: 'Invalid control characters in AI config' });
    }

    const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : undefined;
    const trimmedModel = typeof model === 'string' ? model.trim() : undefined;
    const isOpenCode = provider === 'OpenCode Go' || (trimmedKey && trimmedKey.startsWith('oc_'));
    const isGroq = !isOpenCode && (provider === 'Groq' || (trimmedKey && trimmedKey.startsWith('gsk_')));

    const updates = {};
    if (isOpenCode) {
      if (trimmedKey !== undefined) process.env.OPENCODE_API_KEY = trimmedKey;
      if (trimmedModel) process.env.OPENCODE_MODEL = trimmedModel;
      updates.OPENCODE_API_KEY = process.env.OPENCODE_API_KEY || '';
      updates.OPENCODE_MODEL = process.env.OPENCODE_MODEL || 'deepseek-v4.1-flash';
    } else if (isGroq) {
      if (trimmedKey !== undefined) process.env.GROQ_API_KEY = trimmedKey;
      if (trimmedModel) process.env.GROQ_MODEL = trimmedModel;
      updates.GROQ_API_KEY = process.env.GROQ_API_KEY || '';
      updates.GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
    } else {
      if (trimmedKey !== undefined) process.env.OPENROUTER_API_KEY = trimmedKey;
      if (trimmedModel) process.env.OPENROUTER_MODEL = trimmedModel;
      updates.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
      updates.OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'openrouter/free';
    }

    try {
      upsertRootEnv(rootEnvPath, updates);
    } catch (err) {
      // Surface the failure (L9) instead of reporting a saved config that
      // the next restart will lose.
      console.error('Failed to update .env:', err.message);
      return res.status(500).json({ error: 'Failed to persist AI config' });
    }

    res.json({ success: true, ...currentAiSummary() });
  });

  app.post('/api/dukan/ai-test', async (req, res) => {
    const oc = resolveOpenCodeConfig(process.env);
    const groqKey = (process.env.GROQ_API_KEY || '').trim();
    const groqModel = (process.env.GROQ_MODEL || 'qwen/qwen3.8-27b').trim();
    const openRouterKey = (process.env.OPENROUTER_API_KEY || '').trim();
    const openRouterModel = (process.env.OPENROUTER_MODEL || 'openrouter/free').trim();

    const testMessages = [
      { role: 'system', content: 'You are Bhaiya from Dukan shop. Reply in 1 warm sentence in Hinglish.' },
      { role: 'user', content: 'Bhaiya, Maggi hai kya?' },
    ];

    try {
      const startTime = Date.now();
      let provider;
      let model;
      let response;

      if (oc.apiKey) {
        provider = 'OpenCode Go';
        model = oc.model;
        const built = buildOpenCodeRequest({
          body: { messages: testMessages, temperature: 0.5, max_tokens: 1000 },
          apiKey: oc.apiKey,
          baseUrl: oc.baseUrl,
          model: oc.model,
          sessionId: 'dukaan-ai-connectivity-test',
          reasoningEffort: 'low',
        });
        response = await fetchWithTimeout(built.url, built.init, { timeoutMs: 30_000 });
      } else if (groqKey) {
        provider = 'Groq';
        model = groqModel;
        response = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: groqModel, messages: testMessages, temperature: 0.6, max_completion_tokens: 100, top_p: 0.95 }),
        }, { timeoutMs: 30_000 });
      } else if (openRouterKey) {
        provider = 'OpenRouter';
        model = openRouterModel;
        response = await fetchWithTimeout('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${openRouterKey}`,
            'HTTP-Referer': 'http://localhost:3000',
            'X-Title': 'Dukan AI Assistant',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: openRouterModel, messages: testMessages, max_tokens: 60 }),
        }, { timeoutMs: 30_000 });
      } else {
        return res.status(400).json({ success: false, error: 'No AI provider API key configured yet.' });
      }

      const data = await response.json();
      response.__fetchTimeoutCleanup?.();
      const durationMs = Date.now() - startTime;
      if (!response.ok) {
        return res.status(response.status).json({
          success: false,
          error: data.error?.message || `HTTP ${response.status}`,
          durationMs,
        });
      }
      return res.json({
        success: true,
        model,
        provider,
        reply: data.choices?.[0]?.message?.content || 'No text returned',
        durationMs,
      });
    } catch (err) {
      console.error('[AI Test] Error:', err?.message || err);
      return res.status(500).json({ success: false, error: 'AI connectivity test failed' });
    }
  });
}
