import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLink, stampOf, batches, makeSync, MESSAGES, SYNC_KEYS } from '../js/sync.js';

// Made-up address and key: the repo is public, so never a real hub or a real code.
const URL_ = 'https://example.ts.net/api/health/runapp/sync';
const CODE = `${URL_}#made-up-key`;

// ---- the link code -----------------------------------------------------------

test('a link code splits into the address to send to and the key', () => {
  assert.deepEqual(parseLink(`  ${CODE}\n`), { url: URL_, key: 'made-up-key', host: 'example.ts.net' });
  assert.equal(parseLink('http://localhost:4896/api/health/runapp/sync#k').url, 'http://localhost:4896/api/health/runapp/sync');
  assert.equal(parseLink('http://127.0.0.1:4896/api/health/runapp/sync#k').host, '127.0.0.1:4896');
});

test('anything that is not a Tailscale https address is refused, in plain words', () => {
  const bad = [
    '', '   ', 'hello', 'made-up-key',
    URL_, `${URL_}#`, // no key
    'http://example.ts.net/api/health/runapp/sync#k', // not https
    'https://example.com/api/health/runapp/sync#k',
    'https://example.ts.net.evil.com/sync#k',
    'https://evil.com/example.ts.net#k',
    'https://evilts.net/sync#k',
    'https://ts.net/sync#k',
    'https://user:pass@example.ts.net/sync#k',
    'http://192.168.1.5:4896/sync#k',
    'https://localhost.evil.com/sync#k',
    'javascript:alert(1)#k',
  ];
  for (const code of bad) {
    assert.throws(() => parseLink(code), (e) => e instanceof Error && e.message.length > 10 && !/undefined|TypeError/.test(e.message), `should refuse ${JSON.stringify(code)}`);
  }
});

// ---- the stamp ---------------------------------------------------------------

const gps = () => ({
  id: 'r-1763200000000', date: '2026-11-15', startedAt: 1763200000000, title: '4 mi easy', miles: 4.02, seconds: 2520,
  points: [[30.2672, -97.7431, 1, 150, 5], [30.2673, -97.7431, 2, null, 6]], segments: [[0, 1]], splits: [630, 1262], gaps: [],
  elevGainFt: null, steps: [{ label: '4 mi easy', effort: 'easy', miles: 4.02, seconds: 2520 }], timeTrialSeconds: undefined,
});
const typed = () => ({ id: 'm-1763100000000', kind: 'run', date: '2026-11-14', startedAt: 1763100000000, manual: true, miles: 3, seconds: 1880, title: '3 mi easy', points: [], splits: [] });
const walk = () => ({ id: 'seed-2026-11-07-walk', kind: 'walk', date: '2026-11-07', startedAt: 1762500000000, manual: true, miles: 11, seconds: null, title: 'Town Lake loop walk', points: [], splits: [] });

test('the stamp changes when the run changes, and not when it does not', () => {
  const a = stampOf(gps());
  assert.equal(a, stampOf(gps()), 'same run, same stamp');
  assert.ok(a.length <= 64 && a.length >= 10);
  // the same run read back with its fields in another order, or already carrying a stamp
  const g = gps();
  const shuffled = Object.fromEntries(Object.entries(g).reverse());
  assert.equal(stampOf(shuffled), a);
  assert.equal(stampOf({ ...g, stamp: 'old' }), a);
  // the check-in adds effort, legs and a note
  assert.notEqual(stampOf({ ...g, rpe: 4 }), a);
  assert.notEqual(stampOf({ ...g, rpe: 4, legs: 'fresh' }), stampOf({ ...g, rpe: 4 }));
  assert.notEqual(stampOf({ ...g, note: 'Cool morning' }), a);
  assert.notEqual(stampOf({ ...g, miles: 4.03 }), a);
  assert.notEqual(stampOf({ ...g, steps: [{ ...g.steps[0], seconds: 2521 }] }), a);
  // a longer track
  assert.notEqual(stampOf({ ...g, points: [...g.points, [30.2674, -97.7431, 3, null, 5]] }), a);
  assert.notEqual(stampOf(typed()), stampOf(walk()));
});

