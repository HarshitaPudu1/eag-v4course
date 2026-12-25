"""Local end-to-end check: real uvicorn server, real Wikipedia/arXiv, a fake model on localhost.

Run from the repo root: python -m tests.e2e_check
"""
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import uvicorn

from tests.helpers import VALID, gemini_events

AGENT_STEPS = [
    {"thought": "Check the claim about who proposed the Transformer.", "action": {"tool": "search_wikipedia", "args": {"query": "Attention Is All You Need"}}},
    {"thought": "Confirm with the paper itself.", "action": {"tool": "search_arxiv", "args": {"query": "attention is all you need"}}},
    {"thought": "Check the number in the passage.", "action": {"tool": "calculate", "args": {"expression": "2017 - 2015"}}},
    {"thought": "Draft a flashcard.", "action": {"tool": "add_flashcard", "args": {"question": "Who introduced the Transformer?", "answer": "Vaswani et al., 2017 (Attention Is All You Need)."}}},
    {"thought": "Done.", "final": "⚠️ Transformers were proposed in **2017**, not 2015.\n\n❓ RNN claim unverified."},
]


class FakeModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        system = body["systemInstruction"]["parts"][0]["text"]
        contents = body["contents"]
        if "careful research assistant" in system:
            n = sum(1 for c in contents if c["role"] == "model")
            text = json.dumps(AGENT_STEPS[n])
        elif "connectivity test" in system:
            text = "OK"
        elif "follow-up" in system:
            text = "Because attention weights tokens."
        else:
            text = json.dumps(VALID)
        out = gemini_events(text, usage=(20, 10), chunks=3).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
threading.Thread(target=fake.serve_forever, daemon=True).start()
os.environ["EXPLAIN_ENDPOINTS"] = json.dumps({"gemini": f"http://127.0.0.1:{fake.server_port}"})
os.environ.pop("GEMINI_API_KEY", None)

from explain_this.server import create_app  # noqa: E402

server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=8765, log_level="warning"))
threading.Thread(target=server.run, daemon=True).start()
time.sleep(1.5)

BASE = "http://127.0.0.1:8765"
H = {"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"}
MODEL = {"provider": "gemini", "model": "gemini-3.5-flash-lite", "apiKey": "test-key"}


def stream(path, body):
    evs = []
    with httpx.stream("POST", BASE + path, json=body, headers=H, timeout=60) as r:
        assert r.status_code == 200, r.read()
        for line in r.iter_lines():
            if line.startswith("data:"):
                evs.append(json.loads(line[5:]))
    return evs


print("health          ", httpx.get(BASE + "/health", headers=H).json())
print("bad origin      ", httpx.get(BASE + "/health", headers={"Origin": "https://evil.example"}).status_code)
print("test connection ", httpx.post(BASE + "/test", json=MODEL, headers=H).json())

evs = stream("/explain", {**MODEL, "text": "Neural networks learn from data.", "page": {"title": "T", "url": "https://x"}})
print("explain         ", [e["t"] for e in evs], "| done:", evs[-1]["result"]["title"], evs[-1]["meta"])

evs = stream("/followup", {**MODEL, "text": "x", "level": "beginner", "result": VALID, "followups": [], "question": "Why?"})
print("followup        ", evs[-1])

evs = stream("/agent", {**MODEL, "passage": "Transformers were proposed in 2015.", "explanation": "They use RNNs.",
                         "page": {"title": "Notes", "url": "https://example.com"}})
for e in evs:
    if e["t"] == "tool_call":
        print(f"  step {e['step']} CALL  {e['tool']} {json.dumps(e['args'])}")
    elif e["t"] == "tool_result":
        r = json.dumps(e["result"], ensure_ascii=False)
        print(f"         RESULT ok={e['ok']} {r[:230]}")
    elif e["t"] in ("final", "error"):
        print("  ", e["t"], json.dumps({k: v for k, v in e.items() if k != "t"}, ensure_ascii=False)[:600])

evs = stream("/eval/run", {"a": {**MODEL}, "b": {**MODEL, "model": "gemini-3-flash-preview"}, "limit": 2})
last = [e for e in evs if e["t"] == "row"][-1]
print("eval table\n" + last["markdown"])
server.should_exit = True
