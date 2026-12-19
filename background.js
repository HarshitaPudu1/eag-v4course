importScripts('config.js');

// ---------- Prompts ----------
const LEVEL_HINTS = {
  beginner: 'The reader is new to this topic. Use plain words, no unexplained jargon, and a concrete everyday analogy.',
  intermediate: 'The reader is a working software engineer. Be clear and practical; define any specialised terms briefly.',
  expert: 'The reader is a senior AI/ML engineer. Be precise and dense; mention trade-offs, edge cases and how it is used in production.'
};

const EXPLAIN_SYSTEM = `You are a sharp, friendly tutor helping an engineer learn while reading (AI, agents, LLMs, cloud, code, or any topic).
Explain the SELECTED TEXT, using the page title only as context.
Respond with ONLY a JSON object, no prose before or after, matching exactly:
{
  "title": "short topic name, max 8 words",
  "explanation": "markdown, 3-6 sentences, explains what it means and why it matters",
  "analogy": "one-sentence analogy, or empty string",
  "key_points": ["3 to 5 crisp bullets"],
  "example": {"language": "python", "code": "short runnable example, max 25 lines"} or null when code would not help,
  "flashcard": {"q": "one question testing the core idea", "a": "concise answer"}
}`;

const FOLLOWUP_SYSTEM = `You are a sharp, friendly tutor. The user selected some text, you already explained it (your explanation is in the conversation as JSON).
Now answer the user's follow-up question in concise markdown (max ~150 words unless code is needed). Use fenced code blocks for code.`;

function explainPrompt(text, page, level) {
  return `Level: ${level} — ${LEVEL_HINTS[level] || LEVEL_HINTS.intermediate}
Page: ${page?.title || ''} (${page?.url || ''})

SELECTED TEXT:
"""
${text}
"""`;
}

// ---------- Settings / storage ----------
async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return self.mergeSettings(settings);
}

function requireKey(s) {
  const key = (s.apiKeys[s.provider] || '').trim();
  if (!key) {
    const err = new Error(`No API key set for ${s.provider}. Open Settings to add one.`);
    err.code = 'NO_KEY';
    throw err;
  }
  return key;
}

// ---------- LLM providers ----------
async function readJson(res) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.error?.type || data?.message || `HTTP ${res.status}`;
    throw new Error(`${res.status}: ${msg}`);
  }
  return data;
}

async function callLLM(s, system, messages, wantJson) {
  const key = requireKey(s);
  const model = (s.models[s.provider] || '').trim();

  if (s.provider === 'gemini') {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          generationConfig: { temperature: 0.3, ...(wantJson ? { responseMimeType: 'application/json' } : {}) }
        })
      }
    );
    const data = await readJson(res);
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
    if (!text) throw new Error(`Empty response from Gemini (${data?.candidates?.[0]?.finishReason || 'unknown reason'})`);
    return text;
  }

  if (s.provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: system }, ...messages],
        ...(wantJson ? { response_format: { type: 'json_object' } } : {})
      })
    });
    const data = await readJson(res);
    return data?.choices?.[0]?.message?.content || '';
  }

  if (s.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({ model, max_tokens: 1500, system, messages })
    });
    const data = await readJson(res);
    return (data?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  throw new Error(`Unknown provider: ${s.provider}`);
}

function parseResult(raw) {
  let t = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a !== -1 && b > a) t = t.slice(a, b + 1);
  try {
    const r = JSON.parse(t);
    return {
      title: String(r.title || 'Explanation'),
      explanation: String(r.explanation || ''),
      analogy: String(r.analogy || ''),
      key_points: Array.isArray(r.key_points) ? r.key_points.map(String) : [],
      example: r.example && r.example.code ? { language: String(r.example.language || ''), code: String(r.example.code) } : null,
      flashcard: r.flashcard && r.flashcard.q ? { q: String(r.flashcard.q), a: String(r.flashcard.a || '') } : null
    };
  } catch {
    return { title: 'Explanation', explanation: String(raw || ''), analogy: '', key_points: [], example: null, flashcard: null };
  }
}

// ---------- Handlers ----------
async function explain(msg) {
  const s = await getSettings();
  const level = msg.level || s.level;
  const raw = await callLLM(s, EXPLAIN_SYSTEM, [{ role: 'user', content: explainPrompt(msg.text, msg.page, level) }], true);
  return { result: parseResult(raw), level, provider: s.provider };
}

async function followup(msg) {
  const s = await getSettings();
  const messages = [
    { role: 'user', content: explainPrompt(msg.text, msg.page, msg.level || s.level) },
    { role: 'assistant', content: JSON.stringify(msg.result) }
  ];
  (msg.followups || []).forEach((f) => {
    messages.push({ role: 'user', content: f.q }, { role: 'assistant', content: f.a });
  });
  messages.push({ role: 'user', content: msg.question });
  const answer = await callLLM(s, FOLLOWUP_SYSTEM, messages, false);
  return { answer };
}

async function saveNote(msg) {
  const s = await getSettings();
  const { notes = [] } = await chrome.storage.local.get('notes');
  const note = { ...msg.note };
  const i = note.id ? notes.findIndex((n) => n.id === note.id) : -1;
  if (i >= 0) {
    notes[i] = { ...notes[i], ...note, updatedAt: Date.now() };
  } else {
    note.id = crypto.randomUUID();
    note.session = s.session;
    note.createdAt = Date.now();
    notes.push(note);
  }
  await chrome.storage.local.set({ notes });
  return { id: note.id, session: s.session, count: notes.filter((n) => n.session === s.session).length };
}

async function test() {
  const s = await getSettings();
  const text = await callLLM(s, 'You are a connectivity test.', [{ role: 'user', content: 'Reply with exactly: OK' }], false);
  return { provider: s.provider, model: s.models[s.provider], reply: text.trim().slice(0, 100) };
}

const HANDLERS = {
  EXPLAIN: explain,
  FOLLOWUP: followup,
  SAVE_NOTE: saveNote,
  TEST: test,
  OPEN_OPTIONS: async () => {
    await chrome.runtime.openOptionsPage();
    return {};
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = HANDLERS[msg && msg.type];
  if (!h) return false;
  h(msg, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err.message || String(err), code: err.code }));
  return true; // async response
});

// ---------- Context menu + keyboard shortcut ----------
chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'explain-this', title: 'Explain “%s”', contexts: ['selection'] });
  });
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'explain-this' && tab && tab.id) trigger(tab.id, info.selectionText);
});

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'explain-selection') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) trigger(tab.id);
});

// Tabs opened before install don't have the content script yet: inject on demand.
async function trigger(tabId, text) {
  const msg = { type: 'TRIGGER_EXPLAIN', text };
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['config.js', 'md.js', 'content.js'] });
      await chrome.tabs.sendMessage(tabId, msg);
    } catch (e) {
      console.warn('Explain This cannot run on this page:', e && e.message);
    }
  }
}
