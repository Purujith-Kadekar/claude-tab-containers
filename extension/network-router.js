// network-router.js
// Owns every declarativeNetRequest session rule. For each container tab we install:
//   slots 0-3 : per-site request rule  -> SET (or REMOVE if jar empty) the Cookie header
//   slot  4   : response rule          -> REMOVE Set-Cookie (keeps Chrome's global jar clean)
//   slot  5   : response rule          -> APPEND `Server-Timing: ctn;desc="<ns>"`; storage-sandbox.js
//                                         reads this synchronously to learn its container.
// Only header metadata is touched, so SSE streams / Artifacts are never buffered or interrupted.

import * as jar from './cookie-jar.js';

/** If your Chrome ever shows the login "not sticking", set this to false and reload the extension.
 *  Cookies are then captured from webRequest and purged from the global jar after the fact. */
export const STRIP_SET_COOKIE = true;

export const ID_STRIDE = 8;   // rule id = tabId * 8 + slot
const ALL_TYPES = ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
                   'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other'];

let chain = Promise.resolve();   // serialize updates: rule ids must never collide mid-flight

/** Install/refresh rules for a tab. Pass cid=null to remove them. */
export function syncTab(tabId, cid) {
  chain = chain.then(() => apply(tabId, cid)).catch((e) => console.error('[router]', e));
  return chain;
}

async function apply(tabId, cid) {
  const removeRuleIds = Array.from({ length: ID_STRIDE }, (_, s) => tabId * ID_STRIDE + s);
  const addRules = cid && tabId >= 0 ? build(tabId, cid) : [];
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
}

function build(tabId, cid) {
  const base = tabId * ID_STRIDE;
  const rules = [];

  jar.SITES.forEach((site, i) => {
    const header = jar.buildCookieHeader(cid, site);
    rules.push({
      id: base + i, priority: 2,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [header
          ? { header: 'cookie', operation: 'set', value: header }
          : { header: 'cookie', operation: 'remove' }]   // fresh container => never leak the global session
      },
      condition: { tabIds: [tabId], requestDomains: [site], resourceTypes: ALL_TYPES }
    });
  });

  if (STRIP_SET_COOKIE) {
    rules.push({
      id: base + 4, priority: 1,
      action: { type: 'modifyHeaders', responseHeaders: [{ header: 'set-cookie', operation: 'remove' }] },
      condition: { tabIds: [tabId], requestDomains: jar.SITES, resourceTypes: ALL_TYPES }
    });
  }

  rules.push({
    id: base + 5, priority: 1,
    action: {
      type: 'modifyHeaders',
      responseHeaders: [{ header: 'server-timing', operation: 'append', value: `ctn;desc="${jar.namespace(cid)}"` }]
    },
    condition: { tabIds: [tabId], requestDomains: jar.SITES, resourceTypes: ['main_frame', 'sub_frame'] }
  });
  return rules;
}

/** Drop rules that belong to tabs we no longer track (e.g. after a service-worker restart). */
export async function removeStale(knownTabIds) {
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  const stale = rules.filter((r) => !knownTabIds.has(Math.floor(r.id / ID_STRIDE))).map((r) => r.id);
  if (stale.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
}
