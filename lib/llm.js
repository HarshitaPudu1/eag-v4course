// Streaming chat calls for Gemini, Claude and OpenAI. Works in the extension (service worker / pages)
// and in Node 18+ (global fetch, TextDecoder, performance).
import { toGeminiSchema, toOpenAISchema } from './schema.js';

export const DEFAULT_ENDPOINTS = {
  gemini: 'https://generativelanguage.googleapis.com',
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com'
};

/** Parses a Server-Sent Events response body into {event, data} records. */
export async function* sseEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const ev = { event: 'message', data: '' };
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev.event = line.slice(6).trim();
        else if (line.startsWith('data:')) ev.data += (ev.data ? '\n' : '') + line.slice(5).replace(/^ /, '');
      }
      if (ev.data) yield ev;
    }
  }
}

class HttpError extends Error {
  constructor(status, message) { super(`${status}: ${message}`); this.status = status; }
}

async function failIfBad(res) {
  if (res.ok) return;
  let msg = `HTTP ${res.status}`;
  try {
    const j = await res.json();
    msg = j?.error?.message || j?.error?.type || j?.message || msg;
  } catch {}
  throw new HttpError(res.status, msg);
}

/**
 * Streams one chat completion.
 * @returns {Promise<{text, usage:{input, output}, ttftMs, totalMs}>}
 */
export async function streamChat({ provider, model, apiKey, system, messages, schema, maxTokens = 2000, onDelta, signal, endpoints = DEFAULT_ENDPOINTS, fetchImpl }) {
  const f = fetchImpl || fetch;
  if (!apiKey) { const e = new Error(`No API key set for ${provider}.`); e.code = 'NO_KEY'; throw e; }
  const t0 = performance.now();
  let ttftMs = null;
  let text = '';
  const usage = { input: 0, output: 0 };
  const push = (d) => {
    if (!d) return;
    if (ttftMs === null) ttftMs = performance.now() - t0;
    text += d;
    onDelta && onDelta(d, text);
  };
  const base = endpoints[provider] || DEFAULT_ENDPOINTS[provider];

  if (provider === 'gemini') {
    const gen = { temperature: 0.3, maxOutputTokens: Math.max(maxTokens, 4000) };
    if (schema) { gen.responseMimeType = 'application/json'; gen.responseSchema = toGeminiSchema(schema); }
    if (/2\.5-flash/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 }; // fastest replies on 2.5 Flash
    const res = await f(`${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: gen
      })
    });
    await failIfBad(res);
    for await (const ev of sseEvents(res)) {
      const j = JSON.parse(ev.data);
      if (j.error) throw new HttpError(j.error.code || 500, j.error.message);
      for (const p of j.candidates?.[0]?.content?.parts || []) if (!p.thought) push(p.text);
      const u = j.usageMetadata;
      if (u) { usage.input = u.promptTokenCount || 0; usage.output = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0); }
    }
  } else if (provider === 'anthropic') {
    const res = await f(`${base}/v1/messages`, {
      method: 'POST', signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages, stream: true })
    });
    await failIfBad(res);
    for await (const ev of sseEvents(res)) {
      const j = JSON.parse(ev.data);
      if (j.type === 'error') throw new HttpError(529, j.error?.message || 'stream error');
      if (j.type === 'message_start') {
        const u = j.message?.usage || {};
        usage.input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        usage.output = u.output_tokens || 0;
      } else if (j.type === 'content_block_delta' && j.delta?.type === 'text_delta') push(j.delta.text);
      else if (j.type === 'message_delta' && j.usage) usage.output = j.usage.output_tokens ?? usage.output;
    }
  } else if (provider === 'openai') {
    const body = { model, messages: [{ role: 'system', content: system }, ...messages], stream: true, stream_options: { include_usage: true } };
    if (schema) body.response_format = { type: 'json_schema', json_schema: { name: 'explanation', strict: true, schema: toOpenAISchema(schema) } };
    const res = await f(`${base}/v1/chat/completions`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body)
    });
    await failIfBad(res);
    for await (const ev of sseEvents(res)) {
      if (ev.data === '[DONE]') break;
      const j = JSON.parse(ev.data);
      push(j.choices?.[0]?.delta?.content);
      if (j.usage) { usage.input = j.usage.prompt_tokens || 0; usage.output = j.usage.completion_tokens || 0; }
    }
  } else {
    throw new Error(`Unknown provider: ${provider}`);
  }

  if (!text) throw new Error('Empty response from model');
  return { text, usage, ttftMs, totalMs: performance.now() - t0 };
}
