"""MCP server for the study agent: internet search, CRUD on a local notes file, and a Prefab dashboard.

Tools
  search_arxiv, search_wikipedia            internet (read only)
  create_note, read_notes, update_note,
  delete_note                               CRUD on a local JSON file
  show_notes_dashboard                      Prefab UI, written to an HTML page and opened in the browser

Safety
  * The caller's role comes from the environment the server was started with (NOTES_ROLE), never from tool
    arguments, so the model cannot grant itself more rights. The default is "viewer" (read only).
  * create_note, update_note and delete_note are refused for a viewer. delete_note also asks the human to
    approve through MCP elicitation, even for an editor.
  * Every failure is a ToolError whose message says what to do next. Every call is appended to an audit log.

Run it:  python -m explain_this.notes_mcp   (stdio, which is what the agent's MCP bridge launches)
"""
import datetime
import json
import os
import webbrowser
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
from fastmcp import Context, FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.middleware import Middleware
from fastmcp.tools import ToolResult
from mcp_types import ElicitRequest, ElicitRequestFormParams, InputRequiredResult
from prefab_ui.app import PrefabApp
from prefab_ui.components import (Badge, Card, CardContent, CardHeader, CardTitle, Column, DataTable,
                                  DataTableColumn, Grid, Heading, Link, Markdown, Metric, Muted, Row, Text)

from . import tools as web_tools

ROLES = ("viewer", "editor")
APPROVAL_KEY = "approve_delete"
APPROVAL_SCHEMA = {"type": "object", "required": ["approve"],
                   "properties": {"approve": {"type": "boolean", "title": "Approve the delete?"}}}
DATA_DIR = Path(os.environ.get("NOTES_DATA_DIR", "data"))


def _now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


class AuditLog(Middleware):
    """Appends one JSON line per tool call (name, arguments, role, outcome) to the audit log."""

    def __init__(self, path: Optional[Path], role: str):
        self.path, self.role = path, role

    async def on_call_tool(self, context, call_next):
        entry: Dict[str, Any] = {"ts": _now(), "role": self.role, "tool": context.message.name,
                                 "args": context.message.arguments or {}}
        try:
            result = await call_next(context)
            entry["ok"] = True
            if "input_required" in repr(result)[:400]:
                entry["note"] = "asked the user for approval"
            return result
        except Exception as e:  # noqa: BLE001 - recorded, then re-raised unchanged
            entry.update(ok=False, error=str(e))
            raise
        finally:
            if self.path:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(entry, ensure_ascii=False) + "\n")


class NotesStore:
    """A JSON file of notes: {"notes": [{"id", "title", "content", "source_url", "created", "updated"}]}."""

    def __init__(self, path: Path):
        self.path = path

    def load(self) -> List[Dict[str, Any]]:
        if not self.path.exists():
            return []
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            notes = data["notes"]
            if not isinstance(notes, list):
                raise TypeError
            return notes
        except (ValueError, KeyError, TypeError):
            raise ToolError(f"The notes file {self.path} is damaged (it is not a JSON object with a 'notes' list). "
                            "Do not retry. Tell the user to fix or delete that file.") from None
        except OSError as e:
            raise ToolError(f"Could not read the notes file {self.path} ({e.__class__.__name__}). "
                            "Do not retry. Tell the user to check the file permissions.") from e

    def save(self, notes: List[Dict[str, Any]]) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"notes": notes}, indent=2, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.path)
        except OSError as e:
            raise ToolError(f"Could not write the notes file {self.path} ({e.__class__.__name__}). "
                            "Do not retry. Tell the user to check the folder permissions.") from e

    def next_id(self, notes: List[Dict[str, Any]]) -> str:
        used = [int(n["id"][1:]) for n in notes if str(n.get("id", "")).startswith("n") and n["id"][1:].isdigit()]
        return f"n{max(used, default=0) + 1}"

    def find(self, notes: List[Dict[str, Any]], note_id: str) -> Dict[str, Any]:
        for n in notes:
            if n["id"] == note_id:
                return n
        ids = ", ".join(n["id"] for n in notes) or "none yet"
        raise ToolError(f"No note with id '{note_id}'. Existing ids: {ids}. "
                        "Call read_notes to see the notes, then retry with one of those ids.")


