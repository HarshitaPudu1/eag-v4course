// Runs a task set against several models and summarises success, valid-JSON rate, latency and cost.
import { explainStructured } from './explain.js';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/** Grades one explanation against a task's expectations. */
export function grade(task, out) {
  const checks = { validJson: !!out.ok };
  if (out.ok) {
    const r = out.result;
    const hay = [r.title, r.explanation, r.analogy, ...(r.key_points || [])].join(' ').toLowerCase();
    const kws = task.expect?.keywords || [];
    checks.keywords = !kws.length || kws.some((k) => hay.includes(k.toLowerCase()));
    checks.example = task.expect?.code ? !!(r.example && r.example.code && r.example.code.trim()) : true;
  } else {
    checks.keywords = false;
    checks.example = false;
  }
  return { success: checks.validJson && checks.keywords && checks.example, checks };
}

/** Network errors and rate limits are retried here; they are not counted as JSON retries. */
async function withTransportRetry(fn, signal, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (signal?.aborted) throw e;
      const retryable = !e.status || e.status === 429 || e.status >= 500;
      if (!retryable || i >= tries - 1 || e.code === 'NO_KEY') throw e;
      await sleep(i === 0 ? 2000 : 6000, signal);
    }
  }
}

/**
 * models: [{label, provider, model, apiKey, endpoints?}], tasks: [...]
 * Runs tasks one at a time, alternating models within each task so both see the same conditions.
 */
export async function runEval({ models, tasks, prices = {}, onRow, signal }) {
  const rows = [];
  for (const task of tasks) {
    for (const m of models) {
      if (signal?.aborted) return rows;
      const cfg = { provider: m.provider, model: m.model, apiKey: m.apiKey, endpoints: m.endpoints, prices };
      let row;
      try {
        const out = await withTransportRetry(() => explainStructured(cfg, { text: task.text, page: task.page, level: task.level || 'intermediate' }, { signal }), signal);
        const g = grade(task, out);
        row = {
          task: task.id, model: m.label || `${m.provider}:${m.model}`,
          success: g.success, checks: g.checks,
          validFirstTry: out.meta.validFirstTry, validAfterRetry: out.ok, retried: out.meta.retried,
          ttftMs: Math.round(out.meta.ttftMs), totalMs: Math.round(out.meta.totalMs),
          inputTokens: out.meta.usage.input, outputTokens: out.meta.usage.output, cost: out.meta.cost,
          errors: out.ok ? [] : out.errors.slice(0, 5)
        };
      } catch (e) {
        if (signal?.aborted) return rows;
        row = {
          task: task.id, model: m.label || `${m.provider}:${m.model}`, success: false, checks: { validJson: false },
          validFirstTry: false, validAfterRetry: false, retried: false, ttftMs: null, totalMs: null,
          inputTokens: 0, outputTokens: 0, cost: null, errors: ['request failed: ' + (e.message || e)], failedRequest: true
        };
      }
      rows.push(row);
      onRow && onRow(row, rows.length);
    }
  }
  return rows;
}

const pct = (n, d) => (d ? (100 * n) / d : 0);
const quantile = (xs, q) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const i = (s.length - 1) * q;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
};
const mean = (xs) => { const s = xs.filter((x) => x != null); return s.length ? s.reduce((a, b) => a + b, 0) / s.length : null; };

export function summarize(rows) {
  const by = {};
  rows.forEach((r) => (by[r.model] ||= []).push(r));
  return Object.entries(by).map(([model, rs]) => {
    const n = rs.length;
    return {
      model, n,
      successRate: pct(rs.filter((r) => r.success).length, n),
      validFirstTryRate: pct(rs.filter((r) => r.validFirstTry).length, n),
      validAfterRetryRate: pct(rs.filter((r) => r.validAfterRetry).length, n),
      retries: rs.filter((r) => r.retried).length,
      failedRequests: rs.filter((r) => r.failedRequest).length,
      ttftP50: quantile(rs.map((r) => r.ttftMs), 0.5),
      latencyP50: quantile(rs.map((r) => r.totalMs), 0.5),
      latencyP95: quantile(rs.map((r) => r.totalMs), 0.95),
      avgCost: mean(rs.map((r) => r.cost)),
      totalCost: rs.some((r) => r.cost != null) ? rs.reduce((a, r) => a + (r.cost || 0), 0) : null,
      avgIn: mean(rs.map((r) => r.inputTokens)), avgOut: mean(rs.map((r) => r.outputTokens))
    };
  });
}

const f0 = (x) => (x == null ? '—' : Math.round(x).toLocaleString('en-US'));
const fp = (x) => `${x.toFixed(0)}%`;
const fs = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`);
const fc = (x) => (x == null ? '—' : x < 0.01 ? `$${x.toFixed(5)}` : `$${x.toFixed(4)}`);

export function toMarkdown(summary, { date = new Date(), tasks } = {}) {
  const lines = [
    `### Explain This — model comparison (${date.toISOString().slice(0, 10)}, ${tasks ?? summary[0]?.n ?? 0} tasks)`,
    '',
    '| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | First token p50 | Latency p50 | Latency p95 | Cost / task | Total cost |',
    '|---|---|---|---|---|---|---|---|---|---|'
  ];
  for (const s of summary) {
    lines.push(`| ${s.model} | ${fp(s.successRate)} | ${fp(s.validFirstTryRate)} | ${fp(s.validAfterRetryRate)} | ${s.retries} | ${fs(s.ttftP50)} | ${fs(s.latencyP50)} | ${fs(s.latencyP95)} | ${fc(s.avgCost)} | ${fc(s.totalCost)} |`);
  }
  lines.push('', 'Success = valid JSON after at most one retry, mentions an expected keyword, and includes code when the task expects it. Latency includes the retry when one was needed. Cost uses each provider\'s list price per token.');
  if (summary.some((s) => s.failedRequests)) lines.push('', 'Failed requests (network or API errors) count as failures: ' + summary.map((s) => `${s.model}: ${s.failedRequests}`).join(', ') + '.');
  return lines.join('\n');
}

export function toCSV(rows) {
  const cols = ['task', 'model', 'success', 'validFirstTry', 'validAfterRetry', 'retried', 'ttftMs', 'totalMs', 'inputTokens', 'outputTokens', 'cost', 'errors'];
  const esc = (v) => { const s = Array.isArray(v) ? v.join(' | ') : v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}
