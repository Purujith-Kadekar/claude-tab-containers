// usage-watcher.js  (MAIN world, document_start, top frame, claude.ai only)
//
// Reads the 5-hour and weekly usage out of each chat completion stream. The stream ends with a
// `message_limit` event whose `windows` map carries both windows. This is the only place the free
// plan's session figure shows up: /usage often omits it on that plan.
//
// Works on a tee (response.clone()), so the page still gets the untouched stream. Nothing is
// buffered beyond the lines being read, and no text leaves the page except the two numbers.
//
// Runs only in container tabs. storage-sandbox.js uses the same test: a Server-Timing entry named
// "ctn" on the navigation. Normal tabs are not touched.
//
// Stream format, as observed (not a documented API; re-check if the numbers stop updating):
//   event: message_limit
//   data: {"type":"message_limit","message_limit":{"windows":{
//            "5h":{"status","resets_at":<unix s>,"utilization":<0-1>},
//            "7d":{...}}}}
// A refused send answers with JSON instead: { error: { message: "<the same payload, as a string>" } }.
(function () {
  'use strict';

  const nav = performance.getEntriesByType('navigation')[0];
  if (!nav || !(nav.serverTiming || []).some((t) => t.name === 'ctn')) return;

  const COMPLETION_RE = /^https?:\/\/claude\.ai\/api\/organizations\/([^/]+)\/chat_conversations\/[^/]+\/(?:retry_)?completion$/;
  const MAX_BUFFER = 2 * 1024 * 1024;   // a runaway reply must not pin memory

  const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

  function toLimit(win) {
    if (!win || !isNum(win.utilization) || !isNum(win.resets_at)) return null;
    const percentage = win.status === 'exceeded_limit' ? 100 : Math.round(win.utilization * 100);
    return { percentage, resetsAt: win.resets_at * 1000 };
  }

  function emit(orgId, messageLimit) {
    const windows = messageLimit && messageLimit.windows;
    if (!windows) return;
    const session = toLimit(windows['5h']);
    const weekly = toLimit(windows['7d']);
    if (!session && !weekly) return;
    window.postMessage({ __ctn: true, type: 'streamUsage', orgId, session, weekly }, '*');
  }

  async function readStream(body, orgId) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let found = null;

    const consume = (line) => {
      // Cheap reject before JSON.parse: most lines are text deltas.
      if (!line.startsWith('data:') || line.indexOf('"message_limit"') < 0) return;
      try {
        const evt = JSON.parse(line.slice(5));
        if (evt && evt.type === 'message_limit' && evt.message_limit) found = evt.message_limit;
      } catch (_) { /* a partial or padded record; ignore */ }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          consume(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
        if (buffer.length > MAX_BUFFER) buffer = '';
      }
      consume(buffer);
    } catch (_) { /* stream aborted by the user or the network; keep what we have */ }

    if (found) emit(orgId, found);
  }

  async function readRefusal(response, orgId) {
    try {
      const body = await response.json();
      const inner = body && body.error && body.error.message;
      const messageLimit = typeof inner === 'string' ? JSON.parse(inner) : inner;
      if (messageLimit) emit(orgId, messageLimit);
    } catch (_) { /* not the shape we expect */ }
  }

  const prevFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await prevFetch.apply(this, args);
    let match = null;
    try {
      const raw = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || String(args[0]);
      const url = new URL(raw, location.href);
      match = COMPLETION_RE.exec(url.origin + url.pathname);
    } catch (_) { /* unparseable input; not ours */ }
    if (!match) return response;

    try {
      const type = response.headers.get('content-type') || '';
      if (response.body && type.includes('event-stream')) {
        readStream(response.clone().body, match[1]);      // detached: never awaited
      } else if (!response.ok) {
        readRefusal(response.clone(), match[1]);
      }
    } catch (_) { /* never let the watcher break the page's request */ }
    return response;
  };
})();
