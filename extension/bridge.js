// bridge.js  (ISOLATED world, document_start, all frames)
// Relays messages between the page-world scripts and the background worker:
//   * document.cookie traffic (storage-sandbox.js <-> background jar)
//   * usage numbers seen in completion streams (usage-watcher.js -> background)
//   * page-context fetches the background asks for (the usage endpoint, as this tab's session)
// Does nothing in tabs that aren't in a container, beyond answering messages it's sent.

(() => {
  const post = (type, extra) => window.postMessage({ __ctn: true, type, ...extra }, '*');

  async function seed() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'getJsCookies', url: location.href });
      if (r && r.ok) post('seed', { cookies: r.cookies });
    } catch (_) { /* worker asleep / extension reloading */ }
  }
  seed();

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (!m) return;
    if (m.type === 'seed') { seed(); return; }
    if (m.type === 'proxyFetch') {
      // Same-origin fetch from the page context: sends this tab's cookies, which the DNR rules
      // have already swapped for the container's. Only URLs the background built for claude.ai.
      fetch(m.url, { credentials: 'include', headers: { Accept: 'application/json' } })
        .then(async (r) => reply({ ok: r.ok, status: r.status, contentType: r.headers.get('content-type') || '', text: await r.text() }))
        .catch((e) => reply({ ok: false, status: 0, text: '', error: String(e) }));
      return true;   // keep the channel open for the async reply
    }
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ctn !== true) return;
    if (e.data.type === 'cookieWrite') {
      chrome.runtime.sendMessage({ type: 'jsCookieWrite', raw: String(e.data.raw), url: location.href }).catch(() => {});
    } else if (e.data.type === 'streamUsage') {
      chrome.runtime.sendMessage({
        type: 'streamUsage', orgId: e.data.orgId, session: e.data.session, weekly: e.data.weekly
      }).catch(() => {});
    }
  });
})();
