// bridge.js  (ISOLATED world, document_start, all frames)
// Relays document.cookie traffic between storage-sandbox.js (page world, no chrome.* APIs)
// and the background worker. Does nothing in tabs that aren't in a container.

(() => {
  const post = (type, extra) => window.postMessage({ __ctn: true, type, ...extra }, '*');

  async function seed() {
    try {
      const r = await chrome.runtime.sendMessage({ type: 'getJsCookies', url: location.href });
      if (r && r.ok) post('seed', { cookies: r.cookies });
    } catch (_) { /* worker asleep / extension reloading */ }
  }
  seed();

  chrome.runtime.onMessage.addListener((m) => { if (m && m.type === 'seed') seed(); });

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ctn !== true || e.data.type !== 'cookieWrite') return;
    chrome.runtime.sendMessage({ type: 'jsCookieWrite', raw: String(e.data.raw), url: location.href }).catch(() => {});
  });
})();
