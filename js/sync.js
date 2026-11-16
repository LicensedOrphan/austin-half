// Sends runs and day marks to DOS Health, once the user has linked it in Settings.
//
// Not linked: this file makes no network calls at all. Linked: runs (GPS tracks included) and day marks go to the
// user's own DOS hub over Tailscale, to the one address in the link code, and nowhere else.
//
// One sync is two steps (the hub's side is src/hub/runapp.ts in DOS):
//   1. POST { index: [{ id, stamp }], gone: [id], logs: [...] }   -> { want: [id], runs, days, skipped }
//   2. POST { runs: [...] } for the runs named in `want`, a few at a time.
// The hub compares stamps, so nothing is remembered here about what was sent: a sync that failed is simply done
// again. The one thing kept is `gone`, the runs deleted in the app, until the hub has heard about them.

const LINK = 'dosLink', GONE = 'dosGone', STATUS = 'dosSync';
/** kv keys that belong to this phone's link, not to the training data: left out of backups (js/db.js). */
export const SYNC_KEYS = [LINK, GONE, STATUS];

const FIRST_MS = 20_000, BATCH_MS = 60_000;
const RETRY_MS = [30_000, 120_000, 600_000];
const MAX_RUNS = 5, MAX_POINTS = 15_000, MAX_GONE = 500;

export const MESSAGES = {
  unreachable: 'Couldn’t reach DOS. Check that Tailscale is on; the app will keep trying.',
  key: 'DOS doesn’t know this code any more. Copy a new one in DOS: Health, Training, Link the running app.',
  site: 'DOS turned this app away. Copy a new code in DOS: Health, Training, Link the running app.',
  trouble: 'DOS had trouble keeping what was sent. The app will keep trying.',
};

// ---- The link code -----------------------------------------------------------

/**
 * Check a pasted link code and split it. The code decides where GPS tracks are sent, so only a Tailscale
 * address over https gets through (plus this computer itself, for testing). Throws an Error in plain words.
 */
export function parseLink(text) {
  const code = String(text ?? '').trim();
  if (!code) throw new Error('Paste the link code from DOS Health first.');
  let u;
  try { u = new URL(code); } catch { throw new Error('That isn’t a link code. Copy it again in DOS: Health, Training, Link the running app.'); }
  const key = u.hash.slice(1);
  if (!key) throw new Error('The code is missing its last part (after the #). Copy the whole code again.');
  const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  const tailnet = u.protocol === 'https:' && u.hostname.endsWith('.ts.net');
  if (u.username || u.password || !(local || tailnet)) throw new Error('That code doesn’t point at your DOS (an https address ending in .ts.net), so it wasn’t saved.');
  return { url: u.origin + u.pathname + u.search, key, host: u.host };
}

// ---- The stamp ---------------------------------------------------------------

// JSON with the keys in order, so the same run always gives the same text however it was put together.
function plain(v) {
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : plain(x))).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + plain(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}

