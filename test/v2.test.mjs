import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { explainStructured } from '../lib/explain.js';
import { validate, toOpenAISchema, EXPLAIN_SCHEMA } from '../lib/schema.js';
import { runEval } from '../lib/evaluate.js';

const valid = {
  title: 'Neural Networks',
  explanation: 'Neural networks learn patterns from examples.',
  analogy: 'Like learning from practice.',
  key_points: ['Networks learn', 'Data helps', 'Training adapts weights'],
  example: { language: 'python', code: 'print("network")' },
  flashcard: { q: 'What learns patterns?', a: 'A neural network.' }
};

function response(value) {
  const event = {
    candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20 }
  };
  return new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200 });
}

test('validation enforces existing title and example limits', () => {
  assert.deepEqual(validate(valid), []);
  const invalid = { ...valid, title: 'one two three four five six seven eight nine',
    example: { language: '', code: Array(26).fill('x').join('\n') } };
  const errors = validate(invalid).join('\n');
  assert.match(errors, /8 words/);
  assert.match(errors, /25 lines/);
  assert.match(errors, /language/);
  const openai = JSON.stringify(toOpenAISchema(EXPLAIN_SCHEMA));
  assert.doesNotMatch(openai, /maxWords|maxLines/);
});

test('retry demo sends the invalid first response and preserves usage', async () => {
  const bodies = [];
  const cfg = {
    provider: 'gemini', model: 'gemini-3.5-flash-lite', apiKey: 'test',
    fetchImpl: async (url, opts) => { bodies.push(JSON.parse(opts.body)); return response(valid); }
  };
  const retries = [];
  const out = await explainStructured(cfg, { text: 'network', page: {}, level: 'beginner' },
    { simulateInvalid: true, onRetry: (errors) => retries.push(errors) });
  assert.equal(out.ok, true);
  assert.equal(out.meta.retried, true);
  assert.equal(out.meta.validFirstTry, false);
  assert.deepEqual(out.meta.usage, { input: 20, output: 40 });
  assert.match(retries[0].join(' '), /flashcard/);
  assert.equal(JSON.parse(bodies[1].contents[1].parts[0].text).flashcard, undefined);
  assert.ok(bodies[0].generationConfig.responseSchema);
});

test('stopping an evaluation aborts without recording a failed request', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    controller.abort();
  });
  try {
    const rows = await runEval({
      models: [{ provider: 'gemini', model: 'test', apiKey: 'test' }],
      tasks: [{ id: 'one', text: 'network' }], signal: controller.signal
    });
    assert.deepEqual(rows, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('CLI runs both model slots and writes distinct results', async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      const body = await response(valid).text();
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const out = await mkdtemp(join(tmpdir(), 'explain-this-eval-'));
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['eval/run.mjs', '--a', 'gemini:test', '--b', 'gemini:test', '--limit', '1', '--out', out], {
        cwd: root, env: { ...process.env, EXPLAIN_ENDPOINTS: JSON.stringify({ gemini: endpoint }) }
      });
      let output = '';
      child.stdout.on('data', (data) => { output += data; });
      child.stderr.on('data', (data) => { output += data; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, output }));
    });
    assert.equal(result.code, 0, result.output);
    const data = JSON.parse(await readFile(join(out, 'results.json'), 'utf8'));
    assert.equal(data.rows.length, 2);
    assert.equal(data.summary.length, 2);
    assert.deepEqual(data.summary.map((s) => s.model), ['A: gemini:test', 'B: gemini:test']);
    assert.doesNotMatch(JSON.stringify(data), /apiKey/);
    assert.match(await readFile(join(out, 'results.md'), 'utf8'), /Model/);
    assert.match(await readFile(join(out, 'results.csv'), 'utf8'), /validFirstTry/);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await rm(out, { recursive: true, force: true });
  }
});
