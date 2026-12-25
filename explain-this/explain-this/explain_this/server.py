"""Local HTTP backend for the Chrome extension.

The extension keeps its UI in JavaScript and talks to this server, which owns prompting, streaming from the
model providers, schema validation, the corrective retry, pricing and the model evaluation.

Streaming endpoints reply with Server-Sent Events: each `data:` line is one JSON object with a `t` field
(delta, retry, row, thinking, tool_call, tool_result, final, done or error).
"""
import asyncio
import json
import os
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Mapping, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, model_validator

from .agent import run_agent, verify_task
from .evaluate import run_eval, summarize, to_csv, to_markdown
from .explain import ModelConfig, explain_structured, followup_stream, partial_parse
from .llm import LLMError, stream_chat
from .pricing import PRICES
from .tools import Tool, default_tools

KEY_ENV = {"gemini": "GEMINI_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY"}
DEFAULT_TASKS = Path(__file__).resolve().parent.parent / "eval" / "tasks.json"
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


class Page(BaseModel):
    title: str = ""
    url: str = ""


class ModelSpec(BaseModel):
    provider: str
    model: str
    apiKey: Optional[str] = None


class ExplainRequest(ModelSpec):
    text: str = Field(max_length=20000)
    page: Page = Page()
    level: str = "intermediate"
    simulateInvalid: bool = False


class FollowupItem(BaseModel):
    q: str
    a: str


class FollowupRequest(ModelSpec):
    text: str = Field(max_length=20000)
    page: Page = Page()
    level: str = "intermediate"
    result: Any
    followups: List[FollowupItem] = []
    question: str = Field(max_length=4000)


class EvalTask(BaseModel):
    id: str
    text: str
    page: Optional[Page] = None
    level: str = "intermediate"
    expect: Any = None


class Price(BaseModel):
    # Fields are named like pricing.PRICES ("in"/"out"), so "in" needs an alias.
    in_: float = Field(alias="in")
    out: float

    model_config = {"populate_by_name": True}


class EvalRequest(BaseModel):
    a: ModelSpec
    b: ModelSpec
    tasks: Optional[List[EvalTask]] = None
    limit: Optional[int] = Field(default=None, ge=1)
    runs: int = Field(default=1, ge=1, le=10)
    prices: Dict[str, Price] = {}


class AgentRequest(ModelSpec):
    """Either a free-form `task`, or a `passage` (plus the explanation to check) for the Verify flow."""
    task: Optional[str] = Field(default=None, max_length=4000)
    passage: Optional[str] = Field(default=None, max_length=20000)
    explanation: Optional[str] = Field(default=None, max_length=8000)
    page: Page = Page()
    maxSteps: int = Field(default=8, ge=1, le=12)

    @model_validator(mode="after")
    def _needs_work(self) -> "AgentRequest":
        if not (self.task or "").strip() and not (self.passage or "").strip():
            raise ValueError("provide a task or a passage")
        return self


def _guard(request: Request) -> None:
    """Rejects requests from web pages: only local hosts and browser-extension origins may call the API."""
    host = urlsplit("//" + request.headers.get("host", "")).hostname
    if host not in LOCAL_HOSTS:
        raise HTTPException(403, "Host not allowed")
    origin = request.headers.get("origin")
    if origin and not origin.startswith("chrome-extension://"):
        raise HTTPException(403, "Origin not allowed")


Emit = Callable[[Dict[str, Any]], Awaitable[None]]


async def _sse(run: Callable[[Emit], Awaitable[None]]) -> AsyncIterator[str]:
    """Runs `run(emit)` as a task and yields its events; leaving early (client disconnect) cancels the task."""
    queue: "asyncio.Queue[Optional[Dict[str, Any]]]" = asyncio.Queue()

    async def worker() -> None:
        try:
            await run(queue.put)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 - every failure is reported to the client as an error event
            await queue.put({"t": "error", "error": str(e) or e.__class__.__name__, "code": getattr(e, "code", None)})
        finally:
            await queue.put(None)

    task = asyncio.create_task(worker())
    try:
        while True:
            event = await queue.get()
            if event is None:
                break
            yield f"data: {json.dumps(event)}\n\n"
    finally:
        task.cancel()