function fnv1a(text, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** A short mark for this copy of a run. It changes whenever the run changes (the check-in, a longer track). */
export function stampOf(run) {
  const { points, segments, stamp, ...rest } = run;
  const text = plain(rest);
  return `${fnv1a(text, 0x811c9dc5)}${fnv1a(text, 0x01234567)}.${Array.isArray(points) ? points.length : 0}`;
}

/** Runs split into requests: five at most, and under about 15,000 GPS points (a long run goes alone). */
export function batches(runs, maxRuns = MAX_RUNS, maxPoints = MAX_POINTS) {
  const out = [];
  let cur = [], pts = 0;
  for (const r of runs) {
    const n = r.points?.length || 0;
    if (cur.length && (cur.length >= maxRuns || pts + n > maxPoints)) { out.push(cur); cur = []; pts = 0; }
    cur.push(r);
    pts += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---- The sync itself ---------------------------------------------------------

const browserTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };

/**
 * kv:      { get(key), set(key, value) }, both returning promises (the `kv` store)
 * source:  { runs(), logs() } giving what the app holds right now
 * busy:    () => true while a run is being recorded: no sync starts then
 * fetch, timers, now: swapped out in tests
 */
export function makeSync({ kv, source, fetch: fetchFn, busy = () => false, timers = browserTimers, now = () => Date.now(), onChange = () => {} }) {
  let link = null; // { url, key, host }
  let status = {}; // { lastOk, runs, days, skipped, problem, failingSince }
  let gone = [];
  let running = null, again = false, waiting = false;
  let debounce = null, retry = null, fails = 0, abort = null;
  let tried = false; // has a sync finished, one way or the other, since the app opened or the link changed
  const refused = new Map(); // run id -> stamp the hub would not keep; not sent again until the run changes

  const ready = (async () => {
    try {
      link = (await kv.get(LINK)) || null;
      gone = (await kv.get(GONE)) || [];
      status = (await kv.get(STATUS)) || {};
    } catch { /* storage trouble: behave as not linked */ }
  })();

  const keep = (key, value) => Promise.resolve().then(() => kv.set(key, value)).catch(() => {});
  const setStatus = (next) => { status = next; keep(STATUS, status); try { onChange(); } catch {} };

  async function post(l, body, ms) {
    const ctl = new AbortController();
    abort = ctl;
    const t = timers.set(() => ctl.abort(), ms);
    try {
      const r = await fetchFn(l.url, { method: 'POST', headers: { Authorization: `Bearer ${l.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      const json = await r.json().catch(() => null);
      return { status: r.status, json };
    } catch {
      return { status: 0, json: null };
    } finally {
      timers.clear(t);
      if (abort === ctl) abort = null;
    }
  }

  const failure = (res) => {
    if (res.status === 401) return { ok: false, kind: 'key', message: MESSAGES.key };
    if (res.status === 403) return { ok: false, kind: 'site', message: MESSAGES.site };
    // No answer, an answer that isn't DOS's, or Tailscale saying the hub is down: all "couldn't reach DOS".
    if (res.status === 0 || res.status === 200 || (res.status >= 502 && res.status <= 504)) return { ok: false, kind: 'unreachable', message: MESSAGES.unreachable };
    const said = typeof res.json?.error === 'string' ? res.json.error.slice(0, 200) : '';
    return { ok: false, kind: 'trouble', message: said ? `DOS said: ${said} The app will keep trying.` : MESSAGES.trouble };
  };

  // One round. Returns { ok: true, runs, days, sent, skipped } or { ok: false, kind, message }.
  async function once() {
    const l = link;
    if (!l) return { ok: false, kind: 'unlinked', message: 'Not linked.' };
    const moved = () => link !== l; // unlinked or linked again while this round was out: drop what comes back
    let runs, logs;
    try {
      runs = source.runs().map((r) => ({ run: r, stamp: stampOf(r) }));
      logs = source.logs();
    } catch { return { ok: false, kind: 'unreachable', message: MESSAGES.unreachable }; }
    const have = new Set(runs.map((x) => x.run.id));
    const sentGone = gone.filter((id) => !have.has(id)); // a deleted run that came back (a restore) is not gone

    const first = await post(l, { index: runs.map((x) => ({ id: x.run.id, stamp: x.stamp })), gone: sentGone, logs }, FIRST_MS);
    if (moved()) return { ok: false, kind: 'changed', message: '' };
    if (first.status !== 200 || !first.json || typeof first.json !== 'object') return failure(first);
    if (sentGone.length) {
      const told = new Set(sentGone);
      gone = gone.filter((id) => !told.has(id));
      keep(GONE, gone);
    }

    let last = first.json, sent = 0;
    const skipped = [];
    const want = new Set(Array.isArray(last.want) ? last.want : []);
    const send = runs.filter((x) => want.has(x.run.id) && refused.get(x.run.id) !== x.stamp);
    for (const x of runs) if (want.has(x.run.id) && refused.get(x.run.id) === x.stamp) skipped.push({ id: x.run.id, why: 'DOS could not keep this run.' });
    for (const group of batches(send.map((x) => ({ ...x.run, stamp: x.stamp })))) {
      const res = await post(l, { runs: group }, BATCH_MS);
      if (moved()) return { ok: false, kind: 'changed', message: '' };
      if (res.status !== 200 || !res.json || typeof res.json !== 'object') return failure(res);
      last = res.json;
      const bad = Array.isArray(last.skipped) ? last.skipped : [];
      for (const s of bad) { skipped.push(s); const r = group.find((g) => g.id === s.id); if (r) refused.set(r.id, r.stamp); }
      sent += group.length - bad.length;
    }
    return { ok: true, runs: last.runs ?? 0, days: last.days ?? 0, sent, skipped };
  }

  function settle(res) {
    if (res.kind === 'changed' || res.kind === 'unlinked') return;
    tried = true;
    if (res.ok) {
      fails = 0;
      setStatus({ lastOk: new Date(now()).toISOString(), runs: res.runs, days: res.days, skipped: res.skipped.length });
      return;
    }
    setStatus({ ...status, problem: res.kind, failingSince: status.failingSince || now() });
    // A code DOS doesn't know won't start working by waiting; an unreachable DOS might.
    if (res.kind === 'unreachable' || res.kind === 'trouble') {
      const wait = RETRY_MS[Math.min(fails, RETRY_MS.length - 1)];
      fails++;
      retry = timers.set(() => { retry = null; fire(); }, wait);
    }
  }

  // A sync that starts by itself (not from a Settings button) waits while a run is being recorded.
  function fire() {
    if (!link) return;
    if (busy()) { waiting = true; return; }
    waiting = false;
    start();
  }

  // Only one sync at a time; asking again while one runs makes one more afterwards.
  function start() {
    if (running) { again = true; return running; }
    if (retry != null) { timers.clear(retry); retry = null; }
    running = (async () => {
      await ready;
      let res = { ok: false, kind: 'unreachable', message: MESSAGES.unreachable };
      try {
        do {
          again = false;
          try { res = await once(); } catch { res = { ok: false, kind: 'unreachable', message: MESSAGES.unreachable }; }
        } while ((again || res.kind === 'changed') && link);
        settle(res);
      } catch { /* never throws to callers */ } finally { running = null; }
      return res;
    })();
    return running;
  }

  /** Sync soon. Calls close together (the check-in saves a day mark, then the run) make one sync. */
  function request(ms = 2000) {
    if (!link) return;
    if (debounce != null) timers.clear(debounce);
    debounce = timers.set(() => { debounce = null; fire(); }, ms);
  }

  return {
    ready,
    request,
    /** Call when the screen changes: picks up a sync that was put off while a run was being recorded. */
    nudge() { if (waiting && !busy()) request(500); },
    /** Sync now and wait for the answer (the Settings buttons). Never throws. */
    syncNow: () => ready.then(() => (link ? start() : { ok: false, kind: 'unlinked', message: 'Not linked.' })),
    /** Save a pasted link code and sync at once. Never throws: a bad code comes back as { ok: false, kind: 'code', message }. */
    async connect(code) {
      await ready;
      let next;
      try { next = parseLink(code); } catch (e) { return { ok: false, kind: 'code', message: e.message }; }
      link = next;
      fails = 0;
      tried = false;
      refused.clear();
      abort?.abort();
      await keep(LINK, link);
      setStatus({});
      return start();
    },
    /** Forget the link. Nothing is removed in DOS. */
    async unlink() {
      await ready;
      link = null;
      fails = 0;
      tried = false;
      waiting = false;
      refused.clear();
      for (const t of [debounce, retry]) if (t != null) timers.clear(t);
      debounce = retry = null;
      abort?.abort();
      await keep(LINK, null);
      setStatus({});
    },
    /** A run was deleted in the app: remember it until DOS has heard. */
    async noteGone(id) {
      await ready;
      if (!gone.includes(id)) gone = [...gone, id].slice(-MAX_GONE);
      await keep(GONE, gone);
    },
    /** For the screens: null when not linked. */
    info: () => (link ? { host: link.host, tried, ...status } : null),
  };
}

// ---- The app's one sync ------------------------------------------------------

let app = null;

/** Called once at start-up (js/app.js), after the saved runs and day marks are loaded. `kv` is db.js `settings`. */
export async function initSync({ kv, source, busy, onChange }) {
  app = makeSync({ kv, source, busy, onChange, fetch: (...a) => fetch(...a) });
  await app.ready;
  addEventListener('online', () => app.request(1000));
  addEventListener('hashchange', () => app.nudge());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) app.request(1000); });
  app.request(1500);
  return app;
}

// What the rest of the app calls. All of them are safe before start-up and when not linked.
export const requestSync = (ms) => { app?.request(ms); };
export const noteGone = (id) => (app ? app.noteGone(id) : Promise.resolve());
export const syncInfo = () => app?.info() ?? null;
export const connect = (code) => (app ? app.connect(code) : Promise.resolve({ ok: false, kind: 'code', message: 'The app is still starting. Try again.' }));
export const unlink = () => (app ? app.unlink() : Promise.resolve());
export const syncNow = () => (app ? app.syncNow() : Promise.resolve({ ok: false, kind: 'unlinked', message: 'Not linked.' }));