def build_dashboard(notes: List[Dict[str, Any]]) -> PrefabApp:
    with_source = sum(1 for n in notes if n.get("source_url"))
    rows = [{"id": n["id"], "title": n["title"], "source": n.get("source_url") or "-", "created": n["created"]}
            for n in notes]
    with Column(gap=4, css_class="p-6") as view:
        Heading("Study notes")
        Muted("Notes the agent saved to your local notes file.")
        with Grid(columns=3, gap=4):
            Metric(label="Notes", value=len(notes))
            Metric(label="With a source link", value=with_source)
            Metric(label="Last saved", value=notes[-1]["created"][:10] if notes else "none yet")
        if notes:
            DataTable(columns=[DataTableColumn(key="id", header="ID"), DataTableColumn(key="title", header="Title"),
                               DataTableColumn(key="source", header="Source"),
                               DataTableColumn(key="created", header="Created")],
                      rows=rows, search=True)
            for n in notes:
                with Card():
                    with CardHeader():
                        with Row(gap=2):
                            CardTitle(n["title"])
                            Badge(n["id"])
                    with CardContent():
                        Markdown(n["content"])
                        if n.get("source_url"):
                            Link(n["source_url"], href=n["source_url"])
        else:
            Text("No notes yet. Ask the agent to search a topic and save what it finds.")
    return PrefabApp(title="Study notes", view=view)


