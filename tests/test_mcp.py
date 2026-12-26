"""Contract tests for the study-notes MCP server and its bridge to the agent. None of them calls an LLM:
the model is a scripted fake and Wikipedia/arXiv are mocked. They need Python 3.10+ with `pip install -e .[mcp]`."""
import asyncio
import json

import pytest

pytest.importorskip("fastmcp")

from fastmcp import Client  # noqa: E402
from fastmcp.client.elicitation import ElicitResult  # noqa: E402

from explain_this.agent import run_agent  # noqa: E402
from explain_this.explain import ModelConfig  # noqa: E402
from explain_this.mcp_bridge import McpToolset  # noqa: E402
from explain_this.notes_mcp import create_server  # noqa: E402

from .helpers import mock_client  # noqa: E402
from .test_agent import Script, call, final, web  # noqa: E402

TOOLS = {"search_arxiv", "search_wikipedia", "create_note", "read_notes", "update_note", "delete_note",
         "show_notes_dashboard"}


def make_server(tmp_path, role="editor", http=None):
    return create_server(tmp_path / "notes.json", role, tmp_path / "audit.jsonl", tmp_path / "dash.html",
                         open_browser=False, http_client=http)


def tool_call(mcp, name, args=None, approve=None):
    """Calls one tool like an MCP client would; `approve` answers the server's approval request (None = unsupported)."""
    async def handler(message, response_type, params, context):
        return ElicitResult(action="accept", content={"approve": True}) if approve else ElicitResult(action="decline")

    async def go():
        async with Client(mcp, elicitation_handler=handler if approve is not None else None) as c:
            return await c.call_tool(name, args or {}, raise_on_error=False)
    return asyncio.run(go())


def text(result):
    return result.content[0].text


def saved(tmp_path):
    return json.loads((tmp_path / "notes.json").read_text(encoding="utf-8"))["notes"]


def test_every_tool_has_a_name_description_and_schema(tmp_path):
    async def go():
        async with Client(make_server(tmp_path)) as c:
            return await c.list_tools()
    tools = {t.name: t for t in asyncio.run(go())}
    assert set(tools) == TOOLS
    for t in tools.values():
        assert t.description and t.input_schema["type"] == "object"
    assert "query" in tools["search_arxiv"].input_schema["required"]  # internet
    assert "note_id" in tools["delete_note"].input_schema["required"]  # CRUD
    assert tools["show_notes_dashboard"].meta["ui"]["resourceUri"].startswith("ui://prefab/")  # Prefab UI


def test_notes_file_create_read_update_delete(tmp_path):
    mcp = make_server(tmp_path)
    made = json.loads(text(tool_call(mcp, "create_note", {"title": "Attention", "content": "Weights tokens.",
                                                           "source_url": "https://arxiv.org/abs/1706.03762"})))
    note_id = made["created"]["id"]
    assert saved(tmp_path)[0]["title"] == "Attention"
    assert json.loads(text(tool_call(mcp, "read_notes", {"note_id": note_id})))["note"]["content"] == "Weights tokens."
    tool_call(mcp, "update_note", {"note_id": note_id, "content": "Weights tokens by relevance."})
    assert saved(tmp_path)[0]["content"] == "Weights tokens by relevance."
    assert saved(tmp_path)[0]["title"] == "Attention"  # untouched fields are kept
    assert not tool_call(mcp, "delete_note", {"note_id": note_id}, approve=True).is_error
    assert saved(tmp_path) == []


def test_read_only_caller_is_refused_and_told_what_to_do(tmp_path):
    mcp = make_server(tmp_path, role="viewer")
    for name, args in (("create_note", {"title": "t", "content": "c"}), ("update_note", {"note_id": "n1", "title": "x"}),
                       ("delete_note", {"note_id": "n1"})):
        result = tool_call(mcp, name, args, approve=True)
        assert result.is_error and "read-only role 'viewer'" in text(result)
        assert "Do not retry" in text(result) and "--role editor" in text(result)
    assert not (tmp_path / "notes.json").exists()
    assert not tool_call(mcp, "read_notes").is_error  # reading is still allowed


def test_delete_asks_for_approval_and_declining_keeps_the_note(tmp_path):
    mcp = make_server(tmp_path)
    tool_call(mcp, "create_note", {"title": "Keep me", "content": "c"})
    declined = tool_call(mcp, "delete_note", {"note_id": "n1"}, approve=False)
    assert declined.is_error and "did not approve" in text(declined) and "Do not retry" in text(declined)
    with pytest.raises(Exception, match="Elicitation not supported"):  # a client that cannot ask the user
        tool_call(mcp, "delete_note", {"note_id": "n1"}, approve=None)
    assert [n["id"] for n in saved(tmp_path)] == ["n1"]


