// background.js  (MV3 module service worker)
// Tab <-> container bookkeeping, Set-Cookie capture, OAuth popup inheritance, popup API.

import * as jar from './cookie-jar.js';
import * as net from './network-router.js';
import * as usage from './usage-core.js';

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
  if (info.status !== 'loading' && info.status !== 'complete') return;
  await ready;
  if (!tabMap.has(tabId)) return;
  if (info.status === 'loading') paintBadge(tabId);
  else refreshUsageFor(tabMap.get(tabId));          // page loaded: show usage straight away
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

// ---------- Usage tracking ----------
// Numbers come from two places, both read in the container's own tab so they belong to that account:
//   * GET /api/organizations/<org>/usage, fetched by the tab's content script (bridge.js)
//   * the message_limit event at the end of each chat stream (usage-watcher.js)
// The pure parts live in usage-core.js. This section only moves data and paints the UI.

const usageInFlight = new Set();   // container ids with a /usage fetch running

const usagePayload = (cid) => {
  const c = jar.get(cid);
  return { ...usage.buildDisplay(c.usage, Date.now()), name: c.name, index: c.index, color: c.color };
};

function pushUsage(cid) {
  const payload = usagePayload(cid);
  for (const t of tabsOf(cid)) {
    chrome.tabs.sendMessage(t, { type: 'usageUpdate', payload }, { frameId: 0 }).catch(() => {});
  }
}

// Ask the tab's page context for a URL and parse the JSON. Returns { ok, status, json }.
async function proxyGet(tabId, url) {
  const r = await chrome.tabs.sendMessage(tabId, { type: 'proxyFetch', url }, { frameId: 0 });
  if (!r) throw new Error('no reply from tab');
  let json = null;
  if (r.ok) { try { json = JSON.parse(r.text); } catch (_) { /* HTML interstitial */ } }
  return { ok: !!r.ok, status: r.status, json };
}

function failUsage(cid, code, orgId) {
  const c = jar.get(cid);
  c.usage = usage.applyError(c.usage, code, orgId, Date.now());
  jar.persist();
  pushUsage(cid);
  return { ok: false, reason: code };
}

// Refresh one container through its first open tab. A container with no open tab cannot be
// fetched: its tab is the only thing that carries its session.
async function refreshUsageFor(cid) {
  if (usageInFlight.has(cid)) return { ok: true, busy: true };
  const tabId = tabsOf(cid)[0];
  if (tabId == null) return { ok: false, reason: 'no-tab' };

  usageInFlight.add(cid);
  try {
    const c = jar.get(cid);
    // The active org: the claude.ai cookie the site sets on login. Fall back to the org list.
    let org = jar.cookieValue(cid, 'lastActiveOrg', 'claude.ai') || c.usage?.orgId || null;
    if (!org) {
      const list = await proxyGet(tabId, 'https://claude.ai/api/organizations');
      org = Array.isArray(list.json) && list.json[0] ? list.json[0].uuid || null : null;
    }
    if (!org) return failUsage(cid, 'login', null);

    const res = await proxyGet(tabId, `https://claude.ai/api/organizations/${org}/usage?pace=1`);
    if (!res.ok || !res.json) {
      return failUsage(cid, res.status === 401 || res.status === 403 ? 'login' : 'unavailable', org);
    }
    c.usage = usage.applyApiUsage(c.usage, usage.parseUsage(res.json), org, Date.now());
    await jar.persist();
    pushUsage(cid);
    return { ok: true };
  } catch (e) {
    return failUsage(cid, 'unavailable', null);
  } finally {
    usageInFlight.delete(cid);
  }
}

// Every two minutes, refresh each container that has an open tab. Alarms survive worker restarts.
chrome.alarms.create('usageTick', { periodInMinutes: 2 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'usageTick') return;
  await ready;
  for (const cid of new Set(tabMap.values())) refreshUsageFor(cid);
});

// ---------- Open containers (one tab each, bound before the first request) ----------
// A container's tab is the only thing that carries its session, and tab bindings don't survive a
// browser restart. So "open" means: make a tab, bind it, then navigate. A container with saved
// cookies goes straight to claude.ai (the session restores); an empty one goes to the login page.
async function openContainer(cid) {
  const hasSession = jar.liveCookieCount(cid) > 0;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
  await bindTab(tab.id, cid);                              // bind BEFORE the first real request
  if ((await getSettings()).autoImportGoogle && !jar.hasSite(cid, 'google.com')) await importGoogle(cid);
  await chrome.tabs.update(tab.id, { url: hasSession ? 'https://claude.ai/' : 'https://claude.ai/login', active: true });
  return tab.id;
}

// Open every container that has saved cookies and no open tab. Sequential with a short pause, so
// claude.ai isn't hit by a burst of logins from one browser.
async function openAllSignedIn() {
  const opened = [];
  for (const c of Object.values(jar.all())) {
    if (tabsOf(c.id).length > 0 || jar.liveCookieCount(c.id) === 0) continue;
    const tabId = await openContainer(c.id);
    opened.push(tabId);
    await new Promise((r) => setTimeout(r, 400));
  }
  return opened.length;
}

// Optional: reopen the signed-in containers when the browser starts, like a saved tab group.
chrome.runtime.onStartup.addListener(async () => {
  await ready;
  if ((await getSettings()).restoreOnStartup) await openAllSignedIn();
});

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
        cookies: jar.liveCookieCount(c.id), tabs: tabsOf(c.id).length,
        usage: usage.buildDisplay(c.usage, Date.now())
      }));
      return { ok: true, containers, currentCid: tabMap.get(m.tabId) || null, autoImport: !!(await getSettings()).autoImportGoogle,
        restoreOnStartup: !!(await getSettings()).restoreOnStartup };
    }
    case 'open':
      return openContainer(m.cid);
    case 'openAll': {
      const opened = await openAllSignedIn();
      return { ok: true, opened };
    }
    case 'setRestoreOnStartup': {
      const s = await getSettings();
      await chrome.storage.local.set({ settings: { ...s, restoreOnStartup: !!m.value } });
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
    case 'usageGet': {
      const cid = tabMap.get(tabId);
      return cid ? { ok: true, payload: usagePayload(cid) } : { ok: false };
    }
    case 'usageRefresh': {
      const cid = tabMap.get(tabId);
      return cid ? refreshUsageFor(cid) : { ok: false, reason: 'not-container' };
    }
    case 'refreshUsage':
      return refreshUsageFor(m.cid);
    case 'streamUsage': {
      const cid = tabMap.get(tabId);
      if (!cid) return { ok: false };
      const c = jar.get(cid);
      c.usage = usage.applyStreamUsage(c.usage, { session: m.session, weekly: m.weekly, orgId: m.orgId }, Date.now());
      await jar.persist();
      pushUsage(cid);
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
