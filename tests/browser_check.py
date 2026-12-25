"""Drives real Chrome with the unpacked extension loaded: explain -> Verify -> agent page -> save notes.

Run from the repo root: python -m tests.browser_check
"""
import asyncio
import base64
import json
import os
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import uvicorn
import websockets

from tests.helpers import VALID, gemini_events

ROOT = str(Path(__file__).resolve().parents[1])
CHROME = os.environ.get("BROWSER", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
SHOT = os.path.join(tempfile.gettempdir(), "agent_page.png")

AGENT_STEPS = [
    {"thought": "Check the claim about who proposed the Transformer.", "action": {"tool": "search_wikipedia", "args": {"query": "Attention Is All You Need"}}},
    {"thought": "Confirm with the paper itself.", "action": {"tool": "search_arxiv", "args": {"query": "attention is all you need"}}},
    {"thought": "Draft a flashcard.", "action": {"tool": "add_flashcard", "args": {"question": "Who introduced the Transformer?", "answer": "Vaswani et al., 2017."}}},
    {"thought": "Draft another.", "action": {"tool": "add_flashcard", "args": {"question": "What does the Transformer replace recurrence with?", "answer": "Self-attention."}}},
    {"thought": "Done.", "final": "⚠️ Transformers were proposed in **2017**, not 2015. See [Attention Is All You Need](https://arxiv.org/abs/1706.03762)."},
]


class FakeModel(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        system = body["systemInstruction"]["parts"][0]["text"]
        if "careful research assistant" in system:
            text = json.dumps(AGENT_STEPS[sum(1 for c in body["contents"] if c["role"] == "model")])
        elif "connectivity test" in system:
            text = "OK"
        else:
            text = json.dumps({**VALID, "title": "Transformers", "explanation": "Transformers were proposed in 2015 and use RNNs."})
        out = gemini_events(text, usage=(20, 10), chunks=4).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


class Page(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<html><title>Notes</title><body><p id=p>Transformers were proposed in 2015.</p></body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
threading.Thread(target=fake.serve_forever, daemon=True).start()
threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", 8800), Page).serve_forever, daemon=True).start()
os.environ["EXPLAIN_ENDPOINTS"] = json.dumps({"gemini": f"http://127.0.0.1:{fake.server_port}"})
from explain_this.server import create_app  # noqa: E402

server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=8765, log_level="warning"))
threading.Thread(target=server.run, daemon=True).start()

profile = tempfile.mkdtemp(prefix="chrome-ext-")
proc = subprocess.Popen([CHROME, "--remote-debugging-port=9333", f"--user-data-dir={profile}",
                         f"--load-extension={ROOT}", "--disable-features=DisableLoadExtensionCommandLineSwitch",
                         "--no-first-run", "--no-default-browser-check", "--window-size=1100,1500", "about:blank"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class CDP:
    def __init__(self, ws):
        self.ws, self.n, self.pending = ws, 0, {}

    async def pump(self):
        async for raw in self.ws:
            m = json.loads(raw)
            if "id" in m and m["id"] in self.pending:
                self.pending.pop(m["id"]).set_result(m)

    async def send(self, method, params=None, session=None):
        self.n += 1
        fut = asyncio.get_event_loop().create_future()
        self.pending[self.n] = fut
        msg = {"id": self.n, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        await self.ws.send(json.dumps(msg))
        res = await fut
        if "error" in res:
            raise RuntimeError(f"{method}: {res['error']}")
        return res["result"]

    async def targets(self):
        return (await self.send("Target.getTargets"))["targetInfos"]

    async def attach(self, target_id):
        return (await self.send("Target.attachToTarget", {"targetId": target_id, "flatten": True}))["sessionId"]

    async def ev(self, session, expr):
        r = await self.send("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, session)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("exception", {}).get("description", str(r["exceptionDetails"])))
        return r["result"].get("value")

    async def wait(self, session, expr, timeout=60, label=""):
        end = time.time() + timeout
        while time.time() < end:
            try:
                v = await self.ev(session, expr)
                if v:
                    return v
            except RuntimeError:
                pass
            await asyncio.sleep(0.4)
        raise TimeoutError(f"timed out waiting for {label or expr}")


async def main():
    for _ in range(60):
        try:
            ws_url = json.load(urllib.request.urlopen("http://127.0.0.1:9333/json/version"))["webSocketDebuggerUrl"]
            break
        except Exception:
            await asyncio.sleep(0.5)
    async with websockets.connect(ws_url, max_size=50_000_000) as ws:
        c = CDP(ws)
        asyncio.create_task(c.pump())

        sw = None
        for _ in range(40):
            for t in await c.targets():
                if t["type"] != "service_worker":
                    continue
                try:
                    s = await c.attach(t["targetId"])
                    await c.send("Runtime.enable", {}, s)
                    if await c.ev(s, "chrome.runtime.getManifest().name") == "Explain This":
                        sw, sws = t, s
                except RuntimeError:
                    pass
            if sw:
                break
            await asyncio.sleep(0.5)
        assert sw, "Explain This did not load: " + str([(t["type"], t["url"][:70]) for t in await c.targets()])
        ext = sw["url"].split("/")[2]
        print("extension loaded, id:", ext)
        nav = {}
        sws = await c.attach(sw["targetId"])
        nav = {}
        await c.ev(sws, "chrome.storage.local.set({settings: {provider: 'gemini', apiKeys: {gemini: 'test-key'}, session: 'E2E'}})")

        # 1. Explain a selection on a web page
        page = (await c.send("Target.createTarget", {"url": "http://127.0.0.1:8800/"}))["targetId"]
        ps = await c.attach(page)
        await c.wait(ps, "document.readyState === 'complete' && !!document.getElementById('p')", label="page load")
        await asyncio.sleep(1.0)
        await c.ev(sws, "(async()=>{const [t]=await chrome.tabs.query({url:'http://127.0.0.1:8800/*'});"
                        "await chrome.tabs.sendMessage(t.id,{type:'TRIGGER_EXPLAIN',text:'Transformers were proposed in 2015.'});return 1})()")
        panel = "document.querySelector('explain-this-ui').shadowRoot"
        text = await c.wait(ps, f"(()=>{{const m={panel}.querySelector('.body .meta');return m? {panel}.querySelector('.body').innerText:''}})()",
                            label="explanation to finish")
        print("\n--- explanation panel ---\n" + text)

        # 2. Click Verify -> agent page opens and runs
        await c.ev(ps, f"{panel}.querySelector('[data-act=verify]').click()")
        agent = None
        for _ in range(40):
            agent = next((t for t in await c.targets() if "agent.html" in t["url"]), None)
            if agent:
                break
            await asyncio.sleep(0.5)
        assert agent, "Verify did not open agent.html"
        asess = await c.attach(agent["targetId"])
        await c.wait(asess, "document.querySelector('#saveNotes')", timeout=90, label="agent final answer")
        chain = await c.ev(asess, "document.querySelector('#chain').innerText")
        print("\n--- agent page chain ---\n" + chain[:2600])
        print("\ncontext shown:", await c.ev(asess, "document.querySelector('#ctx').hidden === false && document.querySelector('#ctxText').textContent"))

        # 3. Save to notes -> check storage and the popup
        await c.ev(asess, "document.querySelector('#saveNotes').click()")
        await c.wait(asess, "document.querySelector('#saveStatus').textContent", label="save status")
        print("save status:", await c.ev(asess, "document.querySelector('#saveStatus').textContent"))
        notes = await c.ev(sws, "chrome.storage.local.get('notes').then(r => r.notes.map(n => ({session: n.session, title: n.result.title, q: n.result.flashcard.q})))")
        print("stored notes:", json.dumps(notes, ensure_ascii=False))
        shot = await c.send("Page.captureScreenshot", {"format": "png"}, asess)
        Path(SHOT).write_bytes(base64.b64decode(shot["data"]))

        pop = (await c.send("Target.createTarget", {"url": f"chrome-extension://{ext}/popup.html"}))["targetId"]
        pps = await c.attach(pop)
        await c.wait(pps, "document.querySelector('#cCount').textContent", label="popup flashcards")
        print("popup flashcards count:", await c.ev(pps, "document.querySelector('#cCount').textContent"),
              "| notes count:", await c.ev(pps, "document.querySelector('#nCount').textContent"))

        # 4. Options page: Save & test connection goes through the backend
        opt = (await c.send("Target.createTarget", {"url": f"chrome-extension://{ext}/options.html"}))["targetId"]
        os_ = await c.attach(opt)
        await c.wait(os_, "document.querySelector('#test')", label="options page")
        await c.ev(os_, "document.querySelector('#test').click()")
        print("options test status:", await c.wait(os_, "document.querySelector('#status').textContent.startsWith('Connected') || document.querySelector('#status').textContent.startsWith('Failed') ? document.querySelector('#status').textContent : ''", label="test result"))

        # 5. Eval page loads tasks and prices from the backend
        ev = (await c.send("Target.createTarget", {"url": f"chrome-extension://{ext}/eval.html"}))["targetId"]
        es = await c.attach(ev)
        print("eval page:", await c.wait(es, "document.querySelector('#taskInfo').textContent.includes('tasks') ? document.querySelector('#taskInfo').textContent : ''", label="eval tasks"))


try:
    asyncio.run(main())
finally:
    proc.kill()
    server.should_exit = True
