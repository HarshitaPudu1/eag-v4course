import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
from fastapi.testclient import TestClient

from explain_this import cli, evaluate
from explain_this.evaluate import run_eval
from explain_this.explain import ModelConfig, explain_structured
from explain_this.llm import LLMError, stream_chat
from explain_this.server import create_app

from .helpers import VALID, gemini_events, mock_client, sse


def chat(client, provider="gemini", **kw):
    return asyncio.run(stream_chat(provider=provider, model="m", api_key="k", system="s",
                                   messages=[{"role": "user", "content": "hi"}], client=client, **kw))


def test_gemini_stream_excludes_thoughts_and_counts_thinking_tokens():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        seen["key"] = request.headers["x-goog-api-key"]
        return sse(
            {"candidates": [{"content": {"parts": [{"text": "plan", "thought": True}]}}]},
            {"candidates": [{"content": {"parts": [{"text": "Hel"}]}}]},
            {"candidates": [{"content": {"parts": [{"text": "lo"}]}}],
             "usageMetadata": {"promptTokenCount": 7, "candidatesTokenCount": 3, "thoughtsTokenCount": 4}})

    deltas = []
    res = chat(mock_client(handler), schema={"type": "object", "properties": {}}, on_delta=lambda d, full: deltas.append(full))
    assert res.text == "Hello" and deltas == ["Hel", "Hello"]
    assert res.usage == {"input": 7, "output": 7}
    assert res.ttft_ms is not None and res.total_ms >= res.ttft_ms
    assert seen["key"] == "k"
    assert seen["body"]["generationConfig"]["responseMimeType"] == "application/json"
    assert seen["body"]["contents"][0] == {"role": "user", "parts": [{"text": "hi"}]}


def test_anthropic_stream_reads_usage_from_start_and_delta():
    seen = {}

    def handler(request):
        seen["headers"] = request.headers
        seen["url"] = str(request.url)
        return sse(
            {"type": "message_start", "message": {"usage": {"input_tokens": 12, "cache_read_input_tokens": 3}}},
            {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "OK"}},
            {"type": "message_delta", "usage": {"output_tokens": 5}})

    res = chat(mock_client(handler), provider="anthropic")
    assert (res.text, res.usage) == ("OK", {"input": 15, "output": 5})
    assert seen["headers"]["x-api-key"] == "k" and seen["headers"]["anthropic-version"]
    assert seen["url"].endswith("/v1/messages")


