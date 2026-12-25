import './config.js';
import { postJSON, postSSE } from './backend.js';

// ---------- Settings / storage ----------
async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return self.mergeSettings(settings);
}

// The Python backend owns prompting, validation, retry and pricing. This worker only relays its
// Server-Sent Events to the content script over a long-lived port:
//   {t:'delta', text, full, partial}  raw model text and the fields parsed so far
//   {t:'retry', errors}               first reply failed schema validation; retrying once with the error
//   {t:'done', result, level, meta}   validated result + metrics (follow-ups: {answer})
//   {t:'error', error, code}          failure (incl. still-invalid after the retry)
const modelOf = (s) => ({ provider: s.provider, model: (s.models[s.provider] || '').trim(), apiKey: (s.apiKeys[s.provider] || '').trim() });

async function explainStream(port, msg, signal) {
  const s = await getSettings();
  await postSSE(s.backendUrl, '/explain', {
    ...modelOf(s), text: msg.text, page: msg.page, level: msg.level || s.level, simulateInvalid: !!s.simulateInvalid
  }, signal, (ev) => port.postMessage(ev));
}

async function followupStream(port, msg, signal) {
  const s = await getSettings();
  await postSSE(s.backendUrl, '/followup', {
    ...modelOf(s), text: msg.text, page: msg.page, level: msg.level || s.level,
    result: msg.result, followups: msg.followups || [], question: msg.question
  }, signal, (ev) => port.postMessage(ev));
}

const STREAM_HANDLERS = { EXPLAIN: explainStream, FOLLOWUP: followupStream };

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'llm-stream') return;
  let gone = false;
  const controller = new AbortController();
  let finished = false;
  port.onDisconnect.addListener(() => { gone = true; controller.abort(); });
  const safePort = {
    postMessage: (msg) => {
      if (msg.t === 'done' || msg.t === 'error') finished = true;
      if (!gone) port.postMessage(msg);
    }
  };
  port.onMessage.addListener((msg) => {
    const h = STREAM_HANDLERS[msg && msg.type];
    if (!h) return;
    h(safePort, msg, controller.signal).then(() => {
      if (!finished) safePort.postMessage({ t: 'error', error: 'The backend closed the stream before finishing.' });
    }, (err) => {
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
  return postJSON(s.backendUrl, '/test', modelOf(s));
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
  },
  // Verify button: hand the passage + explanation to the agent page, which starts checking it.
  OPEN_AGENT: async (msg) => {
    await chrome.storage.local.set({ agentTask: msg.task });
    await chrome.tabs.create({ url: chrome.runtime.getURL('agent.html') });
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
