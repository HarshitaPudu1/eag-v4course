import asyncio
import json
import math

import httpx
import pytest
from fastapi.testclient import TestClient

from explain_this.agent import check_reply, run_agent, verify_task
from explain_this.explain import ModelConfig
from explain_this.llm import LLMError
from explain_this.server import create_app
from explain_this.tools import Tool, ToolError, calculate, default_tools, search_arxiv, search_wikipedia

from .helpers import gemini_events, mock_client
from .test_backend import ORIGIN, events

WIKI = {"query": {"pages": [
    {"title": "Attention (machine learning)", "index": 2, "extract": "Attention is a method that weights parts of a sequence.",
     "fullurl": "https://en.wikipedia.org/wiki/Attention_(machine_learning)"},
    {"title": "Transformer (deep learning)", "index": 1, "extract": "The transformer is an architecture based on multi-head attention.",
     "fullurl": "https://en.wikipedia.org/wiki/Transformer_(deep_learning)"},
]}}

ARXIV = """<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is
      All You Need</title>
    <summary>We propose a new simple network architecture, the Transformer.</summary>
    <published>2017-06-12T17:57:34Z</published>
    <author><name>Ashish Vaswani</name></author><author><name>Noam Shazeer</name></author>
    <author><name>Niki Parmar</name></author><author><name>Jakob Uszkoreit</name></author>
  </entry>
</feed>"""


def web(request):
    """Answers Wikipedia and arXiv requests the way the real services do."""
    if request.url.host == "en.wikipedia.org":
        if "nothing" in str(request.url):
            return httpx.Response(200, json={"batchcomplete": True})
        return httpx.Response(200, json=WIKI)
    if request.url.host == "export.arxiv.org":
        return httpx.Response(200, text=ARXIV)
    raise AssertionError(f"unexpected request to {request.url}")


def call(tool, **args):
    return {"thought": f"use {tool}", "action": {"tool": tool, "args": args}}


def final(text):
    return {"thought": "done", "final": text}


class Script:
    """A fake model: replies with the next scripted object and records every model request body."""

    def __init__(self, *replies):
        self.replies, self.bodies = list(replies), []

    def __call__(self, request):
        if request.url.host != "generativelanguage.googleapis.com":
            return web(request)
        self.bodies.append(json.loads(request.content))
        reply = self.replies.pop(0)
        return gemini_events(reply if isinstance(reply, str) else json.dumps(reply), usage=(10, 5))


def agent(script, tools=None, max_steps=8, on_event=None, task="do it"):
    client = mock_client(script)
    cfg = ModelConfig("gemini", "gemini-3.5-flash-lite", "k", client=client)
    return asyncio.run(run_agent(cfg, task=task, tools=tools or default_tools(client), max_steps=max_steps, on_event=on_event))


# ---------- tools ----------

def test_calculate_is_exact():
    out = calculate("sum([exp(0), exp(1), exp(2)]) / 3")
    assert out["result"] == pytest.approx((1 + math.e + math.e ** 2) / 3)
    assert calculate("2**3 * (1 + 1) - 7 // 2")["result"] == 13
    assert calculate("sqrt(16) / 4")["result"] == 1.0


@pytest.mark.parametrize("expr, hint", [
    ("1/0", "Division by zero"),
    ('__import__("os").system("x")', "Unsupported syntax"),
    ("open('f')", "Unknown function"),
    ("2**5000", "Exponents above 1000"),
    ("exp(1000)", "too large"),
    ("[1, 2]", "produced a list"),
    ("1 +", "Could not parse"),
    ("x + 1", "Unsupported syntax"),
    ("'a' * 5", "Unsupported syntax"),
    ("[x for x in [1] if x]", "Unsupported syntax"),
    ("sqrt(-1)", "Invalid arguments"),
])
def test_calculate_rejects_unsafe_or_invalid_input_with_a_helpful_message(expr, hint):
    with pytest.raises(ToolError, match=hint):
        calculate(expr)


def test_wikipedia_search_returns_ordered_articles_with_urls():
    seen = {}

    def handler(request):
        seen["params"] = dict(request.url.params)
        seen["ua"] = request.headers["user-agent"]
        return web(request)

    out = asyncio.run(search_wikipedia(" transformer ", mock_client(handler)))
    assert [r["title"] for r in out["results"]] == ["Transformer (deep learning)", "Attention (machine learning)"]
    assert out["results"][0]["url"] == "https://en.wikipedia.org/wiki/Transformer_(deep_learning)"
    assert seen["params"]["gsrsearch"] == "transformer" and "ExplainThis" in seen["ua"]


def test_wikipedia_search_explains_empty_and_failed_lookups():
    with pytest.raises(ToolError, match="No Wikipedia article matched 'nothing'"):
        asyncio.run(search_wikipedia("nothing", mock_client(web)))
    with pytest.raises(ToolError, match="HTTP 503"):
        asyncio.run(search_wikipedia("x", mock_client(lambda r: httpx.Response(503))))

    def offline(request):
        raise httpx.ConnectError("down")

    with pytest.raises(ToolError, match="Could not reach Wikipedia"):
        asyncio.run(search_wikipedia("x", mock_client(offline)))


