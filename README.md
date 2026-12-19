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
| `background.js` | Service worker: calls Gemini / OpenAI / Claude, JSON-structured prompt, saves notes |
| `md.js` | Safe mini Markdown renderer + Markdown/Anki exporters |
| `popup.*` | Notes, flashcard review, exports |
| `options.*` | Provider, API key, model, level, bubble toggle |

API keys stay in `chrome.storage.local` and are only sent to the provider you choose.
Doesn't run on `chrome://` pages, the Chrome Web Store or Chrome's built-in PDF viewer (Chrome blocks extensions there).

## Demo video script (~2 min)
1. Open an EAG lesson / arXiv paper → select a jargon-heavy paragraph → ✨ Explain.
2. Show analogy, code example, flashcard; click **Deeper**.
3. Ask a follow-up ("How is this used in LangGraph?").
4. Save → switch session name in popup → review flashcards → export Markdown.
