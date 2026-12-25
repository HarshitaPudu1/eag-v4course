"""Streaming chat calls for Gemini, Claude and OpenAI."""
import asyncio
import inspect
import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Mapping, Optional, Tuple, Union
from urllib.parse import quote

import httpx

from .schema import to_gemini_schema, to_openai_schema

DEFAULT_ENDPOINTS: Dict[str, str] = {
    "gemini": "https://generativelanguage.googleapis.com",
    "anthropic": "https://api.anthropic.com",
    "openai": "https://api.openai.com",
}

# Waits before re-sending a request that was turned away as busy or came back empty. Nothing has streamed yet at that point.
BUSY_STATUSES = {429, 503, 529}
BUSY_BACKOFF = (1.5, 4.0, 8.0)

Message = Dict[str, str]
DeltaCallback = Callable[[str, str], Union[None, Awaitable[None]]]


class LLMError(Exception):
    """A provider or configuration failure. `status` is the HTTP status when there was one."""

    def __init__(self, message: str, status: Optional[int] = None, code: Optional[str] = None):
        super().__init__(f"{status}: {message}" if status else message)
        self.status = status
        self.code = code


@dataclass
class ChatResult:
    text: str
    usage: Dict[str, int] = field(default_factory=lambda: {"input": 0, "output": 0})
    ttft_ms: Optional[float] = None
    total_ms: float = 0.0


async def sse_events(lines: AsyncIterator[str]) -> AsyncIterator[Tuple[str, str]]:
    """Parses Server-Sent Events lines into (event, data) records."""
    event, data = "message", []
    async for line in lines:
        if line == "":
            if data:
                yield event, "\n".join(data)
            event, data = "message", []
        elif line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:][1:] if line[5:].startswith(" ") else line[5:])
    if data:
        yield event, "\n".join(data)


async def _fail_if_bad(res: httpx.Response) -> None:
    if res.status_code < 400:
        return
    await res.aread()
    message = f"HTTP {res.status_code}"
    try:
        body = res.json()
        error = body.get("error")
        error = error if isinstance(error, dict) else {}
        message = error.get("message") or error.get("type") or body.get("message") or message
    except (ValueError, AttributeError):
        pass
    raise LLMError(message, status=res.status_code)


def _gemini_request(model, system, messages, schema, max_tokens):
    gen: Dict[str, Any] = {"temperature": 0.3, "maxOutputTokens": max(max_tokens, 4000)}
    if schema:
        gen["responseMimeType"] = "application/json"
        gen["responseSchema"] = to_gemini_schema(schema)
    if "2.5-flash" in model:
        gen["thinkingConfig"] = {"thinkingBudget": 0}  # fastest replies on 2.5 Flash
    body = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
                     for m in messages],
        "generationConfig": gen,
    }
    return f"/v1beta/models/{quote(model, safe='')}:streamGenerateContent?alt=sse", {}, body


def _anthropic_request(model, system, messages, schema, max_tokens):
    body = {"model": model, "max_tokens": max_tokens, "system": system, "messages": messages, "stream": True}
    return "/v1/messages", {"anthropic-version": "2023-06-01"}, body


def _openai_request(model, system, messages, schema, max_tokens):
    body: Dict[str, Any] = {
        "model": model, "stream": True, "stream_options": {"include_usage": True},
        "messages": [{"role": "system", "content": system}, *messages],
    }
    if schema:
        body["response_format"] = {
            "type": "json_schema",
            "json_schema": {"name": "explanation", "strict": True, "schema": to_openai_schema(schema)},
        }
    return "/v1/chat/completions", {}, body


def _auth_headers(provider: str, api_key: str) -> Dict[str, str]:
    if provider == "gemini":
        return {"x-goog-api-key": api_key}
    if provider == "anthropic":
        return {"x-api-key": api_key}
    return {"Authorization": f"Bearer {api_key}"}


def _consume_gemini(data: str, usage: Dict[str, int]) -> str:
    j = json.loads(data)
    if j.get("error"):
        raise LLMError(j["error"].get("message", "stream error"), status=j["error"].get("code") or 500)
    candidates = j.get("candidates") or [{}]
    parts = (candidates[0].get("content") or {}).get("parts") or []
    u = j.get("usageMetadata")
    if u:
        usage["input"] = u.get("promptTokenCount", 0)
        usage["output"] = u.get("candidatesTokenCount", 0) + u.get("thoughtsTokenCount", 0)
    text = "".join(p.get("text") or "" for p in parts if not p.get("thought"))
    # flash-lite sometimes wraps a tool-using prompt's JSON reply in a native call that was never declared. Gemini
    # rejects it and sends no text, but quotes what the model wrote in finishMessage, so take the JSON from there.
    if not text and candidates[0].get("finishReason") == "MALFORMED_FUNCTION_CALL":
        written = re.search(r"call:\s*(\{.*)", candidates[0].get("finishMessage") or "", re.S)
        if written:
            text = written.group(1).strip()
    return text