def test_arxiv_search_parses_papers_and_cleans_the_link():
    out = asyncio.run(search_arxiv("attention is all you need", mock_client(web)))
    paper = out["results"][0]
    assert paper["title"] == "Attention Is All You Need"
    assert paper["url"] == "https://arxiv.org/abs/1706.03762"
    assert paper["authors"] == "Ashish Vaswani, Noam Shazeer, Niki Parmar et al." and paper["year"] == "2017"
    empty = mock_client(lambda r: httpx.Response(200, text='<feed xmlns="http://www.w3.org/2005/Atom"></feed>'))
    with pytest.raises(ToolError, match="No arXiv paper matched"):
        asyncio.run(search_arxiv("zzz", empty))
    with pytest.raises(ToolError, match="unreadable"):
        asyncio.run(search_arxiv("zzz", mock_client(lambda r: httpx.Response(200, text="<<<"))))


def test_every_tool_has_a_name_description_and_schema():
    tools = default_tools()
    assert list(tools) == ["search_wikipedia", "search_arxiv", "calculate", "add_flashcard"]
    for t in tools.values():
        assert t.description and t.parameters["type"] == "object" and t.parameters["required"]


# ---------- agent loop ----------

def test_agent_checks_sources_with_the_full_history_and_collects_sources_and_flashcards():
    script = Script(call("search_wikipedia", query="transformer"),
                    call("calculate", expression="sqrt(64)"),
                    call("add_flashcard", question="What is the Transformer based on?", answer="Multi-head attention."),
                    call("add_flashcard", question="What is the Transformer based on?", answer="Multi-head attention."),
                    final("✅ The transformer uses attention.\n\nSources: Wikipedia"))
    seen = []
    out = agent(script, on_event=seen.append, task="check it")

    assert out["meta"]["steps"] == 5 and out["meta"]["toolCalls"] == 4
    assert [e["t"] for e in seen] == ["thinking", "tool_call", "tool_result"] * 4 + ["thinking", "final"]
    assert [s["tool"] for s in out["steps"]] == ["search_wikipedia", "calculate", "add_flashcard", "add_flashcard"]
    assert [s["url"] for s in out["meta"]["sources"]] == ["https://en.wikipedia.org/wiki/Transformer_(deep_learning)"]
    assert out["meta"]["flashcards"] == [{"q": "What is the Transformer based on?", "a": "Multi-head attention."}]

    # Every request carries the task and everything that happened before it.
    texts = [[c["parts"][0]["text"] for c in b["contents"]] for b in script.bodies]
    assert [len(t) for t in texts] == [1, 3, 5, 7, 9]
    assert texts[0] == ["check it"] and texts[4][:7] == texts[3]
    assert texts[4][2].startswith("TOOL RESULT from search_wikipedia") and "multi-head attention" in texts[4][2]
    assert json.loads(texts[4][1])["action"]["tool"] == "search_wikipedia"
    assert [c["role"] for c in script.bodies[4]["contents"]] == ["user", "model"] * 4 + ["user"]
    assert "search_arxiv" in script.bodies[0]["systemInstruction"]["parts"][0]["text"]
    assert out["meta"]["usage"] == {"input": 50, "output": 25}


def test_sources_are_the_ones_the_answer_cites_not_every_search_hit():
    answer = "Confirmed. Sources: [Attention](https://en.wikipedia.org/wiki/Attention_(machine_learning))"
    out = agent(Script(call("search_wikipedia", query="transformer"), final(answer)))
    assert [s["url"] for s in out["meta"]["sources"]] == ["https://en.wikipedia.org/wiki/Attention_(machine_learning)"]


def test_a_tool_error_goes_back_to_the_model_which_can_recover():
    script = Script(call("search_wikipedia", query="nothing"), call("search_wikipedia", query="transformer"), final("ok"))
    out = agent(script)
    assert out["steps"][0]["ok"] is False and "No Wikipedia article matched" in out["steps"][0]["result"]["error"]
    assert out["steps"][1]["ok"] is True
    assert "No Wikipedia article matched" in script.bodies[1]["contents"][2]["parts"][0]["text"]


def test_unknown_tools_bad_arguments_and_call_limits_become_error_results():
    card = call("add_flashcard", question="What is attention?", answer="Weighting of inputs.")
    script = Script(call("teleport"), call("calculate", expr="1+1"), call("calculate", expression="1+1", extra=1),
                    call("add_flashcard", question="hi", answer="x"), *[card] * 6, final("ok"))
    out = agent(script, max_steps=12)
    errors = [s["result"].get("error", "") for s in out["steps"]]
    assert "Unknown tool 'teleport'" in errors[0] and "search_wikipedia" in errors[0]
    assert "args.expression: missing required field" in errors[1] and "unexpected field" in errors[2]
    assert "args.question: shorter than 5 characters" in errors[3]
    assert errors[4:9] == [""] * 5 and "at most 5" in errors[9]


