// cookie-jar.js
// Per-container cookie store + Set-Cookie parser + Cookie-header builder.
// Everything lives in chrome.storage.local ("containers"). No network access.

export const SITES = ['claude.ai', 'anthropic.com', 'claudeusercontent.com', 'google.com'];
export const NUM_CONTAINERS = 9;
export const COLORS = ['#e5484d', '#f76b15', '#c9a400', '#30a46c', '#12a594',
                       '#0091ff', '#6e56cf', '#d6409f', '#6f6f6f'];

let containers = null;   // { c1: {id,index,name,color,epoch,jar:{key:cookie}}, ... }
let readyPromise = null;

/** Load (or seed) state. Await this before touching anything else. */
export function init() {
  return (readyPromise ??= (async () => {
    const stored = await chrome.storage.local.get('containers');
    containers = stored.containers || defaults();
    if (!stored.containers) await chrome.storage.local.set({ containers });
  })());
}

function defaults() {
  const out = {};
  for (let i = 1; i <= NUM_CONTAINERS; i++) {
    out['c' + i] = { id: 'c' + i, index: i, name: 'Claude ' + i, color: COLORS[i - 1], epoch: 0, jar: {} };
  }
  return out;
}

// Coalesced writes so bursts of Set-Cookie headers don't hammer storage.
let saving = false, dirty = false;
export async function persist() {
  dirty = true;
  if (saving) return;
  saving = true;
  try { while (dirty) { dirty = false; await chrome.storage.local.set({ containers }); } }
  finally { saving = false; }
}

export const all = () => containers;
export const get = (id) => containers[id];

/** Namespace used by storage-sandbox.js. Bumping `epoch` orphans all old page storage. */
export const namespace = (id) => `${id}.${containers[id].epoch}`;

export function rename(id, name) {
  const n = String(name || '').trim().slice(0, 32);
  if (n) containers[id].name = n;
  return persist();
}

/** Wipe cookies and orphan DOM storage (new epoch => new storage prefix). */
export function reset(id) {
  containers[id].jar = {};
  containers[id].epoch++;
  return persist();
}

export const siteOf = (host) => SITES.find((s) => host === s || host.endsWith('.' + s)) || null;

const alive = (c, now = Date.now()) => !(c.exp && c.exp <= now);

export function liveCookieCount(id) {
  return Object.values(containers[id].jar).filter((c) => alive(c)).length;
}

/** Parse one Set-Cookie header (or a document.cookie assignment) as seen from `url`. */
export function parseSetCookie(raw, url) {
  const u = new URL(url);
  const parts = String(raw).split(';');
  const eq = parts[0].indexOf('=');
  if (eq < 1) return null;
  const c = {
    name: parts[0].slice(0, eq).trim(), value: parts[0].slice(eq + 1).trim(),
    domain: u.hostname, hostOnly: true, path: null,
    secure: false, httpOnly: false, sameSite: '', exp: null
  };
  let maxAge = null;
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=');
    const k = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? '' : p.slice(i + 1).trim();
    if (k === 'domain') {
      const d = v.replace(/^\./, '').toLowerCase();
      if (!d) continue;
      if (u.hostname === d || u.hostname.endsWith('.' + d)) { c.domain = d; c.hostOnly = false; }
      else return null;                       // illegal Domain attribute -> reject like a browser would
    } else if (k === 'path') { if (v.startsWith('/')) c.path = v; }
    else if (k === 'expires') { const t = Date.parse(v); if (!isNaN(t)) c.exp = t; }
    else if (k === 'max-age') { const n = parseInt(v, 10); if (!isNaN(n)) maxAge = n; }
    else if (k === 'secure') c.secure = true;
    else if (k === 'httponly') c.httpOnly = true;
    else if (k === 'samesite') c.sameSite = v;
  }
  if (maxAge !== null) c.exp = Date.now() + maxAge * 1000;   // Max-Age wins over Expires
  if (!c.path) {
    const p = u.pathname;
    c.path = p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/';
  }
  return c;
}

/** Insert / delete a cookie. Returns true if the jar changed. */
export function setCookie(id, c) {
  const jar = containers[id].jar;
  const key = `${c.domain}|${c.path}|${c.name}`;
  if (c.exp !== null && c.exp <= Date.now()) { // expiry in the past == delete
    if (key in jar) { delete jar[key]; return true; }
    return false;
  }
  jar[key] = c;
  return true;
}

/** True if the container already holds any cookie for `site`. */
export function hasSite(id, site) {
  return Object.values(containers[id].jar).some((c) => siteOf(c.domain) === site && alive(c));
}

/**
 * Copy cookies read from Chrome's global jar (chrome.cookies.getAll) into a container.
 * Used to "import the Google accounts this browser is signed into". Google-only by design.
 * Returns how many cookies were imported.
 */
export function importBrowserCookies(id, list) {
  let n = 0;
  for (const b of list) {
    if (b.partitionKey) continue;                              // skip CHIPS-partitioned cookies
    const domain = b.domain.replace(/^\./, '').toLowerCase();
    if (siteOf(domain) !== 'google.com') continue;
    const c = {
      name: b.name, value: b.value, domain, hostOnly: !!b.hostOnly, path: b.path || '/',
      secure: !!b.secure, httpOnly: !!b.httpOnly, sameSite: b.sameSite || '',
      exp: b.expirationDate ? Math.round(b.expirationDate * 1000) : null
    };
    if (setCookie(id, c)) n++;
  }
  return n;
}

/** Build the `Cookie:` header value for every request to `site` (a SITES entry). */
export function buildCookieHeader(id, site) {
  const byName = new Map();
  for (const c of Object.values(containers[id].jar)) {
    if (siteOf(c.domain) !== site || !alive(c)) continue;
    const prev = byName.get(c.name);
    if (!prev || c.path.length > prev.path.length) byName.set(c.name, c);   // most specific path wins
  }
  return [...byName.values()].map((c) => `${c.name}=${c.value}`).join('; ');
}

/** Non-HttpOnly cookies that document.cookie should expose for `url`. */
export function jsCookiesFor(id, url) {
  const u = new URL(url);
  return Object.values(containers[id].jar)
    .filter((c) => !c.httpOnly && alive(c)
      && (c.hostOnly ? u.hostname === c.domain : (u.hostname === c.domain || u.hostname.endsWith('.' + c.domain)))
      && u.pathname.startsWith(c.path))
    .map((c) => ({ name: c.name, value: c.value, path: c.path, exp: c.exp }));
}

/** Value of a named cookie for `site`, or null. Used to find the account's active org. */
export function cookieValue(id, name, site) {
  for (const c of Object.values(containers[id].jar)) {
    if (c.name === name && siteOf(c.domain) === site && alive(c)) return c.value;
  }
  return null;
}
