#!/usr/bin/env node
// Baseline benchmark: runs the task set through the SAME streaming + validate/retry code the extension uses.
//   GEMINI_API_KEY=... ANTHROPIC_API_KEY=... node bench/run.js
//   node bench/run.js --models gemini:gemini-3.5-flash-lite,gemini:gemini-3-flash-preview --runs 1
const fs = require('fs');
const path = require('path');
const C = require('../core.js');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > -1 ? process.argv[i + 1] : d; };
const MODELS = arg('models', 'gemini:gemini-3.5-flash-lite,gemini:gemini-3-flash-preview').split(',').map((s) => { const [provider, ...m] = s.split(':'); return { provider, model: m.join(':') }; });
const RUNS = +arg('runs', 1);
const OUT = arg('out', path.join(__dirname, 'results'));
const KEYENV = { gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY' };
if (process.env.EXPLAIN_MOCK_BASE) C.setBase({ gemini: process.env.EXPLAIN_MOCK_BASE, anthropic: process.env.EXPLAIN_MOCK_BASE, openai: process.env.EXPLAIN_MOCK_BASE });

const tasks = JSON.parse(fs.readFileSync(path.join(__dirname, 'tasks.json'), 'utf8'));
const pct = (n, d) => (d ? Math.round((100 * n) / d) : 0) + '%';
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const sum = (a) => a.reduce((x, y) => x + y, 0);

// "Success" = schema-valid (after at most one retry) AND the explanation actually covers the passage
// (>= 2 of the expected concept keywords appear in explanation + key points + flashcard).
function succeeded(task, out) {
  if (!out.ok) return false;
  const r = out.result;
  const hay = [r.explanation, r.analogy, ...r.key_points, r.flashcard.q, r.flashcard.a].join(' ').toLowerCase();
  return task.expect.filter((k) => hay.includes(k.toLowerCase())).length >= 2;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const rows = [];
  const detail = [];
  for (const { provider, model } of MODELS) {
    const key = process.env[KEYENV[provider]];
    if (!key) { console.error(`✗ ${KEYENV[provider]} not set — skipping ${model}`); continue; }
    const res = [];
    for (let run = 0; run < RUNS; run++) {
      for (const t of tasks) {
        let out;
        try {
          // Transport-level retry (429/5xx, up to 5 tries w/ backoff) — separate from the schema-validation retry.
          for (let a = 1; ; a++) {
            try {
              out = await C.structuredExplain({ provider, model, key, text: t.text, page: { title: 'Benchmark', url: '' }, level: 'intermediate' });
              break;
            } catch (e) {
              const transient = /^(429|5\d\d):/.test(e.message);
              if (!transient || a >= 5) throw e;
              console.error(`  transient API error (${e.message.slice(0, 60)}…) — retry ${a}/4 in ${3 * a}s`);
              await new Promise((r) => setTimeout(r, 3000 * a));
            }
          }
        } catch (e) {
          console.error(`  API error: ${e.message.slice(0, 160)}`);
          out = { ok: false, errors: [String(e.message)], attempts: [], retried: false, usage: { input: 0, output: 0 }, costUSD: 0, latencyMs: 0, firstTokenMs: null, result: null, apiError: true };
        }
        if (out.apiError && res.slice(-2).every((r) => r.apiError) && res.length >= 2) { console.error(`✗ 3 API errors in a row — aborting ${model}`); res.push({ ...out, success: false, firstTryValid: false }); break; }
        const ok = succeeded(t, out);
        res.push({ ...out, success: ok, firstTryValid: !!(out.attempts[0] && out.attempts[0].ok) });
        detail.push({ model, task: t.id, success: ok, firstTryValid: res[res.length - 1].firstTryValid, retried: out.retried, finalValid: out.ok, errors: out.apiError ? [out.errors[0]] : out.attempts.map((a) => a.errors), apiError: !!out.apiError, latencyMs: out.latencyMs, firstTokenMs: out.firstTokenMs, usage: out.usage, costUSD: out.costUSD, result: out.result });
        console.log(`${model.padEnd(24)} ${t.id.padEnd(16)} ${ok ? '✓' : '✗'} first-try:${res[res.length - 1].firstTryValid ? 'valid' : 'invalid'}${out.retried ? ' (retried)' : ''} ${(out.latencyMs / 1000).toFixed(2)}s`);
      }
    }
    if (res.some((r) => r.apiError)) { console.error(`✗ ${model} excluded from table (API errors)`); continue; }
    const n = res.length;
    const okRes = res.filter((r) => !r.apiError);
    rows.push({
      model,
      n,
      success: pct(res.filter((r) => r.success).length, n),
      validFirst: pct(res.filter((r) => r.firstTryValid).length, n),
      validFinal: pct(res.filter((r) => r.ok).length, n),
      retried: res.filter((r) => r.retried).length,
      firstTokenS: (median(okRes.map((r) => r.firstTokenMs || 0)) / 1000).toFixed(2),
      medianS: (median(okRes.map((r) => r.latencyMs)) / 1000).toFixed(2),
      p95S: (([...okRes.map((r) => r.latencyMs)].sort((a, b) => a - b)[Math.max(0, Math.ceil(okRes.length * 0.95) - 1)] || 0) / 1000).toFixed(2),
      priced: res.every((r) => r.costUSD != null),
      costTotal: sum(res.map((r) => r.costUSD || 0)),
      costPer: sum(res.map((r) => r.costUSD || 0)) / (n || 1),
      tokIn: sum(res.map((r) => r.usage.input)),
      tokOut: sum(res.map((r) => r.usage.output))
    });
  }
  if (!rows.length) { console.error('No models ran. Set GEMINI_API_KEY and/or ANTHROPIC_API_KEY.'); process.exit(1); }

  const md = [
    `| Model | Tasks | Success | Valid JSON (1st try) | Valid JSON (after ≤1 retry) | Retries | Median first token | Median latency | p95 latency | Cost / task | Total cost |`,
    `|---|---|---|---|---|---|---|---|---|---|---|`,
    ...rows.map((r) => `| \`${r.model}\` | ${r.n} | **${r.success}** | ${r.validFirst} | ${r.validFinal} | ${r.retried} | ${r.firstTokenS}s | ${r.medianS}s | ${r.p95S}s | ${r.priced ? '$' + r.costPer.toFixed(5) : 'n/a (no price set)'} | ${r.priced ? '$' + r.costTotal.toFixed(4) : 'n/a'} |`)
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ date: new Date().toISOString(), rows, detail }, null, 2));
  fs.writeFileSync(path.join(OUT, 'results-table.md'), md + '\n');
  console.log('\n' + md + '\n\nWrote ' + OUT);
})();
