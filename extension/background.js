// background.js  (MV3 module service worker)
// Tab <-> container bookkeeping, Set-Cookie capture, OAuth popup inheritance, popup API.

import * as jar from './cookie-jar.js';
import * as net from './network-router.js';

const tabMap = new Map();   // tabId -> containerId   (mirrored in chrome.storage.session)
const URLS = jar.SITES.map((s) => `*://*.${s}/*`);

const saveTabMap = () => chrome.storage.session.set({ tabMap: Object.fromEntries(tabMap) });

// Everything waits on this; listeners are registered synchronously below (MV3 requirement).
const ready = (async () => {
  await jar.init();
  const s = await chrome.storage.session.get('tabMap');
  for (const [t, c] of Object.entries(s.tabMap || {})) if (jar.get(c)) tabMap.set(+t, c);
  for (const t of [...tabMap.keys()]) {                       // forget tabs that vanished
    try { await chrome.tabs.get(t); } catch { tabMap.delete(t); }
  }
  await saveTabMap();
  await net.removeStale(new Set(tabMap.keys()));
  for (const [t, c] of tabMap) await net.syncTab(t, c);
})();

// ---------- helpers ----------
function paintBadge(tabId) {
  const cid = tabMap.get(tabId);
  if (!cid) { chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {}); return; }
  const c = jar.get(cid);
  chrome.action.setBadgeText({ tabId, text: String(c.index) }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: c.color }).catch(() => {});
  chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' }).catch?.(() => {});
  chrome.action.setTitle({ tabId, title: `Container: ${c.name}` }).catch(() => {});
}

async function bindTab(tabId, cid) {
  tabMap.set(tabId, cid);                 // map first (sync) so webRequest handlers see it at once
  saveTabMap();
  await net.syncTab(tabId, cid);
  paintBadge(tabId);
}

const tabsOf = (cid) => [...tabMap].filter(([, c]) => c === cid).map(([t]) => t);
const refreshContainer = (cid) => Promise.all(tabsOf(cid).map((t) => net.syncTab(t, cid)));

// ---------- 1. OAuth popups / new tabs inherit the parent's container ----------
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  await ready;
  const cid = tabMap.get(d.sourceTabId);
  if (cid && !tabMap.has(d.tabId)) await bindTab(d.tabId, cid);
});
chrome.tabs.onCreated.addListener(async (tab) => {
  await ready;
  if (tab.openerTabId == null || tabMap.has(tab.id)) return;
  const cid = tabMap.get(tab.openerTabId);
  if (cid) await bindTab(tab.id, cid);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (tabMap.delete(tabId)) { saveTabMap(); await net.syncTab(tabId, null); }
});
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'loading') return;
  await ready;
  if (tabMap.has(tabId)) paintBadge(tabId);
});

// ---------- 2. Capture Set-Cookie (observation only; works through 302 chains) ----------
chrome.webRequest.onHeadersReceived.addListener(async (d) => {
  await ready;
  const cid = tabMap.get(d.tabId);
  if (!cid || !d.responseHeaders) return;

  let changed = false, jsVisible = false;
  for (const h of d.responseHeaders) {
    if (h.name.toLowerCase() !== 'set-cookie' || !h.value) continue;
    const c = jar.parseSetCookie(h.value, d.url);
    if (!c || !jar.siteOf(c.domain)) continue;               // outside our four sites: ignore
    if (jar.setCookie(cid, c)) { changed = true; if (!c.httpOnly) jsVisible = true; }
    if (!net.STRIP_SET_COOKIE) purgeGlobal(c);
  }
  if (!changed) return;
  jar.persist();
  await refreshContainer(cid);                               // next request already carries the new cookie
  if (jsVisible) pushSeed(cid);
}, { urls: URLS }, ['responseHeaders', 'extraHeaders']);

// Only used when STRIP_SET_COOKIE=false. Removes the cookie from Chrome's global jar.
function purgeGlobal(c) {
  const url = `https://${c.domain}${c.path}`;
  setTimeout(() => chrome.cookies.remove({ url, name: c.name }).catch(() => {}), 500);
}

