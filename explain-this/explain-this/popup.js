const MD = self.ExplainMD;
const $ = (s) => document.querySelector(s);

let settings;
let notes = [];
let cards = [];
let ci = 0;
let flipped = false;

async function load() {
  const data = await chrome.storage.local.get(['settings', 'notes']);
  settings = self.mergeSettings(data.settings);
  notes = data.notes || [];
  $('#session').value = settings.session;
  render();
  $('#banner').hidden = await hasKey();
}

// A key left blank in Settings can still come from the backend's environment.
async function hasKey() {
  if ((settings.apiKeys[settings.provider] || '').trim()) return true;
  try {
    const res = await fetch(settings.backendUrl.replace(/\/+$/, '') + '/keys');
    return res.ok && !!(await res.json())[settings.provider];
  } catch {
    return false;
  }
}

const sessionNotes = () =>
  notes.filter((n) => n.session === settings.session).sort((a, b) => b.createdAt - a.createdAt);

function render() {
  const list = sessionNotes();
  cards = list.filter((n) => n.result && n.result.flashcard && n.result.flashcard.q);
  ci = Math.min(ci, Math.max(0, cards.length - 1));
  $('#nCount').textContent = list.length ? `(${list.length})` : '';
  $('#cCount').textContent = cards.length ? `(${cards.length})` : '';

  const sessions = [...new Set(notes.map((n) => n.session))];
  $('#sessions').innerHTML = sessions.map((s) => `<option value="${MD.esc(s)}">`).join('');

  $('#notesView').innerHTML = list.length
    ? list
        .map((n) => {
          const r = n.result || {};
          let hostName = '';
          try { hostName = new URL(n.url).hostname; } catch {}
          return `<div class="note" data-id="${n.id}">
            <div class="t"><span data-toggle>${MD.esc(r.title || 'Note')}</span><button class="x" data-del title="Delete">✕</button></div>
            <div class="meta">${MD.esc(n.selection.slice(0, 90))} · <a href="${MD.esc(n.url)}" target="_blank">${MD.esc(hostName)}</a></div>
            <div class="more" hidden>${MD.render(r.explanation)}${r.example && r.example.code ? MD.codeBlock(r.example.code, r.example.language) : ''}
              ${(n.followups || []).map((f) => `<p><b>Q:</b> ${MD.esc(f.q)}</p>${MD.render(f.a)}`).join('')}</div>
          </div>`;
        })
        .join('')
    : `<div class="empty">No notes in “${MD.esc(settings.session)}” yet.<br>Select text on any page → <b>✨ Explain</b> → <b>💾 Save</b>.<br><small>Shortcut: Alt+E · or right-click → Explain</small></div>`;

  renderCard();
}

function renderCard() {
  if (!cards.length) {
    $('#cardsView').innerHTML = `<div class="empty">Flashcards appear here when you save notes.</div>`;
    return;
  }
  const f = cards[ci].result.flashcard;
  $('#cardsView').innerHTML = `
    <div class="fc" id="fc">
      <div class="q">${MD.inlineMd(f.q)}</div>
      ${flipped ? `<div class="a">${MD.inlineMd(f.a)}</div>` : `<div class="hint">click to reveal</div>`}
    </div>
    <div class="fcnav">
      <button class="b" id="prev">←</button>
      <span>${ci + 1} / ${cards.length}</span>
      <button class="b" id="shuffle" title="Shuffle">🔀</button>
      <button class="b" id="next">→</button>
    </div>`;
}

// ---------- events ----------
$('#session').addEventListener('change', async (e) => {
  const v = e.target.value.trim() || 'Session 1';
  const { settings: stored } = await chrome.storage.local.get('settings');
  settings = self.mergeSettings({ ...(stored || {}), session: v });
  await chrome.storage.local.set({ settings });
  ci = 0;
  render();
});

$('#tabNotes').onclick = () => switchTab(true);
$('#tabCards').onclick = () => switchTab(false);
function switchTab(notesOn) {
  $('#tabNotes').classList.toggle('on', notesOn);
  $('#tabCards').classList.toggle('on', !notesOn);
  $('#notesView').hidden = !notesOn;
  $('#cardsView').hidden = notesOn;
}

$('#notesView').addEventListener('click', async (e) => {
  const card = e.target.closest('.note');
  if (!card) return;
  if (e.target.closest('[data-del]')) {
    notes = notes.filter((n) => n.id !== card.dataset.id);
    await chrome.storage.local.set({ notes });
    render();
  } else if (e.target.closest('[data-toggle]')) {
    const more = card.querySelector('.more');
    more.hidden = !more.hidden;
  } else if (e.target.classList.contains('copy-code')) {
    navigator.clipboard.writeText(e.target.closest('.code').querySelector('code').textContent);
    e.target.textContent = 'Copied ✓';
  }
});

$('#cardsView').addEventListener('click', (e) => {
  if (!cards.length) return;
  if (e.target.closest('#fc')) flipped = !flipped;
  else if (e.target.id === 'next') { ci = (ci + 1) % cards.length; flipped = false; }
  else if (e.target.id === 'prev') { ci = (ci - 1 + cards.length) % cards.length; flipped = false; }
  else if (e.target.id === 'shuffle') {
    for (let i = cards.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
    ci = 0; flipped = false;
  } else return;
  renderCard();
});

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'notes';
function download(name, text, type = 'text/markdown') {
  const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

$('#exportMd').onclick = () => {
  const list = sessionNotes().reverse();
  if (!list.length) return;
  download(`explain-this-${slug(settings.session)}.md`, MD.sessionToMarkdown(settings.session, list));
};
$('#exportAnki').onclick = () => {
  const tsv = MD.flashcardsTSV(sessionNotes().reverse());
  if (tsv) download(`anki-${slug(settings.session)}.txt`, tsv, 'text/plain');
};
$('#exportAll').onclick = () => {
  if (!notes.length) return;
  const bySession = {};
  [...notes].sort((a, b) => a.createdAt - b.createdAt).forEach((n) => (bySession[n.session] ||= []).push(n));
  const md = Object.entries(bySession).map(([s, ns]) => MD.sessionToMarkdown(s, ns)).join('\n\n');
  download('explain-this-all-sessions.md', md);
};
$('#clearSession').onclick = async () => {
  const btn = $('#clearSession');
  if (btn.dataset.armed !== '1') {
    btn.dataset.armed = '1';
    btn.textContent = 'Click again to delete';
    setTimeout(() => { btn.dataset.armed = ''; btn.textContent = '🗑'; }, 3000);
    return;
  }
  notes = notes.filter((n) => n.session !== settings.session);
  await chrome.storage.local.set({ notes });
  btn.dataset.armed = '';
  btn.textContent = '🗑';
  render();
};

const openSettings = (e) => { e && e.preventDefault(); chrome.runtime.openOptionsPage(); };
$('#openSettings').onclick = openSettings;
$('#bannerLink').onclick = openSettings;
$('#openEval').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('eval.html') });
$('#openAgent').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('agent.html') });

load();
