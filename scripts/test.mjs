// Unit tests for the usage logic and the stream watcher. No browser needed.
// Run: node scripts/test.mjs
import { readFileSync, mkdtempSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ext = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');

// usage-core.js is a plain ES module; copy it to .mjs so Node loads it as ESM whatever the folder says.
const dir = mkdtempSync(join(tmpdir(), 'ctn-test-'));
copyFileSync(join(ext, 'usage-core.js'), join(dir, 'usage-core.mjs'));
const core = await import(pathToFileURL(join(dir, 'usage-core.mjs')).href);

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n${e.stack}`); process.exitCode = 1; }
};

const NOW = Date.parse('2026-12-21T12:00:00Z');
const ISO = (ms) => new Date(ms).toISOString();

console.log('usage-core');

await test('parses the limits[] shape (session, weekly, sonnet)', () => {
  const r = core.parseUsage({
    limits: [
      { kind: 'session', percent: 37, resets_at: ISO(NOW + 3600e3) },
      { kind: 'weekly_all', percent: 16, resets_at: ISO(NOW + 2 * 86400e3) },
      { kind: 'weekly_scoped', percent: 9, resets_at: ISO(NOW + 86400e3), scope: { model: { display_name: 'Sonnet' } } }
    ]
  });
  assert.equal(r.session.percentage, 37);
  assert.equal(r.session.resetsAt, NOW + 3600e3);
  assert.equal(r.weekly.percentage, 16);
  assert.equal(r.sonnetWeekly.percentage, 9);
  assert.equal(r.opusWeekly, null);
});

await test('free plan: empty /usage gives no windows (no crash)', () => {
  const r = core.parseUsage({ limits: [], five_hour: null, seven_day: null });
  assert.deepEqual(r, { session: null, weekly: null, sonnetWeekly: null, opusWeekly: null });
});

await test('parses the legacy five_hour / seven_day shape', () => {
  const r = core.parseUsage({ five_hour: { utilization: 55, resets_at: ISO(NOW + 1e6) }, seven_day: null });
  assert.equal(r.session.percentage, 55);
  assert.equal(r.weekly, null);
});

await test('clamps out-of-range and rejects non-numeric percentages', () => {
  assert.equal(core.makeLimit(150, null).percentage, 100);
  assert.equal(core.makeLimit(-4, null).percentage, 0);
  assert.equal(core.makeLimit('abc', null), null);
  assert.equal(core.makeLimit(undefined, null), null);
});

await test('stream windows: fraction -> percent, unix seconds -> ms, exceeded wins', () => {
  const r = core.parseStreamLimits({ windows: {
    '5h': { status: 'within_limit', resets_at: 1787417400, utilization: 0.37 },
    '7d': { status: 'exceeded_limit', resets_at: 1787860800, utilization: 0.98 }
  } });
  assert.equal(r.session.percentage, 37);
  assert.equal(r.session.resetsAt, 1787417400 * 1000);
  assert.equal(r.weekly.percentage, 100);
});

await test('same window: a lower figure is ignored (rounding tick-back)', () => {
  const prev = { percentage: 37, resetsAt: NOW + 3600e3 };
  assert.equal(core.mergeWindow(prev, { percentage: 36, resetsAt: NOW + 3600e3 + 1000 }).percentage, 37);
});

await test('genuine reset: new window with a lower figure is accepted', () => {
  const prev = { percentage: 98, resetsAt: NOW + 1000 };
  const next = { percentage: 2, resetsAt: NOW + 5 * 3600e3 };
  assert.equal(core.mergeWindow(prev, next).percentage, 2);
});

await test('/usage value wins over stream while its window is live', () => {
  let u = core.applyStreamUsage(undefined, { session: { percentage: 20, resetsAt: NOW + 3600e3 } }, NOW);
  u = core.applyApiUsage(u, core.parseUsage({ limits: [{ kind: 'session', percent: 45, resets_at: ISO(NOW + 3600e3) }] }), 'org-1', NOW);
  assert.equal(core.buildDisplay(u, NOW).session.percentage, 45);
  assert.equal(core.buildDisplay(u, NOW).session.source, 'usage');
});

await test('free plan: /usage has no session, so the stream value shows', () => {
  let u = core.applyApiUsage(undefined, core.parseUsage({ limits: [] }), 'org-1', NOW);
  u = core.applyStreamUsage(u, { session: { percentage: 61, resetsAt: NOW + 2 * 3600e3 } }, NOW);
  const d = core.buildDisplay(u, NOW);
  assert.equal(d.session.percentage, 61);
  assert.equal(d.session.source, 'stream');
  assert.equal(d.weekly, null);
});

await test('an expired window keeps its last figure, flagged stale', () => {
  const u = core.applyStreamUsage(undefined, { session: { percentage: 90, resetsAt: NOW - 1000 } }, NOW - 5000);
  const w = core.buildDisplay(u, NOW).session;
  assert.equal(w.percentage, 90);
  assert.equal(w.stale, true);
});

await test('a live window beats a stale one from the other source', () => {
  let u = core.applyStreamUsage(undefined, { session: { percentage: 90, resetsAt: NOW - 1000 } }, NOW - 5000);
  u = core.applyApiUsage(u, core.parseUsage({ limits: [{ kind: 'session', percent: 3, resets_at: ISO(NOW + 3600e3) }] }), 'org-1', NOW);
  const w = core.buildDisplay(u, NOW).session;
  assert.equal(w.percentage, 3);
  assert.equal(w.stale, undefined);
});

await test('explain: pending, empty (free plan), ok, login, html error', () => {
  assert.equal(core.explain(undefined, NOW).state, 'pending');

  const empty = core.applyApiUsage(undefined, core.parseUsage({ limits: [] }), 'org-1', NOW, { status: 200, body: 'json', windows: [] });
  const e = core.explain(empty, NOW);
  assert.equal(e.state, 'empty');
  assert.match(e.message, /free account/);
  assert.ok(e.details.some((l) => l.includes('windows reported: none')));

  const ok = core.applyApiUsage(undefined, core.parseUsage({ limits: [{ kind: 'weekly_all', percent: 16, resets_at: ISO(NOW + 86400e3) }] }), 'org-1', NOW);
  assert.equal(core.explain(ok, NOW).state, 'ok');

  assert.equal(core.explain(core.applyError(undefined, 'login', null, NOW), NOW).state, 'login');

  const html = core.explain(core.applyError(undefined, 'unavailable', 'org-1', NOW, { status: 403, body: 'html' }), NOW);
  assert.equal(html.state, 'error');
  assert.match(html.message, /web page/);
});

await test('explain: a failed refresh keeps the figures and adds a warning', () => {
  let u = core.applyApiUsage(undefined, core.parseUsage({ limits: [{ kind: 'session', percent: 40, resets_at: ISO(NOW + 3600e3) }] }), 'org-1', NOW);
  u = core.applyError(u, 'unavailable', 'org-1', NOW + 1000, { status: 500, body: 'json' });
  const e = core.explain(u, NOW);
  assert.equal(e.state, 'ok');
  assert.match(e.warning, /HTTP 500/);
  assert.equal(core.buildDisplay(u, NOW).session.percentage, 40);
});

await test('describeShape sketches structure without exposing values', () => {
  const shape = core.describeShape({ limits: [], five_hour: null, seven_day: { utilization: 55 }, tier: 'x' });
  assert.equal(shape, 'limits:[0] five_hour:null seven_day:{} tier:string');
  assert.equal(core.describeShape(null), 'none');
});

await test('errors are recorded and cleared by the next success', () => {
  let u = core.applyError(undefined, 'login', 'org-1', NOW);
  assert.equal(core.buildDisplay(u, NOW).error, 'login');
  u = core.applyApiUsage(u, core.parseUsage({ limits: [] }), 'org-1', NOW);
  assert.equal(core.buildDisplay(u, NOW).error, null);
});

await test('fmtRemaining reads naturally at each scale', () => {
  assert.equal(core.fmtRemaining(45 * 60e3), '45m');
  assert.equal(core.fmtRemaining((3 * 60 + 58) * 60e3), '3h 58m');
  assert.equal(core.fmtRemaining((2 * 24 + 11) * 3600e3), '2d 11h');
  assert.equal(core.fmtRemaining(-5), 'now');
});

console.log('usage-watcher (run against a fake completion stream)');

const sse = [
  'event: message_start', 'data: {"type":"message_start","message":{"uuid":"m1"}}', '',
  'event: content_block_delta', 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}', '',
  'event: message_limit',
  'data: {"type":"message_limit","message_limit":{"windows":{"5h":{"status":"within_limit","resets_at":1787417400,"utilization":0.37},"7d":{"status":"within_limit","resets_at":1787860800,"utilization":0.04}}}}     ',
  '',
  'event: message_stop', 'data: {"type":"message_stop"}', ''
].join('\n');

function loadWatcher({ inContainer, fetchImpl }) {
  const posted = [];
  const sandbox = {
    location: { href: 'https://claude.ai/chat/abc' },
    performance: { getEntriesByType: () => (inContainer ? [{ serverTiming: [{ name: 'ctn', description: 'c3.0' }] }] : [{ serverTiming: [] }]) },
    postMessage: (m) => posted.push(m),
    URL, TextDecoder, console
  };
  sandbox.window = sandbox;
  sandbox.fetch = fetchImpl;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(join(ext, 'usage-watcher.js'), 'utf8'), sandbox);
  return { sandbox, posted };
}

const waitFor = async (pred, ms = 1000) => {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
};

const COMPLETION = 'https://claude.ai/api/organizations/org-1/chat_conversations/conv-1/completion';

await test('reads message_limit from a stream and posts both windows', async () => {
  const original = async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
  const { sandbox, posted } = loadWatcher({ inContainer: true, fetchImpl: original });
  const res = await sandbox.fetch(COMPLETION, { method: 'POST' });
  const text = await res.text();   // the page still gets the full stream
  assert.ok(text.includes('message_stop'), 'page stream must be untouched');
  await waitFor(() => posted.length > 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'streamUsage');
  assert.equal(posted[0].orgId, 'org-1');
  assert.equal(posted[0].session.percentage, 37);
  assert.equal(posted[0].weekly.percentage, 4);
});

await test('a refused send (JSON error carrying the same payload) still reports usage', async () => {
  const inner = JSON.stringify({ windows: { '5h': { status: 'exceeded_limit', resets_at: 1787417400, utilization: 0.98 } } });
  const original = async () => new Response(JSON.stringify({ error: { message: inner } }),
    { status: 429, headers: { 'content-type': 'application/json' } });
  const { sandbox, posted } = loadWatcher({ inContainer: true, fetchImpl: original });
  await sandbox.fetch(COMPLETION, { method: 'POST' });
  await waitFor(() => posted.length > 0);
  assert.equal(posted[0].session.percentage, 100);
});

await test('outside a container the fetch is not wrapped at all', () => {
  const original = async () => new Response('');
  const { sandbox } = loadWatcher({ inContainer: false, fetchImpl: original });
  assert.equal(sandbox.fetch, original);
});

await test('non-completion requests pass through untouched', async () => {
  const original = async () => new Response('{}', { headers: { 'content-type': 'application/json' } });
  const { sandbox, posted } = loadWatcher({ inContainer: true, fetchImpl: original });
  await sandbox.fetch('https://claude.ai/api/organizations/org-1/usage', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(posted.length, 0);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
