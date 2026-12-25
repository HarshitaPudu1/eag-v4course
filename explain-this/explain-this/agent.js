import { postSSE } from './backend.js';

const $ = (s) => document.querySelector(s);
const MD = self.ExplainMD;
const EXAMPLES = [
  'Who proposed the Transformer architecture, and when? Cite the paper.',
  'What is LoRA fine-tuning? Check the original paper and make flashcards.',
  'Is quicksort O(n log n)? Verify with a source and calculate n log2 n for n = 1000.'
];
let ctrl = null;
let pending = null;
let context = null; // { passage, explanation, page } when opened from the panel's Verify button

const json = (v) => JSON.stringify(v, null, 2);
const clearPending = () => { pending?.remove(); pending = null; };

function add(html, cls = '') {
  clearPending();
  const el = document.createElement('div');
  el.className = `card ${cls}`;
  el.innerHTML = html;
  $('#chain').appendChild(el);
  el.scrollIntoView({ block: 'nearest' });
  return el;
}

function setContext(c) {
  context = c;
  $('#ctx').hidden = !c;
  $('#ctxText').textContent = c ? c.passage : '';
  $('#task').placeholder = c
    ? 'Optional: anything specific to check? (leave empty to fact-check the explanation)'
    : 'Ask a question to research, e.g. Who proposed the Transformer, and when?';
}

const link = (s) => `<li><a href="${MD.esc(s.url)}" target="_blank" rel="noopener noreferrer">${MD.esc(s.title)}</a></li>`;

function showFinal(ev) {
  const m = ev.meta;
  const parts = [`${m.steps} steps`, `${m.toolCalls} tool calls`, `${(m.latencyMs / 1000).toFixed(1)}s`, m.model];
  if (m.costUSD != null) parts.push('$' + m.costUSD.toFixed(5));
  const el = add(`<h3>Step ${ev.step} · Verified answer</h3>${ev.thought ? `<p class="thought">💭 ${MD.inlineMd(ev.thought)}</p>` : ''}
    ${MD.render(ev.answer)}
    ${m.sources.length ? `<div class="label">SOURCES RETRIEVED</div><ul>${m.sources.map(link).join('')}</ul>` : ''}
    ${m.flashcards.length ? `<div class="label">FLASHCARDS DRAFTED</div><ul>${m.flashcards.map((c) => `<li><b>${MD.inlineMd(c.q)}</b> — ${MD.inlineMd(c.a)}</li>`).join('')}</ul>` : ''}
    <div class="actions"><button class="b primary" id="saveNotes">💾 Save to my notes</button><span id="saveStatus" class="meta"></span></div>
    <div class="meta">${parts.map(MD.esc).join(' · ')}</div>`, 'answer');
  el.querySelector('#saveNotes').addEventListener('click', (e) => saveNotes(ev, e.target));
}

// One note holds the verified answer (and the first flashcard); each further flashcard is its own note.
async function saveNotes(ev, btn) {
  const m = ev.meta;
  const task = $('#task').value.trim();
  const passage = context ? context.passage : task;
  const base = { selection: passage, url: context?.page?.url || '', pageTitle: context?.page?.title || 'Study agent', level: 'verified', followups: [] };
  const sources = m.sources.length ? `\n\n**Sources retrieved**\n${m.sources.map((s) => `- [${s.title}](${s.url})`).join('\n')}` : '';
  const empty = { analogy: '', key_points: [], example: null };
  const title = 'Verified: ' + passage.split(/\s+/).slice(0, 6).join(' ');
  const notes = [{ ...base, result: { ...empty, title, explanation: ev.answer + sources, flashcard: m.flashcards[0] || { q: '', a: '' } } },
    ...m.flashcards.slice(1).map((c) => ({ ...base, result: { ...empty, title: 'Flashcard', explanation: '', flashcard: c } }))];
  btn.disabled = true;
  let last;
  for (const note of notes) {
    last = await chrome.runtime.sendMessage({ type: 'SAVE_NOTE', note });
    if (!last || !last.ok) { btn.disabled = false; $('#saveStatus').textContent = (last && last.error) || 'Save failed'; return; }
  }
  $('#saveStatus').textContent = `Saved ${notes.length} note${notes.length > 1 ? 's' : ''} to “${last.data.session}”. Open the popup to review the flashcards.`;
  btn.textContent = '✓ Saved';
}

