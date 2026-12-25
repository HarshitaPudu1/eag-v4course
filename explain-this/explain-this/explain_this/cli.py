"""Command line: `python -m explain_this serve` (backend), `eval` (model comparison) and `agent` (tool-using agent)."""
import argparse
import asyncio
import datetime
import json
import os
import sys
from pathlib import Path
from typing import List, Optional

from .agent import run_agent, verify_task
from .evaluate import run_eval, summarize, to_csv, to_markdown
from .explain import ModelConfig
from .llm import LLMError
from .server import DEFAULT_TASKS, KEY_ENV
from .tools import default_tools


def _parse_model(spec: str, label: str, endpoints: Optional[dict]) -> dict:
    provider, _, model = spec.partition(":")
    if provider not in KEY_ENV or not model:
        raise SystemExit(f"Model must look like provider:model (providers: {', '.join(KEY_ENV)}), got '{spec}'")
    key = os.environ.get(KEY_ENV[provider])
    if not key and not endpoints:
        raise SystemExit(f"Set the API key for {provider} (e.g. {KEY_ENV[provider]})")
    return {"label": f"{label}: {provider}:{model}", "provider": provider, "model": model,
            "api_key": key or "test", "endpoints": endpoints}


async def _eval(args: argparse.Namespace) -> int:
    endpoints = json.loads(os.environ["EXPLAIN_ENDPOINTS"]) if os.environ.get("EXPLAIN_ENDPOINTS") else None  # for tests
    models = [_parse_model(args.a, "A", endpoints), _parse_model(args.b, "B", endpoints)]
    tasks = json.loads(Path(args.tasks).read_text(encoding="utf-8"))
    if args.limit:
        tasks = tasks[:args.limit]
    print(f"Running {len(tasks)} tasks on {' and '.join(m['label'] for m in models)}…")

    def show(r: dict, i: int) -> None:
        extra = ("  (retried)" if r["retried"] else "") + (f"  {r['errors'][0]}" if r["errors"] else "")
        ms = r["total_ms"] if r["total_ms"] is not None else "—"
        print(f"{i:3}  {'PASS' if r['success'] else 'FAIL'}  {r['model']:<32} {r['task']:<16} {ms} ms{extra}")

    rows = await run_eval(models=models, tasks=tasks, runs=args.runs, on_row=show)
    summary = summarize(rows)
    md = to_markdown(summary, tasks=len(tasks))
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "results.md").write_text(md + "\n", encoding="utf-8")
    (out / "results.csv").write_text(to_csv(rows) + "\n", encoding="utf-8")
    meta = [{k: v for k, v in m.items() if k not in ("api_key", "endpoints")} for m in models]
    (out / "results.json").write_text(json.dumps(
        {"date": datetime.datetime.now(datetime.timezone.utc).isoformat(), "models": meta, "summary": summary, "rows": rows},
        indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\n{md}\n\nSaved to {out}/results.(md|csv|json)")
    return 0


async def _agent(args: argparse.Namespace) -> int:
    endpoints = json.loads(os.environ["EXPLAIN_ENDPOINTS"]) if os.environ.get("EXPLAIN_ENDPOINTS") else None
    spec = _parse_model(args.model, "agent", endpoints)
    cfg = ModelConfig(spec["provider"], spec["model"], spec["api_key"], endpoints)

    def show(ev: dict) -> None:
        if ev["t"] == "tool_call":
            print(f"\nStep {ev['step']}: {ev['thought']}\n  -> {ev['tool']}({json.dumps(ev['args'], ensure_ascii=False)})")
        elif ev["t"] == "tool_result":
            print(f"  <- {'ok' if ev['ok'] else 'ERROR'}: {json.dumps(ev['result'], ensure_ascii=False)}")
        elif ev["t"] == "retry":
            print(f"\nStep {ev['step']}: invalid reply, retrying ({'; '.join(ev['errors'])})")
        elif ev["t"] == "final":
            print(f"\nStep {ev['step']}: {ev['thought']}\n\nAnswer:\n{ev['answer']}")

    try:
        task = verify_task(args.task) if args.verify else args.task
        out = await run_agent(cfg, task=task, tools=default_tools(), max_steps=args.max_steps, on_event=show)
    except LLMError as e:
        print(f"\nAgent failed: {e}", file=sys.stderr)
        return 1
    m = out["meta"]
    for s in m["sources"]:
        print(f"  source: {s['title']} <{s['url']}>")
    for card in m["flashcards"]:
        print(f"  flashcard: Q: {card['q']}  A: {card['a']}")
    cost = f", ${m['costUSD']:.5f}" if m["costUSD"] is not None else ""
    print(f"\n({m['steps']} steps, {m['toolCalls']} tool calls, {m['latencyMs'] / 1000:.1f}s{cost})")
    return 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="explain_this")
    sub = parser.add_subparsers(dest="command", required=True)

    ag = sub.add_parser("agent", help="run the tool-using agent on a task and print its reasoning chain")
    ag.add_argument("task", help="a task such as 'Who proposed the Transformer?', or with --verify the passage to fact-check")
    ag.add_argument("--verify", action="store_true", help="treat the text as a passage: fact-check it and draft flashcards")
    ag.add_argument("--model", default="gemini:gemini-3.5-flash-lite", help="provider:model")
    ag.add_argument("--max-steps", type=int, default=8)

    serve = sub.add_parser("serve", help="run the local backend the Chrome extension talks to")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)

    ev = sub.add_parser("eval", help="run a task set on two models and write a comparison table")
    ev.add_argument("--a", default="gemini:gemini-3.5-flash-lite", help="provider:model for column A")
    ev.add_argument("--b", default="anthropic:claude-haiku-5-5", help="provider:model for column B")
    ev.add_argument("--limit", type=int, help="only the first N tasks")
    ev.add_argument("--runs", type=int, default=1, help="repeat the task set for steadier latency numbers")
    ev.add_argument("--tasks", default=str(DEFAULT_TASKS), help="JSON task file (eval/tasks.json or bench/tasks.json)")
    ev.add_argument("--out", default="eval/results", help="output directory")

    args = parser.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")  # legacy Windows consoles cannot print every symbol
    if args.command == "serve":
        import uvicorn
        uvicorn.run("explain_this.server:app", host=args.host, port=args.port)
        return 0
    if args.command == "agent":
        return asyncio.run(_agent(args))
    return asyncio.run(_eval(args))


if __name__ == "__main__":
    sys.exit(main())
