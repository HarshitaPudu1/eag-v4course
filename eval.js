import { runEval, summarize, toMarkdown, toCSV } from './lib/evaluate.js';
import { PRICES } from './lib/pricing.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let tasks = [];
let rows = [];
let summary = [];
let ctrl = null;

async function loadDefaultTasks() {
  tasks = await (await fetch(chrome.runtime.getURL('eval/tasks.json'))).json();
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
    const p = prev[m] || PRICES[m] || { in: '', out: '' };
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

let settings, defaults;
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
    <td class="${r.success ? 'pass' : 'fail'}">${r.success ? 'PASS' : 'FAIL'}</td><td class="num">${r.validFirstTry ? '✓' : '✗'}</td><td class="num">${r.retried ? (r.validAfterRetry ? 'fixed' : 'still invalid') : '—'}</td>
    <td class="num">${ms(r.ttftMs)}</td><td class="num">${ms(r.totalMs)}</td><td class="num">${r.inputTokens}/${r.outputTokens}</td><td class="num">${usd(r.cost)}</td><td>${notes}</td></tr>`);
}

function renderSummary() {
  summary = summarize(rows);
  $('#summaryCard').hidden = !summary.length;
  $('#summary tbody').innerHTML = summary.map((s) => `<tr><td>${esc(s.model)}</td><td class="num">${s.successRate.toFixed(0)}%</td><td class="num">${s.validFirstTryRate.toFixed(0)}%</td><td class="num">${s.validAfterRetryRate.toFixed(0)}%</td><td class="num">${s.retries}</td><td class="num">${ms(s.ttftP50)}</td><td class="num">${ms(s.latencyP50)}</td><td class="num">${ms(s.latencyP95)}</td><td class="num">${usd(s.avgCost)}</td><td class="num">${usd(s.totalCost)}</td></tr>`).join('');
  $('#md').textContent = toMarkdown(summary, { tasks: new Set(rows.map((r) => r.task)).size });
}

$('#run').addEventListener('click', async () => {
  const models = [['#pa', '#ma', '#ka'], ['#pb', '#mb', '#kb']].map(([p, m, k], index) => {
    const provider = $(p).value, model = $(m).value.trim();
    return { label: `${index === 0 ? 'A' : 'B'}: ${provider}:${model}`, provider, model, apiKey: $(k).value.trim() || settings.apiKeys[provider] };
  });
  if (models.some((m) => !m.model)) { $('#status').textContent = 'Enter a model for each provider.'; return; }
  const missing = models.filter((m) => !m.apiKey);
  if (missing.length) { $('#status').innerHTML = `<span class="err">Add an API key for ${missing.map((m) => m.provider).join(' and ')} (here or in Settings).</span>`; return; }
  const list = tasks.slice(0, Math.max(1, parseInt($('#limit').value, 10) || tasks.length));
  rows = [];
  $('#rows tbody').innerHTML = '';
  $('#summaryCard').hidden = true;
  ctrl = new AbortController();
  $('#run').disabled = true; $('#stop').disabled = false;
  const total = list.length * models.length;
  const t0 = performance.now();
  $('#status').textContent = `Running ${list.length} tasks × ${models.length} models…`;
  try {
    rows = await runEval({
      models, tasks: list, prices: readPrices(), signal: ctrl.signal,
      onRow: (r, i) => {
        rows.push(r);
        addRow(r, i);
        renderSummary();
        $('#prog').style.width = `${(100 * i) / total}%`;
        $('#status').textContent = `${i} / ${total} done · ${((performance.now() - t0) / 1000).toFixed(0)} s`;
      }
    });
    renderSummary();
    $('#status').textContent = ctrl.signal.aborted ? `Stopped after ${rows.length} runs.` : `Finished ${rows.length} runs in ${((performance.now() - t0) / 1000).toFixed(0)} s.`;
  } catch (err) {
    $('#status').textContent = `Evaluation failed: ${err.message || String(err)}`;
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
$('#dlCsv').addEventListener('click', () => download('explain-this-eval.csv', toCSV(rows), 'text/csv'));
$('#dlJson').addEventListener('click', () => download('explain-this-eval.json', JSON.stringify({ date: new Date().toISOString(), summary, rows }, null, 2), 'application/json'));

await loadSettings();
$('#pa').value = 'gemini'; $('#ma').value = settings.models.gemini;
$('#pb').value = 'anthropic'; $('#mb').value = settings.models.anthropic;
renderPrices();
try {
  await loadDefaultTasks();
} catch (err) {
  $('#taskInfo').textContent = `Could not load baseline tasks: ${err.message || String(err)}`;
  $('#run').disabled = true;
}
