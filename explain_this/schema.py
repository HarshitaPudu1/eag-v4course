"""The JSON contract every explanation must follow, plus a small validator for it.

The validator supports exactly the JSON Schema keywords used here, so it needs no library.
"""
import copy
from typing import Any, Dict, List

EXPLAIN_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["title", "explanation", "analogy", "key_points", "example", "flashcard"],
    "properties": {
        "title": {"type": "string", "minLength": 1, "maxLength": 80, "maxWords": 8,
                  "description": "Short topic name, max 8 words"},
        "explanation": {"type": "string", "minLength": 20, "maxLength": 1500,
                        "description": "Markdown, 3-6 sentences"},
        "analogy": {"type": "string", "maxLength": 300, "description": "One-sentence analogy, or empty string"},
        "key_points": {
            "type": "array", "minItems": 3, "maxItems": 5,
            "items": {"type": "string", "minLength": 1, "maxLength": 200},
        },
        "example": {
            "type": ["object", "null"],
            "additionalProperties": False,
            "required": ["language", "code"],
            "properties": {
                "language": {"type": "string", "minLength": 1, "maxLength": 30},
                "code": {"type": "string", "minLength": 1, "maxLength": 2000, "maxLines": 25},
            },
            "description": "Short runnable example, or null when code would not help",
        },
        "flashcard": {
            "type": "object",
            "additionalProperties": False,
            "required": ["q", "a"],
            "properties": {
                "q": {"type": "string", "minLength": 5, "maxLength": 300},
                "a": {"type": "string", "minLength": 1, "maxLength": 500},
            },
        },
    },
}


def _type_of(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    if isinstance(value, str):
        return "string"
    if isinstance(value, int) or (isinstance(value, float) and value.is_integer()):
        return "integer"
    return "number"


def validate(value: Any, schema: Dict[str, Any] = EXPLAIN_SCHEMA, path: str = "$") -> List[str]:
    """Returns a list of human-readable errors; an empty list means the value is valid."""
    errors: List[str] = []
    raw_type = schema.get("type", [])
    types = raw_type if isinstance(raw_type, list) else [raw_type]
    t = _type_of(value)
    if types and t not in types and not (t == "integer" and "number" in types):
        return [f"{path}: expected {' or '.join(types)}, got {t}"]
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {', '.join(map(str, schema['enum']))}")
    if t == "string":
        if "minLength" in schema and len(value.strip()) < schema["minLength"]:
            errors.append(f"{path}: shorter than {schema['minLength']} characters")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{path}: longer than {schema['maxLength']} characters ({len(value)})")
        if "maxWords" in schema and len(value.split()) > schema["maxWords"]:
            errors.append(f"{path}: allows at most {schema['maxWords']} words")
        if "maxLines" in schema and len(value.split("\n")) > schema["maxLines"]:
            errors.append(f"{path}: allows at most {schema['maxLines']} lines")
    elif t == "array":
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path}: needs at least {schema['minItems']} items, got {len(value)}")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path}: allows at most {schema['maxItems']} items, got {len(value)}")
        if "items" in schema:
            for i, item in enumerate(value):
                errors.extend(validate(item, schema["items"], f"{path}[{i}]"))
    elif t == "object":
        for key in schema.get("required", []):
            if key not in value:
                errors.append(f"{path}.{key}: missing required field")
        props = schema.get("properties", {})
        for key, item in value.items():
            if key in props:
                errors.extend(validate(item, props[key], f"{path}.{key}"))
            elif schema.get("additionalProperties") is False:
                errors.append(f"{path}.{key}: unexpected field")
    return errors


def to_gemini_schema(s: Dict[str, Any]) -> Dict[str, Any]:
    """Gemini's responseSchema takes an OpenAPI subset: upper-case types, `nullable`, no length limits."""
    raw_type = s.get("type", [])
    types = raw_type if isinstance(raw_type, list) else [raw_type]
    non_null = [x for x in types if x != "null"]
    out: Dict[str, Any] = {"type": (non_null[0] if non_null else "string").upper()}
    if "null" in types:
        out["nullable"] = True
    for key in ("description", "enum", "minItems", "maxItems"):
        if key in s:
            out[key] = s[key]
    if "items" in s:
        out["items"] = to_gemini_schema(s["items"])
    if "properties" in s:
        out["properties"] = {k: to_gemini_schema(v) for k, v in s["properties"].items()}
        out["propertyOrdering"] = list(s["properties"])  # title and explanation first, so streaming shows them early
        if "required" in s:
            out["required"] = s["required"]
    return out


_OPENAI_UNSUPPORTED = {"minLength", "maxLength", "minItems", "maxItems", "maxWords", "maxLines"}


def to_openai_schema(s: Dict[str, Any]) -> Dict[str, Any]:
    """OpenAI strict mode rejects length/count keywords; our own validator still enforces them."""
    out: Dict[str, Any] = {}
    for key, value in s.items():
        if key in _OPENAI_UNSUPPORTED:
            continue
        if key == "properties":
            out["properties"] = {k: to_openai_schema(v) for k, v in value.items()}
        elif key == "items":
            out["items"] = to_openai_schema(value)
        else:
            out[key] = copy.deepcopy(value)
    return out