function onEvent(ev) {
  if (ev.t === 'thinking') {
    clearPending();
    pending = add(`<span class="pending">Step ${ev.step}: asking the model…</span>`);
  } else if (ev.t === 'retry') {
    add(`<div class="warn">Step ${ev.step}: the model's reply was not a valid action (${MD.esc(ev.errors.join('; '))}). Asking again…</div>`);
  } else if (ev.t === 'tool_call') {
    add(`<h3>Step ${ev.step}</h3>${ev.thought ? `<p class="thought">💭 ${MD.inlineMd(ev.thought)}</p>` : ''}
      <div class="label">TOOL CALL</div><div class="call">${MD.esc(ev.tool)}(${MD.esc(json(ev.args))})</div>`, 'step');
  } else if (ev.t === 'tool_result') {
    $('#chain').lastElementChild.insertAdjacentHTML('beforeend', `<div class="label">${ev.ok ? 'RESULT' : 'ERROR (sent back to the model)'} · ${(ev.ms / 1000).toFixed(2)}s</div>
      <div class="result ${ev.ok ? 'ok' : 'bad'}">${MD.esc(json(ev.result))}</div>`);
  } else if (ev.t === 'final') {
    showFinal(ev);
  } else if (ev.t === 'error') {
    add(`<div class="err">${MD.esc(ev.error)}${ev.code === 'NO_KEY' ? ' Add an API key in Settings.' : ''}</div>`);
  }
}

async function run() {
  const task = $('#task').value.trim();
  if (!task && !context) { $('#status').textContent = 'Enter a question first.'; return; }
  const { settings: stored } = await chrome.storage.local.get('settings');
  const s = self.mergeSettings(stored);
  $('#chain').innerHTML = '';
  $('#status').textContent = 'Running…';
  $('#run').disabled = true; $('#stop').disabled = false;
  ctrl = new AbortController();
  const t0 = performance.now();
  try {
    await postSSE(s.backendUrl, '/agent', {
      provider: s.provider, model: (s.models[s.provider] || '').trim(), apiKey: (s.apiKeys[s.provider] || '').trim() || undefined,
      ...(context || {}), task: task || undefined,
      maxSteps: Math.min(12, Math.max(1, parseInt($('#steps').value, 10) || 8))
    }, ctrl.signal, onEvent);
    $('#status').textContent = `Finished in ${((performance.now() - t0) / 1000).toFixed(1)}s.`;
  } catch (err) {
    if (ctrl.signal.aborted) {
      $('#status').textContent = 'Stopped.';
    } else {
      $('#status').textContent = '';
      add(`<div class="err">${MD.esc(err.message || String(err))}</div>`);
    }
  } finally {
    clearPending();
    $('#run').disabled = false; $('#stop').disabled = true;
  }
}

$('#examples').innerHTML = EXAMPLES.map((e, i) => `<span class="chip" data-i="${i}">${MD.esc(e)}</span>`).join('');
$('#examples').addEventListener('click', (e) => {
  const c = e.target.closest('.chip');
  if (c) { setContext(null); $('#task').value = EXAMPLES[c.dataset.i]; }
});
$('#run').addEventListener('click', run);
$('#stop').addEventListener('click', () => ctrl && ctrl.abort());
$('#clearCtx').addEventListener('click', () => setContext(null));
$('#task').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(); });

// Opened from the panel's Verify button: pick up the passage and start straight away.
const { agentTask } = await chrome.storage.local.get('agentTask');
if (agentTask) {
  await chrome.storage.local.remove('agentTask');
  setContext(agentTask);
  run();
} else {
  setContext(null);
}