test('runs go in small requests: five at most, under about 15,000 GPS points', () => {
  const run = (id, n) => ({ id, points: new Array(n).fill(0) });
  const ids = (b) => b.map((g) => g.map((r) => r.id));
  assert.deepEqual(batches([]), []);
  assert.deepEqual(ids(batches(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => run(id, 0)))), [['a', 'b', 'c', 'd', 'e'], ['f', 'g']]);
  assert.deepEqual(ids(batches([run('a', 10_000), run('b', 4_000), run('c', 2_000), run('d', 20_000), run('e', 1)])), [['a', 'b'], ['c'], ['d'], ['e']]);
});

// ---- the sync, against a pretend DOS -------------------------------------------

const tick = () => new Promise((r) => setTimeout(r, 5));

function rig({ linked = true, runs = [gps(), typed(), walk()], logs = [{ date: '2026-11-15', status: 'done', runId: 'r-1763200000000' }] } = {}) {
  const store = new Map(linked ? [['dosLink', parseLink(CODE)]] : []);
  const kv = { get: async (k) => store.get(k), set: async (k, v) => { store.set(k, v); } };
  const calls = [];
  const hub = { have: new Map(), days: 0, down: false, status: 200, reject: new Set(), failRuns: false, hold: null };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.Authorization, type: init.headers['Content-Type'], method: init.method, body });
    if (hub.hold) await hub.hold;
    if (hub.down || (hub.failRuns && body.runs)) throw new TypeError('Load failed');
    if (hub.status !== 200) return { status: hub.status, json: async () => ({ error: 'no' }) };
    const skipped = [];
    for (const r of body.runs || []) { if (hub.reject.has(r.id)) skipped.push({ id: r.id, why: 'A run needs the day it was for.' }); else hub.have.set(r.id, r.stamp); }
    for (const id of body.gone || []) hub.have.delete(id);
    const want = (body.index || []).filter((e) => hub.have.get(e.id) !== e.stamp).map((e) => e.id);
    if (body.logs) hub.days = body.logs.length;
    return { status: 200, json: async () => ({ want, runs: hub.have.size, days: hub.days, skipped }) };
  };
  // pretend clock: timers fire only when the test says so
  const pending = new Map();
  let nextId = 1;
  const timers = { set: (fn, ms) => { pending.set(nextId, { fn, ms }); return nextId++; }, clear: (id) => { pending.delete(id); } };
  const waits = () => [...pending.values()].map((t) => t.ms);
  const fire = async (ms) => {
    for (const [id, t] of [...pending]) if (t.ms === ms) { pending.delete(id); t.fn(); }
    await tick();
  };
  const app = { runs, logs, busy: false };
  const sync = makeSync({ kv, source: { runs: () => app.runs, logs: () => app.logs }, fetch, timers, busy: () => app.busy });
  return { sync, store, calls, hub, app, waits, fire };
}

test('not linked: no calls at all, whatever happens', async () => {
  const t = rig({ linked: false });
  await t.sync.ready;
  t.sync.request();
  t.sync.nudge();
  await t.sync.noteGone('r-1');
  assert.deepEqual(t.waits(), [], 'nothing is even scheduled');
  const r = await t.sync.syncNow();
  assert.equal(r.ok, false);
  assert.equal(t.calls.length, 0);
  assert.equal(t.sync.info(), null);
});

