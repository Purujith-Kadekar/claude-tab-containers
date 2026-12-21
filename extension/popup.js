// popup.js - UI only. Talks to background.js through runtime messages (local, no network).
import { fmtRemaining, fmtAgo, tone } from './usage-core.js';

const $ = (s) => document.querySelector(s);
const send = (m) => chrome.runtime.sendMessage(m);

function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}

// One window's bar and figures. A stale window (reset since we last heard) is dimmed and says so.
function windowBlock(label, w, now) {
  if (!w) return el('div', { className: 'note', textContent: `${label}: no data` });
  const t = tone(w.percentage);
  const reset = w.stale ? 'window reset: next message starts a new one' : (w.resetsAt ? `resets in ${fmtRemaining(w.resetsAt - now)}` : '');
  const head = el('div', { className: 'urow' },
    el('span', { className: 'ulabel', textContent: label }),
    el('span', { className: `upct ${t}`, textContent: w.stale ? `last seen ${w.percentage}%` : `${w.percentage}%` }),
    el('span', { className: 'ureset', textContent: reset }));
  const fill = el('i', { className: `fill ${t}` });
  fill.style.width = `${w.percentage}%`;
  const box = el('div', { className: 'uwin' }, head, el('div', { className: 'bar' }, fill));
  if (w.stale) box.classList.add('stale');
  if (w.source === 'stream' && !w.stale) box.append(el('div', { className: 'note', textContent: 'from your last message' }));
  return box;
}

// Bars when there is something to draw, otherwise the reason there isn't. Details lists what the
// last refresh did, so a failure can be understood (or reported) without guessing.
function usageBlock(u, now) {
  const box = el('div', { className: 'usage' });
  if (u.state === 'ok') {
    box.append(windowBlock('Session (5h)', u.session, now), windowBlock('Weekly', u.weekly, now));
    if (u.warning) box.append(el('div', { className: 'note warn', textContent: u.warning }));
  } else {
    box.append(el('div', { className: 'note', textContent: u.message || 'No data yet.' }));
  }
  if (u.updatedAt) box.append(el('div', { className: 'note', textContent: `updated ${fmtAgo(u.updatedAt, now)}` }));
  if (u.details && u.details.length) {
    box.append(el('details', { className: 'dbox' },
      el('summary', { textContent: 'Details' }),
      el('ul', {}, ...u.details.map((l) => el('li', { textContent: l })))));
  }
  return box;
}

async function render() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const res = await send({ type: 'list', tabId: tab && tab.id });
  const list = $('#list');
  list.replaceChildren();
  const now = Date.now();

  const cur = res.containers.find((c) => c.id === res.currentCid);
  $('#current').textContent = cur ? `This tab is in: ${cur.name}` : 'This tab is not in a container';

  const auto = $('#auto');
  auto.checked = res.autoImport;
  auto.onchange = () => send({ type: 'setAutoImport', value: auto.checked });

  const restore = $('#restore');
  restore.checked = res.restoreOnStartup;
  restore.onchange = () => send({ type: 'setRestoreOnStartup', value: restore.checked });

  const openAll = $('#openAll');
  const signedIn = res.containers.filter((c) => c.cookies > 0 && c.tabs === 0).length;
  openAll.disabled = signedIn === 0;
  openAll.textContent = signedIn ? `Open all signed-in (${signedIn})` : 'All signed-in containers are open';
  openAll.onclick = async () => { openAll.textContent = 'Opening…'; await send({ type: 'openAll' }); window.close(); };

  for (const c of res.containers) {
    const li = el('li');
    if (c.id === res.currentCid) li.classList.add('active');

    const dot = el('span', { className: 'dot' });
    dot.style.setProperty('--c', c.color);

    const name = el('input', { value: c.name, maxLength: 32, title: 'Rename container' });
    name.addEventListener('change', async () => { await send({ type: 'rename', cid: c.id, name: name.value }); render(); });

    const meta = el('div', { className: 'meta', textContent: `${c.tabs} tab(s) · ${c.cookies} cookies stored` });

    // With no open tab nothing can be fetched, but the last known figures are still worth showing.
    const usageNote = (c.tabs === 0 && c.usage.state !== 'ok')
      ? el('div', { className: 'note', textContent: 'Open this container to load usage.' })
      : usageBlock(c.usage, now);
    if (c.tabs === 0 && c.usage.state === 'ok') {
      usageNote.append(el('div', { className: 'note warn', textContent: 'No open tab: these figures may be out of date.' }));
    }

    const open = el('button', { textContent: 'Open new tab' });
    open.addEventListener('click', async () => { await send({ type: 'open', cid: c.id }); window.close(); });

    const refresh = el('button', { textContent: 'Refresh usage' });
    refresh.addEventListener('click', async () => {
      const r = await send({ type: 'refreshUsage', cid: c.id });
      refresh.textContent = r.ok ? 'Refreshed' : 'Open a tab first';
      setTimeout(render, 1200);
    });

    const bind = el('button', { textContent: c.id === res.currentCid ? 'Unbind tab' : 'Use this tab' });
    bind.disabled = !tab;
    bind.addEventListener('click', async () => {
      await send(c.id === res.currentCid ? { type: 'unbind', tabId: tab.id } : { type: 'bind', cid: c.id, tabId: tab.id });
      render();
    });

    const imp = el('button', { textContent: 'Import Google', title: "Copy this browser's signed-in Google accounts into the container" });
    imp.addEventListener('click', async () => {
      const r = await send({ type: 'importGoogle', cid: c.id });
      imp.textContent = `Imported ${r.imported}`;
      setTimeout(render, 1500);
    });

    const reset = el('button', { className: 'danger', textContent: 'Reset' });
    let armed = false;
    reset.addEventListener('click', async () => {
      if (!armed) { armed = true; reset.classList.add('armed'); reset.textContent = 'Really wipe?'; setTimeout(render, 3000); return; }
      await send({ type: 'reset', cid: c.id });
      render();
    });

    li.append(dot, name, el('span'), meta, usageNote,
      el('div', { className: 'btns' }, open, refresh, bind, imp, reset));
    list.append(li);
  }
}
render();
