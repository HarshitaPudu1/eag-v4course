"""Connects the Session 3 agent to an MCP server: every MCP tool becomes an agent `Tool`.

The agent loop is unchanged. It still receives name, description and JSON Schema per tool, validates the
arguments, and hands failures back to the model. The only new piece is where the tools come from.

    async with McpToolset(notes_server_transport(role="editor"), approve=ask_human) as toolset:
        await run_agent(cfg, task=..., tools=toolset.tools)
"""
import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional

from fastmcp import Client
from fastmcp.client.elicitation import ElicitResult
from fastmcp.client.transports import StdioTransport
from mcp.shared.exceptions import MCPError

from .tools import Tool, ToolError

Approver = Callable[[str], Awaitable[bool]]


async def ask_human(message: str) -> bool:
    """Shows the server's approval request in the terminal and waits for y/n."""
    print(f"\n  APPROVAL NEEDED: {message}", flush=True)
    answer = await asyncio.to_thread(input, "  Approve? [y/N] ")
    return answer.strip().lower() in ("y", "yes")


async def always(message: str) -> bool:
    print(f"\n  APPROVAL (auto-approved by --approve yes): {message}", flush=True)
    return True


async def never(message: str) -> bool:
    print(f"\n  APPROVAL (auto-declined by --approve no): {message}", flush=True)
    return False


APPROVERS: Dict[str, Approver] = {"ask": ask_human, "yes": always, "no": never}


def notes_server_transport(role: str = "viewer", notes_file: Optional[str] = None, log_file: Optional[str] = None,
                           open_browser: bool = True) -> StdioTransport:
    """A transport that launches `python -m explain_this.notes_mcp` as a subprocess with the chosen role."""
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "HOME")}
    env["NOTES_ROLE"] = role
    env["NOTES_OPEN_BROWSER"] = "1" if open_browser else "0"
    env["FASTMCP_LOG_LEVEL"] = "CRITICAL"  # tool errors are already shown to the model and in the audit log
    if notes_file:
        env["NOTES_FILE"] = notes_file
    if log_file:
        env["NOTES_LOG"] = log_file
    # The package lives next to the working directory when run from a checkout.
    env["PYTHONPATH"] = str(Path(__file__).resolve().parent.parent)
    return StdioTransport(command=sys.executable, args=["-m", "explain_this.notes_mcp"], env=env, keep_alive=False)


def _text(result: Any) -> str:
    return "\n".join(getattr(c, "text", "") for c in result.content).strip()


class McpToolset:
    """Connects to an MCP server (a transport, URL or in-process FastMCP object) and exposes its tools to the agent."""

    def __init__(self, server: Any, approve: Approver = never):
        self._approve = approve
        self._client = Client(server, elicitation_handler=self._elicit)
        self.tools: Dict[str, Tool] = {}

    async def _elicit(self, message: str, response_type: Any, params: Any, context: Any) -> Any:
        if await self._approve(message):
            return ElicitResult(action="accept", content={"approve": True})
        return ElicitResult(action="decline")

    async def __aenter__(self) -> "McpToolset":
        await self._client.__aenter__()
        try:
            for t in await self._client.list_tools():
                self.tools[t.name] = Tool(t.name, t.description or t.name, t.input_schema, self._runner(t.name))
        except BaseException:
            await self._client.__aexit__(None, None, None)
            raise
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self._client.__aexit__(*exc)

    def _runner(self, name: str) -> Callable[..., Awaitable[Any]]:
        async def run(**args: Any) -> Any:
            try:
                result = await self._client.call_tool(name, args, raise_on_error=False)
            except MCPError as e:
                raise ToolError(f"{name} needs something this client cannot provide ({e}). Do not retry. "
                                "Tell the user the action was not done.") from e
            if result.is_error:
                raise ToolError(_text(result) or f"{name} failed without a message. Try different arguments.")
            text = _text(result)
            try:
                value = json.loads(text)
            except ValueError:
                return {"result": text}
            return value if isinstance(value, dict) else {"result": value}
        return run
