# ✨ Explain This — Chrome extension

Select text on any page → get an LLM explanation, analogy, key points, a runnable code example and a flashcard.
Ask follow-ups, re-explain Simpler/Deeper, save notes per course session, export to Markdown or Anki.

## Install (30 seconds)
1. Unzip `explain-this.zip`.
2. Open `chrome://extensions` → turn on **Developer mode** (top-right).
3. Click **Load unpacked** → pick the `explain-this` folder.
4. The Settings page opens → choose a provider, paste an API key → **Save & test connection**.
   - Gemini (free): https://aistudio.google.com/apikey
5. Pin the ✨ icon from the puzzle-piece menu.

## Use
- Select text → **✨ Explain** bubble, or **Alt+E**, or right-click → *Explain "…"*.
- **🧒 Simpler / 🧠 Deeper** — re-explain at another level.
- Type a follow-up at the bottom of the panel.
- **💾 Save** → stored under the current session (set it in the toolbar popup, e.g. "Session 2 — Agents").
- Popup: browse notes, review flashcards, **⬇ Session .md**, **🃏 Anki** (tab-separated import), **⬇ All**.

## How it works
| File | Role |
|---|---|
| `manifest.json` | MV3 manifest: content script, service worker, popup, options, Alt+E command, context menu |
| `content.js` | Selection bubble + side panel (Shadow DOM, so page CSS can't break it) |
| `core.js` | Shared: prompts, JSON Schema + validator, SSE streaming clients, validate-and-retry loop (also used by `bench/`) |
| `background.js` | Service worker: streams over a port, saves notes |
| `md.js` | Safe mini Markdown renderer + Markdown/Anki exporters |
| `popup.*` | Notes, flashcard review, exports |
| `options.*` | Provider, API key, model, level, bubble toggle |

API keys stay in `chrome.storage.local` and are only sent to the provider you choose.
Doesn't run on `chrome://` pages, the Chrome Web Store or Chrome's built-in PDF viewer (Chrome blocks extensions there).

## Session 2 upgrades
| Requirement | Implementation |
|---|---|
| Gemini Flash **or** Claude Haiku | `gemini-3.5-flash-lite` (default) and `claude-haiku-5-5` (OpenAI kept as a third option) |
| **Streaming** | `core.js` reads SSE (`streamGenerateContent?alt=sse`, Anthropic `stream:true`); `background.js` relays chunks over a long-lived `chrome.runtime` port; `content.js` repaints the panel as the partial JSON grows (title → explanation → key points → example → flashcard), with a live cursor. Follow-up answers stream too. |
| **JSON that follows a schema** | `EXPLAIN_SCHEMA` in `core.js` (required keys, no extra keys, 3–5 key points, ≤8-word title, ≤25-line example, flashcard q/a). The schema is embedded in the system prompt; Gemini also gets `responseMimeType: application/json`. |
| **Validate every reply, retry once with the error** | `structuredExplain()` validates each reply. On failure the UI shows the errors, the model is re-prompted with the exact validation messages, and the second reply is validated again. Still invalid → a visible error (no silent fallback). Options → *Developer: break the first reply* forces the retry path for demos. |
| Metrics | The panel footer shows valid ✓ / retried, model, total latency, first-token latency and cost. |
| **Benchmark on two models** | `bench/run.js` runs 10 tasks (`bench/tasks.json`) through the same code path → `bench/results/`. |

### Run the benchmark
```bash
GEMINI_API_KEY=... ANTHROPIC_API_KEY=... node bench/run.js          # both models, 10 tasks
node bench/run.js --runs 3                                          # repeat for tighter latency numbers
node bench/run.js --models gemini:gemini-3.5-flash-lite,anthropic:claude-haiku-5-5
```
Definitions: **Success** = schema-valid after ≤1 retry *and* the answer covers ≥2 of the passage's expected concepts. **Valid JSON (1st try)** = valid before any retry. Latency = request start → validated result (includes the retry if one happened). Cost = reported token usage × `PRICING` in `core.js` (edit if prices change).

### Results (10 tasks × 2 models, `bench/run.js`, Dec 2026)

| Model | Tasks | Success | Valid JSON (1st try) | Valid JSON (after ≤1 retry) | Retries | Median first token | Median latency | p95 latency | Cost / task | Total cost |
|---|---|---|---|---|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | 10 | **100%** | 100% | 100% | 0 | 0.97s | 2.26s | 2.91s | $0.00116 | $0.0116 |
| `gemini-3-flash-preview` | 10 | **100%** | 100% | 100% | 0 | 5.05s | 6.98s | 11.44s | $0.00460 | $0.0460 |

Pricing used (USD per 1M tokens, from Google's pricing page, Dec 2026): `gemini-3.5-flash-lite` $0.30 in / $2.50 out; `gemini-3-flash-preview` $0.50 in / $3.00 out. Cost = reported input + output (incl. thinking) tokens × price. Raw per-task data: [`bench/results/results.json`](bench/results/results.json).

Notes: in earlier runs of the same task set each model needed 1–2 validation retries (e.g. `gemini-3.5-flash-lite` 90% valid on the first try), and every one was recovered by the retry-with-error step — so the first-try rate varies run to run; the after-retry rate stayed at 100%. Transient API errors (429/503) are retried with backoff at the transport level and are not counted as schema failures. `gemini-2.5-flash` is no longer available to new API keys, hence the Gemini 3.x models.

## Demo video script (~2 min)
1. Open an EAG lesson / arXiv paper → select a jargon-heavy paragraph → ✨ Explain.
2. Show analogy, code example, flashcard; click **Deeper**.
3. Ask a follow-up ("How is this used in LangGraph?").
4. Save → switch session name in popup → review flashcards → export Markdown.