def test_openai_stream_uses_json_schema_and_stops_at_done():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        seen["auth"] = request.headers["authorization"]
        return sse({"choices": [{"delta": {"content": "A"}}]}, {"choices": [{"delta": {"content": "B"}}]},
                   {"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 2}}, "[DONE]")

    res = chat(mock_client(handler), provider="openai", schema={"type": "object", "properties": {}})
    assert (res.text, res.usage) == ("AB", {"input": 4, "output": 2})
    assert seen["auth"] == "Bearer k"
    assert seen["body"]["response_format"]["json_schema"]["strict"] is True


def test_provider_errors_carry_status_and_message():
    client = mock_client(lambda r: httpx.Response(401, json={"error": {"message": "bad key"}}))
    with pytest.raises(LLMError, match="401: bad key") as e:
        chat(client)
    assert e.value.status == 401
    with pytest.raises(LLMError) as e:
        asyncio.run(stream_chat(provider="gemini", model="m", api_key="", system="s", messages=[]))
    assert e.value.code == "NO_KEY"
    with pytest.raises(LLMError, match="Empty response"):
        chat(mock_client(lambda r: sse({"candidates": []})))


def test_invalid_first_reply_is_retried_with_the_errors_and_usage_is_summed():
    bodies = []

    def handler(request):
        bodies.append(json.loads(request.content))
        return gemini_events(json.dumps(VALID))

    cfg = ModelConfig("gemini", "gemini-3.5-flash-lite", "k", client=mock_client(handler))
    retries = []
    out = asyncio.run(explain_structured(cfg, text="network", page={}, level="beginner",
                                         on_retry=retries.append, simulate_invalid=True))
    assert out["ok"] and out["meta"]["retried"] and not out["meta"]["valid_first_try"]
    assert out["meta"]["usage"] == {"input": 20, "output": 40}
    assert "flashcard" in retries[0][0]
    assert "flashcard" not in json.loads(bodies[1]["contents"][1]["parts"][0]["text"])
    assert "responseSchema" in bodies[0]["generationConfig"]


def test_still_invalid_after_one_retry_is_reported():
    cfg = ModelConfig("gemini", "m", "k", client=mock_client(lambda r: gemini_events("not json")))
    out = asyncio.run(explain_structured(cfg, text="x"))
    assert not out["ok"] and out["result"] is None and len(out["meta"]["attempts"]) == 2
    assert "not valid JSON" in out["errors"][0]


def models(client):
    return [{"label": name, "provider": "gemini", "model": "gemini-3.5-flash-lite", "api_key": "k", "client": client}
            for name in ("A", "B")]


TASKS = [{"id": "one", "text": "network", "expect": {"keywords": ["network"], "code": True}}]


def test_transport_errors_are_retried_without_counting_as_json_retries(monkeypatch):
    monkeypatch.setattr(evaluate, "_TRANSPORT_BACKOFF", (0, 0))
    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        return httpx.Response(429, json={"error": {"message": "slow down"}}) if calls["n"] == 1 else gemini_events(json.dumps(VALID))

    rows = asyncio.run(run_eval(models=models(mock_client(handler))[:1], tasks=TASKS))
    assert rows[0]["success"] and not rows[0]["retried"] and calls["n"] == 2


def test_failed_requests_become_failed_rows(monkeypatch):
    rows = asyncio.run(run_eval(models=models(mock_client(lambda r: httpx.Response(400, json={"error": {"message": "nope"}})))[:1], tasks=TASKS))
    assert rows[0]["failed_request"] and rows[0]["success"] is False and "nope" in rows[0]["errors"][0]


def test_cancelling_an_evaluation_records_no_failed_row():
    async def scenario():
        async def slow(request):
            await asyncio.sleep(30)

        got = []
        task = asyncio.create_task(run_eval(models=models(mock_client(slow)), tasks=TASKS, on_row=lambda r, i: got.append(r)))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return got

    assert asyncio.run(scenario()) == []


# ---------- HTTP backend ----------

ORIGIN = {"Origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop"}


def api(handler):
    return TestClient(create_app(client=mock_client(handler)), base_url="http://127.0.0.1:8765")


def events(response):
    return [json.loads(block[6:]) for block in response.text.split("\n\n") if block.startswith("data: ")]


def explain_body(**kw):
    return {"provider": "gemini", "model": "gemini-3.5-flash-lite", "apiKey": "k", "text": "neural networks",
            "page": {"title": "T", "url": "https://x"}, "level": "beginner", **kw}


def test_explain_streams_partial_fields_then_a_done_event():
    with api(lambda r: gemini_events(json.dumps(VALID), chunks=4)) as c:
        res = c.post("/explain", json=explain_body(), headers=ORIGIN)
    evs = events(res)
    assert res.headers["content-type"].startswith("text/event-stream")
    deltas = [e for e in evs if e["t"] == "delta"]
    assert len(deltas) == 4 and deltas[-1]["partial"] == VALID and deltas[0]["attempt"] == 1
    assert any(d["partial"] and "title" in d["partial"] for d in deltas)
    done = evs[-1]
    assert done["t"] == "done" and done["result"] == VALID and done["level"] == "beginner"
    assert done["meta"]["retried"] is False and done["meta"]["costUSD"] > 0
    assert set(done["meta"]) >= {"provider", "model", "latencyMs", "firstTokenMs", "usage"}


def test_explain_reports_retry_and_final_invalid_errors():
    with api(lambda r: gemini_events(json.dumps(VALID))) as c:
        evs = events(c.post("/explain", json=explain_body(simulateInvalid=True), headers=ORIGIN))
    assert [e["t"] for e in evs].count("retry") == 1 and evs[-1]["t"] == "done" and evs[-1]["meta"]["retried"]

    with api(lambda r: gemini_events("{}")) as c:
        evs = events(c.post("/explain", json=explain_body(), headers=ORIGIN))
    assert evs[-1]["t"] == "error" and evs[-1]["code"] == "INVALID" and "one retry" in evs[-1]["error"]


def test_missing_key_and_provider_failures_are_reported_to_the_extension(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    with api(lambda r: gemini_events("x")) as c:
        evs = events(c.post("/explain", json=explain_body(apiKey=""), headers=ORIGIN))
        assert evs[-1]["code"] == "NO_KEY"
        res = c.post("/test", json={"provider": "gemini", "model": "m", "apiKey": ""}, headers=ORIGIN)
        assert res.status_code == 400 and res.json()["code"] == "NO_KEY"
    with api(lambda r: httpx.Response(401, json={"error": {"message": "bad key"}})) as c:
        evs = events(c.post("/explain", json=explain_body(), headers=ORIGIN))
        assert evs[-1] == {"t": "error", "error": "401: bad key", "code": None}
        assert c.post("/test", json={"provider": "gemini", "model": "m", "apiKey": "k"}, headers=ORIGIN).status_code == 401


def test_environment_key_is_used_when_the_request_has_none(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "from-env")
    seen = []
    with api(lambda r: seen.append(r.headers["x-goog-api-key"]) or gemini_events("OK")) as c:
        res = c.post("/test", json={"provider": "gemini", "model": "m"}, headers=ORIGIN)
    assert res.json() == {"provider": "gemini", "model": "m", "reply": "OK"} and seen == ["from-env"]


def test_followup_includes_history_and_streams_the_answer():
    seen = {}

    def handler(request):
        seen["contents"] = json.loads(request.content)["contents"]
        return gemini_events("Because **gradients**.", chunks=2)

    body = {**explain_body(), "result": VALID, "followups": [{"q": "Why?", "a": "Because."}], "question": "How?"}
    with api(handler) as c:
        evs = events(c.post("/followup", json=body, headers=ORIGIN))
    assert evs[-1] == {"t": "done", "answer": "Because **gradients**."}
    roles = [m["role"] for m in seen["contents"]]
    assert roles == ["user", "model", "user", "model", "user"]
    assert seen["contents"][-1]["parts"][0]["text"] == "How?"


def test_web_pages_and_foreign_hosts_are_rejected():
    with api(lambda r: gemini_events("OK")) as c:
        assert c.get("/health").json() == {"ok": True}
        assert c.get("/health", headers=ORIGIN).status_code == 200
        assert c.get("/health", headers={"Origin": "https://evil.example"}).status_code == 403
        assert c.get("/health", headers={"Host": "evil.example"}).status_code == 403


def test_eval_endpoint_streams_rows_and_a_live_two_model_table():
    body = {"a": {"provider": "gemini", "model": "gemini-3.5-flash-lite", "apiKey": "k"},
            "b": {"provider": "gemini", "model": "gemini-3-flash-preview", "apiKey": "k"},
            "tasks": TASKS, "prices": {"gemini-3-flash-preview": {"in": 1, "out": 2}}}
    with api(lambda r: gemini_events(json.dumps(VALID))) as c:
        evs = events(c.post("/eval/run", json=body, headers=ORIGIN))
    rows = [e for e in evs if e["t"] == "row"]
    assert [r["index"] for r in rows] == [1, 2] and rows[0]["total"] == 2 and evs[-1] == {"t": "done"}
    last = rows[-1]
    assert [s["model"] for s in last["summary"]] == ["A: gemini:gemini-3.5-flash-lite", "B: gemini:gemini-3-flash-preview"]
    assert all(s["success_rate"] == 100 for s in last["summary"])
    assert last["summary"][1]["avg_cost"] == pytest.approx((10 * 1 + 20 * 2) / 1e6)
    assert "| A: gemini:gemini-3.5-flash-lite | 100% |" in last["markdown"] and last["csv"].count("\n") == 2


def test_eval_defaults_and_prices_are_served():
    with api(lambda r: "") as c:
        tasks = c.get("/eval/tasks", headers=ORIGIN).json()
        assert len(tasks) == 18 and {"id", "text"} <= set(tasks[0])
        assert c.get("/eval/prices", headers=ORIGIN).json()["gemini-3.5-flash-lite"] == {"in": 0.30, "out": 2.50}


# ---------- CLI ----------

def test_cli_runs_both_model_slots_and_writes_distinct_results(tmp_path, monkeypatch, capsys):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length", 0)))
            body = gemini_events(json.dumps(VALID)).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("EXPLAIN_ENDPOINTS", json.dumps({"gemini": f"http://127.0.0.1:{server.server_port}"}))
    monkeypatch.setenv("GEMINI_API_KEY", "secret-key")
    try:
        code = cli.main(["eval", "--a", "gemini:one", "--b", "gemini:two", "--limit", "1", "--out", str(tmp_path)])
    finally:
        server.shutdown()
    assert code == 0
    data = json.loads((tmp_path / "results.json").read_text(encoding="utf-8"))
    assert len(data["rows"]) == 2
    assert [s["model"] for s in data["summary"]] == ["A: gemini:one", "B: gemini:two"]
    assert "secret-key" not in json.dumps(data)
    assert "| Model |" in (tmp_path / "results.md").read_text(encoding="utf-8")
    assert "valid_first_try" in (tmp_path / "results.csv").read_text(encoding="utf-8")
    assert "gemini:one" in capsys.readouterr().out


def test_cli_requires_an_api_key(monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("EXPLAIN_ENDPOINTS", raising=False)
    with pytest.raises(SystemExit, match="GEMINI_API_KEY"):
        cli.main(["eval", "--a", "gemini:x", "--b", "gemini:y"])


def test_busy_provider_is_retried_before_streaming(monkeypatch):
    from explain_this import llm

    monkeypatch.setattr(llm, "BUSY_BACKOFF", (0, 0))
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) < 3:
            return httpx.Response(503, json={"error": {"message": "busy"}})
        return gemini_events("hello")

    out = asyncio.run(llm.stream_chat(provider="gemini", model="m", api_key="k", system="s",
                                      messages=[{"role": "user", "content": "q"}], client=mock_client(handler)))
    assert out.text == "hello" and len(calls) == 3


def test_busy_provider_gives_up(monkeypatch):
    from explain_this import llm

    monkeypatch.setattr(llm, "BUSY_BACKOFF", (0,))
    client = mock_client(lambda r: httpx.Response(503, json={"error": {"message": "busy"}}))
    with pytest.raises(llm.LLMError, match="busy"):
        asyncio.run(llm.stream_chat(provider="gemini", model="m", api_key="k", system="s",
                                    messages=[{"role": "user", "content": "q"}], client=client))


def test_empty_reply_is_asked_for_again(monkeypatch):
    from explain_this import llm

    monkeypatch.setattr(llm, "BUSY_BACKOFF", (0,))
    replies = [sse({"candidates": [{}]}), gemini_events("hello")]
    out = asyncio.run(llm.stream_chat(provider="gemini", model="m", api_key="k", system="s",
                                      messages=[{"role": "user", "content": "q"}],
                                      client=mock_client(lambda r: replies.pop(0))))
    assert out.text == "hello" and not replies


def test_reply_is_recovered_from_a_malformed_function_call():
    from explain_this import llm

    event = sse({"candidates": [{"finishReason": "MALFORMED_FUNCTION_CALL",
                                 "finishMessage": 'Malformed function call: call:{"thought": "t", "final": "ok"}'}]})
    out = asyncio.run(llm.stream_chat(provider="gemini", model="m", api_key="k", system="s",
                                      messages=[{"role": "user", "content": "q"}], client=mock_client(lambda r: event)))
    assert json.loads(out.text) == {"thought": "t", "final": "ok"}
