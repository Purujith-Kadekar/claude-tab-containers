// usage-ui.js  (ISOLATED world, document_idle, top frame, claude.ai only)
// Usage meters placed INSIDE claude.ai's own layout, so they push content and never cover it:
//   * sidebar:  a "Usage" block in the sidebar list, just above Pinned / Recents
//   * composer: a one-line session bar under the chat input
// If an anchor can't be found (claude.ai changed its markup), nothing is drawn for that spot. There
// is deliberately no floating fallback. The popup still shows every figure.
(() => {
  'use strict';
  if (window.top !== window || window.__ctnUsageUi) return;
  window.__ctnUsageUi = true;

  let payload = null;
  let busy = false;
  let showDetails = false;
  let timer = null;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const tone = (p) => (p >= 90 ? 'hot' : p >= 70 ? 'warm' : 'ok');

  function fmtRemaining(ms) {
    if (ms <= 0) return 'now';
    const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d >= 1) return `${d}d ${h % 24}h`;
    if (h >= 1) return `${h}h ${m % 60}m`;
    return `${Math.max(m, 1)}m`;
  }

  function fmtAgo(ts, now) {
    if (!ts) return 'never';
    const m = Math.floor((now - ts) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    return `${Math.floor(m / 60)}h ago`;
  }

  // ---- where to mount -------------------------------------------------------------------------
  const visible = (el) => !el.checkVisibility || el.checkVisibility({ visibilityProperty: true });
  const firstVisible = (sel) => [...document.querySelectorAll(sel)].find(visible) || null;
  const childOf = (parent, el) => { while (el && el.parentElement !== parent) el = el.parentElement; return el; };
  const LISTS = '[data-testid="sidebar-pinned"], [data-testid="sidebar-recents"]';

  // Returns { parent, before } (before = null means append), or null.
  function sidebarSpot(host) {
    const rows = firstVisible('.kf-nav .kf-rows');
    if (rows) return { parent: rows, before: rows.querySelector(':scope > .kn-history') };

    const scroll = firstVisible('.dframe-sidebar-body.dframe-nav-scroll, .dframe-sidebar-body .dframe-nav-scroll');
    if (scroll) {
      const before = childOf(scroll, scroll.querySelector(LISTS)) || scroll.querySelector(':scope > .dframe-recents-by-mode');
      if (before) return { parent: scroll, before };
      // No chats yet: go after the last navigation row.
      const rowsList = [...scroll.children].filter((c) => c !== host);
      const last = rowsList.reverse().find((c) => c.matches('a[href], button') || c.querySelector(':scope > a[href]'));
      return { parent: scroll, before: null, after: last || null };
    }

    const list = firstVisible('nav ' + LISTS.split(', ').join(', nav '));
    return list ? { parent: list.parentElement, before: list } : null;
  }

  function composerSpot() {
    const input = firstVisible('[data-testid="chat-input"], [data-testid="code-prompt-input"]');
    if (!input) return null;
    let block = input.closest('.rounded-composer > .relative.w-full.min-w-0, .bg-surface-3 > .relative.w-full.min-w-0');
    if (!block) {
      // Smallest block holding both the input and the send button.
      const send = firstVisible('[data-testid="chat-input-send"]');
      block = send ? input.parentElement : null;
      while (block && !block.contains(send)) block = block.parentElement;
    }
    if (!block || block === document.body) return null;
    return { parent: block.parentElement, after: block };
  }

  // ---- hosts ----------------------------------------------------------------------------------
  const STYLE = `
    :host { display: block; flex-shrink: 0; width: 100%; }
    .box { font-size: 12px; line-height: 1.35; padding: 8px 10px; }
    .line { display: flex; align-items: center; gap: 8px; }
    .grow { flex: 1; min-width: 0; }
    .muted { opacity: .65; }
    .title { flex: 1; opacity: .65; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .row { margin-top: 8px; }
    button { background: none; border: 0; color: inherit; opacity: .6; cursor: pointer; padding: 0 3px; font: inherit; }
    button:hover { opacity: 1; }
    .bar { position: relative; height: 6px; margin-top: 5px; border-radius: 3px; background: rgba(128,128,128,.28); }
    .bar i { display: block; height: 100%; border-radius: 3px; }
    .bar b { position: absolute; top: -3px; width: 2px; height: 12px; background: currentColor; }
    .line .bar { flex: 0 1 200px; margin: 0; }
    .ok { color: #3b8fd9; } i.ok { background: #3b8fd9; }
    .warm { color: #d08a1e; } i.warm { background: #d08a1e; }
    .hot { color: #e5484d; } i.hot { background: #e5484d; }
    .stale { opacity: .55; }
    ul { margin: 6px 0 0; padding-left: 14px; font-size: 10.5px; opacity: .65; word-break: break-word; }
  `;

  function makeHost(id) {
    const host = document.createElement('div');
    host.id = id;
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style><div class="box"></div>`;
    root.addEventListener('click', onClick);
    return host;
  }
  const side = makeHost('ctn-usage-sidebar');
  const under = makeHost('ctn-usage-composer');

  // Move a host only when it isn't already in place, so our own insert can't loop the observer.
  function place(host, spot) {
    if (!spot || !spot.parent) { host.remove(); return; }
    const width = spot.parent.getBoundingClientRect().width;
    if (width > 0 && width < 150) { host.remove(); return; }       // collapsed sidebar rail
    if (spot.after) {
      if (spot.after.nextSibling !== host) spot.after.after(host);
    } else if (host.parentNode !== spot.parent || host.nextSibling !== (spot.before || null)) {
      spot.parent.insertBefore(host, spot.before || null);
    }
  }

  function mount() {
    if (!payload) return;
    place(side, sidebarSpot(side));
    place(under, composerSpot());
  }

  // ---- drawing --------------------------------------------------------------------------------
  // The tick on a bar marks how far through the window we are, to compare pace with usage.
  function bar(w, length, now) {
    const left = w.resetsAt ? w.resetsAt - now : 0;
    const tick = !w.stale && left > 0 && left < length
      ? `<b style="left:${Math.round((1 - left / length) * 100)}%"></b>` : '';
    return `<div class="bar ${w.stale ? 'stale' : ''}"><i class="${tone(w.percentage)}" style="width:${w.percentage}%"></i>${tick}</div>`;
  }
  const pct = (w) => `<span class="${tone(w.percentage)} ${w.stale ? 'stale' : ''}">${w.stale ? 'last ' : ''}${w.percentage}%</span>`;
  const left = (w, now) => (w.stale ? 'window reset' : w.resetsAt ? fmtRemaining(w.resetsAt - now) : '');
  const HOUR = 3600000;

  function row(label, w, length, now) {
    if (!w) return `<div class="row muted">${label}: no data yet</div>`;
    return `<div class="row"><div class="line"><span>${label}:</span><span class="grow">${pct(w)}</span>` +
      `<span class="muted">⏱ ${left(w, now)}</span></div>${bar(w, length, now)}</div>`;
  }

  function render() {
    if (!payload) return;
    const now = Date.now();
    const ok = payload.state === 'ok';
    const note = ok ? payload.warning : payload.message || 'No data yet.';
    const lines = showDetails ? (payload.details || []).map((l) => `<li>${esc(l)}</li>`).join('') : '';

    side.shadowRoot.querySelector('.box').innerHTML =
      `<div class="line"><span class="title">Usage · ${esc(payload.name)}</span>` +
      `<button data-act="details" title="What was checked">?</button>` +
      `<button data-act="refresh" title="Refresh usage">${busy ? '…' : '↻'}</button></div>` +
      (ok ? row('Session (5h)', payload.session, 5 * HOUR, now) + row('Weekly', payload.weekly, 7 * 24 * HOUR, now) : '') +
      (note ? `<div class="row muted">${esc(note)}</div>` : '') +
      (lines ? `<ul>${lines}</ul>` : '');

    const s = payload.session;
    under.shadowRoot.querySelector('.box').innerHTML = s
      ? `<div class="line"><span>Session:</span>${pct(s)}${bar(s, 5 * HOUR, now)}<span class="grow"></span>` +
        `<span class="muted">${s.stale ? '' : 'Reset in: '}${left(s, now)}</span></div>`
      : '<div class="muted">Session: shown after your first message</div>';
    mount();
  }

  function onClick(event) {
    const button = event.target.closest && event.target.closest('button');
    if (!button) return;
    if (button.dataset.act === 'details') { showDetails = !showDetails; render(); return; }
    if (busy) return;
    busy = true;
    render();
    chrome.runtime.sendMessage({ type: 'usageRefresh' })
      .catch(() => {})
      .finally(() => { busy = false; render(); });
  }

  function apply(next) {
    payload = next;
    render();
  }

  chrome.runtime.sendMessage({ type: 'usageGet' })
    .then((r) => { if (r && r.ok) apply(r.payload); })
    .catch(() => {});

  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.type === 'usageUpdate') apply(m.payload);
  });

  // claude.ai is a single-page app that re-renders its sidebar and composer: put the blocks back.
  new MutationObserver(() => {
    if (!payload || timer) return;
    timer = setTimeout(() => { timer = null; mount(); }, 250);
  }).observe(document.documentElement, { childList: true, subtree: true });

  setInterval(render, 30000);
})();
