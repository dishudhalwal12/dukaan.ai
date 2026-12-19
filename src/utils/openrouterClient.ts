// OpenRouter / OpenCode Go Client for Dukaan.AI

import { parseSseBuffer } from '../services/apiClient.ts';
import { aiUrl, authHeaders } from '../services/apiSession.ts';

export interface OpenRouterMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{
    type: 'text' | 'image_url';
    text?: string;
    image_url?: { url: string };
  }>;
}

export interface GenerateContentOptions {
  contents?: any;
  prompt?: string;
  systemInstruction?: string;
  messages?: OpenRouterMessage[];
  config?: {
    systemInstruction?: string;
    responseMimeType?: string;
  };
  timeoutMs?: number;
  /** Caller-owned abort (e.g. a superseded insights generation). */
  signal?: AbortSignal;
}

export interface StreamChunk {
  text: string;
}

/**
 * Every model call goes through the AI proxy, which holds the provider key.
 * The key is deliberately NOT shipped to the browser: all the client holds is
 * the shopkeeper's Supabase token. On the web the proxy is same-origin (the
 * Vercel serverless function, or the bot when it serves the page / Vite
 * proxies to it); only the native app reaches it via the bot tunnel.
 */
export const AI_CHAT_ENDPOINT = '/api/ai/chat/completions';

/**
 * Strips reasoning tokens (<think>...</think>) and markdown fences from model responses.
 */
export function cleanModelOutput(text: string): string {
  if (!text) return '';
  let cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (cleaned.startsWith('```json')) cleaned = cleaned.slice(7);
  else if (cleaned.startsWith('```')) cleaned = cleaned.slice(3);
  if (cleaned.endsWith('```')) cleaned = cleaned.slice(0, -3);
  return cleaned.trim();
}

