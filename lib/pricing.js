// USD per 1M tokens (standard tier, text). Checked 2026-12-19:
//   Claude: https://platform.claude.com/docs/en/about-claude/pricing
//   Gemini: https://ai.google.dev/gemini-api/docs/pricing
// Prices change: the eval page lets you edit them before a run.
export const PRICES = {
  'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 },
  'gemini-3.8-flash': { in: 0.75, out: 3.75 },
  'gemini-2.5-flash': { in: 0.30, out: 2.50 },        // output includes thinking tokens
  'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 },
  'gemini-3-flash-preview': { in: 0.50, out: 3.00 },
  'claude-haiku-5-5': { in: 1.00, out: 5.00 },
  'claude-haiku-4-5': { in: 1.00, out: 5.00 },
  'gpt-4.1-mini': { in: 0.40, out: 1.60 }
};

export function priceFor(model, overrides = {}) {
  return overrides[model] || PRICES[model] || null;
}

/** Cost in USD for a usage record {input, output}; null when the model has no price. */
export function costOf(model, usage, overrides = {}) {
  const p = priceFor(model, overrides);
  if (!p || !usage) return null;
  return (usage.input * p.in + usage.output * p.out) / 1e6;
}
