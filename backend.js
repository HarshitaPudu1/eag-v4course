// Thin client for the local Python backend (python -m explain_this serve). All model logic lives there.
export class BackendError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const unreachable = (base) =>
  new BackendError(`Cannot reach the Python backend at ${base}. Start it with: python -m explain_this serve`, 'NO_BACKEND');

async function send(base, path, body, signal) {
  let res;
  try {
    res = await fetch(base.replace(/\/+$/, '') + path, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw unreachable(base);
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new BackendError(j.error || j.detail || `Backend error ${res.status}`, j.code);
  }
  return res;
}

export async function postJSON(base, path, body, signal) {
  return (await send(base, path, body, signal)).json();
}

export async function getJSON(base, path) {
  let res;
  try {
    res = await fetch(base.replace(/\/+$/, '') + path);
  } catch {
    throw unreachable(base);
  }
  if (!res.ok) throw new BackendError(`Backend error ${res.status}`);
  return res.json();
}

/** POSTs and calls onEvent(obj) for every Server-Sent Event the backend streams back. */
export async function postSSE(base, path, body, signal, onEvent) {
  const res = await send(base, path, body, signal);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (data) onEvent(JSON.parse(data));
    }
  }
}
