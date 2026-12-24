import './config.js';
import { explainStructured, followupStream as streamFollowup } from './lib/explain.js';
import { streamChat } from './lib/llm.js';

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

// Streams an explanation to the content script over a long-lived port:
//   {t:'delta', text, full}  raw model text as it arrives
//   {t:'retry', errors}      first reply failed schema validation; retrying once with the error
//   {t:'done', result, meta} validated result + metrics
//   {t:'error', error, code} failure (incl. still-invalid after the retry)
async function explainStream(port, msg, signal) {
  const s = await getSettings();
  const level = msg.level || s.level;
  const model = (s.models[s.provider] || '').trim();
  const out = await explainStructured(
    { provider: s.provider, model, apiKey: requireKey(s) },
    { text: msg.text, page: msg.page, level },
    {
      signal, simulateInvalid: !!s.simulateInvalid,
      onDelta: (text, full, attempt) => port.postMessage({ t: 'delta', text, full, attempt }),
      onRetry: (errors) => port.postMessage({ t: 'retry', errors })
    }
  );
  if (!out.ok) {
    const err = new Error('The model did not return valid JSON after one retry:\n- ' + out.errors.join('\n- '));
    err.code = 'INVALID';
    throw err;
  }
  port.postMessage({
    t: 'done',
    result: out.result,
    level,
    meta: { provider: s.provider, model, retried: out.meta.retried, latencyMs: out.meta.totalMs, firstTokenMs: out.meta.ttftMs, usage: out.meta.usage, costUSD: out.meta.cost }
  });
}

async function followupStream(port, msg, signal) {
  const s = await getSettings();
  const r = await streamFollowup(
    { provider: s.provider, model: (s.models[s.provider] || '').trim(), apiKey: requireKey(s) },
    { ...msg, level: msg.level || s.level },
    { signal, onDelta: (text, full) => port.postMessage({ t: 'delta', text, full }) }
  );
  port.postMessage({ t: 'done', answer: r.answer });
}

const STREAM_HANDLERS = { EXPLAIN: explainStream, FOLLOWUP: followupStream };

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'llm-stream') return;
  let gone = false;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => { gone = true; controller.abort(); });
  const safePort = { postMessage: (msg) => { if (!gone) port.postMessage(msg); } };
  port.onMessage.addListener((msg) => {
    const h = STREAM_HANDLERS[msg && msg.type];
    if (!h) return;
    h(safePort, msg, controller.signal).catch((err) => {
      if (!gone) port.postMessage({ t: 'error', error: err.message || String(err), code: err.code });
    });
  });
});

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
  const model = (s.models[s.provider] || '').trim();
  const r = await streamChat({
    provider: s.provider, model, apiKey: requireKey(s), system: 'You are a connectivity test.',
    messages: [{ role: 'user', content: 'Reply with exactly: OK' }]
  });
  return { provider: s.provider, model, reply: r.text.trim().slice(0, 100) };
}

const HANDLERS = {
  SAVE_NOTE: saveNote,
  TEST: test,
  OPEN_OPTIONS: async () => {
    await chrome.runtime.openOptionsPage();
    return {};
  },
  OPEN_EVAL: async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('eval.html') });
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
      await chrome.scripting.executeScript({ target: { tabId }, files: ['config.js', 'core.js', 'md.js', 'content.js'] });
      await chrome.tabs.sendMessage(tabId, msg);
    } catch (e) {
      console.warn('Explain This cannot run on this page:', e && e.message);
    }
  }
}
