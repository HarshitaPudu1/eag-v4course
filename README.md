# ✨ Explain This — Chrome extension

Select text on any page → get an LLM explanation, analogy, key points, a runnable code example and a flashcard.
Ask follow-ups, re-explain Simpler/Deeper, save notes per course session, export to Markdown or Anki.

## Install (30 seconds)
0. Start the Python backend (Python 3.9+):
   ```bash
   pip install -e .
   python -m explain_this serve        # listens on http://127.0.0.1:8765
   ```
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
| `explain_this/` | Python package with all the logic: provider streaming clients (`llm.py`), JSON Schema validation (`schema.py`), prompts, retry and partial-JSON parsing (`explain.py`), pricing, evaluation (`evaluate.py`), the tool-using agent (`agent.py`, `tools.py`), the HTTP backend (`server.py`) and the CLI (`cli.py`) |
| `agent.html`, `agent.js` | Study agent page: shows the step-by-step reasoning chain and saves verified flashcards to your notes |
| `backend.js` | Tiny fetch/SSE client the extension uses to call the backend |
| `tests/` | pytest suite (`python -m pytest`) |
| `background.js` | Service worker: streams over a port, saves notes |
| `md.js` | Safe mini Markdown renderer + Markdown/Anki exporters |
| `popup.*` | Notes, flashcard review, exports |
| `options.*` | Provider, API key, model, level, bubble toggle |
| `eval.html`, `eval.js`, `eval/`, `bench/` | Evaluation page and task sets (the work itself runs in the Python backend) |

API keys stay in `chrome.storage.local`. They are sent only to your local Python backend (`127.0.0.1`), which forwards them to the provider you choose; the backend rejects requests from web pages. You can instead leave the key blank and set `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` where the backend runs.
Doesn't run on `chrome://` pages, the Chrome Web Store or Chrome's built-in PDF viewer (Chrome blocks extensions there).

## Session 2 upgrades
| Requirement | Implementation |
|---|---|
| Gemini Flash **or** Claude Haiku | `gemini-3.5-flash-lite` (default) and `claude-haiku-5-5` (OpenAI kept as a third option) |
| **Streaming** | `explain_this/llm.py` reads the providers' SSE; `server.py` re-streams it to the extension; `background.js` relays chunks over a long-lived `chrome.runtime` port; `content.js` repaints the panel as the partial JSON (parsed by `explain.partial_parse`) grows. Follow-up answers stream too. |
| **JSON that follows a schema** | `EXPLAIN_SCHEMA` in `explain_this/schema.py` validates required keys, 3–5 key points, a ≤8-word title, a ≤25-line example and a flashcard. Gemini and OpenAI also receive provider-compatible schemas. |
| **Validate every reply, retry once with the error** | `explainStructured()` validates each reply. On failure the UI shows the errors and the model is re-prompted once. Still invalid → a visible error. Options → *Developer: break the first reply* forces the retry path for demos. |
| Metrics | The panel footer shows valid ✓ / retried, model, total latency, first-token latency and cost. |
| **Compare two models** | The popup's **📊 Eval** button or `python -m explain_this eval` runs 18 tasks using the backend's streaming and validation code. |

### Run the v2 evaluation

Open **📊 Eval** in the popup, choose two models and check the prices, then run and export the results as Markdown, CSV or JSON. Alternatively, from the command line (Python 3.9+):

```powershell
$env:GEMINI_API_KEY = 'your-key'
$env:ANTHROPIC_API_KEY = 'your-key'
python -m explain_this eval --a gemini:gemini-3.5-flash-lite --b anthropic:claude-haiku-5-5 --limit 5
```

Omit `--limit` to run all 18 tasks. Use `--tasks` for a custom JSON task set and `--out` to change the output directory. Review provider pricing before running; evaluation makes paid API requests. A task succeeds when the response is valid, mentions an expected keyword, and includes code if requested.

### Run the original benchmark