/** Ask every frame of the container's tabs to refresh its document.cookie mirror. */
function pushSeed(cid, exceptTab) {
  for (const t of tabsOf(cid)) if (t !== exceptTab) chrome.tabs.sendMessage(t, { type: 'seed' }).catch(() => {});
}

// ---------- Optional: reuse the Google accounts this browser is already signed into ----------
// Copies the browser's Google cookies into the container, so accounts.google.com shows the usual
// account chooser instead of a blank sign-in form. The copies are the SAME Google sessions
// (see README: signing out of Google anywhere invalidates them everywhere).
async function importGoogle(cid) {
  const list = await chrome.cookies.getAll({ domain: 'google.com' });
  const n = jar.importBrowserCookies(cid, list);
  await jar.persist();
  await refreshContainer(cid);
  pushSeed(cid);
  return n;
}
const getSettings = async () => (await chrome.storage.local.get('settings')).settings || {};

// ---------- 3. Messages from popup.js and bridge.js ----------
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  handle(m, sender).then(reply, (e) => reply({ ok: false, error: String(e) }));
  return true;
});

async function handle(m, sender) {
  await ready;
  const tabId = sender.tab?.id;
  switch (m.type) {
    // ---- bridge.js ----
    case 'getJsCookies': {
      const cid = tabMap.get(tabId);
      return cid ? { ok: true, cookies: jar.jsCookiesFor(cid, m.url) } : { ok: false };
    }
    case 'jsCookieWrite': {
      const cid = tabMap.get(tabId);
      if (!cid) return { ok: false };
      const c = jar.parseSetCookie(m.raw, m.url);
      if (c && jar.siteOf(c.domain)) {
        c.httpOnly = false;                                  // page JS can never create HttpOnly cookies
        if (jar.setCookie(cid, c)) { jar.persist(); await refreshContainer(cid); pushSeed(cid, tabId); }
      }
      return { ok: true };
    }
    // ---- popup.js ----
    case 'list': {
      const containers = Object.values(jar.all()).map((c) => ({
        id: c.id, index: c.index, name: c.name, color: c.color,
        cookies: jar.liveCookieCount(c.id), tabs: tabsOf(c.id).length
      }));
      return { ok: true, containers, currentCid: tabMap.get(m.tabId) || null, autoImport: !!(await getSettings()).autoImportGoogle };
    }
    case 'open': {
      const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
      await bindTab(tab.id, m.cid);                          // bind BEFORE the first real request
      if ((await getSettings()).autoImportGoogle && !jar.hasSite(m.cid, 'google.com')) await importGoogle(m.cid);
      await chrome.tabs.update(tab.id, { url: 'https://claude.ai/login' });
      return { ok: true };
    }
    case 'importGoogle': {
      const n = await importGoogle(m.cid);
      for (const t of tabsOf(m.cid)) chrome.tabs.reload(t, { bypassCache: true });
      return { ok: true, imported: n };
    }
    case 'setAutoImport': {
      const s = await getSettings();
      await chrome.storage.local.set({ settings: { ...s, autoImportGoogle: !!m.value } });
      return { ok: true };
    }
    case 'rename': await jar.rename(m.cid, m.name); for (const t of tabsOf(m.cid)) paintBadge(t); return { ok: true };
    case 'bind':   await bindTab(m.tabId, m.cid); chrome.tabs.reload(m.tabId, { bypassCache: true }); return { ok: true };
    case 'unbind': tabMap.delete(m.tabId); saveTabMap(); await net.syncTab(m.tabId, null); paintBadge(m.tabId); return { ok: true };
    case 'reset': {
      await jar.reset(m.cid);
      await refreshContainer(m.cid);
      for (const t of tabsOf(m.cid)) chrome.tabs.reload(t, { bypassCache: true });
      return { ok: true };
    }
  }
  return { ok: false, error: 'unknown message' };
}
