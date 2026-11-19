// The Thu Nov 19 5K time trial: logging it, refusing bad times, and every later pace following from it.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// A tiny in-memory IndexedDB: just enough of the API for js/db.js, so state.js can run under node:test.
// Each "open" sees the same data, like the phone's storage across app launches.

function installFakeIndexedDB() {
  const stores = new Map(); // name -> { keyPath, rows: Map }
  const clone = (v) => (v === undefined ? v : structuredClone(v));
  const request = (fn) => { const r = { result: undefined, error: null }; r.result = fn(); return r; };
  const storeApi = (st) => ({
    get: (k) => request(() => clone(st.rows.get(k))),
    put: (v, k) => request(() => { const key = st.keyPath ? v[st.keyPath] : k; st.rows.set(key, clone(v)); return key; }),
    delete: (k) => request(() => { st.rows.delete(k); }),
    getAll: () => request(() => [...st.rows.values()].map(clone)),
    getAllKeys: () => request(() => [...st.rows.keys()]),
    clear: () => request(() => st.rows.clear()),
    createIndex: () => {},
  });
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, { keyPath } = {}) => { const st = { keyPath, rows: new Map() }; stores.set(n, st); return storeApi(st); },
    transaction: () => {
      const t = { oncomplete: null, onerror: null, objectStore: (n) => storeApi(stores.get(n)) };
      setTimeout(() => t.oncomplete?.(), 0);
      return t;
    },
  };
  let upgraded = false;
  globalThis.indexedDB = {
    open: () => {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      setTimeout(() => {
        if (!upgraded) { upgraded = true; req.onupgradeneeded?.(); }
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
  return { stores };
}

installFakeIndexedDB(); // before js/db.js is first used
const { state, loadState, paces, saveTimeTrial, saveRun, sessionOn } = await import('../js/state.js');
const { trainingPaces, parseFiveK, fmtPace } = await import('../js/paces.js');
const { stepRows } = await import('../js/ui.js');
const { settings } = await import('../js/db.js');
const { sessionFor } = await import('../js/plan.js');
const { manualLogForm, showsFiveK, dayView } = await import('../js/views.js');

const TT_DAY = '2026-11-19';
const range = (p) => `${fmtPace(p.fast)}–${fmtPace(p.slow)}`;
const paceCells = (s) => [...String(stepRows(s, paces()).__html).matchAll(/<span class="pace">([^<]*)<\/span>/g)].map((m) => m[1]);
const ttWrap = (s, kind) => String(manualLogForm(s, kind).__html).match(/<label[^>]*id="ml-tt-wrap"[^>]*>/)?.[0];

test('typed 5K times outside 10–60 minutes are refused (2:00, 90:00)', () => {
  assert.equal(parseFiveK('26:30'), 1590);
  assert.equal(parseFiveK('2:00'), null);
  assert.equal(parseFiveK('90:00'), null);
  assert.equal(parseFiveK('1:30:00'), null);
  assert.equal(parseFiveK('10:00'), 600); // edges are allowed
  assert.equal(parseFiveK('60:00'), 3600);
});

test('saving a 26:30 time trial sets the paces on every later day, and it survives a restart', async () => {
  await loadState();
  assert.equal(paces(), null, 'no paces before the trial');
  assert.ok(paceCells(sessionFor('2026-11-26')).every((c) => c === '' || c === 'by feel'), 'Nov 26 tempo has no pace yet');

  await saveTimeTrial(1590, TT_DAY);
  const want = trainingPaces(5000, 1590);
  assert.deepEqual(paces(), want);
  assert.deepEqual(await settings.get('timeTrial'), { date: TT_DAY, seconds: 1590, meters: 5000 });

  assert.ok(paceCells(sessionFor('2026-11-26')).includes(range(want.paces.tempo)), 'Nov 26 tempo shows the new tempo pace');
  assert.ok(paceCells(sessionFor('2026-12-10')).includes(range(want.paces.interval)), 'Dec 10 800s show the new interval pace');
  assert.deepEqual(paceCells(sessionFor('2026-11-22')), ['by feel'], 'long runs stay by feel');

  // A faster trial means faster paces.
  const slower = trainingPaces(5000, 1665).paces.tempo.fast;
  assert.ok(want.paces.tempo.fast < slower);

  // Next launch reads it back from storage.
  state.timeTrial = null;
  await loadState();
  assert.deepEqual(paces(), want);
});

test('the 5K field shows only for a run on the time-trial day', () => {
  const tt = sessionOn(TT_DAY);
  assert.equal(tt.timeTrial, true);
  assert.equal(showsFiveK(tt, 'run'), true);
  assert.equal(showsFiveK(tt, 'walk'), false);
  assert.equal(showsFiveK(tt, 'ruck'), false);
  assert.equal(showsFiveK(sessionFor('2026-11-26'), 'run'), false);
  // The form starts the same way the Run/Walk/Ruck chips leave it. (css.test.js checks [hidden] really hides.)
  assert.doesNotMatch(ttWrap(tt, 'run'), /\shidden/);
  assert.match(ttWrap(tt, 'walk'), /\shidden/);
  assert.match(ttWrap(tt, 'ruck'), /\shidden/);
  assert.equal(ttWrap(sessionFor('2026-11-26'), 'run'), undefined, 'no 5K field on other days');
});

test('the GPS "Your 5K" card has a place to say a typed time was refused', async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 19, 9).getTime() });
  state.timeTrial = null;
  await saveRun({ id: 'r-gps', kind: 'run', date: TT_DAY, startedAt: new Date(2026, 10, 19, 7).getTime(), miles: 5, seconds: 2900, title: '5K time trial', points: [], splits: [], timeTrialSeconds: 1601 });
  const out = String(dayView(TT_DAY).__html);
  assert.match(out, /Your 5K: 26:41/);
  assert.match(out, /id="tt-save"/);
  assert.match(out, /id="tt-err"[^>]*hidden/);
});

test('the long-run warning never says to stop before the 5K is done on the time-trial day', async () => {
  const { spikeWarning } = await import('../js/state.js');
  const saved = state.runs;
  state.runs = [{ id: 'oct27', kind: 'run', date: '2026-10-27', miles: 2.5, seconds: 1800 }]; // the only recent run, like a fresh phone
  try {
    const tt = sessionFor(TT_DAY);
    const w = spikeWarning(tt);
    const throughFiveK = 1 + 3.107; // warm-up + the 5K segment
    assert.ok(w, 'still warns about the jump');
    assert.equal(w.timeTrial, true);
    assert.ok(w.suggest >= throughFiveK, `suggests ${w.suggest} mi`);
    const html = String(dayView(TT_DAY).__html);
    assert.doesNotMatch(html, /Consider stopping around/);
    assert.match(html, /full 5K, then skip or shorten the cool-down \(about 4\.2 mi in all\)/);

    // Any other run warns exactly as before: Sun Nov 22, 6 mi long run.
    const long = spikeWarning(sessionFor('2026-11-22'));
    assert.deepEqual(long, { longest: 2.5, pct: (6 - 2.5) / 2.5, suggest: 3 });
    assert.match(String(dayView('2026-11-22').__html), /Consider stopping around 3 mi\./);
  } finally {
    state.runs = saved;
  }
});
