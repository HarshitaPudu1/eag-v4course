import { getJSON, postSSE } from './backend.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let tasks = [];
let rows = [];
let csv = '';
let summary = [];
let prices = {};
let ctrl = null;
let settings, defaults;

async function loadDefaultTasks() {
  tasks = await getJSON(settings.backendUrl, '/eval/tasks');
  $('#taskInfo').textContent = `Built-in baseline: ${tasks.length} tasks. Choose a JSON file to use your own (same format as eval/tasks.json).`;
  $('#limit').value = tasks.length;
}

$('#tasksFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const t = JSON.parse(await f.text());
    if (!Array.isArray(t) || !t.every((x) => x.id && x.text)) throw new Error('expected an array of {id, text, page?, expect?}');
    tasks = t;
    $('#taskInfo').textContent = `${f.name}: ${tasks.length} tasks.`;
    $('#limit').value = tasks.length;
  } catch (err) {
    $('#taskInfo').innerHTML = `<span class="err">Could not read ${esc(f.name)}: ${esc(err.message)}</span>`;
  }
});

function renderPrices() {
  const models = [...new Set([$('#ma').value.trim(), $('#mb').value.trim()])].filter(Boolean);
  const tb = $('#prices tbody');
  const prev = readPrices();
  tb.innerHTML = models.map((m) => {
    const p = prev[m] || prices[m] || { in: '', out: '' };
    return `<tr data-m="${esc(m)}"><td>${esc(m)}</td><td><input class="in pin" type="number" step="0.01" min="0" value="${p.in}"></td><td><input class="in pout" type="number" step="0.01" min="0" value="${p.out}"></td></tr>`;
  }).join('');
}
function readPrices() {
  const out = {};
  document.querySelectorAll('#prices tbody tr').forEach((tr) => {
    const i = parseFloat(tr.querySelector('.pin').value), o = parseFloat(tr.querySelector('.pout').value);
    if (!isNaN(i) && !isNaN(o)) out[tr.dataset.m] = { in: i, out: o };
  });
  return out;
}
['#ma', '#mb'].forEach((s) => $(s).addEventListener('change', renderPrices));
$('#pa').addEventListener('change', () => { $('#ma').value = defaults[$('#pa').value]; renderPrices(); });
$('#pb').addEventListener('change', () => { $('#mb').value = defaults[$('#pb').value]; renderPrices(); });

async function loadSettings() {
  const { settings: s } = await chrome.storage.local.get('settings');
  settings = self.mergeSettings(s);
  defaults = settings.models;
}

const ms = (x) => (x == null ? '—' : `${(x / 1000).toFixed(2)} s`);
const usd = (x) => (x == null ? '—' : `$${x < 0.01 ? x.toFixed(5) : x.toFixed(4)}`);

function addRow(r, i) {
  const notes = r.errors.length ? `<span class="err">${esc(r.errors[0])}</span>` :
    r.success ? '' : `missed: ${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`;
  $('#rows tbody').insertAdjacentHTML('beforeend', `<tr><td>${i}</td><td>${esc(r.task)}</td><td>${esc(r.model)}</td>
    <td class="${r.success ? 'pass' : 'fail'}">${r.success ? 'PASS' : 'FAIL'}</td><td class="num">${r.valid_first_try ? '✓' : '✗'}</td><td class="num">${r.retried ? (r.valid_after_retry ? 'fixed' : 'still invalid') : '—'}</td>
    <td class="num">${ms(r.ttft_ms)}</td><td class="num">${ms(r.total_ms)}</td><td class="num">${r.input_tokens}/${r.output_tokens}</td><td class="num">${usd(r.cost)}</td><td>${notes}</td></tr>`);
}

// The backend computes the summary, the Markdown table and the CSV; this page only displays them.
function renderSummary(markdown) {
  $('#summaryCard').hidden = !summary.length;
  $('#summary tbody').innerHTML = summary.map((s) => `<tr><td>${esc(s.model)}</td><td class="num">${s.success_rate.toFixed(0)}%</td><td class="num">${s.valid_first_try_rate.toFixed(0)}%</td><td class="num">${s.valid_after_retry_rate.toFixed(0)}%</td><td class="num">${s.retries}</td><td class="num">${ms(s.ttft_p50)}</td><td class="num">${ms(s.latency_p50)}</td><td class="num">${ms(s.latency_p95)}</td><td class="num">${usd(s.avg_cost)}</td><td class="num">${usd(s.total_cost)}</td></tr>`).join('');
  $('#md').textContent = markdown;
}

$('#run').addEventListener('click', async () => {
  const specs = [['#pa', '#ma', '#ka'], ['#pb', '#mb', '#kb']].map(([p, m, k]) => ({
    provider: $(p).value, model: $(m).value.trim(), apiKey: $(k).value.trim() || settings.apiKeys[$(p).value] || undefined
  }));
  if (specs.some((m) => !m.model)) { $('#status').textContent = 'Enter a model for each provider.'; return; }
  const list = tasks.slice(0, Math.max(1, parseInt($('#limit').value, 10) || tasks.length));
  rows = []; csv = ''; summary = [];
  $('#rows tbody').innerHTML = '';
  $('#summaryCard').hidden = true;
  ctrl = new AbortController();
  $('#run').disabled = true; $('#stop').disabled = false;
  const t0 = performance.now();
  $('#status').textContent = `Running ${list.length} tasks × 2 models…`;
  try {
    await postSSE(settings.backendUrl, '/eval/run', { a: specs[0], b: specs[1], tasks: list, prices: readPrices() }, ctrl.signal, (ev) => {
      if (ev.t !== 'row') return;
      rows.push(ev.row);
      csv = ev.csv;
      summary = ev.summary;
      addRow(ev.row, ev.index);
      renderSummary(ev.markdown);
      $('#prog').style.width = `${(100 * ev.index) / ev.total}%`;
      $('#status').textContent = `${ev.index} / ${ev.total} done · ${((performance.now() - t0) / 1000).toFixed(0)} s`;
    });
    $('#status').textContent = `Finished ${rows.length} runs in ${((performance.now() - t0) / 1000).toFixed(0)} s.`;
  } catch (err) {
    $('#status').textContent = ctrl.signal.aborted ? `Stopped after ${rows.length} runs.` : `Evaluation failed: ${err.message || String(err)}`;
  } finally {
    $('#run').disabled = false; $('#stop').disabled = true;
  }
});
$('#stop').addEventListener('click', () => ctrl && ctrl.abort());

const download = (name, text, type) => {
  const url = URL.createObjectURL(new Blob([text], { type }));
  Object.assign(document.createElement('a'), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
};
$('#copyMd').addEventListener('click', async () => { await navigator.clipboard.writeText($('#md').textContent); $('#copyMd').textContent = '✓ Copied'; setTimeout(() => ($('#copyMd').textContent = '📋 Copy Markdown table'), 1500); });
$('#dlCsv').addEventListener('click', () => download('explain-this-eval.csv', csv, 'text/csv'));
$('#dlJson').addEventListener('click', () => download('explain-this-eval.json', JSON.stringify({ date: new Date().toISOString(), summary, rows }, null, 2), 'application/json'));

await loadSettings();
$('#pa').value = 'gemini'; $('#ma').value = settings.models.gemini;
$('#pb').value = 'anthropic'; $('#mb').value = settings.models.anthropic;
try {
  prices = await getJSON(settings.backendUrl, '/eval/prices');
  renderPrices();
  await loadDefaultTasks();
} catch (err) {
  renderPrices();
  $('#taskInfo').textContent = `Could not load baseline tasks: ${err.message || String(err)}`;
  $('#run').disabled = true;
}
