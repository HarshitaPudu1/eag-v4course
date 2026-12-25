const $ = (s) => document.querySelector(s);

const KEY_HELP = {
  gemini: 'Get a free key at <a href="https://aistudio.google.com/apikey" target="_blank">aistudio.google.com/apikey</a>',
  openai: 'Get a key at <a href="https://platform.openai.com/api-keys" target="_blank">platform.openai.com/api-keys</a>',
  anthropic: 'Get a key at <a href="https://console.anthropic.com/settings/keys" target="_blank">console.anthropic.com</a>'
};
const MODEL_SUGGESTIONS = {
  gemini: ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.5-flash'],
  openai: ['gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o-mini'],
  anthropic: ['claude-haiku-5-5', 'claude-sonnet-5-5']
};

let settings;

function currentProvider() {
  return document.querySelector('input[name=provider]:checked').value;
}

function showProvider(p) {
  $('#apiKey').value = settings.apiKeys[p] || '';
  $('#model').value = settings.models[p] || '';
  $('#keyHelp').innerHTML = KEY_HELP[p];
  $('#modelList').innerHTML = MODEL_SUGGESTIONS[p].map((m) => `<option value="${m}">`).join('');
}

// Keep unsaved edits when switching between providers.
function stash(p) {
  settings.apiKeys[p] = $('#apiKey').value.trim();
  settings.models[p] = $('#model').value.trim() || self.EXPLAIN_DEFAULTS.models[p];
}

let lastProvider;
async function load() {
  const { settings: stored } = await chrome.storage.local.get('settings');
  settings = self.mergeSettings(stored);
  document.querySelector(`input[name=provider][value=${settings.provider}]`).checked = true;
  lastProvider = settings.provider;
  showProvider(settings.provider);
  $('#level').value = settings.level;
  $('#showBubble').checked = settings.showBubble;
  $('#simulateInvalid').checked = !!settings.simulateInvalid;
  $('#backendUrl').value = settings.backendUrl;
}

document.querySelectorAll('input[name=provider]').forEach((r) =>
  r.addEventListener('change', () => {
    stash(lastProvider);
    lastProvider = currentProvider();
    showProvider(lastProvider);
  })
);

async function save() {
  stash(currentProvider());
  // Re-read so we don't clobber the session name set from the popup.
  const { settings: stored } = await chrome.storage.local.get('settings');
  settings = self.mergeSettings({
    ...(stored || {}),
    provider: currentProvider(),
    apiKeys: settings.apiKeys,
    models: settings.models,
    level: $('#level').value,
    showBubble: $('#showBubble').checked,
    simulateInvalid: $('#simulateInvalid').checked,
    backendUrl: $('#backendUrl').value.trim() || self.EXPLAIN_DEFAULTS.backendUrl
  });
  await chrome.storage.local.set({ settings });
}

function status(text, cls) {
  $('#status').className = cls || '';
  $('#status').textContent = text;
}

$('#save').onclick = async () => {
  await save();
  status('Saved ✓', 'ok');
};

$('#test').onclick = async () => {
  await save();
  status('Testing…');
  const res = await chrome.runtime.sendMessage({ type: 'TEST' });
  if (res && res.ok) status(`Connected ✓ ${res.data.provider} / ${res.data.model} replied “${res.data.reply}”`, 'ok');
  else status(`Failed: ${(res && res.error) || 'unknown error'}`, 'bad');
};

$('#toggleKey').onclick = () => {
  const k = $('#apiKey');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('#toggleKey').textContent = k.type === 'password' ? 'Show' : 'Hide';
};

load();
