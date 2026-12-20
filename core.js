// Shared core: prompts, JSON schema + validator, streaming LLM clients, validate-and-retry loop.
// Loaded as a plain script by the service worker (importScripts), the content script, and
// required from Node by bench/run.js — so it has no chrome.* dependencies.
(function (root) {
  const LEVEL_HINTS = {
    beginner: 'The reader is new to this topic. Use plain words, no unexplained jargon, and a concrete everyday analogy.',
    intermediate: 'The reader is a working software engineer. Be clear and practical; define any specialised terms briefly.',
    expert: 'The reader is a senior AI/ML engineer. Be precise and dense; mention trade-offs, edge cases and how it is used in production.'
  };

  // ---------- Output schema (JSON Schema draft-07 subset; validated by validate() below) ----------
  const EXPLAIN_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'explanation', 'analogy', 'key_points', 'example', 'flashcard'],
    properties: {
      title: { type: 'string', minLength: 1, maxWords: 8 },
      explanation: { type: 'string', minLength: 20 },
      analogy: { type: 'string' },
      key_points: { type: 'array', minItems: 3, maxItems: 5, items: { type: 'string', minLength: 1 } },
      example: {
        anyOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            required: ['language', 'code'],
            properties: { language: { type: 'string', minLength: 1 }, code: { type: 'string', minLength: 1, maxLines: 25 } }
          }
        ]
      },
      flashcard: {
        type: 'object',
        additionalProperties: false,
        required: ['q', 'a'],
        properties: { q: { type: 'string', minLength: 1 }, a: { type: 'string', minLength: 1 } }
      }
    }
  };

  const EXPLAIN_SYSTEM = `You are a sharp, friendly tutor helping an engineer learn while reading (AI, agents, LLMs, cloud, code, or any topic).
Explain the SELECTED TEXT, using the page title only as context.
Respond with ONLY a JSON object, no prose before or after, no markdown fences, matching exactly this JSON Schema:
${JSON.stringify(EXPLAIN_SCHEMA)}
Field notes: "title" max 8 words; "explanation" is markdown, 3-6 sentences; "analogy" is one sentence (empty string if none); "key_points" has 3 to 5 crisp bullets; "example" is null when code would not help, else short runnable code (max 25 lines); "flashcard" is one question testing the core idea plus a concise answer. Every key is required and no other keys are allowed.`;

  const FOLLOWUP_SYSTEM = `You are a sharp, friendly tutor. The user selected some text, you already explained it (your explanation is in the conversation as JSON).
Now answer the user's follow-up question in concise markdown (max ~150 words unless code is needed). Use fenced code blocks for code.`;

  function explainPrompt(text, page, level) {
    return `Level: ${level} — ${LEVEL_HINTS[level] || LEVEL_HINTS.intermediate}
Page: ${(page && page.title) || ''} (${(page && page.url) || ''})

SELECTED TEXT:
"""
${text}
"""`;
  }

  // ---------- Validator ----------
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

  function validateNode(v, schema, path, errs) {
    if (schema.anyOf) {
      const branches = schema.anyOf.map((s) => {
        const e = [];
        validateNode(v, s, path, e);
        return e;
      });
      if (!branches.some((e) => e.length === 0)) {
        // report the errors of the branch whose type matches, else the first
        const pick = schema.anyOf.findIndex((s) => s.type === typeOf(v));
        errs.push(...branches[pick >= 0 ? pick : 0]);
      }
      return;
    }
    const t = typeOf(v);
    if (schema.type && schema.type !== t) {
      errs.push(`${path || '$'}: expected ${schema.type}, got ${t}`);
      return;
    }
    if (t === 'string') {
      if (schema.minLength && v.trim().length < schema.minLength) errs.push(`${path}: must be at least ${schema.minLength} characters`);
      if (schema.maxWords && v.trim().split(/\s+/).length > schema.maxWords) errs.push(`${path}: must be at most ${schema.maxWords} words`);
      if (schema.maxLines && v.split('\n').length > schema.maxLines) errs.push(`${path}: must be at most ${schema.maxLines} lines`);
    } else if (t === 'array') {
      if (schema.minItems !== undefined && v.length < schema.minItems) errs.push(`${path}: needs at least ${schema.minItems} items (got ${v.length})`);
      if (schema.maxItems !== undefined && v.length > schema.maxItems) errs.push(`${path}: allows at most ${schema.maxItems} items (got ${v.length})`);
      if (schema.items) v.forEach((x, i) => validateNode(x, schema.items, `${path}[${i}]`, errs));
    } else if (t === 'object') {
      (schema.required || []).forEach((k) => {
        if (!(k in v)) errs.push(`${path ? path + '.' : ''}${k}: required property is missing`);
      });
      Object.keys(v).forEach((k) => {
        const sub = (schema.properties || {})[k];
        if (!sub) {
          if (schema.additionalProperties === false) errs.push(`${path ? path + '.' : ''}${k}: unexpected property`);
        } else validateNode(v[k], sub, `${path ? path + '.' : ''}${k}`, errs);
      });
    }
  }

  function validate(obj, schema = EXPLAIN_SCHEMA) {
    const errs = [];
    validateNode(obj, schema, '', errs);
    return errs;
  }

  // Pull a JSON object out of raw model text (tolerates ``` fences and stray prose).
  function extractJson(raw) {
    let t = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const a = t.indexOf('{');
    const b = t.lastIndexOf('}');
    if (a !== -1 && b > a) t = t.slice(a, b + 1);
    return t;
  }

  // Parse + validate one raw reply → { ok, value, errors }
  function check(raw) {
    let value;
    try {
      value = JSON.parse(extractJson(raw));
    } catch (e) {
      return { ok: false, value: null, errors: [`Reply is not valid JSON (${e.message})`] };
    }
    const errors = validate(value);
    return { ok: errors.length === 0, value, errors };
  }

  // Best-effort parse of a JSON prefix while it is still streaming in.
  function partialParse(raw) {
    let t = String(raw || '').replace(/^\s*```(?:json)?\s*/i, '');
    const a = t.indexOf('{');
    if (a < 0) return null;
    t = t.slice(a);
    const stack = [];
    let inStr = false;
    let esc = false;
    for (const c of t) {
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{' || c === '[') stack.push(c);
      else if (c === '}' || c === ']') stack.pop();
    }
    let base = t;
    if (inStr) {
      if (esc) base = base.slice(0, -1);
      base += '"';
    }
    const closers = stack.reverse().map((c) => (c === '{' ? '}' : ']')).join('');
    const variants = [
      base,
      base.replace(/,\s*$/, ''),
      base.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:?\s*$/, ''),
      base.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:\s*[A-Za-z0-9.\-]*$/, '')
    ];
    for (const v of variants) {
      try {
        return JSON.parse(v + closers);
      } catch {}
    }
    return null;
  }

  // ---------- Pricing (USD per 1M tokens) — edit if provider prices change ----------
  const PRICING = {
    // Google AI pricing page, Dec 2026 (3.8-flash is promo pricing through 2026-12-31: $1.50 in from 2027-01-01)
    'gemini-3.5-flash-lite': { in: 0.3, out: 2.5 },
    'gemini-3.8-flash': { in: 0.75, out: 3.75 },
    'gemini-3-flash-preview': { in: 0.5, out: 3.0 },
    'gemini-2.5-flash': { in: 0.3, out: 2.5 },
    'gemini-2.5-flash-lite': { in: 0.1, out: 0.4 },
    'claude-haiku-4-5': { in: 1.0, out: 5.0 },
    'claude-haiku-5-5': { in: 1.0, out: 5.0 },
    'gpt-4.1-mini': { in: 0.4, out: 1.6 }
  };
  function costUSD(model, usage) {
    const p = PRICING[model];
    if (!p || !usage) return null;
    return ((usage.input || 0) * p.in + (usage.output || 0) * p.out) / 1e6;
  }

  // ---------- Streaming clients ----------
  const BASE = { gemini: 'https://generativelanguage.googleapis.com', anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com' };
  function setBase(o) { Object.assign(BASE, o); } // test hook: point at a mock server
  async function* sseEvents(res) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
        const block = buf.slice(0, i);
        buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n');
        if (data && data !== '[DONE]') {
          try {
            yield JSON.parse(data);
          } catch {}
        }
      }
    }
  }

  async function httpError(res) {
    const data = await res.json().catch(() => ({}));
    const msg = (data && data.error && (data.error.message || data.error.type)) || data.message || `HTTP ${res.status}`;
    const err = new Error(`${res.status}: ${msg}`);
    err.status = res.status;
    return err;
  }

  // Streams one completion. Calls onDelta(textChunk). Returns { text, usage:{input,output}, firstTokenMs }.
  async function streamLLM({ provider, model, key, system, messages, wantJson, onDelta, signal }) {
    const t0 = Date.now();
    let text = '';
    let firstTokenMs = null;
    const usage = { input: 0, output: 0 };
    const push = (d) => {
      if (!d) return;
      if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
      text += d;
      if (onDelta) onDelta(d, text);
    };

    if (provider === 'gemini') {
      const gen = { temperature: 0.3 };
      if (wantJson) gen.responseMimeType = 'application/json';
      if (/gemini-2\.5-flash/.test(model)) gen.thinkingConfig = { thinkingBudget: 0 };
      const res = await fetch(
        `${BASE.gemini}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
            generationConfig: gen
          })
        }
      );
      if (!res.ok) throw await httpError(res);
      for await (const ev of sseEvents(res)) {
        const parts = (ev.candidates && ev.candidates[0] && ev.candidates[0].content && ev.candidates[0].content.parts) || [];
        push(parts.filter((p) => !p.thought).map((p) => p.text || '').join(''));
        if (ev.usageMetadata) {
          usage.input = ev.usageMetadata.promptTokenCount || usage.input;
          usage.output = (ev.usageMetadata.candidatesTokenCount || 0) + (ev.usageMetadata.thoughtsTokenCount || 0);
        }
      }
    } else if (provider === 'anthropic') {
      const res = await fetch(`${BASE.anthropic}/v1/messages`, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: JSON.stringify({ model, max_tokens: 1500, stream: true, system, messages })
      });
      if (!res.ok) throw await httpError(res);
      for await (const ev of sseEvents(res)) {
        if (ev.type === 'message_start' && ev.message && ev.message.usage) usage.input = ev.message.usage.input_tokens || 0;
        else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') push(ev.delta.text);
        else if (ev.type === 'message_delta' && ev.usage) usage.output = ev.usage.output_tokens || usage.output;
        else if (ev.type === 'error') throw new Error((ev.error && ev.error.message) || 'Stream error');
      }
    } else if (provider === 'openai') {
      const res = await fetch(`${BASE.openai}/v1/chat/completions`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'system', content: system }, ...messages],
          ...(wantJson ? { response_format: { type: 'json_object' } } : {})
        })
      });
      if (!res.ok) throw await httpError(res);
      for await (const ev of sseEvents(res)) {
        push(ev.choices && ev.choices[0] && ev.choices[0].delta && ev.choices[0].delta.content);
        if (ev.usage) {
          usage.input = ev.usage.prompt_tokens || 0;
          usage.output = ev.usage.completion_tokens || 0;
        }
      }
    } else {
      throw new Error(`Unknown provider: ${provider}`);
    }

    if (!text) throw new Error('Empty response from model');
    return { text, usage, firstTokenMs, ms: Date.now() - t0 };
  }

  // ---------- Structured call: stream → validate → (retry once with the error) ----------
  // Returns { ok, result, errors, attempts, retried, usage, costUSD, latencyMs, firstTokenMs, raw }.
  async function structuredExplain({ provider, model, key, text, page, level, onDelta, onRetry, signal, simulateInvalid }) {
    const t0 = Date.now();
    const messages = [{ role: 'user', content: explainPrompt(text, page, level) }];
    const total = { input: 0, output: 0 };
    const attemptsLog = [];
    let firstTokenMs = null;
    let last = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await streamLLM({
        provider, model, key, system: EXPLAIN_SYSTEM, messages, wantJson: true, signal,
        onDelta: (d, full) => onDelta && onDelta(d, full, attempt)
      });
      if (firstTokenMs === null && r.firstTokenMs !== null) firstTokenMs = Date.now() - t0 - (r.ms - r.firstTokenMs);
      total.input += r.usage.input;
      total.output += r.usage.output;

      let raw = r.text;
      if (simulateInvalid && attempt === 1) {
        // Demo/testing aid: knock a required key out of the first reply to exercise the retry path.
        try {
          const o = JSON.parse(extractJson(raw));
          delete o.flashcard;
          raw = JSON.stringify(o);
        } catch {}
      }
      last = check(raw);
      attemptsLog.push({ attempt, ok: last.ok, errors: last.errors });
      if (last.ok) break;
      if (attempt === 1) {
        if (onRetry) onRetry(last.errors);
        messages.push(
          { role: 'assistant', content: raw },
          {
            role: 'user',
            content: `Your previous reply failed JSON Schema validation:\n- ${last.errors.join('\n- ')}\n\nReturn ONLY the corrected JSON object — no prose, no code fences — that satisfies the schema exactly.`
          }
        );
      }
    }

    return {
      ok: last.ok,
      result: last.ok ? last.value : null,
      errors: last.ok ? [] : last.errors,
      attempts: attemptsLog,
      retried: attemptsLog.length > 1,
      usage: total,
      costUSD: costUSD(model, total),
      latencyMs: Date.now() - t0,
      firstTokenMs
    };
  }

  root.ExplainCore = {
    LEVEL_HINTS, EXPLAIN_SCHEMA, EXPLAIN_SYSTEM, FOLLOWUP_SYSTEM, PRICING,
    explainPrompt, validate, check, extractJson, partialParse, costUSD, setBase, streamLLM, structuredExplain
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.ExplainCore;
})(typeof self !== 'undefined' ? self : globalThis);
