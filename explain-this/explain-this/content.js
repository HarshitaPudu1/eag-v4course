(() => {
  if (window.__explainThisLoaded) return;
  window.__explainThisLoaded = true;

  const MD = self.ExplainMD;
  const LEVELS = self.EXPLAIN_LEVELS;
  const MAX_CHARS = 6000;

  let showBubble = true;
  chrome.storage.local.get('settings').then(({ settings }) => {
    showBubble = self.mergeSettings(settings).showBubble;
  });
  chrome.storage.onChanged.addListener((ch) => {
    if (ch.settings) showBubble = self.mergeSettings(ch.settings.newValue).showBubble;
  });

  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; }
  .wrap { --bg:#ffffff; --fg:#1d1d1f; --muted:#6b7280; --line:#e5e7eb; --soft:#f5f6fa; --acc:#6d4aff; --acc2:#8f6bff; --code:#0f172a; --codefg:#e2e8f0; --err:#b42318;
    font: 14px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg); }
  @media (prefers-color-scheme: dark) {
    .wrap { --bg:#17181c; --fg:#ececf1; --muted:#9ca3af; --line:#2c2e35; --soft:#202228; --code:#0b0d12; --err:#ff8a80; }
  }
  .fab { position: fixed; padding: 6px 12px; border: 0; border-radius: 999px; cursor: pointer;
    background: linear-gradient(135deg, var(--acc), var(--acc2)); color: #fff; font: 600 13px system-ui, sans-serif;
    box-shadow: 0 6px 20px rgba(109,74,255,.35); transition: transform .12s; }
  .fab:hover { transform: translateY(-1px) scale(1.03); }
  .panel { position: fixed; top: 16px; right: 16px; width: 410px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px);
    display: flex; flex-direction: column; background: var(--bg); color: var(--fg); border: 1px solid var(--line);
    border-radius: 14px; box-shadow: 0 20px 60px rgba(0,0,0,.25); overflow: hidden; animation: in .16s ease-out; }
  @keyframes in { from { opacity: 0; transform: translateX(12px); } to { opacity: 1; transform: none; } }
  [hidden] { display: none !important; }
  header { flex-shrink: 0; display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--line);
    background: linear-gradient(135deg, rgba(109,74,255,.10), rgba(143,107,255,.04)); }
  .brand { font-weight: 700; }
  .lvl { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--soft); color: var(--muted); text-transform: capitalize; }
  .sp { flex: 1; }
  .icon { border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 15px; padding: 2px 6px; border-radius: 6px; }
  .icon:hover { background: var(--soft); color: var(--fg); }
  .quote { flex-shrink: 0; margin: 10px 12px 0; padding: 8px 10px; border-left: 3px solid var(--acc); background: var(--soft);
    border-radius: 6px; color: var(--muted); font-size: 12.5px; max-height: 84px; overflow: auto; white-space: pre-wrap; }
  .body { padding: 6px 14px 12px; overflow: auto; flex: 1; }
  .body h2 { font-size: 17px; margin: 10px 0 6px; }
  .body h4 { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 14px 0 4px; }
  .body h3, .body h5, .body h6 { font-size: 14px; margin: 10px 0 4px; }
  .body p { margin: 6px 0; }
  .body ul, .body ol { margin: 4px 0; padding-left: 20px; }
  .body li { margin: 2px 0; }
  .body a { color: var(--acc); }
  .body code { font: 12.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--soft); padding: 1px 4px; border-radius: 4px; }
  .code { margin: 8px 0; border-radius: 8px; overflow: hidden; background: var(--code); }
  .code-head { display: flex; justify-content: space-between; align-items: center; padding: 4px 10px; color: #94a3b8; font-size: 11px; }
  .code-head button { border: 0; background: rgba(255,255,255,.08); color: #cbd5e1; border-radius: 5px; padding: 2px 8px; cursor: pointer; font-size: 11px; }
  .code pre { margin: 0; padding: 4px 12px 12px; overflow: auto; }
  .code pre code { background: none; color: var(--codefg); padding: 0; white-space: pre; }
  .analogy { margin: 8px 0; padding: 8px 10px; background: rgba(109,74,255,.08); border-radius: 8px; }
  details.card { margin: 12px 0 4px; border: 1px dashed var(--acc); border-radius: 10px; padding: 8px 10px; }
  details.card summary { cursor: pointer; font-weight: 600; }
  details.card div { margin-top: 6px; color: var(--muted); }
  .fu { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); }
  .fu-q { font-weight: 600; color: var(--acc); }
  .loading { display: flex; align-items: center; gap: 10px; color: var(--muted); padding: 16px 0; }
  .spin { width: 16px; height: 16px; border: 2px solid var(--line); border-top-color: var(--acc); border-radius: 50%; animation: sp .8s linear infinite; }
  @keyframes sp { to { transform: rotate(360deg); } }
  .error { color: var(--err); margin: 10px 0; white-space: pre-wrap; }
  .actions { flex-shrink: 0; display: flex; gap: 6px; padding: 8px 12px; border-top: 1px solid var(--line); flex-wrap: wrap; }
  button.b { border: 1px solid var(--line); background: var(--bg); color: var(--fg); border-radius: 8px; padding: 5px 10px; cursor: pointer; font: 500 12.5px system-ui, sans-serif; }
  button.b:hover { background: var(--soft); }
  button.primary { background: var(--acc); border-color: var(--acc); color: #fff; }
  button.primary:hover { background: var(--acc2); }
  button:disabled { opacity: .5; cursor: default; }
  form.ask { flex-shrink: 0; display: flex; gap: 6px; padding: 0 12px 12px; }
  form.ask input { flex: 1; border: 1px solid var(--line); background: var(--soft); color: var(--fg); border-radius: 8px; padding: 7px 10px; font: 13px system-ui, sans-serif; outline: none; }
  form.ask input:focus { border-color: var(--acc); }
  .cursor { display: inline-block; width: 7px; height: 1em; margin-left: 2px; vertical-align: text-bottom; background: var(--acc); animation: blink 1s steps(2) infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .retry { margin: 10px 0; padding: 8px 10px; border-radius: 8px; background: rgba(180,35,24,.08); color: var(--err); font-size: 12.5px; white-space: pre-wrap; }
  .meta { margin: 14px 0 2px; padding-top: 8px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11.5px; }
  .toast { position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: #111827; color: #fff; padding: 8px 14px; border-radius: 8px; font: 13px system-ui, sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.3); }
  `;

  let host, root, fab, panel, toastEl, els;
  let st = null; // { text, page, level, result, followups, noteId }
  let busy = false;

  function ui() {
    if (host) return;
    host = document.createElement('explain-this-ui');
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="wrap">
        <button class="fab" type="button" hidden title="Explain selection (Alt+E)">✨ Explain</button>
        <aside class="panel" hidden role="dialog" aria-label="Explain This">
          <header>
            <span class="brand">✨ Explain This</span><span class="lvl"></span><span class="sp"></span>
            <button class="icon" data-act="settings" title="Settings">⚙</button>
            <button class="icon" data-act="close" title="Close (Esc)">✕</button>
          </header>
          <div class="quote"></div>
          <div class="body"></div>
          <div class="actions">
            <button class="b" data-act="simpler" title="Re-explain at an easier level">🧒 Simpler</button>
            <button class="b" data-act="deeper" title="Re-explain at a deeper level">🧠 Deeper</button>
            <button class="b" data-act="copy" title="Copy as Markdown">📋 Copy</button>
            <button class="b" data-act="verify" title="Fact-check this explanation against Wikipedia and arXiv (opens the study agent)">🔎 Verify</button>
            <span class="sp"></span>
            <button class="b primary" data-act="save" title="Save to this session's notes">💾 Save</button>
          </div>
          <form class="ask"><input name="q" placeholder="Ask a follow-up…" autocomplete="off"><button class="b" type="submit">Ask</button></form>
        </aside>
        <div class="toast" hidden></div>
      </div>`;
    document.documentElement.appendChild(host);
    fab = root.querySelector('.fab');
    panel = root.querySelector('.panel');
    toastEl = root.querySelector('.toast');
    els = {
      quote: root.querySelector('.quote'),
      body: root.querySelector('.body'),
      lvl: root.querySelector('.lvl'),
      form: root.querySelector('form.ask'),
      save: root.querySelector('[data-act=save]')
    };
    fab.addEventListener('mousedown', (e) => e.preventDefault()); // keep the page selection
    fab.addEventListener('click', () => {
      const t = selectionText();
      hideFab();
      if (t) explain(t);
    });
    panel.addEventListener('click', onPanelClick);
    els.form.addEventListener('submit', onAsk);
    // Don't let the page's keyboard shortcuts eat our typing.
    panel.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') close();
    });
  }

  // ---------- selection bubble ----------
  const inUI = (e) => host && e.composedPath().includes(host);
  const selectionText = () => (window.getSelection()?.toString() || '').trim();

  document.addEventListener(
    'mouseup',
    (e) => {
      if (inUI(e) || !showBubble) return;
      setTimeout(() => {
        const sel = window.getSelection();
        const text = sel ? sel.toString().trim() : '';
        if (text.length < 3 || !sel.rangeCount) return hideFab();
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (!rect.width && !rect.height) return hideFab();
        showFab(rect);
      }, 10);
    },
    true
  );
  document.addEventListener('mousedown', (e) => { if (!inUI(e)) hideFab(); }, true);
  document.addEventListener('scroll', () => hideFab(), true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && panel && !panel.hidden) close();
  });

  function showFab(rect) {
    ui();
    const x = Math.max(8, Math.min(rect.right - 40, innerWidth - 120));
    let y = rect.bottom + 8;
    if (y > innerHeight - 44) y = Math.max(8, rect.top - 40);
    fab.style.left = x + 'px';
    fab.style.top = y + 'px';
    fab.hidden = false;
  }
  function hideFab() {
    if (fab) fab.hidden = true;
  }

  // ---------- core flow ----------
  async function send(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      const m = String(e && e.message);
      return { ok: false, error: /invalidated/i.test(m) ? 'The extension was reloaded — refresh this page and try again.' : m };
    }
  }

  async function explain(text, level) {
    ui();
    text = text.slice(0, MAX_CHARS);
    st = { text, page: { title: document.title, url: location.href }, level: level || null, result: null, followups: [], noteId: null };
    panel.hidden = false;
    els.quote.textContent = text.length > 300 ? text.slice(0, 300) + '…' : text;
    await runExplain();
  }

  // Streams a request over a long-lived port. Resolves { ok:true, data } or { ok:false, error, code }.
  function stream(msg, { onDelta, onRetry }) {
    return new Promise((resolve) => {
      let port;
      try {
        port = chrome.runtime.connect({ name: 'llm-stream' });
      } catch (e) {
        return resolve({ ok: false, error: 'The extension was reloaded — refresh this page and try again.' });
      }
      let finished = false;
      const finish = (res) => {
        finished = true;
        resolve(res);
        port.disconnect();
      };
      port.onMessage.addListener((m) => {
        if (m.t === 'delta') onDelta && onDelta(m);
        else if (m.t === 'retry') onRetry && onRetry(m.errors);
        else if (m.t === 'done') finish({ ok: true, data: m });
        else if (m.t === 'error') finish({ ok: false, error: m.error, code: m.code });
      });
      port.onDisconnect.addListener(() => {
        if (!finished) resolve({ ok: false, error: 'Lost connection to the extension — refresh this page and try again.' });
      });
      port.postMessage(msg);
    });
  }

  // Repaints at most once per animation frame while chunks arrive.
  function throttle(fn) {
    let raf = 0;
    const run = () => {
      raf = 0;
      fn();
    };
    const t = () => {
      if (!raf) raf = requestAnimationFrame(run);
    };
    t.cancel = () => {
      cancelAnimationFrame(raf);
      raf = 0;
    };
    return t;
  }

  async function runExplain() {
    const cur = st;
    cur.result = null;
    cur.partial = null;
    cur.meta = null;
    cur.retryErrors = null;
    els.body.innerHTML = `<div class="loading"><span class="spin"></span>Thinking${cur.level ? ` (${MD.esc(cur.level)})` : ''}…</div>`;
    setBusy(true);
    const repaint = throttle(() => {
      if (st === cur && cur.partial) renderResult();
    });
    const res = await stream(
      { type: 'EXPLAIN', text: cur.text, page: cur.page, level: cur.level },
      {
        onDelta: (m) => {
          const p = m.partial;
          if (p && typeof p === 'object') {
            cur.partial = p;
            repaint();
          }
        },
        onRetry: (errors) => {
          cur.retryErrors = errors;
          cur.partial = null;
          if (st === cur) {
            els.body.innerHTML = `<div class="retry">Reply failed schema validation:\n- ${errors.map(MD.esc).join('\n- ')}\nRetrying once…</div><div class="loading"><span class="spin"></span>Thinking…</div>`;
          }
        }
      }
    );
    repaint.cancel();
    if (st !== cur) return;
    setBusy(false);
    if (!res || !res.ok) return showError(res);
    cur.result = res.data.result;
    cur.level = res.data.level;
    cur.meta = res.data.meta;
    cur.partial = null;
    cur.followups = [];
    cur.noteId = null;
    renderResult();
    els.body.scrollTop = 0;
  }

  function metaLine(m) {
    const s = (ms) => (ms / 1000).toFixed(2) + 's';
    const parts = [m.retried ? '↻ valid after 1 retry' : '✓ valid JSON', m.model, s(m.latencyMs)];
    if (m.firstTokenMs != null) parts.push(`first token ${s(m.firstTokenMs)}`);
    if (m.costUSD != null) parts.push('$' + m.costUSD.toFixed(5));
    return parts.map(MD.esc).join(' · ');
  }

  // Renders the final result, or the partial JSON while it is still streaming (fields may be missing).
  function renderResult() {
    const streaming = !st.result;
    const r = st.result || st.partial || {};
    els.lvl.textContent = st.level || '';
    let h = '';
    if (streaming && st.retryErrors) h += `<div class="retry">Retrying after a failed validation…</div>`;
    h += `<h2>${MD.esc(r.title || 'Explanation')}</h2>`;
    if (typeof r.explanation === 'string') h += MD.render(r.explanation);
    if (typeof r.analogy === 'string' && r.analogy) h += `<div class="analogy">💡 ${MD.inlineMd(r.analogy)}</div>`;
    if (Array.isArray(r.key_points) && r.key_points.length) h += `<h4>Key points</h4><ul>${r.key_points.map((p) => `<li>${MD.inlineMd(String(p))}</li>`).join('')}</ul>`;
    if (r.example && r.example.code) h += `<h4>Example</h4>${MD.codeBlock(String(r.example.code), String(r.example.language || ''))}`;
    if (r.flashcard && r.flashcard.q) h += `<details class="card"><summary>🃏 ${MD.inlineMd(String(r.flashcard.q))}</summary><div>${MD.inlineMd(String(r.flashcard.a || ''))}</div></details>`;
    if (streaming) h += '<span class="cursor"></span>';
    else {
      st.followups.forEach((f) => {
        h += `<div class="fu"><div class="fu-q">You: ${MD.esc(f.q)}</div>${MD.render(f.a)}</div>`;
      });
      if (st.meta) h += `<div class="meta">${metaLine(st.meta)}</div>`;
    }
    els.body.innerHTML = h;
    els.save.textContent = st.noteId ? (st.dirty ? '💾 Update' : '✓ Saved') : '💾 Save';
  }

  function showError(res) {
    const err = (res && res.error) || 'Something went wrong.';
    if (res && res.code === 'NO_KEY') {
      els.body.innerHTML = `<p class="error">Add an API key to get started (Gemini has a free tier).</p>
        <button class="b primary" data-act="settings">Open settings</button>`;
    } else {
      els.body.innerHTML = `<p class="error">${MD.esc(err)}</p><button class="b" data-act="retry">↻ Retry</button>`;
    }
  }

  function setBusy(b) {
    busy = b;
    root.querySelectorAll('.actions button, form.ask button, form.ask input').forEach((x) => (x.disabled = b));
  }

  async function onAsk(e) {
    e.preventDefault();
    const input = els.form.querySelector('input');
    const q = input.value.trim();
    if (!q || !st || !st.result || busy) return;
    input.value = '';
    const cur = st;
    const pending = document.createElement('div');
    pending.className = 'fu';
    pending.innerHTML = `<div class="fu-q">You: ${MD.esc(q)}</div><div class="fu-a"><div class="loading"><span class="spin"></span>Thinking…</div></div>`;
    els.body.querySelector('.meta')?.remove();
    els.body.appendChild(pending);
    els.body.scrollTop = els.body.scrollHeight;
    const answerEl = pending.querySelector('.fu-a');
    setBusy(true);
    const repaint = throttle(() => {
      if (pending.isConnected && pending.dataset.text) {
        answerEl.innerHTML = MD.render(pending.dataset.text) + '<span class="cursor"></span>';
        els.body.scrollTop = els.body.scrollHeight;
      }
    });
    const res = await stream(
      { type: 'FOLLOWUP', text: cur.text, page: cur.page, level: cur.level, result: cur.result, followups: cur.followups, question: q },
      {
        onDelta: (m) => {
          pending.dataset.text = m.full;
          repaint();
        }
      }
    );
    repaint.cancel();
    if (st !== cur) return;
    setBusy(false);
    if (!res || !res.ok) {
      answerEl.innerHTML = `<p class="error">${MD.esc((res && res.error) || 'Failed')}</p>`;
      return;
    }
    st.followups.push({ q, a: res.data.answer });
    if (st.noteId) st.dirty = true;
    renderResult();
    els.body.scrollTop = els.body.scrollHeight;
    input.focus();
  }

  function currentNote() {
    return {
      id: st.noteId || undefined,
      selection: st.text,
      url: st.page.url,
      pageTitle: st.page.title,
      level: st.level,
      result: st.result,
      followups: st.followups
    };
  }

  async function onPanelClick(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.classList.contains('copy-code')) {
      copy(btn.closest('.code').querySelector('code').textContent);
      flashText(btn, 'Copied ✓');
      return;
    }
    const act = btn.dataset.act;
    if (act === 'close') close();
    else if (act === 'settings') send({ type: 'OPEN_OPTIONS' });
    else if (act === 'retry' && st) runExplain();
    else if ((act === 'simpler' || act === 'deeper') && st && !busy) {
      const i = LEVELS.indexOf(st.level || 'intermediate');
      const j = Math.max(0, Math.min(LEVELS.length - 1, i + (act === 'deeper' ? 1 : -1)));
      if (j === i) return toast(`Already at ${LEVELS[i]} level`);
      st.level = LEVELS[j];
      runExplain();
    } else if (act === 'copy' && st && st.result) {
      copy(MD.noteToMarkdown(currentNote()));
      flashText(btn, '✓ Copied');
    } else if (act === 'verify' && st && st.result && !busy) {
      const r = st.result;
      const explanation = [r.explanation, ...(r.key_points || []).map((p) => `- ${p}`)].join('\n');
      const res = await send({ type: 'OPEN_AGENT', task: { passage: st.text, explanation, page: st.page } });
      if (!res || !res.ok) toast((res && res.error) || 'Could not open the study agent');
    } else if (act === 'save' && st && st.result && !busy) {
      const res = await send({ type: 'SAVE_NOTE', note: currentNote() });
      if (!res || !res.ok) return toast((res && res.error) || 'Save failed');
      const wasSaved = !!st.noteId;
      st.noteId = res.data.id;
      st.dirty = false;
      els.save.textContent = '✓ Saved';
      toast(wasSaved ? 'Note updated' : `Saved to “${res.data.session}” · ${res.data.count} notes`);
    }
  }

  function close() {
    if (panel) panel.hidden = true;
  }

  function copy(text) {
    navigator.clipboard.writeText(text).catch(() => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    });
  }

  function flashText(btn, t) {
    const old = btn.textContent;
    btn.textContent = t;
    setTimeout(() => (btn.textContent = old), 1200);
  }

  let toastTimer;
  function toast(t) {
    ui();
    toastEl.textContent = t;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 2200);
  }

  // From context menu / Alt+E
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'TRIGGER_EXPLAIN') return;
    const t = selectionText() || (msg.text || '').trim();
    if (t.length >= 2) explain(t);
    else toast('Select some text first, then press Alt+E');
  });
})();