def _consume_anthropic(data: str, usage: Dict[str, int]) -> str:
    j = json.loads(data)
    kind = j.get("type")
    if kind == "error":
        raise LLMError((j.get("error") or {}).get("message", "stream error"), status=529)
    if kind == "message_start":
        u = (j.get("message") or {}).get("usage") or {}
        usage["input"] = (u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0)
                          + u.get("cache_creation_input_tokens", 0))
        usage["output"] = u.get("output_tokens", 0)
    elif kind == "content_block_delta" and (j.get("delta") or {}).get("type") == "text_delta":
        return j["delta"].get("text") or ""
    elif kind == "message_delta" and j.get("usage"):
        usage["output"] = j["usage"].get("output_tokens", usage["output"])
    return ""


def _consume_openai(data: str, usage: Dict[str, int]) -> str:
    if data == "[DONE]":
        return ""
    j = json.loads(data)
    if j.get("usage"):
        usage["input"] = j["usage"].get("prompt_tokens", 0)
        usage["output"] = j["usage"].get("completion_tokens", 0)
    choices = j.get("choices") or [{}]
    return (choices[0].get("delta") or {}).get("content") or ""


_PROVIDERS = {
    "gemini": (_gemini_request, _consume_gemini),
    "anthropic": (_anthropic_request, _consume_anthropic),
    "openai": (_openai_request, _consume_openai),
}


async def stream_chat(
    *, provider: str, model: str, api_key: Optional[str], system: str, messages: List[Message],
    schema: Optional[Dict[str, Any]] = None, max_tokens: int = 2000, on_delta: Optional[DeltaCallback] = None,
    endpoints: Optional[Mapping[str, str]] = None, client: Optional[httpx.AsyncClient] = None, json_mode: bool = False,
) -> ChatResult:
    """Streams one chat completion. `on_delta(delta, full_text)` may be sync or async."""
    if provider not in _PROVIDERS:
        raise LLMError(f"Unknown provider: {provider}")
    if not api_key:
        raise LLMError(f"No API key set for {provider}. Open Settings to add one.", code="NO_KEY")
    build, consume = _PROVIDERS[provider]
    path, extra_headers, body = build(model, system, messages, schema, max_tokens)
    if json_mode and provider == "gemini":
        # Without this, Gemini may answer a tool-describing prompt with a native function call, which fails as
        # MALFORMED_FUNCTION_CALL and leaves the reply empty.
        body["generationConfig"]["responseMimeType"] = "application/json"
    base = ((endpoints or {}).get(provider) or DEFAULT_ENDPOINTS[provider]).rstrip("/")
    headers = {"Content-Type": "application/json", **_auth_headers(provider, api_key), **extra_headers}

    t0 = time.perf_counter()
    ttft_ms: Optional[float] = None
    text = ""
    usage = {"input": 0, "output": 0}
    own_client = client is None
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0))
    try:
        for wait in (*BUSY_BACKOFF, None):
            async with http.stream("POST", base + path, headers=headers, json=body) as res:
                if not (res.status_code in BUSY_STATUSES and wait is not None):
                    await _fail_if_bad(res)
                    async for _event, data in sse_events(res.aiter_lines()):
                        try:
                            delta = consume(data, usage)
                        except json.JSONDecodeError:
                            continue
                        if not delta:
                            continue
                        if ttft_ms is None:
                            ttft_ms = (time.perf_counter() - t0) * 1000
                        text += delta
                        if on_delta:
                            result = on_delta(delta, text)
                            if inspect.isawaitable(result):
                                await result
                    if text or wait is None:  # an empty reply is worth asking for again
                        break
            await asyncio.sleep(wait)
    except httpx.HTTPError as e:
        raise LLMError(f"Could not reach the {provider} API: {e.__class__.__name__}: {e}") from e
    finally:
        if own_client:
            await http.aclose()

    if not text:
        raise LLMError("Empty response from model")
    return ChatResult(text=text, usage=usage, ttft_ms=ttft_ms, total_ms=(time.perf_counter() - t0) * 1000)
