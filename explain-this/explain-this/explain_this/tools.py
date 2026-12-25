"""Tools the study agent can call: look things up (Wikipedia, arXiv), calculate exactly, and draft flashcards.

Every tool has a name, a description and a JSON Schema for its arguments (checked by schema.validate before
the tool runs). A tool that cannot do its job raises ToolError with a message that tells the model how to fix
the call; the agent loop hands that message back to the model as the tool result.
"""
import ast
import math
import operator
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, List, Optional, Union

import httpx


class ToolError(Exception):
    """A failure the model can act on. The message is shown to it verbatim."""


@dataclass
class Tool:
    name: str
    description: str
    parameters: Dict[str, Any]  # JSON Schema for the arguments object
    run: Callable[..., Union[Any, Awaitable[Any]]]
    max_calls: Optional[int] = None  # per agent run


# ---------- calculate ----------

_FUNCTIONS: Dict[str, Callable[..., Any]] = {
    "exp": math.exp, "log": math.log, "log10": math.log10, "log2": math.log2, "sqrt": math.sqrt,
    "sin": math.sin, "cos": math.cos, "tan": math.tan, "floor": math.floor, "ceil": math.ceil,
    "abs": abs, "round": round, "min": min, "max": max, "sum": sum,
}
_CONSTANTS = {"pi": math.pi, "e": math.e}
_BINARY = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
           ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow}
_UNARY = {ast.USub: operator.neg, ast.UAdd: operator.pos}


def _eval(node: ast.AST) -> Any:
    if isinstance(node, ast.Expression):
        return _eval(node.body)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return node.value
    if isinstance(node, ast.Name) and node.id in _CONSTANTS:
        return _CONSTANTS[node.id]
    if isinstance(node, ast.BinOp) and type(node.op) in _BINARY:
        left, right = _eval(node.left), _eval(node.right)
        if isinstance(node.op, ast.Pow) and isinstance(right, (int, float)) and abs(right) > 1000:
            raise ToolError("Exponents above 1000 are not allowed.")
        return _BINARY[type(node.op)](left, right)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
        return _UNARY[type(node.op)](_eval(node.operand))
    if isinstance(node, (ast.List, ast.Tuple)):
        return [_eval(x) for x in node.elts]
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and not node.keywords:
        fn = _FUNCTIONS.get(node.func.id)
        if fn is None:
            raise ToolError(f"Unknown function '{node.func.id}'. Available: {', '.join(sorted(_FUNCTIONS))}.")
        return fn(*[_eval(a) for a in node.args])
    raise ToolError(f"Unsupported syntax ({node.__class__.__name__}). Use numbers, + - * / // % **, parentheses, "
                    f"the constants {', '.join(_CONSTANTS)} and the functions {', '.join(sorted(_FUNCTIONS))}.")


def calculate(expression: str) -> Dict[str, Any]:
    try:
        tree = ast.parse(expression.strip(), mode="eval")
    except SyntaxError as e:
        raise ToolError(f"Could not parse the expression ({e.msg}). Write one arithmetic expression, "
                        f"e.g. sum([exp(1), exp(2)]) / 2.") from e
    try:
        value = _eval(tree)
    except ZeroDivisionError:
        raise ToolError("Division by zero.") from None
    except OverflowError:
        raise ToolError("The result is too large to represent.") from None
    except (ValueError, TypeError) as e:
        raise ToolError(f"Invalid arguments in the expression ({e}).") from e
    if not isinstance(value, (int, float)):
        raise ToolError("The expression produced a list; wrap it in sum(), min() or max() to get a number.")
    if isinstance(value, float) and not math.isfinite(value):
        raise ToolError("The result is not a finite number.")
    return {"expression": expression.strip(), "result": value}


# ---------- search_wikipedia / search_arxiv ----------

_HEADERS = {"User-Agent": "ExplainThis/2.0 (learning extension)"}
_WIKI_API = "https://en.wikipedia.org/w/api.php"
_ARXIV_API = "https://export.arxiv.org/api/query"
_ATOM = {"a": "http://www.w3.org/2005/Atom"}


def _clip(text: str, limit: int) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


async def _get(client: Optional[httpx.AsyncClient], url: str, params: Dict[str, Any], what: str) -> httpx.Response:
    http = client or httpx.AsyncClient(timeout=15.0, follow_redirects=True)
    try:
        res = await http.get(url, params=params, headers=_HEADERS)
    except httpx.HTTPError as e:
        raise ToolError(f"Could not reach {what} ({e.__class__.__name__}). Try again, or answer without it and "
                        f"mark the claim unverified.") from e
    finally:
        if client is None:
            await http.aclose()
    if res.status_code != 200:
        raise ToolError(f"{what} returned HTTP {res.status_code}. Try a different query, or mark the claim unverified.")
    return res