The original benchmark's 10-task set (`bench/tasks.json`) and its success rule (≥2 expected concepts covered) are still supported, so new runs stay comparable with the historical results below.
```bash
GEMINI_API_KEY=... ANTHROPIC_API_KEY=... python -m explain_this eval --tasks bench/tasks.json --out bench/results
python -m explain_this eval --tasks bench/tasks.json --out bench/results --runs 3   # repeat for tighter latency numbers
python -m explain_this eval --tasks bench/tasks.json --a gemini:gemini-3.5-flash-lite --b gemini:gemini-3-flash-preview
```
Definitions for the original benchmark: **Success** = schema-valid after ≤1 retry *and* the answer covers ≥2 of the passage's expected concepts. **Valid JSON (1st try)** = valid before any retry. Latency = request start → validated result (includes the retry if one happened). Cost = reported token usage × `PRICES` in `explain_this/pricing.py` (edit if prices change).

### Results (10 tasks × 2 models, original benchmark, Dec 2026)

| Model | Tasks | Success | Valid JSON (1st try) | Valid JSON (after ≤1 retry) | Retries | Median first token | Median latency | p95 latency | Cost / task | Total cost |
|---|---|---|---|---|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | 10 | **100%** | 100% | 100% | 0 | 0.97s | 2.26s | 2.91s | $0.00116 | $0.0116 |
| `gemini-3-flash-preview` | 10 | **100%** | 100% | 100% | 0 | 5.05s | 6.98s | 11.44s | $0.00460 | $0.0460 |

Pricing used (USD per 1M tokens, from Google's pricing page, Dec 2026): `gemini-3.5-flash-lite` $0.30 in / $2.50 out; `gemini-3-flash-preview` $0.50 in / $3.00 out. Cost = reported input + output (incl. thinking) tokens × price. Raw per-task data: [`bench/results/results.json`](bench/results/results.json).

Notes: in earlier runs of the same task set each model needed 1–2 validation retries (e.g. `gemini-3.5-flash-lite` 90% valid on the first try), and every one was recovered by the retry-with-error step — so the first-try rate varies run to run; the after-retry rate stayed at 100%. Transient API errors (429/503) are retried with backoff at the transport level and are not counted as schema failures. `gemini-2.5-flash` is no longer available to new API keys, hence the Gemini 3.x models.

## Study agent (session 3)
An explanation written from the model's memory can be wrong, out of date, or unsourced. The **🔎 Verify** button in the explanation panel (or **🔎 Agent** in the popup, or `python -m explain_this agent --verify "<passage>"`) hands the passage and its explanation to an agent that checks them against real sources:

1. The model is called in a loop. Every call carries the task plus all earlier model replies and tool results.
2. It picks the 2-4 key claims, looks them up, and marks each ✅ confirmed, ⚠️ corrected or ❓ unverified.
3. It drafts flashcards only from facts its sources confirm.
4. The agent page shows every thought, tool call and tool result, then the answer, the links that were actually retrieved, and the drafted flashcards. **💾 Save to my notes** adds them to your current session, so they show up in the popup's flashcard review and exports.

| Tool | What it does | Why the LLM can't do it alone |
|---|---|---|
| `search_wikipedia(query)` | Up to 3 articles with summary and URL (Wikipedia API, no key) | Checks definitions, dates and names against a source |
| `search_arxiv(query)` | Up to 3 papers with authors, year, abstract and URL (arXiv API, no key) | Checks who proposed what, and the reported results |
| `calculate(expression)` | Safe arithmetic evaluator (no `eval`): `+ - * / // % **`, `exp`, `log`, `sqrt`, `sum` over a list, … | LLMs get arithmetic wrong |
| `add_flashcard(question, answer)` | Drafts a flashcard (max 5 per run) that the extension saves to your notes | Turns verified facts into study material |

Tool arguments are validated against each tool's schema before it runs. A failure (no article found, bad expression, service down) goes back to the model as `{"error": "..."}` with a hint such as "try a shorter, more specific term", so it can fix the call or mark the claim unverified. The loop stops after `maxSteps` (default 8). You can also ask the agent a free-form question, e.g. `python -m explain_this agent "Who proposed the Transformer, and when?"`. Add your own tool by appending a `Tool(name, description, schema, function)` in `explain_this/tools.py`.

## Demo video script (~2 min)
1. Open an EAG lesson / arXiv paper → select a jargon-heavy paragraph → ✨ Explain.
2. Show analogy, code example, flashcard; click **Deeper**.
3. Ask a follow-up ("How is this used in LangGraph?").
4. Save → switch session name in popup → review flashcards → export Markdown.
