// Shared defaults (loaded by background, content script, popup and options page).
self.EXPLAIN_DEFAULTS = {
  provider: 'gemini',
  apiKeys: { gemini: '', openai: '', anthropic: '' },
  models: {
    gemini: 'gemini-3.5-flash-lite',
    openai: 'gpt-4.1-mini',
    anthropic: 'claude-haiku-5-5'
  },
  level: 'intermediate',
  session: 'Session 1',
  showBubble: true,
  backendUrl: 'http://127.0.0.1:8765', // the Python backend: python -m explain_this serve
  simulateInvalid: false // dev aid: break the first reply to demo the validation retry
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
