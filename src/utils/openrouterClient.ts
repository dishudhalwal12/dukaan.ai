// OpenRouter / OpenCode Go Client for Dukaan.AI

import { parseSseBuffer } from '../services/apiClient.ts';
import { apiUrl, authHeaders } from '../services/apiSession.ts';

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
}

export interface StreamChunk {
  text: string;
}

/**
 * Every model call goes through the bot, which holds the provider key. The key
 * is deliberately NOT shipped to the browser: all the client holds is the
 * shopkeeper's Supabase token.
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

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Calls the bot's AI completions proxy, with optional configured Local Edge SLM fallback.
 */
export async function callOpenRouter(options: GenerateContentOptions): Promise<{ text: string }> {
  const messages = buildMessages(options);
  let lastError: unknown = null;

  try {
    const response = await fetchJsonWithTimeout(
      apiUrl(AI_CHAT_ENDPOINT),
      {
        method: 'POST',
        headers: await authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ messages }),
      },
      options.timeoutMs || 25000
    );
    if (!response.ok) {
      throw new Error(`AI proxy error (${response.status}): ${await response.text()}`);
    }
    const data = await response.json();
    return { text: cleanModelOutput(data.choices?.[0]?.message?.content || '') };
  } catch (err: any) {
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
    try {
      const localRes = await fetchJsonWithTimeout(
        localUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: localModel, messages }),
        },
        10000
      );
      if (localRes.ok) {
        const data = await localRes.json();
        const rawContent = data.choices?.[0]?.message?.content || '';
        if (rawContent) return { text: cleanModelOutput(rawContent) };
      }
    } catch (localErr: any) {
      console.warn(`[Local SLM Fallback Failed]: ${localErr?.message || localErr}`);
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
  const streamResponse = await fetchJsonWithTimeout(
    apiUrl(AI_CHAT_ENDPOINT),
    {
      method: 'POST',
      headers: await authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ stream: true, messages }),
    },
    options.timeoutMs || 45000
  );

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
    reader.releaseLock();
  }
}