async def search_wikipedia(query: str, client: Optional[httpx.AsyncClient] = None) -> Dict[str, Any]:
    res = await _get(client, _WIKI_API, {
        "action": "query", "generator": "search", "gsrsearch": query.strip(), "gsrlimit": 3, "prop": "extracts|info",
        "exintro": 1, "explaintext": 1, "exchars": 700, "exlimit": "max", "inprop": "url", "format": "json",
        "formatversion": 2}, "Wikipedia")
    try:
        pages = sorted(res.json()["query"]["pages"], key=lambda p: p.get("index", 0))
    except (ValueError, KeyError, TypeError):
        pages = []
    results = [{"title": p["title"], "summary": _clip(p.get("extract", ""), 600), "url": p["fullurl"]}
               for p in pages if p.get("fullurl")]
    if not results:
        raise ToolError(f"No Wikipedia article matched '{query.strip()}'. Try a shorter, more specific term "
                        f"(e.g. 'Transformer (deep learning)') or search arXiv instead.")
    return {"query": query.strip(), "results": results}


async def search_arxiv(query: str, client: Optional[httpx.AsyncClient] = None) -> Dict[str, Any]:
    terms = re.findall(r"[\w-]+", query)[:8]
    if not terms:
        raise ToolError("The arXiv query needs at least one keyword.")
    # An exact phrase finds a paper by title; if that matches nothing, fall back to all the longer keywords.
    attempts = [f'all:"{" ".join(terms)}"', " AND ".join(f"all:{t}" for t in terms if len(t) > 2) or f"all:{terms[0]}"]
    entries: List[ET.Element] = []
    for search in attempts:
        res = await _get(client, _ARXIV_API, {"search_query": search, "max_results": 3, "sortBy": "relevance"}, "arXiv")
        try:
            entries = ET.fromstring(res.text).findall("a:entry", _ATOM)
        except ET.ParseError as e:
            raise ToolError("arXiv returned an unreadable response. Try again later.") from e
        if entries:
            break
    results = []
    for entry in entries:
        text = lambda tag: (entry.findtext(f"a:{tag}", default="", namespaces=_ATOM) or "")  # noqa: E731
        authors = [a.findtext("a:name", default="", namespaces=_ATOM) for a in entry.findall("a:author", _ATOM)]
        url = re.sub(r"^http://", "https://", re.sub(r"v\d+$", "", text("id").strip()))
        results.append({"title": _clip(text("title"), 200), "year": text("published")[:4], "url": url,
                        "authors": ", ".join(authors[:3]) + (" et al." if len(authors) > 3 else ""),
                        "summary": _clip(text("summary"), 500)})
    if not results:
        raise ToolError(f"No arXiv paper matched '{query.strip()}'. Use fewer, more specific keywords "
                        f"(e.g. 'attention is all you need').")
    return {"query": query.strip(), "results": results}


# ---------- add_flashcard ----------

def add_flashcard(question: str, answer: str) -> Dict[str, Any]:
    """Drafts a flashcard. The agent collects these; the extension saves them to the reader's notes."""
    return {"saved": True, "flashcard": {"q": question.strip(), "a": answer.strip()}}


def default_tools(client: Optional[httpx.AsyncClient] = None) -> Dict[str, Tool]:
    """`client` lets tests answer the Wikipedia and arXiv requests with mocks."""
    tools = [
        Tool("search_wikipedia",
             "Look up a topic on Wikipedia. Returns up to 3 articles with a summary and URL. Use it to check "
             "definitions, dates, names and well-established facts.",
             {"type": "object", "additionalProperties": False, "required": ["query"],
              "properties": {"query": {"type": "string", "minLength": 2, "maxLength": 200,
                                       "description": "Search terms, e.g. 'self-attention transformer'"}}},
             lambda query: search_wikipedia(query, client)),
        Tool("search_arxiv",
             "Search arXiv for research papers. Returns up to 3 papers with authors, year, abstract and URL. "
             "Use it to check claims about AI/ML/CS methods, results and who proposed them.",
             {"type": "object", "additionalProperties": False, "required": ["query"],
              "properties": {"query": {"type": "string", "minLength": 2, "maxLength": 200,
                                       "description": "Keywords or a paper title"}}},
             lambda query: search_arxiv(query, client)),
        Tool("calculate",
             "Evaluate an arithmetic expression exactly. Supports + - * / // % **, parentheses, pi, e, exp, log, "
             "log10, log2, sqrt, sin, cos, tan, floor, ceil, abs, round, min, max, and sum/min/max over a list "
             "such as sum([1, 2, 3]). Use it to check any number or formula instead of computing in your head.",
             {"type": "object", "additionalProperties": False, "required": ["expression"],
              "properties": {"expression": {"type": "string", "minLength": 1, "maxLength": 500,
                                            "description": "One arithmetic expression"}}},
             calculate),
        Tool("add_flashcard",
             "Add one flashcard for the reader's study notes. Only use facts you have confirmed with a source.",
             {"type": "object", "additionalProperties": False, "required": ["question", "answer"],
              "properties": {"question": {"type": "string", "minLength": 5, "maxLength": 300},
                             "answer": {"type": "string", "minLength": 1, "maxLength": 500}}},
             add_flashcard, max_calls=5),
    ]
    return {t.name: t for t in tools}
