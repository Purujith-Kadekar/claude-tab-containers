// usage-core.js
// Pure usage logic: no chrome.* APIs, no DOM. Shared by background.js and popup.js and unit-tested
// by scripts/test.mjs. Written from scratch against the response shapes that claude.ai returns.
//
// Two sources feed a container's numbers:
//   api    - GET /api/organizations/<org>/usage?pace=1, fetched from the container's claude.ai tab.
//            Authoritative when present. On the free plan it often omits the 5-hour session.
//   stream - the `message_limit` event at the end of a chat completion stream (usage-watcher.js).
//            Fills the gaps, and is the only source of the free plan's session figure.

export const WINDOW_KEYS = ['session', 'weekly', 'sonnetWeekly', 'opusWeekly'];

// A "same window" reset time within this slack is treated as the same window (see mergeWindow).
const SAME_WINDOW_MS = 2 * 60 * 1000;

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const clampPct = (n) => (isNum(n) ? Math.max(0, Math.min(100, Math.round(n))) : null);
const isoToMs = (iso) => {
  const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

// A normalised window: { percentage: 0-100 integer, resetsAt: epoch ms | null }, or null.
export function makeLimit(percentage, resetsAt) {
  const p = clampPct(percentage);
  if (p === null) return null;
  return { percentage: p, resetsAt: isNum(resetsAt) ? resetsAt : null };
}

// GET /usage response -> { session, weekly, sonnetWeekly, opusWeekly }.
// Current shape: `limits: [{ kind, percent, resets_at (ISO), scope }]`.
// Older shape: `five_hour`, `seven_day`, ... with `utilization` and `resets_at`.
export function parseUsage(json) {
  const out = { session: null, weekly: null, sonnetWeekly: null, opusWeekly: null };
  if (!json || typeof json !== 'object') return out;

  if (Array.isArray(json.limits) && json.limits.length > 0) {
    for (const entry of json.limits) {
      if (!entry || typeof entry !== 'object') continue;
      const value = makeLimit(entry.percent, isoToMs(entry.resets_at));
      if (!value) continue;
      if (entry.kind === 'session') out.session = value;
      else if (entry.kind === 'weekly_all') out.weekly = value;
      else if (entry.kind === 'weekly_scoped') {
        const model = String(entry.scope?.model?.display_name || '').toLowerCase();
        if (model.includes('sonnet')) out.sonnetWeekly = value;
        else if (model.includes('opus')) out.opusWeekly = value;
      }
    }
    return out;
  }

  const legacy = (o) => (o ? makeLimit(o.utilization, isoToMs(o.resets_at)) : null);
  out.session = legacy(json.five_hour);
  out.weekly = legacy(json.seven_day);
  out.sonnetWeekly = legacy(json.seven_day_sonnet);
  out.opusWeekly = legacy(json.seven_day_opus);
  return out;
}

// One window of a completion stream's `message_limit.windows` map.
// Here utilization is a 0-1 fraction and resets_at is unix SECONDS.
export function parseStreamWindow(win) {
  if (!win || !isNum(win.utilization) || !isNum(win.resets_at)) return null;
  // A window that has bound can still report 0.98, so trust the status over the number.
  const percentage = win.status === 'exceeded_limit' ? 100 : Math.round(win.utilization * 100);
  return makeLimit(percentage, win.resets_at * 1000);
}

// message_limit payload -> the two windows the stream carries.
export function parseStreamLimits(messageLimit) {
  const windows = messageLimit?.windows;
  return {
    session: parseStreamWindow(windows?.['5h']),
    weekly: parseStreamWindow(windows?.['7d'])
  };
}

// A newer figure replaces the old one, with one exception. Within the same window, a figure that
// went DOWN is ignored: the two sides round independently and can tick back by a point. A genuine
// reset brings a new reset time, which is far outside the slack, so it is accepted.
export function mergeWindow(previous, incoming) {
  if (!incoming) return previous || null;
  if (!previous) return incoming;
  const sameWindow = isNum(previous.resetsAt) && isNum(incoming.resetsAt) &&
    Math.abs(previous.resetsAt - incoming.resetsAt) < SAME_WINDOW_MS;
  return sameWindow && incoming.percentage < previous.percentage ? previous : incoming;
}

// Store a fresh /usage result. A null window means "not reported", and it is stored as null so the
// stream fallback below can take over. Errors are cleared on success.
export function applyApiUsage(prev, parsed, orgId, now) {
  return {
    ...(prev || {}),
    api: parsed,
    orgId: orgId || prev?.orgId || null,
    updatedAt: now,
    error: null
  };
}

// Store the windows from a completion stream. Only the stream's own windows are merged.
export function applyStreamUsage(prev, incoming, now) {
  const base = prev || {};
  const session = makeLimit(incoming?.session?.percentage, incoming?.session?.resetsAt);
  const weekly = makeLimit(incoming?.weekly?.percentage, incoming?.weekly?.resetsAt);
  if (!session && !weekly) return base;
  const stream = base.stream || {};
  return {
    ...base,
    stream: {
      session: mergeWindow(stream.session, session),
      weekly: mergeWindow(stream.weekly, weekly)
    },
    orgId: incoming?.orgId || base.orgId || null,
    updatedAt: now,
    error: null
  };
}

export function applyError(prev, code, orgId, now) {
  return { ...(prev || {}), error: code, orgId: orgId || prev?.orgId || null, errorAt: now };
}

// The figure to show for one window. A /usage value wins while its window is live. Otherwise the
// stream value, if it is live. A window whose reset time has passed shows nothing, since its true
// figure is unknown until the next refresh.
export function pickWindow(usage, key, now) {
  const api = usage?.api?.[key];
  if (api && (api.resetsAt === null || api.resetsAt > now)) return { ...api, source: 'usage' };
  const stream = usage?.stream?.[key];
  if (stream && stream.resetsAt > now) return { ...stream, source: 'stream' };
  return null;
}

// Everything the UI needs, as plain data.
export function buildDisplay(usage, now) {
  const out = { updatedAt: usage?.updatedAt ?? null, error: usage?.error ?? null };
  for (const key of WINDOW_KEYS) out[key] = pickWindow(usage, key, now);
  return out;
}

// "3h 12m", "2d 11h", "45m". Used by the popup. usage-ui.js carries its own copy because content
// scripts cannot import modules.
export function fmtRemaining(ms) {
  if (ms <= 0) return 'now';
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${minutes % 60}m`;
  return `${Math.max(minutes, 1)}m`;
}

export function fmtAgo(ts, now) {
  if (!ts) return 'never';
  const minutes = Math.floor((now - ts) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ago`;
}

// Colour band for a percentage. Used for bars and numbers.
export function tone(percentage) {
  return percentage >= 90 ? 'hot' : percentage >= 70 ? 'warm' : 'ok';
}
