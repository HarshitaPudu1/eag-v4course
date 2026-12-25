"""Runs a task set against several models and summarises success, valid-JSON rate, latency and cost."""
import asyncio
import csv
import datetime
import io
import math
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Awaitable, Callable, Dict, List, Mapping, Optional, Sequence, Union

from .explain import ModelConfig, explain_structured
from .llm import LLMError

RowHook = Optional[Callable[[Dict[str, Any], int], Union[None, Awaitable[None]]]]

# Pauses between transport retries; tests replace this to run instantly.
_TRANSPORT_BACKOFF = (2.0, 6.0)


def grade(task: Mapping[str, Any], out: Mapping[str, Any]) -> Dict[str, Any]:
    """Grades one explanation against a task's expectations.

    `expect` is either {"keywords": [...], "code": bool} (any keyword must appear in the title, explanation,
    analogy or key points; code is required when asked) or a plain keyword list (at least two keywords must
    appear in the explanation, analogy, key points or flashcard).
    """
    checks = {"valid_json": bool(out["ok"])}
    expect = task.get("expect") or {}
    if out["ok"]:
        r = out["result"]
        if isinstance(expect, list):
            hay = " ".join([r["explanation"], r["analogy"], *r["key_points"],
                            r["flashcard"]["q"], r["flashcard"]["a"]]).lower()
            checks["keywords"] = sum(k.lower() in hay for k in expect) >= 2
            checks["example"] = True
        else:
            hay = " ".join([r["title"], r["explanation"], r["analogy"], *r["key_points"]]).lower()
            keywords = expect.get("keywords") or []
            checks["keywords"] = not keywords or any(k.lower() in hay for k in keywords)
            example = r.get("example")
            checks["example"] = bool(example and example["code"].strip()) if expect.get("code") else True
    else:
        checks["keywords"] = False
        checks["example"] = False
    return {"success": all(checks.values()), "checks": checks}


async def _with_transport_retry(fn: Callable[[], Awaitable[Any]], tries: int = 3) -> Any:
    """Network errors and rate limits are retried here; they are not counted as JSON retries."""
    for i in range(tries):
        try:
            return await fn()
        except LLMError as e:
            retryable = not e.status or e.status == 429 or e.status >= 500
            if not retryable or i >= tries - 1 or e.code == "NO_KEY":
                raise
            await asyncio.sleep(_TRANSPORT_BACKOFF[min(i, len(_TRANSPORT_BACKOFF) - 1)])


async def run_eval(
    *, models: Sequence[Mapping[str, Any]], tasks: Sequence[Mapping[str, Any]],
    prices: Optional[Mapping[str, Mapping[str, float]]] = None, runs: int = 1, on_row: RowHook = None,
) -> List[Dict[str, Any]]:
    """models: [{label?, provider, model, api_key, endpoints?, client?}].

    Runs tasks one at a time, alternating models within each task so both see the same conditions.
    Cancelling the surrounding task stops the run without recording a failed row.
    """
    rows: List[Dict[str, Any]] = []
    for _ in range(runs):
        for task in tasks:
            for m in models:
                label = m.get("label") or f"{m['provider']}:{m['model']}"
                cfg = ModelConfig(m["provider"], m["model"], m.get("api_key"), m.get("endpoints"), prices, m.get("client"))
                try:
                    out = await _with_transport_retry(lambda: explain_structured(
                        cfg, text=task["text"], page=task.get("page"), level=task.get("level", "intermediate")))
                    g = grade(task, out)
                    meta = out["meta"]
                    row = {
                        "task": task["id"], "model": label, "success": g["success"], "checks": g["checks"],
                        "valid_first_try": meta["valid_first_try"], "valid_after_retry": out["ok"],
                        "retried": meta["retried"], "ttft_ms": round(meta["ttft_ms"]) if meta["ttft_ms"] is not None else None,
                        "total_ms": round(meta["total_ms"]), "input_tokens": meta["usage"]["input"],
                        "output_tokens": meta["usage"]["output"], "cost": meta["cost"],
                        "errors": [] if out["ok"] else out["errors"][:5],
                    }
                except Exception as e:  # noqa: BLE001 - any failed request is a failed row, not a crashed run
                    row = {
                        "task": task["id"], "model": label, "success": False, "checks": {"valid_json": False},
                        "valid_first_try": False, "valid_after_retry": False, "retried": False, "ttft_ms": None,
                        "total_ms": None, "input_tokens": 0, "output_tokens": 0, "cost": None,
                        "errors": [f"request failed: {e}"], "failed_request": True,
                    }
                rows.append(row)
                if on_row:
                    result = on_row(row, len(rows))
                    if hasattr(result, "__await__"):
                        await result
    return rows