def test_a_crashing_tool_does_not_crash_the_loop():
    boom = {"boom": Tool("boom", "x", {"type": "object", "properties": {}}, lambda: 1 / 0)}
    out = agent(Script(call("boom"), final("handled")), tools=boom)
    assert "failed unexpectedly" in out["steps"][0]["result"]["error"] and out["answer"] == "handled"


def test_invalid_replies_are_retried_then_give_up():
    seen = []
    out = agent(Script("not json at all", {"thought": "hmm"}, final("fine")), on_event=seen.append)
    assert out["answer"] == "fine" and [e["t"] for e in seen].count("retry") == 2
    with pytest.raises(LLMError) as e:
        agent(Script("x", "y", "z"))
    assert e.value.code == "INVALID"


def test_the_loop_stops_at_the_step_limit():
    with pytest.raises(LLMError, match="stopped after 2 steps") as e:
        agent(Script(call("calculate", expression="1"), call("calculate", expression="2")), max_steps=2)
    assert e.value.code == "MAX_STEPS"


def test_reply_shape_checks():
    assert check_reply(final("x")) == [] and check_reply(call("calculate", expression="1")) == []
    assert check_reply([]) and check_reply({"final": "a", "action": {"tool": "t"}}) and check_reply({"final": " "})
    assert check_reply({"action": {"tool": "t", "args": []}})


def test_verify_task_wraps_the_passage_and_the_explanation_as_data_to_check():
    task = verify_task("Transformers were proposed in 2015.", "They use RNNs.", {"title": "Notes", "url": "https://x.dev"}, "Keep it short")
    assert 'PASSAGE the reader selected:\n"""\nTransformers were proposed in 2015.\n"""' in task
    assert "may contain errors" in task and "They use RNNs." in task and "Notes (https://x.dev)" in task
    assert "add_flashcard" in task and "confirmed" in task and task.endswith("The reader also asks: Keep it short")
    assert "EXPLANATION" not in verify_task("p")


# ---------- HTTP endpoint ----------

def api(script):
    return TestClient(create_app(client=mock_client(script)), base_url="http://127.0.0.1:8765")


BODY = {"provider": "gemini", "model": "gemini-3.5-flash-lite", "apiKey": "k"}


def test_agent_endpoint_verifies_a_passage_and_streams_the_reasoning_chain():
    script = Script(call("search_arxiv", query="attention is all you need"),
                    call("add_flashcard", question="Who proposed the Transformer?", answer="Vaswani et al., 2017."),
                    final("⚠️ Transformers date from 2017."))
    body = {**BODY, "passage": "Transformers were proposed in 2015.", "explanation": "They use RNNs.",
            "page": {"title": "Notes", "url": "https://x.dev"}, "maxSteps": 5}
    with api(script) as c:
        evs = events(c.post("/agent", json=body, headers=ORIGIN))
        assert [e["t"] for e in evs] == ["thinking", "tool_call", "tool_result", "thinking", "tool_call", "tool_result",
                                         "thinking", "final"]
        assert evs[2]["result"]["results"][0]["url"] == "https://arxiv.org/abs/1706.03762"
        done = evs[-1]
        assert done["answer"].startswith("⚠️") and done["meta"]["toolCalls"] == 2
        assert done["meta"]["flashcards"] == [{"q": "Who proposed the Transformer?", "a": "Vaswani et al., 2017."}]
        assert done["meta"]["sources"] == [{"title": "Attention Is All You Need", "url": "https://arxiv.org/abs/1706.03762"}]

        first_request = script.bodies[0]["contents"][0]["parts"][0]["text"]
        assert "Transformers were proposed in 2015." in first_request and "They use RNNs." in first_request


def test_agent_endpoint_validates_input_and_reports_the_step_limit():
    with api(Script(*[call("calculate", expression="1")] * 3)) as c:
        assert c.post("/agent", json={**BODY}, headers=ORIGIN).status_code == 422
        assert c.post("/agent", json={**BODY, "task": "x", "maxSteps": 99}, headers=ORIGIN).status_code == 422
        evs = events(c.post("/agent", json={**BODY, "task": "loop", "maxSteps": 3}, headers=ORIGIN))
    assert evs[-1]["t"] == "error" and evs[-1]["code"] == "MAX_STEPS"


def test_keys_reports_presence_only(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "secret-value")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    res = api(lambda r: "").get("/keys")
    assert res.json() == {"gemini": True, "anthropic": False, "openai": False}
    assert "secret-value" not in res.text


def test_agent_asks_gemini_for_json():
    seen = []

    def handler(request):
        seen.append(json.loads(request.content)["generationConfig"])
        return gemini_events(json.dumps({"thought": "done", "final": "ok"}))

    cfg = ModelConfig("gemini", "m", "k", None, None, mock_client(handler))
    asyncio.run(run_agent(cfg, task="t", tools={}))
    assert seen[0]["responseMimeType"] == "application/json"
