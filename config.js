// Shared defaults (loaded by background, content script, popup and options page).
self.EXPLAIN_DEFAULTS = {
  provider: 'gemini',
  apiKeys: { gemini: '', openai: '', anthropic: '' },
  models: {
    gemini: 'gemini-2.5-flash',
    openai: 'gpt-4.1-mini',
    anthropic: 'claude-haiku-5-5'
  },
  level: 'intermediate',
  session: 'Session 1',
  showBubble: true
};

self.EXPLAIN_LEVELS = ['beginner', 'intermediate', 'expert'];

self.mergeSettings = function (stored) {
  const d = self.EXPLAIN_DEFAULTS;
  const s = stored || {};
  return {
    ...d,
    ...s,
    apiKeys: { ...d.apiKeys, ...(s.apiKeys || {}) },
    models: { ...d.models, ...(s.models || {}) }
  };
};