test('the first call lists everything; DOS asks for what it lacks; the runs follow, each with its stamp', async () => {
  const t = rig();
  const r = await t.sync.syncNow();
  assert.deepEqual([r.ok, r.runs, r.days, r.sent, r.skipped], [true, 3, 1, 3, []]);
  assert.equal(t.calls.length, 2);
  const [first, second] = t.calls;
  assert.deepEqual([first.url, first.method, first.auth, first.type], [URL_, 'POST', 'Bearer made-up-key', 'application/json']);
  assert.deepEqual(Object.keys(first.body).sort(), ['gone', 'index', 'logs']);
  assert.deepEqual(first.body.index.map((e) => e.id).sort(), ['m-1763100000000', 'r-1763200000000', 'seed-2026-11-07-walk']);
  assert.ok(first.body.index.every((e) => typeof e.stamp === 'string' && e.stamp.length <= 64));
  assert.deepEqual(first.body.logs, t.app.logs);
  assert.deepEqual(Object.keys(second.body), ['runs']);
  const sent = second.body.runs.find((x) => x.id === 'r-1763200000000');
  assert.equal(sent.stamp, stampOf(gps()));
  assert.equal(sent.points.length, 2, 'GPS points ride along');
  assert.deepEqual(sent.segments, [[0, 1]]);
  assert.equal(second.body.runs.find((x) => x.id === 'seed-2026-11-07-walk').seconds, null);
  assert.equal(t.app.runs[0].stamp, undefined, 'the stamp is not written onto the app’s own copy');
  assert.equal(t.sync.info().host, 'example.ts.net');
  assert.ok(t.sync.info().lastOk);
  assert.ok(t.store.get('dosSync').lastOk, 'when it last got through is kept');

  // nothing changed: one small call, no runs sent
  await t.sync.syncNow();
  assert.equal(t.calls.length, 3);
  // the check-in changes one run: only that one is sent again
  t.app.runs = [{ ...gps(), rpe: 4, legs: 'fresh' }, typed(), walk()];
  await t.sync.syncNow();
  assert.equal(t.calls.length, 5);
  assert.deepEqual(t.calls[4].body.runs.map((x) => [x.id, x.rpe]), [['r-1763200000000', 4]]);
});

test('many runs go in several requests', async () => {
  const runs = Array.from({ length: 12 }, (_, i) => ({ ...typed(), id: `m-${1763100000000 + i}` }));
  const t = rig({ runs });
  const r = await t.sync.syncNow();
  assert.equal(r.runs, 12);
  assert.deepEqual(t.calls.slice(1).map((c) => c.body.runs.length), [5, 5, 2]);
});

test('a deleted run is remembered until DOS has heard, and only then forgotten', async () => {
  const t = rig();
  await t.sync.syncNow();
  t.app.runs = [gps(), walk()];
  await t.sync.noteGone('m-1763100000000');
  assert.deepEqual(t.store.get('dosGone'), ['m-1763100000000']);

  t.hub.down = true;
  assert.equal((await t.sync.syncNow()).ok, false);
  assert.deepEqual(t.calls.at(-1).body.gone, ['m-1763100000000']);
  assert.deepEqual(t.store.get('dosGone'), ['m-1763100000000'], 'still remembered after a failed call');
  t.hub.status = 500; t.hub.down = false;
  assert.equal((await t.sync.syncNow()).ok, false);
  assert.deepEqual(t.store.get('dosGone'), ['m-1763100000000'], 'and after an error answer');

  t.hub.status = 200;
  const r = await t.sync.syncNow();
  assert.deepEqual([r.ok, r.runs], [true, 2]);
  assert.deepEqual(t.store.get('dosGone'), []);
  await t.sync.syncNow();
  assert.deepEqual(t.calls.at(-1).body.gone, []);

  // a deleted run that is back (a restore from backup) is not sent as gone
  await t.sync.noteGone('r-1763200000000');
  await t.sync.syncNow();
  assert.deepEqual(t.calls.at(-1).body.gone, []);
  assert.equal(t.hub.have.has('r-1763200000000'), true);
});

test('a failure leaves everything to be sent again, and the app keeps trying with growing waits', async () => {
  const t = rig();
  t.hub.failRuns = true; // the list gets through, the runs do not
  const r = await t.sync.syncNow();
  assert.deepEqual([r.ok, r.kind, r.message], [false, 'unreachable', MESSAGES.unreachable]);
  assert.equal(t.hub.have.size, 0);
  assert.equal(t.sync.info().problem, 'unreachable');
  assert.deepEqual(t.waits(), [30_000]);

  await t.fire(30_000);
  assert.deepEqual(t.waits(), [120_000]);
  await t.fire(120_000);
  assert.deepEqual(t.waits(), [600_000]);
  await t.fire(600_000);
  assert.deepEqual(t.waits(), [600_000], 'then every ten minutes');

  t.hub.failRuns = false;
  await t.fire(600_000);
  assert.equal(t.hub.have.size, 3, 'the whole lot is sent once DOS answers');
  assert.deepEqual(t.waits(), []);
  assert.equal(t.sync.info().problem, undefined);
  const again = t.calls.at(-1).body.runs.map((x) => x.id).sort();
  assert.deepEqual(again, ['m-1763100000000', 'r-1763200000000', 'seed-2026-11-07-walk']);
});

