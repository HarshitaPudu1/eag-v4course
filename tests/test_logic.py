import json

import pytest

from explain_this.evaluate import grade, summarize, to_csv, to_markdown
from explain_this.explain import parse_json, partial_parse
from explain_this.pricing import cost_of
from explain_this.schema import EXPLAIN_SCHEMA, to_gemini_schema, to_openai_schema, validate

from .helpers import FIXED_DATE, VALID, row


def test_validation_enforces_title_and_example_limits():
    assert validate(VALID) == []
    invalid = {**VALID, "title": "one two three four five six seven eight nine",
               "example": {"language": "", "code": "\n".join(["x"] * 26)}}
    errors = "\n".join(validate(invalid))
    assert "8 words" in errors and "25 lines" in errors and "language" in errors


def test_validation_reports_type_and_structure_errors():
    assert validate({**VALID, "key_points": ["a", "b"]}) == ["$.key_points: needs at least 3 items, got 2"]
    assert "$.example: expected object or null, got string" in validate({**VALID, "example": "x"})
    assert "$.extra: unexpected field" in validate({**VALID, "extra": 1})
    assert validate({**VALID, "example": None}) == []
    assert "$.title: expected string, got boolean" in validate({**VALID, "title": True})


def test_provider_schemas_drop_unsupported_keywords():
    assert "maxWords" not in json.dumps(to_openai_schema(EXPLAIN_SCHEMA))
    gemini = to_gemini_schema(EXPLAIN_SCHEMA)
    assert gemini["type"] == "OBJECT" and gemini["properties"]["example"]["nullable"] is True
    assert gemini["propertyOrdering"][:2] == ["title", "explanation"]
    assert "maxLength" not in json.dumps(gemini)


def test_cost_of_prices_per_million_tokens():
    assert cost_of("gemini-3.5-flash-lite", {"input": 1_000_000, "output": 1_000_000}) == pytest.approx(2.8)
    assert cost_of("unknown-model", {"input": 1, "output": 1}) is None
    assert cost_of("unknown-model", {"input": 1_000_000, "output": 0}, {"unknown-model": {"in": 2, "out": 4}}) == 2


def test_parse_json_tolerates_fences_and_prose():
    assert parse_json('```json\n{"a": 1}\n```')["value"] == {"a": 1}
    assert parse_json('Sure! {"a": 1} Hope that helps')["value"] == {"a": 1}
    assert parse_json("no json here")["ok"] is False
    assert parse_json('{"a": ')["ok"] is False


def test_partial_parse_recovers_fields_from_a_truncated_reply():
    assert partial_parse("nothing yet") is None
    assert partial_parse('{"title": "Neural Net')["title"] == "Neural Net"
    assert partial_parse('{"title": "T", "key_points": ["a", "b')["key_points"] == ["a", "b"]
    assert partial_parse('{"title": "T", "explanation"') == {"title": "T"}
    assert partial_parse('```json\n{"title": "T",') == {"title": "T"}


def test_grade_requires_valid_json_keyword_and_code():
    ok = {"ok": True, "result": {**VALID, "explanation": "A neural network learns."}}
    assert grade({"expect": {"keywords": ["NEURAL"], "code": True}}, ok)["success"] is True
    assert grade({"expect": {"keywords": ["database"]}}, ok)["checks"]["keywords"] is False
    no_code = {"ok": True, "result": {**VALID, "example": {"language": "python", "code": " "}}}
    assert grade({"expect": {"keywords": ["network"], "code": True}}, no_code)["checks"]["example"] is False
    assert grade({"expect": {"keywords": ["network"], "code": True}}, {"ok": True, "result": {**VALID, "example": None}})["success"] is False
    assert grade({"expect": {}}, {"ok": False, "errors": ["bad"]})["success"] is False


def test_grade_supports_the_legacy_keyword_list():
    out = {"ok": True, "result": VALID}
    assert grade({"expect": ["network", "learn", "gpu"]}, out)["success"] is True
    assert grade({"expect": ["network", "gpu"]}, out)["success"] is False


def test_summary_and_markdown_compare_two_models():
    rows = [
        row("A", total_ms=1000, cost=0.001),
        row("A", total_ms=3000, cost=0.003, success=False, valid_first_try=False, retried=True),
        row("B", total_ms=2000, cost=None),
        row("B", total_ms=None, ttft_ms=None, cost=None, success=False, valid_first_try=False,
            valid_after_retry=False, failed_request=True),
    ]
    a, b = summarize(rows)
    assert (a["success_rate"], a["valid_first_try_rate"], a["valid_after_retry_rate"], a["retries"]) == (50, 50, 100, 1)
    assert a["latency_p50"] == 2000
    assert a["avg_cost"] == pytest.approx(0.002) and a["total_cost"] == pytest.approx(0.004)
    assert b["failed_requests"] == 1 and b["latency_p50"] == 2000 and b["total_cost"] is None

    md = to_markdown([a, b], date=FIXED_DATE, tasks=2)
    lines = md.split("\n")
    assert "2026-12-24, 2 tasks" in lines[0]
    table = [ln for ln in lines if ln.startswith("|")]
    assert len(table) == 4
    assert all(word in table[0] for word in ("Success", "Valid JSON", "Latency", "Cost"))
    assert table[2] == "| A | 50% | 50% | 100% | 1 | 0.50 s | 2.00 s | 2.90 s | $0.00200 | $0.00400 |"
    assert table[3] == "| B | 50% | 50% | 50% | 0 | 0.50 s | 2.00 s | 2.00 s | — | — |"
    assert "B: 1" in md


def test_markdown_rounds_half_up_like_the_extension_ui():
    summary = summarize([row("A", success=s) for s in [True] * 1 + [False] * 7])
    assert "| A | 13% |" in to_markdown(summary, date=FIXED_DATE)


def test_csv_escapes_commas_quotes_and_newlines():
    lines = to_csv([row('A, "x"', errors=["a", "b\nc"])]).split("\n", 1)
    assert lines[0].split(",")[:2] == ["task", "model"]
    assert '"A, ""x"""' in lines[1] and '"a | b\nc"' in lines[1] and ",true," in lines[1]
