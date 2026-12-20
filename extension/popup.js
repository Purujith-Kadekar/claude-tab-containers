// popup.js - UI only. Talks to background.js through runtime messages (local, no network).

const $ = (s) => document.querySelector(s);
const send = (m) => chrome.runtime.sendMessage(m);

function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}

async function render() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const res = await send({ type: 'list', tabId: tab && tab.id });
  const list = $('#list');
  list.replaceChildren();

  const cur = res.containers.find((c) => c.id === res.currentCid);
  $('#current').textContent = cur ? `This tab is in: ${cur.name}` : 'This tab is not in a container';

  const auto = $('#auto');
  auto.checked = res.autoImport;
  auto.onchange = () => send({ type: 'setAutoImport', value: auto.checked });

  for (const c of res.containers) {
    const li = el('li');
    if (c.id === res.currentCid) li.classList.add('active');

    const dot = el('span', { className: 'dot' });
    dot.style.setProperty('--c', c.color);

    const name = el('input', { value: c.name, maxLength: 32, title: 'Rename container' });
    name.addEventListener('change', async () => { await send({ type: 'rename', cid: c.id, name: name.value }); render(); });

    const meta = el('div', { className: 'meta', textContent: `${c.tabs} tab(s) · ${c.cookies} cookies stored` });

    const open = el('button', { textContent: 'Open new tab' });
    open.addEventListener('click', async () => { await send({ type: 'open', cid: c.id }); window.close(); });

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

    li.append(dot, name, el('span'), meta, el('div', { className: 'btns' }, open, bind, imp, reset));
    list.append(li);
  }
}
render();
