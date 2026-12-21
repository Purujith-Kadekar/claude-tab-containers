// usage-ui.js  (ISOLATED world, document_idle, top frame, claude.ai only)
// A small floating panel, bottom-left, with the Session (5h) and Weekly bars for THIS tab's
// container. It is drawn only when the background says the tab belongs to a container, so normal
// claude.ai tabs get nothing. Shadow DOM keeps claude.ai's CSS away from it, and vice versa.
(() => {
  'use strict';
  if (window.top !== window) return;

  let host = null;
  let payload = null;     // last usage payload from the background
  let collapsed = false;
  let busy = false;
  let showDetails = false;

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

  const STYLE = `
    .wrap { position: fixed; left: 12px; bottom: 12px; z-index: 2147483000; width: 248px;
      background: #1f1f1f; color: #e8e8e8; border: 1px solid #3a3a3a; border-radius: 10px;
      padding: 9px 11px; font: 12px/1.35 system-ui, -apple-system, sans-serif;
      box-shadow: 0 4px 16px rgba(0,0,0,.35); }
    .head { display: flex; align-items: center; gap: 6px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
    .name { flex: 1; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ico { background: none; border: 0; color: #aaa; cursor: pointer; font-size: 14px; padding: 0 3px; }
    .ico:hover { color: #fff; }
    .body { margin-top: 8px; }
    .row { display: grid; grid-template-columns: 1fr auto; gap: 0 8px; align-items: baseline; margin-top: 6px; }
    .label { color: #bbb; }
    .pct { font-weight: 600; }
    .reset { grid-column: 1 / 3; color: #888; font-size: 11px; }
    .none { color: #888; margin-top: 6px; }
    .bar { height: 5px; background: #333; border-radius: 3px; margin-top: 4px; overflow: hidden; }
    .bar i { display: block; height: 100%; border-radius: 3px; }
    .ok { color: #5aa9e6; } .bar i.ok { background: #5aa9e6; }
    .warm { color: #e6a23c; } .bar i.warm { background: #e6a23c; }
    .hot { color: #e5484d; } .bar i.hot { background: #e5484d; }
    .foot { color: #777; font-size: 11px; margin-top: 8px; }
    .stale { opacity: .55; }
    .msg { color: #bbb; margin-top: 6px; }
    .warn { color: #e6a23c; font-size: 11px; margin-top: 6px; }
    .details { color: #888; font-size: 10.5px; margin-top: 6px; padding-left: 12px; }
    .details li { margin: 1px 0; word-break: break-word; }
  `;

  function ensureHost() {
    if (host) return;
    host = document.createElement('div');
    host.id = 'ctn-usage-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style><div class="wrap"></div>`;
    root.addEventListener('click', onClick);
    document.documentElement.append(host);
  }

  function row(label, w, now) {
    if (!w) return `<div class="row"><span class="label">${label}</span><span class="none">no data</span></div>`;
    const t = tone(w.percentage);
    const reset = w.stale
      ? 'window reset: next message starts a new one'
      : (w.resetsAt ? `resets in ${fmtRemaining(w.resetsAt - now)}` : '');
    const pct = w.stale ? `last seen ${w.percentage}%` : `${w.percentage}%`;
    return `<div class="row ${w.stale ? 'stale' : ''}"><span class="label">${label}</span>` +
      `<span class="pct ${t}">${pct}</span><span class="reset">${reset}</span></div>` +
      `<div class="bar ${w.stale ? 'stale' : ''}"><i class="${t}" style="width:${w.percentage}%"></i></div>`;
  }

  function render() {
    if (!payload) return;
    ensureHost();
    const now = Date.now();

    let body;
    if (payload.state === 'ok') {
      body = row('Session (5h)', payload.session, now) + row('Weekly', payload.weekly, now) +
        (payload.warning ? `<div class="warn">${esc(payload.warning)}</div>` : '');
    } else {
      body = `<div class="msg">${esc(payload.message || 'No data yet.')}</div>`;
    }
    const lines = (payload.details || []).map((l) => `<li>${esc(l)}</li>`).join('');
    const details = showDetails && lines ? `<ul class="details">${lines}</ul>` : '';
    const foot = payload.updatedAt ? `updated ${fmtAgo(payload.updatedAt, now)}` : 'not loaded yet';

    host.shadowRoot.querySelector('.wrap').innerHTML = `
      <div class="head">
        <span class="dot" style="background:${esc(payload.color)}"></span>
        <span class="name">${esc(payload.name)}</span>
        <button class="ico" data-act="details" title="Show what was checked">?</button>
        <button class="ico" data-act="refresh" title="Refresh usage">${busy ? '…' : '↻'}</button>
        <button class="ico" data-act="toggle" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '▸' : '▾'}</button>
      </div>
      ${collapsed ? '' : `<div class="body">${body}${details}<div class="foot">${esc(foot)}</div></div>`}`;
  }

  function onClick(event) {
    const button = event.target.closest && event.target.closest('button');
    if (!button) return;
    if (button.dataset.act === 'toggle') {
      collapsed = !collapsed;
      render();
    } else if (button.dataset.act === 'details') {
      showDetails = !showDetails;
      render();
    } else if (button.dataset.act === 'refresh' && !busy) {
      busy = true;
      render();
      chrome.runtime.sendMessage({ type: 'usageRefresh' })
        .catch(() => {})
        .finally(() => { busy = false; render(); });
    }
  }

  function apply(next) {
    payload = next;
    if (payload) render();
  }

  chrome.runtime.sendMessage({ type: 'usageGet' })
    .then((r) => { if (r && r.ok) apply(r.payload); })
    .catch(() => {});

  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.type === 'usageUpdate') apply(m.payload);
  });

  // Keep the countdowns and "updated N ago" current without waiting for a refresh.
  setInterval(() => { if (payload) render(); }, 30000);
})();