def test_errors_tell_the_model_what_to_do_next(tmp_path):
    mcp = make_server(tmp_path)
    missing = tool_call(mcp, "read_notes", {"note_id": "n99"})
    assert missing.is_error and "No note with id 'n99'" in text(missing) and "Call read_notes" in text(missing)
    empty = tool_call(mcp, "create_note", {"title": " ", "content": "c"})
    assert empty.is_error and "Retry with both filled in" in text(empty)
    (tmp_path / "notes.json").write_text("{not json", encoding="utf-8")
    broken = tool_call(mcp, "read_notes")
    assert broken.is_error and "damaged" in text(broken) and "Do not retry" in text(broken)


def test_internet_tools_return_sources_and_explain_failures(tmp_path):
    mcp = make_server(tmp_path, http=mock_client(web))
    papers = json.loads(text(tool_call(mcp, "search_arxiv", {"query": "attention is all you need"})))
    assert papers["results"][0]["url"] == "https://arxiv.org/abs/1706.03762"
    nothing = tool_call(mcp, "search_wikipedia", {"query": "nothing"})
    assert nothing.is_error and "Try a shorter, more specific term" in text(nothing)


def test_dashboard_is_a_prefab_app_written_to_an_html_page(tmp_path):
    mcp = make_server(tmp_path)
    tool_call(mcp, "create_note", {"title": "Transformer paper", "content": "Self-attention only."})
    result = tool_call(mcp, "show_notes_dashboard")
    assert not result.is_error and "1 note(s)" in text(result)
    assert "$prefab" in result.structured_content  # what an MCP Apps host renders
    page = (tmp_path / "dash.html").read_text(encoding="utf-8")
    assert "Transformer paper" in page and "Study notes" in page


def test_audit_log_records_allowed_and_refused_calls(tmp_path):
    ok = make_server(tmp_path, role="editor")
    tool_call(ok, "create_note", {"title": "t", "content": "c"})
    tool_call(make_server(tmp_path, role="viewer"), "delete_note", {"note_id": "n1"})
    lines = [json.loads(line) for line in (tmp_path / "audit.jsonl").read_text(encoding="utf-8").splitlines()]
    assert [(e["tool"], e["role"], e["ok"]) for e in lines] == [("create_note", "editor", True),
                                                                 ("delete_note", "viewer", False)]
    assert "read-only" in lines[1]["error"]


def run_agent_on(tmp_path, script, role="editor", approve=None):
    async def go():
        client = mock_client(script)
        cfg = ModelConfig("gemini", "gemini-3.5-flash-lite", "k", client=client)
        async with McpToolset(make_server(tmp_path, role, http=client), approve=approve or _no) as toolset:
            return await run_agent(cfg, task="Find the Transformer paper, save it, show a dashboard",
                                   tools=toolset.tools, max_steps=8)
    return asyncio.run(go())


async def _no(message):
    return False


def test_one_prompt_uses_internet_file_and_ui_with_growing_history(tmp_path):
    script = Script(
        call("search_arxiv", query="attention is all you need"),
        call("create_note", title="Attention Is All You Need", content="Introduces the Transformer.",
             source_url="https://arxiv.org/abs/1706.03762"),
        call("show_notes_dashboard"),
        final("Saved the paper and opened the dashboard."))
    out = run_agent_on(tmp_path, script)
    assert [s["tool"] for s in out["steps"]] == ["search_arxiv", "create_note", "show_notes_dashboard"]
    assert all(s["ok"] for s in out["steps"])
    assert saved(tmp_path)[0]["source_url"] == "https://arxiv.org/abs/1706.03762"
    assert "Attention Is All You Need" in (tmp_path / "dash.html").read_text(encoding="utf-8")
    assert [len(b["contents"]) for b in script.bodies] == [1, 3, 5, 7]  # every call carries all earlier turns


def test_agent_receives_the_permission_error_as_a_tool_result(tmp_path):
    script = Script(call("create_note", title="t", content="c"),
                    final("I could not save it: this session is read-only."))
    out = run_agent_on(tmp_path, script, role="viewer")
    step = out["steps"][0]
    assert step["ok"] is False and "read-only role 'viewer'" in step["result"]["error"]
    assert "TOOL RESULT from create_note" in script.bodies[1]["contents"][-1]["parts"][0]["text"]
    assert not (tmp_path / "notes.json").exists()
