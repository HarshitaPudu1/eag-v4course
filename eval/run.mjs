#!/usr/bin/env node
// Runs the baseline task set on two models from the command line (no browser or extension needed).
//
//   GEMINI_API_KEY=... ANTHROPIC_API_KEY=... node eval/run.mjs \
//     --a gemini:gemini-2.5-flash --b anthropic:claude-haiku-5-5 [--limit 5] [--tasks eval/tasks.json] [--out eval/results]
//
// Writes results.md (summary table), results.csv (one row per task and model) and results.json.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { runEval, summarize, toMarkdown, toCSV } from '../lib/evaluate.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));

const KEYS = { gemini: process.env.GEMINI_API_KEY, anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY };
const ENDPOINTS = process.env.EXPLAIN_ENDPOINTS ? JSON.parse(process.env.EXPLAIN_ENDPOINTS) : undefined; // for tests

const parseModel = (spec, label) => {
  const [provider, ...rest] = String(spec).split(':');
  const model = rest.join(':');
  if (!KEYS[provider] && !ENDPOINTS) throw new Error(`Set the API key for ${provider} (e.g. ${provider.toUpperCase()}_API_KEY)`);
  return { label: `${label}: ${provider}:${model}`, provider, model, apiKey: KEYS[provider] || 'test', endpoints: ENDPOINTS };
};

const models = [parseModel(args.a || 'gemini:gemini-3.5-flash-lite', 'A'), parseModel(args.b || 'anthropic:claude-haiku-5-5', 'B')];
let tasks = JSON.parse(await readFile(args.tasks || new URL('./tasks.json', import.meta.url), 'utf8'));
if (args.limit) tasks = tasks.slice(0, Number(args.limit));
const out = args.out || 'eval/results';

console.log(`Running ${tasks.length} tasks on ${models.map((m) => m.label).join(' and ')}…`);
const rows = await runEval({
  models, tasks,
  onRow: (r, i) => console.log(`${String(i).padStart(3)}  ${r.success ? 'PASS' : 'FAIL'}  ${r.model.padEnd(24)} ${r.task.padEnd(14)} ${r.totalMs ?? '—'} ms${r.retried ? '  (retried)' : ''}${r.errors.length ? '  ' + r.errors[0] : ''}`)
});
const summary = summarize(rows);
const md = toMarkdown(summary, { tasks: tasks.length });
await mkdir(out, { recursive: true });
await writeFile(`${out}/results.md`, md + '\n');
await writeFile(`${out}/results.csv`, toCSV(rows) + '\n');
await writeFile(`${out}/results.json`, JSON.stringify({ date: new Date().toISOString(), models: models.map(({ apiKey, ...m }) => m), summary, rows }, null, 2));
console.log('\n' + md + `\n\nSaved to ${out}/results.{md,csv,json}`);