def _stream(run: Callable[[Emit], Awaitable[None]]) -> StreamingResponse:
    return StreamingResponse(_sse(run), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


def create_app(client: Optional[httpx.AsyncClient] = None, endpoints: Optional[Mapping[str, str]] = None,
               tools: Optional[Mapping[str, Tool]] = None) -> FastAPI:
    """`client`, `endpoints` and `tools` let tests route provider and tool calls to mocks."""
    app = FastAPI(title="Explain This backend", dependencies=[Depends(_guard)])
    agent_tools = tools if tools is not None else default_tools(client=client)
    endpoints = endpoints or (json.loads(os.environ["EXPLAIN_ENDPOINTS"]) if os.environ.get("EXPLAIN_ENDPOINTS") else None)

    def config(spec: ModelSpec, prices=None) -> ModelConfig:
        key = (spec.apiKey or "").strip() or os.environ.get(KEY_ENV.get(spec.provider, ""), "")
        return ModelConfig(spec.provider, spec.model.strip(), key, endpoints, prices, client)

    @app.exception_handler(LLMError)
    async def llm_error(_request: Request, e: LLMError) -> JSONResponse:
        status = e.status if e.status and e.status >= 400 else (400 if e.code == "NO_KEY" else 502)
        return JSONResponse({"error": str(e), "code": e.code}, status_code=status)

    @app.get("/health")
    async def health() -> Dict[str, bool]:
        return {"ok": True}

    @app.get("/keys")
    async def keys() -> Dict[str, bool]:
        """Which providers have a key in the server's environment (presence only, never the value)."""
        return {p: bool(os.environ.get(name)) for p, name in KEY_ENV.items()}

    @app.post("/explain")
    async def explain(req: ExplainRequest) -> StreamingResponse:
        cfg = config(req)

        async def run(emit: Emit) -> None:
            async def on_delta(delta: str, full: str, attempt: int) -> None:
                await emit({"t": "delta", "text": delta, "full": full, "attempt": attempt, "partial": partial_parse(full)})

            async def on_retry(errors: List[str]) -> None:
                await emit({"t": "retry", "errors": errors})

            out = await explain_structured(cfg, text=req.text, page=req.page.model_dump(), level=req.level,
                                           on_delta=on_delta, on_retry=on_retry, simulate_invalid=req.simulateInvalid)
            if not out["ok"]:
                err = LLMError("The model did not return valid JSON after one retry:\n- " + "\n- ".join(out["errors"]),
                               code="INVALID")
                raise err
            m = out["meta"]
            await emit({"t": "done", "result": out["result"], "level": req.level, "meta": {
                "provider": req.provider, "model": cfg.model, "retried": m["retried"], "latencyMs": m["total_ms"],
                "firstTokenMs": m["ttft_ms"], "usage": m["usage"], "costUSD": m["cost"]}})

        return _stream(run)

    @app.post("/followup")
    async def followup(req: FollowupRequest) -> StreamingResponse:
        cfg = config(req)

        async def run(emit: Emit) -> None:
            async def on_delta(delta: str, full: str) -> None:
                await emit({"t": "delta", "text": delta, "full": full})

            r = await followup_stream(cfg, text=req.text, page=req.page.model_dump(), level=req.level,
                                      result=req.result, followups=[f.model_dump() for f in req.followups],
                                      question=req.question, on_delta=on_delta)
            await emit({"t": "done", "answer": r["answer"]})

        return _stream(run)

    @app.post("/test")
    async def test_connection(req: ModelSpec) -> Dict[str, str]:
        cfg = config(req)
        r = await stream_chat(provider=cfg.provider, model=cfg.model, api_key=cfg.api_key, endpoints=endpoints,
                              client=client, system="You are a connectivity test.",
                              messages=[{"role": "user", "content": "Reply with exactly: OK"}])
        return {"provider": req.provider, "model": cfg.model, "reply": r.text.strip()[:100]}

    @app.post("/agent")
    async def agent(req: AgentRequest) -> StreamingResponse:
        cfg = config(req)
        task = verify_task(req.passage, req.explanation, req.page.model_dump(), req.task) \
            if (req.passage or "").strip() else req.task.strip()

        async def run(emit: Emit) -> None:
            await run_agent(cfg, task=task, tools=agent_tools, max_steps=req.maxSteps, on_event=emit)

        return _stream(run)

    @app.get("/eval/tasks")
    async def eval_tasks() -> Any:
        return json.loads(DEFAULT_TASKS.read_text(encoding="utf-8"))

    @app.get("/eval/prices")
    async def eval_prices() -> Dict[str, Dict[str, float]]:
        return PRICES

    @app.post("/eval/run")
    async def eval_run(req: EvalRequest) -> StreamingResponse:
        tasks = [t.model_dump(exclude_none=True) for t in req.tasks] if req.tasks is not None else \
            json.loads(DEFAULT_TASKS.read_text(encoding="utf-8"))
        tasks = tasks[:req.limit] if req.limit else tasks
        prices = {m: p.model_dump(by_alias=True) for m, p in req.prices.items()}
        models = []
        for label, spec in (("A", req.a), ("B", req.b)):
            cfg = config(spec, prices)
            models.append({"label": f"{label}: {spec.provider}:{cfg.model}", "provider": spec.provider,
                           "model": cfg.model, "api_key": cfg.api_key, "endpoints": endpoints, "client": client})
        total = len(tasks) * len(models) * req.runs

        async def run(emit: Emit) -> None:
            rows: List[Dict[str, Any]] = []

            async def on_row(row: Dict[str, Any], index: int) -> None:
                rows.append(row)
                summary = summarize(rows)
                await emit({"t": "row", "index": index, "total": total, "row": row, "summary": summary,
                            "markdown": to_markdown(summary, tasks=len(tasks)), "csv": to_csv(rows)})

            await run_eval(models=models, tasks=tasks, prices=prices, runs=req.runs, on_row=on_row)
            await emit({"t": "done"})

        return _stream(run)

    return app


app = create_app()