function buildMessages(options: GenerateContentOptions): OpenRouterMessage[] {
  const messages: OpenRouterMessage[] = [];
  const sys = options.systemInstruction || options.config?.systemInstruction;
  if (sys) messages.push({ role: 'system', content: sys });

  if (options.messages?.length) {
    messages.push(...options.messages);
    return messages;
  }

  const rawContents = options.contents ?? options.prompt;
  if (typeof rawContents === 'string') {
    messages.push({ role: 'user', content: rawContents });
  } else if (Array.isArray(rawContents)) {
    const parts: any[] = [];
    for (const item of rawContents) {
      if (typeof item === 'string') {
        parts.push({ type: 'text', text: item });
      } else if (item?.inlineData) {
        const mime = item.inlineData.mimeType || 'image/jpeg';
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${item.inlineData.data}` },
        });
      }
    }
    messages.push({ role: 'user', content: parts.length > 0 ? parts : String(rawContents) });
  } else if (rawContents) {
    messages.push({ role: 'user', content: String(rawContents) });
  }

  return messages;
}

interface TimedFetch {
  response: Response;
  /** Disarm the timeout plus the external-signal link. Callers invoke this
   * only after the response body has been fully consumed (or the stream has
   * ended/errored) — that is the whole point: the timer used to be disarmed
   * the moment the headers arrived, so a body that then hung spun the UI
   * forever. */
  cleanup: () => void;
}

async function startTimedFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<TimedFetch> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  };
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { response, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Calls the bot's AI completions proxy, with optional configured Local Edge SLM fallback.
 */
export async function callOpenRouter(options: GenerateContentOptions): Promise<{ text: string }> {
  const messages = buildMessages(options);
  let lastError: unknown = null;

  try {
    // The timer stays armed until the JSON body below has been consumed:
    // startTimedFetch's cleanup runs in the finally, after response.json().
    const started = await startTimedFetch(
      aiUrl(AI_CHAT_ENDPOINT),
      {
        method: 'POST',
        headers: await authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ messages }),
      },
      options.timeoutMs || 25000,
      options.signal
    );
    try {
      const response = started.response;
      if (!response.ok) {
        throw new Error(`AI proxy error (${response.status}): ${await response.text()}`);
      }
      const data = await response.json();
      return { text: cleanModelOutput(data.choices?.[0]?.message?.content || '') };
    } finally {
      started.cleanup();
    }
  } catch (err: any) {
    // A caller abort is not a proxy failure: do not wander into the fallback.
    if (options.signal?.aborted) throw err;
    lastError = err;
    console.warn(`[AI Proxy Failed]: ${err?.message || err}. Falling back to Local SLM...`);
  }

  // Only attempt Local Edge SLM when explicitly configured (no hardcoded loopback default).
  const localUrl =
    (typeof process !== 'undefined' && process.env?.LLM_BASE_URL) ||
    (typeof import.meta !== 'undefined' && (import.meta as any).env?.VITE_LLM_BASE_URL) ||
    '';

  if (localUrl) {
    const localModel =
      (typeof process !== 'undefined' && process.env?.LLM_MODEL_NAME) ||
      'models/dukaan-qwen-1.5b-fused-4bit';
    let localStarted: TimedFetch | null = null;
    try {
      localStarted = await startTimedFetch(
        localUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: localModel, messages }),
        },
        10000,
        options.signal
      );
      if (localStarted.response.ok) {
        const data = await localStarted.response.json();
        const rawContent = data.choices?.[0]?.message?.content || '';
        if (rawContent) return { text: cleanModelOutput(rawContent) };
      }
    } catch (localErr: any) {
      console.warn(`[Local SLM Fallback Failed]: ${localErr?.message || localErr}`);
    } finally {
      localStarted?.cleanup();
    }
  }

  throw lastError || new Error('AI proxy and Local SLM fallback failed');
}

function extractSseChunkText(payloadStr: string): { done: boolean; text?: string } {
  const trimmed = payloadStr.trim();
  if (!trimmed) return { done: false };
  if (trimmed === '[DONE]') return { done: true };
  try {
    const parsed = JSON.parse(trimmed);
    const textChunk = parsed.choices?.[0]?.delta?.content ?? parsed.choices?.[0]?.message?.content;
    if (textChunk) return { done: false, text: textChunk };
  } catch {
    // Ignore malformed SSE JSON chunk
  }
  return { done: false };
}

/**
 * Streams chat completions from the bot's AI proxy over SSE.
 */
export async function* streamOpenRouter(options: GenerateContentOptions): AsyncGenerator<StreamChunk> {
  const messages = buildMessages(options);
  // The timeout covers the whole stream now (not just the headers), and a
  // caller signal (a superseded insights generation) aborts it mid-read.
  // Cleanup runs when this generator completes, errors, or is returned
  // early by its consumer.
  const started = await startTimedFetch(
    aiUrl(AI_CHAT_ENDPOINT),
    {
      method: 'POST',
      headers: await authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ stream: true, messages }),
    },
    options.timeoutMs || 45000,
    options.signal
  );

  try {
    const streamResponse = started.response;
    if (!streamResponse.ok) {
      throw new Error(`AI proxy stream error (${streamResponse.status}): ${await streamResponse.text()}`);
    }
    if (!streamResponse.body) {
      throw new Error('AI proxy stream returned no body');
    }

    const contentType = streamResponse.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const jsonData = await streamResponse.json();
      const content = jsonData?.choices?.[0]?.message?.content;
      if (content) yield { text: cleanModelOutput(content) };
      return;
    }

    const reader = streamResponse.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let rest = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const parsed = parseSseBuffer(rest + decoder.decode(value, { stream: true }));
        rest = parsed.rest;
        for (const msg of parsed.messages) {
          const res = extractSseChunkText(msg);
          if (res.text) yield { text: res.text };
          if (res.done) return;
        }
      }
      const trailing = parseSseBuffer(rest + decoder.decode() + '\n\n');
      for (const msg of trailing.messages) {
        const res = extractSseChunkText(msg);
        if (res.text) yield { text: res.text };
        if (res.done) return;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock already released by an abort/error path.
      }
    }
  } finally {
    started.cleanup();
  }
}