test('a code DOS does not know: said plainly, and no pointless retries', async () => {
  const t = rig();
  t.hub.status = 401;
  const r = await t.sync.syncNow();
  assert.deepEqual([r.ok, r.kind, r.message], [false, 'key', MESSAGES.key]);
  assert.deepEqual(t.waits(), []);
  assert.equal(t.sync.info().problem, 'key');
  t.hub.status = 403;
  assert.equal((await t.sync.syncNow()).kind, 'site');
});

test('saves close together make one sync; a save during a sync makes one more afterwards', async () => {
  const t = rig();
  await t.sync.ready;
  t.sync.request(); // the check-in: the day mark...
  t.sync.request(); // ...then the run
  assert.deepEqual(t.waits(), [2000]);
  await t.fire(2000);
  assert.equal(t.calls.filter((c) => c.body.index).length, 1);

  let open;
  t.hub.hold = new Promise((r) => { open = r; });
  const calls = t.calls.length;
  const one = t.sync.syncNow();
  await tick();
  const two = t.sync.syncNow(); // while the first is still out
  t.sync.syncNow();
  assert.equal(t.calls.length, calls + 1, 'only one at a time');
  open(); t.hub.hold = null;
  await Promise.all([one, two]);
  assert.equal(t.calls.length, calls + 2, 'and exactly one more afterwards');
});

test('no sync starts while a run is being recorded; it goes when the run is finished', async () => {
  const t = rig();
  await t.sync.ready;
  t.app.busy = true;
  t.sync.request();
  await t.fire(2000);
  t.sync.nudge();
  assert.equal(t.calls.length, 0);
  assert.deepEqual(t.waits(), []);
  t.app.busy = false;
  t.sync.nudge(); // the screen changed
  assert.deepEqual(t.waits(), [500]);
  await t.fire(500);
  assert.equal(t.hub.have.size, 3);
});

test('a run DOS will not keep is named, and is not sent over and over', async () => {
  const t = rig();
  t.hub.reject.add('m-1763100000000');
  const r = await t.sync.syncNow();
  assert.deepEqual([r.ok, r.runs, r.sent], [true, 2, 2]);
  assert.deepEqual(r.skipped.map((s) => s.id), ['m-1763100000000']);
  const before = t.calls.length;
  const next = await t.sync.syncNow();
  assert.equal(t.calls.length, before + 1, 'not sent again as it is');
  assert.deepEqual(next.skipped.map((s) => s.id), ['m-1763100000000']);
  // once the run changes it is tried again
  t.hub.reject.clear();
  t.app.runs = [gps(), { ...typed(), note: 'fixed' }, walk()];
  assert.equal((await t.sync.syncNow()).runs, 3);
});

test('Connect: a bad code is refused and nothing is saved; a good one is saved and synced at once; Unlink forgets it', async () => {
  const t = rig({ linked: false });
  const bad = await t.sync.connect('https://example.com/sync#k');
  assert.deepEqual([bad.ok, bad.kind], [false, 'code']);
  assert.equal(t.store.get('dosLink'), undefined);
  assert.equal(t.calls.length, 0);

  const ok = await t.sync.connect(CODE);
  assert.deepEqual([ok.ok, ok.runs, ok.days], [true, 3, 1]);
  assert.deepEqual(t.store.get('dosLink'), { url: URL_, key: 'made-up-key', host: 'example.ts.net' });

  // DOS unreachable when linking: the link is kept and the app keeps trying
  const u = rig({ linked: false });
  u.hub.down = true;
  const r = await u.sync.connect(CODE);
  assert.deepEqual([r.ok, r.message], [false, MESSAGES.unreachable]);
  assert.equal(u.sync.info().host, 'example.ts.net');
  assert.deepEqual(u.waits(), [30_000]);

  await u.sync.unlink();
  assert.equal(u.store.get('dosLink'), null);
  assert.equal(u.sync.info(), null);
  assert.deepEqual(u.waits(), [], 'no retry left behind');
  const calls = u.calls.length;
  u.sync.request();
  await u.sync.syncNow();
  assert.equal(u.calls.length, calls);
});

test('the link stays out of backups', () => {
  assert.deepEqual(SYNC_KEYS, ['dosLink', 'dosGone', 'dosSync']);
});
