"""USD per 1M tokens (standard tier, text). Checked 2026-12-19:
  Claude: https://platform.claude.com/docs/en/about-claude/pricing
  Gemini: https://ai.google.dev/gemini-api/docs/pricing
Prices change: the eval page lets you edit them before a run.
"""
from typing import Dict, Mapping, Optional

PRICES: Dict[str, Dict[str, float]] = {
    "gemini-3.5-flash-lite": {"in": 0.30, "out": 2.50},
    "gemini-3.8-flash": {"in": 0.75, "out": 3.75},
    "gemini-2.5-flash": {"in": 0.30, "out": 2.50},  # output includes thinking tokens
    "gemini-2.5-flash-lite": {"in": 0.10, "out": 0.40},
    "gemini-3-flash-preview": {"in": 0.50, "out": 3.00},
    "claude-haiku-5-5": {"in": 1.00, "out": 5.00},
    "claude-haiku-4-5": {"in": 1.00, "out": 5.00},
    "gpt-4.1-mini": {"in": 0.40, "out": 1.60},
}


def price_for(model: str, overrides: Optional[Mapping[str, Mapping[str, float]]] = None):
    return (overrides or {}).get(model) or PRICES.get(model)


def cost_of(model: str, usage: Optional[Mapping[str, int]], overrides=None) -> Optional[float]:
    """Cost in USD for a usage record {input, output}; None when the model has no price."""
    price = price_for(model, overrides)
    if not price or not usage:
        return None
    return (usage["input"] * price["in"] + usage["output"] * price["out"]) / 1e6
