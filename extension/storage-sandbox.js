// storage-sandbox.js  (MAIN world, document_start, all frames)
// Namespaces localStorage, sessionStorage, IndexedDB, BroadcastChannel and document.cookie per container.
// The container namespace arrives synchronously via the `Server-Timing: ctn;desc="c3.0"` response header
// that network-router.js adds to document loads. No namespace => this script is a no-op (normal tabs untouched).

(() => {
  'use strict';

  // ---- 1. Which container am I in? ----
  function resolveNs() {
    try {
      const nav = performance.getEntriesByType('navigation')[0];
      const st = nav && nav.serverTiming && nav.serverTiming.find((e) => e.name === 'ctn');
      if (st && st.description) return st.description;
    } catch (_) {}
    // about:blank / srcdoc / blob frames: inherit from a same-origin ancestor
    for (const w of [window.parent, window.top]) {
      try { if (w && w !== window && w.__ctnNs) return w.__ctnNs; } catch (_) {}
    }
    return null;
  }
  const ns = resolveNs();
  if (!ns) return;
  Object.defineProperty(window, '__ctnNs', { value: ns, enumerable: false });

  const P = '__ctn[' + ns + ']__';          // key prefix for everything we namespace
  const CK = '__ctnc[' + ns + ']';          // private key for the document.cookie mirror (not P-prefixed)

  // ---- 2. Web Storage ----
  let realLS = null;
  try { realLS = window.localStorage; } catch (_) {}

  function makeStorage(real) {
    const keys = () => {
      const out = [];
      for (let i = 0; i < real.length; i++) { const k = real.key(i); if (k !== null && k.startsWith(P)) out.push(k.slice(P.length)); }
      return out;
    };
    const api = {
      getItem: (k) => real.getItem(P + k),
      setItem: (k, v) => real.setItem(P + k, v),
      removeItem: (k) => real.removeItem(P + k),
      clear: () => keys().forEach((k) => real.removeItem(P + k)),
      key: (n) => { const k = keys()[n]; return k === undefined ? null : k; }
    };
    const target = Object.create(Storage.prototype);  // so `x instanceof Storage` stays true
    return new Proxy(target, {
      get(t, p) {
        if (p === 'length') return keys().length;
        if (typeof p === 'symbol' || (p in Object.prototype && !(p in api))) return Reflect.get(t, p, t);
        if (p in api) return api[p];
        const v = real.getItem(P + p);
        return v === null ? undefined : v;
      },
      set(t, p, v) { if (typeof p === 'string') real.setItem(P + p, String(v)); return true; },
      has(t, p) { return typeof p === 'string' ? (p in api) || real.getItem(P + p) !== null : Reflect.has(t, p); },
      deleteProperty(t, p) { if (typeof p === 'string') real.removeItem(P + p); return true; },
      ownKeys() { return keys(); },
      getOwnPropertyDescriptor(t, p) {
        if (typeof p !== 'string') return undefined;
        const v = real.getItem(P + p);
        return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
      }
    });
  }
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const proxy = makeStorage(window[name]);
      Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => proxy });
    } catch (_) { /* sandboxed iframe without storage access */ }
  }

  // Cross-tab `storage` events: hide other containers' (and global tabs') keys, un-prefix ours.
  window.addEventListener('storage', (e) => {
    if (e.key === null) return;
    if (!e.key.startsWith(P)) { e.stopImmediatePropagation(); return; }
    Object.defineProperty(e, 'key', { value: e.key.slice(P.length) });
  }, true);

  // ---- 3. IndexedDB ----
  try {
    const proto = IDBFactory.prototype;
    const _open = proto.open, _del = proto.deleteDatabase, _dbs = proto.databases;
    proto.open = function (name, ...a) { return _open.call(this, P + String(name), ...a); };
    proto.deleteDatabase = function (name, ...a) { return _del.call(this, P + String(name), ...a); };
    if (_dbs) proto.databases = async function () {
      const list = await _dbs.call(this);
      return list.filter((d) => d.name.startsWith(P)).map((d) => ({ ...d, name: d.name.slice(P.length) }));
    };
    const nameDesc = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, 'name');
    if (nameDesc && nameDesc.get) {
      Object.defineProperty(IDBDatabase.prototype, 'name', {
        configurable: true,
        get() { const n = nameDesc.get.call(this); return n.startsWith(P) ? n.slice(P.length) : n; }
      });
    }
  } catch (_) {}

  // ---- 4. BroadcastChannel (otherwise tabs of different containers could talk to each other) ----
  if (window.BroadcastChannel) {
    window.BroadcastChannel = new Proxy(window.BroadcastChannel, {
      construct(t, args, nt) { args[0] = P + String(args[0]); return Reflect.construct(t, args, nt); }
    });
  }

  // ---- 5. document.cookie ----
  // Mirror of the container's *non-HttpOnly* cookies. Seeded by the background worker (via bridge.js);
  // every JS write is forwarded back so the outgoing Cookie header includes it.
  let mirror = new Map();   // "name|path" -> {name,value,path,exp}
  try {
    const saved = realLS && JSON.parse(realLS.getItem(CK) || '[]');
    for (const c of saved || []) mirror.set(c.name + '|' + c.path, c);
  } catch (_) {}
  const saveMirror = () => { try { realLS && realLS.setItem(CK, JSON.stringify([...mirror.values()])); } catch (_) {} };

  function cookieGet() {
    const now = Date.now(), path = location.pathname, out = [];
    for (const [k, c] of mirror) {
      if (c.exp && c.exp <= now) { mirror.delete(k); continue; }
      if (path.startsWith(c.path)) out.push(c);
    }
    out.sort((a, b) => b.path.length - a.path.length);
    return out.map((c) => c.name + '=' + c.value).join('; ');
  }

  function cookieSet(raw) {
    raw = String(raw);
    const parts = raw.split(';'), eq = parts[0].indexOf('=');
    if (eq < 1) return;
    const name = parts[0].slice(0, eq).trim(), value = parts[0].slice(eq + 1).trim();
    let path = null, exp = null;
    for (const a of parts.slice(1)) {
      const i = a.indexOf('=');
      const k = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase(), v = i < 0 ? '' : a.slice(i + 1).trim();
      if (k === 'path' && v.startsWith('/')) path = v;
      else if (k === 'expires') { const t = Date.parse(v); if (!isNaN(t) && exp === null) exp = t; }
      else if (k === 'max-age') { const n = parseInt(v, 10); if (!isNaN(n)) exp = Date.now() + n * 1000; }
    }
    if (!path) { const p = location.pathname; path = p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/'; }
    const key = name + '|' + path;
    if (exp !== null && exp <= Date.now()) mirror.delete(key); else mirror.set(key, { name, value, path, exp });
    saveMirror();
    window.postMessage({ __ctn: true, type: 'cookieWrite', raw }, '*');
  }

  try {
    Object.defineProperty(Document.prototype, 'cookie', { configurable: true, enumerable: true, get: cookieGet, set: cookieSet });
  } catch (_) {}

  // Authoritative refresh from the background jar (also reflects server-side deletions).
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__ctn !== true || e.data.type !== 'seed') return;
    mirror = new Map();
    for (const c of e.data.cookies || []) mirror.set(c.name + '|' + c.path, c);
    saveMirror();
  });
})();
