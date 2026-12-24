import asyncio
import datetime
import json
from typing import Any, Callable

import httpx

VALID = {
    "title": "Neural Networks",
    "explanation": "Neural networks learn patterns from examples.",
    "analogy": "Like learning from practice.",
    "key_points": ["Networks learn", "Data helps", "Training adapts weights"],
    "example": {"language": "python", "code": 'print("network")'},
    "flashcard": {"q": "What learns patterns?", "a": "A neural network."},
}


def sse(*events: Any) -> str:
    return "".join(f"data: {e if isinstance(e, str) else json.dumps(e)}\n\n" for e in events)


def gemini_events(text: str, usage=(10, 20), chunks: int = 1, thoughts: int = 0) -> str:
    step = max(1, -(-len(text) // chunks))
    parts = [text[i:i + step] for i in range(0, len(text), step)]
    events = [{"candidates": [{"content": {"parts": [{"text": p}]}}]} for p in parts]
    events[-1]["usageMetadata"] = {"promptTokenCount": usage[0], "candidatesTokenCount": usage[1],
                                   "thoughtsTokenCount": thoughts}
    return sse(*events)


def mock_client(handler: Callable[[httpx.Request], Any]) -> httpx.AsyncClient:
    """An AsyncClient whose provider calls are answered by `handler(request) -> text | httpx.Response`."""
    async def wrapped(request: httpx.Request) -> httpx.Response:
        result = handler(request)
        if asyncio.iscoroutine(result):
            result = await result
        if isinstance(result, httpx.Response):
            return result
        return httpx.Response(200, content=result.encode(), headers={"content-type": "text/event-stream"})

    return httpx.AsyncClient(transport=httpx.MockTransport(wrapped))


def row(model: str, **overrides: Any) -> dict:
    base = {"task": "t", "model": model, "success": True, "valid_first_try": True, "valid_after_retry": True,
            "retried": False, "ttft_ms": 500, "total_ms": 1000, "input_tokens": 100, "output_tokens": 200,
            "cost": 0.001, "errors": []}
    base.update(overrides)
    return base


FIXED_DATE = datetime.date(2026, 12, 24)