def create_server(notes_file: Optional[Path] = None, role: Optional[str] = None, log_file: Optional[Path] = None,
                  dashboard_file: Optional[Path] = None, open_browser: Optional[bool] = None,
                  http_client: Optional[httpx.AsyncClient] = None) -> FastMCP:
    """Builds the server. Every argument defaults to the environment so `python -m explain_this.notes_mcp` works."""
    role = (role or os.environ.get("NOTES_ROLE", "viewer")).lower()
    if role not in ROLES:
        raise ValueError(f"NOTES_ROLE must be one of {', '.join(ROLES)}, got '{role}'")
    store = NotesStore(notes_file or Path(os.environ.get("NOTES_FILE", DATA_DIR / "notes.json")))
    dashboard_path = dashboard_file or Path(os.environ.get("NOTES_DASHBOARD", DATA_DIR / "dashboard.html"))
    if open_browser is None:
        open_browser = os.environ.get("NOTES_OPEN_BROWSER", "1") != "0"
    audit_path = log_file if log_file is not None else Path(os.environ.get("NOTES_LOG", "logs/mcp-tool-calls.jsonl"))

    mcp = FastMCP("study-notes", middleware=[AuditLog(audit_path, role)])

    def require_editor(tool: str) -> None:
        if role != "editor":
            raise ToolError(f"Permission denied: {tool} changes data, but this caller has the read-only role '{role}'. "
                            "Do not retry. Tell the user the action was refused and that they can restart the "
                            "agent with --role editor to allow it.")

    async def web(fn, query: str) -> Dict[str, Any]:
        try:
            return await fn(query, http_client)
        except web_tools.ToolError as e:
            raise ToolError(str(e)) from None

    # ---- internet ----

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": True})
    async def search_arxiv(query: str) -> Dict[str, Any]:
        """Search arXiv for research papers. Returns up to 3 papers with authors, year, abstract and URL."""
        return await web(web_tools.search_arxiv, query)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": True})
    async def search_wikipedia(query: str) -> Dict[str, Any]:
        """Look up a topic on Wikipedia. Returns up to 3 articles with a summary and URL."""
        return await web(web_tools.search_wikipedia, query)

    # ---- CRUD on the notes file ----

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False})
    def create_note(title: str, content: str, source_url: str = "") -> Dict[str, Any]:
        """Save a new note (editor role only). Use markdown for content and pass the source link when you have one."""
        require_editor("create_note")
        title, content = title.strip(), content.strip()
        if not title or not content:
            raise ToolError("A note needs a non-empty title and content. Retry with both filled in.")
        notes = store.load()
        note = {"id": store.next_id(notes), "title": title, "content": content, "source_url": source_url.strip(),
                "created": _now(), "updated": _now()}
        store.save(notes + [note])
        return {"created": note}

    @mcp.tool(annotations={"readOnlyHint": True})
    def read_notes(note_id: str = "") -> Dict[str, Any]:
        """Read one note by id, or all notes when note_id is empty."""
        notes = store.load()
        if note_id.strip():
            return {"note": store.find(notes, note_id.strip())}
        return {"count": len(notes), "notes": notes}

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True})
    def update_note(note_id: str, title: str = "", content: str = "", source_url: str = "") -> Dict[str, Any]:
        """Change a note's title, content or source_url (editor role only). Fields left empty are kept."""
        require_editor("update_note")
        if not (title.strip() or content.strip() or source_url.strip()):
            raise ToolError("Nothing to update: pass at least one of title, content or source_url.")
        notes = store.load()
        note = store.find(notes, note_id.strip())
        for key, value in (("title", title), ("content", content), ("source_url", source_url)):
            if value.strip():
                note[key] = value.strip()
        note["updated"] = _now()
        store.save(notes)
        return {"updated": note}

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True})
    def delete_note(note_id: str, ctx: Context) -> Any:
        """Delete a note permanently (editor role only; the user is asked to approve first)."""
        require_editor("delete_note")
        notes = store.load()
        note = store.find(notes, note_id.strip())
        # Approval uses MCP's input-required flow: the first call asks the client for a yes/no, and the client
        # retries the same call with the answer. Nothing is deleted until an accepted "approve: true" arrives.
        answer = (ctx.input_responses or {}).get(APPROVAL_KEY)
        if answer is None:
            return InputRequiredResult(input_requests={APPROVAL_KEY: ElicitRequest(params=ElicitRequestFormParams(
                message=f"The agent wants to delete note {note['id']}: '{note['title']}'. This cannot be undone.",
                requested_schema=APPROVAL_SCHEMA))})
        if answer.action != "accept" or (answer.content or {}).get("approve") is not True:
            raise ToolError(f"The user did not approve deleting note {note['id']}. Do not retry. "
                            "Tell the user the note was kept.")
        store.save([n for n in notes if n["id"] != note["id"]])
        return {"deleted": note["id"], "remaining": len(notes) - 1}

    # ---- Prefab UI ----

    @mcp.tool(app=True, annotations={"readOnlyHint": True})
    def show_notes_dashboard() -> ToolResult:
        """Show all saved notes to the user on a dashboard (opens a browser tab). Call it last, after saving."""
        notes = store.load()
        app = build_dashboard(notes)
        try:
            dashboard_path.parent.mkdir(parents=True, exist_ok=True)
            dashboard_path.write_text(app.html(renderer_mode="bundled"), encoding="utf-8")
        except OSError as e:
            raise ToolError(f"Could not write the dashboard page {dashboard_path} ({e.__class__.__name__}). "
                            "Do not retry. Tell the user to check the folder permissions.") from e
        if open_browser:
            webbrowser.open(dashboard_path.resolve().as_uri())
        shown = "opened in the user's browser" if open_browser else f"written to {dashboard_path}"
        # The text is for the model; the Prefab app is the structured content an MCP Apps host renders.
        return ToolResult(content=f"Dashboard with {len(notes)} note(s) {shown}. Tell the user it is ready.",
                          structured_content=app)

    return mcp


def main() -> None:
    create_server().run(show_banner=False)


if __name__ == "__main__":
    main()