def _pct(n: int, d: int) -> float:
    return 100 * n / d if d else 0.0


def _quantile(xs: Sequence[Optional[float]], q: float) -> Optional[float]:
    s = sorted(x for x in xs if x is not None)
    if not s:
        return None
    i = (len(s) - 1) * q
    lo, hi = int(i), math.ceil(i)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


def _mean(xs: Sequence[Optional[float]]) -> Optional[float]:
    s = [x for x in xs if x is not None]
    return sum(s) / len(s) if s else None


def summarize(rows: Sequence[Mapping[str, Any]]) -> List[Dict[str, Any]]:
    by: Dict[str, List[Mapping[str, Any]]] = {}
    for r in rows:
        by.setdefault(r["model"], []).append(r)
    out = []
    for model, rs in by.items():
        n = len(rs)
        costs = [r["cost"] for r in rs]
        out.append({
            "model": model, "n": n,
            "success_rate": _pct(sum(r["success"] for r in rs), n),
            "valid_first_try_rate": _pct(sum(r["valid_first_try"] for r in rs), n),
            "valid_after_retry_rate": _pct(sum(r["valid_after_retry"] for r in rs), n),
            "retries": sum(r["retried"] for r in rs),
            "failed_requests": sum(bool(r.get("failed_request")) for r in rs),
            "ttft_p50": _quantile([r["ttft_ms"] for r in rs], 0.5),
            "latency_p50": _quantile([r["total_ms"] for r in rs], 0.5),
            "latency_p95": _quantile([r["total_ms"] for r in rs], 0.95),
            "avg_cost": _mean(costs),
            "total_cost": sum(c or 0 for c in costs) if any(c is not None for c in costs) else None,
            "avg_in": _mean([r["input_tokens"] for r in rs]),
            "avg_out": _mean([r["output_tokens"] for r in rs]),
        })
    return out


def _fixed(x: float, digits: int) -> str:
    return str(Decimal(repr(x)).quantize(Decimal(1).scaleb(-digits), rounding=ROUND_HALF_UP))


def _fp(x: float) -> str:
    return f"{_fixed(x, 0)}%"


def _fs(ms: Optional[float]) -> str:
    return "—" if ms is None else f"{_fixed(ms / 1000, 2)} s"


def _fc(x: Optional[float]) -> str:
    return "—" if x is None else f"${_fixed(x, 5 if x < 0.01 else 4)}"


def to_markdown(summary: Sequence[Mapping[str, Any]], *, date: Optional[datetime.date] = None,
                tasks: Optional[int] = None) -> str:
    date = date or datetime.date.today()
    count = tasks if tasks is not None else (summary[0]["n"] if summary else 0)
    lines = [
        f"### Explain This — model comparison ({date.isoformat()}, {count} tasks)",
        "",
        "| Model | Success | Valid JSON (1st try) | Valid JSON (after 1 retry) | Retries | First token p50 | Latency p50 | Latency p95 | Cost / task | Total cost |",
        "|---|---|---|---|---|---|---|---|---|---|",
    ]
    for s in summary:
        lines.append(
            f"| {s['model']} | {_fp(s['success_rate'])} | {_fp(s['valid_first_try_rate'])} | "
            f"{_fp(s['valid_after_retry_rate'])} | {s['retries']} | {_fs(s['ttft_p50'])} | {_fs(s['latency_p50'])} | "
            f"{_fs(s['latency_p95'])} | {_fc(s['avg_cost'])} | {_fc(s['total_cost'])} |")
    lines += ["", "Success = valid JSON after at most one retry, mentions an expected keyword, and includes code when "
              "the task expects it. Latency includes the retry when one was needed. Cost uses each provider's list "
              "price per token."]
    if any(s["failed_requests"] for s in summary):
        lines += ["", "Failed requests (network or API errors) count as failures: "
                  + ", ".join(f"{s['model']}: {s['failed_requests']}" for s in summary) + "."]
    return "\n".join(lines)


CSV_COLUMNS = ["task", "model", "success", "valid_first_try", "valid_after_retry", "retried", "ttft_ms", "total_ms",
               "input_tokens", "output_tokens", "cost", "errors"]


def to_csv(rows: Sequence[Mapping[str, Any]]) -> str:
    def cell(v: Any) -> str:
        if isinstance(v, list):
            return " | ".join(map(str, v))
        if isinstance(v, bool):
            return "true" if v else "false"
        return "" if v is None else str(v)

    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(CSV_COLUMNS)
    for r in rows:
        w.writerow([cell(r.get(c)) for c in CSV_COLUMNS])
    return buf.getvalue().rstrip("\n")
