// The Thu Nov 19 5K time-trial day, end to end, on a phone-sized headless Chrome.
//
//   npm run browse -- --steps scripts/flows/timetrial.mjs
//
// Pretends it is 7:30 am on Nov 19, 2026, then:
//   Part 1 (fresh phone): open the day, Log manually, the 5K box shows for Run and hides for Walk and Ruck,
//     a bad 5K time is refused with a message, a good one saves, check-in, the day is done, paces appear.
//   Part 2 (wiped, then a GPS run with a 5K split, as the run screen saves it): the "Your 5K" card,
//     Set paces refuses bad times with a message, then sets paces from an edited time.
//   Then a look at Today and Settings.
// Every run checks for page errors, console errors and calls to any other address.
// Screenshots go to /private/tmp/austin-tt-check/ (or TT_SHOTS). Exits 1 if any check fails.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { trainingPaces, fmtPace } from '../../js/paces.js';

const OUT = process.env.TT_SHOTS || '/private/tmp/austin-tt-check';
const DAY = '2026-11-19'; // the time trial
const TEMPO_DAY = '2026-11-26'; // first tempo run after it
const LONG_DAY = '2026-11-22'; // long run: stays by feel
const GPS_SPLIT = 1601; // 26:41, what the run screen "timed"
const GOOD = 1590; // 26:30, what gets typed in

// Runs in the page before the app: the clock starts at 7:30 am Nov 19 and keeps ticking, and console errors are kept.
const BEFORE_APP = `(() => {
  const Real = Date, offset = new Real(2026, 10, 19, 7, 30).getTime() - Real.now();
  class FakeDate extends Real {
    constructor(...a) { if (a.length) super(...a); else super(Real.now() + offset); }
    static now() { return Real.now() + offset; }
  }
  globalThis.Date = FakeDate;
  // Kept in sessionStorage so they add up across reloads.
  const keep = (k, v) => sessionStorage.setItem(k, JSON.stringify([...JSON.parse(sessionStorage.getItem(k) || '[]'), v]));
  const ce = console.error.bind(console);
  console.error = (...a) => { keep('tt-errors', a.map(String).join(' ')); ce(...a); };
  addEventListener('error', (e) => keep('tt-errors', 'error: ' + (e.message || e.target?.src || e.target?.href || 'resource failed')), true);
  addEventListener('unhandledrejection', (e) => keep('tt-errors', 'unhandled rejection: ' + e.reason));
  new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (!e.name.startsWith(location.origin) && !e.name.startsWith('data:')) keep('tt-outside', e.name); }))
    .observe({ type: 'resource', buffered: true });
})();`;

export default async (page) => {
  mkdirSync(OUT, { recursive: true });
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  };
  let n = 0;
  const shot = (name) => page.shot(join(OUT, `${String(++n).padStart(2, '0')}-${name}.png`));

  // Run a self-contained function in the page with JSON arguments.
  const js = (fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);
  const text = (sel) => js((s) => document.querySelector(s)?.innerText ?? null, sel);
  const raw = (sel) => js((s) => document.querySelector(s)?.textContent.replace(/\s+/g, ' ').trim() ?? null, sel); // as written, before CSS uppercases it
  const runsOnDay = async () => (await idb('all', 'runs')).filter((r) => r.date === DAY); // the app adds Wesley's Oct 27 run and Nov 7 walk on first open
  const shown = (sel) => js((s) => {
    const e = document.querySelector(s);
    return !!e && !e.closest('[hidden]') && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0;
  }, sel);
  const fill = async (sel, value) => { await js((s) => { document.querySelector(s).value = ''; }, sel); await page.type(sel, value); };
  const idb = (op, store, arg) => js((op, store, arg) => new Promise((ok, fail) => {
    const r = indexedDB.open('austin-half');
    r.onerror = () => fail(r.error);
    r.onsuccess = () => {
      const t = r.result.transaction(store, op === 'get' || op === 'all' ? 'readonly' : 'readwrite');
      const st = t.objectStore(store);
      const q = op === 'get' ? st.get(arg) : op === 'all' ? st.getAll() : op === 'put' ? st.put(arg) : st.clear();
      t.oncomplete = () => ok(q.result ?? null);
      t.onerror = () => fail(t.error);
    };
  }), op, store, arg);
  const pacesOn = async (date) => { await page.go(`#/day/${date}`); return js(() => [...document.querySelectorAll('article .steps .pace')].map((e) => e.innerText)); };
  const range = (p) => `${fmtPace(p.fast)}–${fmtPace(p.slow)}`;
  const tempoFor = (sec) => range(trainingPaces(5000, sec).paces.tempo);

  // A failing step (a missing button, a timeout) counts as a failed check, not a crash.
  const part = async (name, fn) => {
    try { await fn(); } catch (e) { check(`${name}: finished without an error`, false, e.message.split('\n')[0]); await shot(`${name}-error`).catch(() => {}); }
  };

  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: BEFORE_APP });

  // ---- Part 1: fresh phone, log the time trial by hand ----------------------
  await part('manual', async () => {
    await page.go(`#/day/${DAY}`);
    check('the page thinks today is Thu Nov 19', (await js(() => new Date().toDateString())) === 'Thu Nov 19 2026');
    const eyebrow = await raw('article.session .eyebrow');
    const title = await raw('article.session h1');
    check('Nov 19 shows as the time trial', eyebrow === 'Time trial' && /5K/i.test(title), `${eyebrow} / ${title}`);
    check('no training paces before the trial', /Paces get set from your week-3 5K time trial/.test(await text('#app')));
    await shot('day-nov19');
    // Fresh phone: the only recent run is Oct 27's 2.5 mi, so the jump warning shows, but must never cut the 5K short.
    await page.go('#/today');
    const warn = await text('article.session .note.warn');
    check('Today\'s jump warning keeps the full 5K (no "Consider stopping around 3 mi")',
      !/Consider stopping around 3 mi/.test(await text('#app')) && /full 5K/.test(warn ?? ''), warn);
    await shot('today-spike-warning');
    const before = await pacesOn(TEMPO_DAY);
    check('Nov 26 tempo has no pace yet', !before.includes(tempoFor(GOOD)), JSON.stringify(before));

    await page.go(`#/day/${DAY}`);
    await page.click('[data-manual]');
    await page.waitFor('#ml-save');
    check('Log manually opens the form', /Log an activity/.test(await text('.sheet') ?? ''));
    check('Run: the 5K time box shows', await shown('#ml-tt'));
    await shot('form-run');
    await page.click('[data-kind="walk"]');
    check('Walk: the 5K time box is hidden', !(await shown('#ml-tt')));
    await shot('form-walk');
    await page.click('[data-kind="ruck"]');
    check('Ruck: the 5K time box is hidden', !(await shown('#ml-tt')));
    await shot('form-ruck');
    await page.click('[data-kind="run"]');
    check('Run again: the 5K time box is back', await shown('#ml-tt'));

    await fill('#ml-mi', '5');
    await fill('#ml-time', '48:10');
    for (const bad of ['90:00', '2:00']) {
      await fill('#ml-tt', bad);
      await page.click('#ml-save');
      const err = (await shown('#ml-err')) ? await text('#ml-err') : null;
      const saved = (await runsOnDay()).length || (await idb('get', 'kv', 'timeTrial'));
      check(`form refuses 5K time ${bad} and says why`, err === 'Enter the 5K time like 27:45.' && !saved && (await shown('#ml-save')), err ? `"${err}"` : 'no message shown');
      if (bad === '90:00') await shot('form-refused-90');
    }

    await fill('#ml-tt', '26:30');
    await shot('form-good');
    await page.click('#ml-save');
    await page.waitFor('#ci-save');
    check('saving opens the check-in', /How did that feel/.test(await text('.sheet') ?? ''));
    await page.click('[data-rpe="8"]');
    await shot('checkin');
    await page.click('#ci-save');
    await page.waitUntil(`!document.querySelector('#ci-save')`);

    const tt = await idb('get', 'kv', 'timeTrial');
    check('5K time saved as 26:30 on Nov 19', tt?.seconds === GOOD && tt.date === DAY, JSON.stringify(tt));
    const runs = await runsOnDay();
    check('run saved: 5 mi in 48:10 with the 5K split', runs.length === 1 && runs[0].miles === 5 && runs[0].seconds === 2890 && runs[0].timeTrialSeconds === GOOD, JSON.stringify(runs.map((r) => [r.miles, r.seconds, r.timeTrialSeconds])));
    const log = await idb('get', 'logs', DAY);
    check('Nov 19 marked done', log?.status === 'done' && log.rpe === 8, JSON.stringify(log));
    check('the day card shows Done', (await raw('article.session .tag')) === 'Done');
    check('the pace card says from 26:30 5K', /from 26:30 5K/.test(await text('#app')));
    await shot('day-done');
    await js(() => [...document.querySelectorAll('h3')].find((h) => h.textContent === 'Training paces')?.scrollIntoView());
    await shot('paces-card');

    const after = await pacesOn(TEMPO_DAY);
    check('Nov 26 tempo now has the 26:30 pace', after.includes(tempoFor(GOOD)), `${JSON.stringify(after)}, want ${tempoFor(GOOD)}`);
    await shot('nov26-after');
    const long = await pacesOn(LONG_DAY);
    check('Nov 22 long run stays by feel', long.length > 0 && long.every((t) => t === 'by feel'), JSON.stringify(long));
  });

  // ---- Part 2: a GPS run with a 5K split, then the Set paces card --------------
  await part('setpaces', async () => {
    for (const s of ['runs', 'logs', 'kv']) await idb('clear', s);
    const start = new Date(2026, 10, 19, 7, 30).getTime();
    await idb('put', 'runs', { id: 'gps-tt', kind: 'run', date: DAY, startedAt: start, endedAt: start + 2900e3, miles: 5.02, seconds: 2900, title: '5K time trial', points: [], splits: [], timeTrialSeconds: GPS_SPLIT });
    await idb('put', 'logs', { date: DAY, status: 'done', runId: 'gps-tt', rpe: 8 });
    await page.go(`#/day/${DAY}`);
    await page.reload();

    check('the card offers "Your 5K: 26:41"', (await text('#app')).includes('Your 5K: 26:41'));
    check('no error showing yet', !(await shown('#tt-err')));
    check('no training paces yet', /Paces get set from your week-3 5K time trial/.test(await text('#app')));
    await js(() => document.querySelector('#tt-save').scrollIntoView({ block: 'center' }));
    await shot('setpaces-card');

    for (const bad of ['90:00', '2:00', '26:75']) {
      await fill('#tt-time', bad);
      await page.click('#tt-save');
      const err = (await shown('#tt-err')) ? await text('#tt-err') : null;
      const tt = await idb('get', 'kv', 'timeTrial');
      check(`Set paces refuses ${bad} and says why`, err === 'Enter the 5K time like 27:45.' && !tt, err ? `"${err}"` : 'no message shown');
      if (bad === '90:00') await shot('setpaces-refused');
    }

    await fill('#tt-time', '26:30');
    await page.click('#tt-save');
    const tt = await idb('get', 'kv', 'timeTrial');
    check('Set paces saves the edited 26:30', tt?.seconds === GOOD && tt.date === DAY, JSON.stringify(tt));
    check('the card goes away once paces are set', !(await text('#app')).includes('Your 5K:'));
    check('the pace card says from 26:30 5K', /from 26:30 5K/.test(await text('#app')));
    check('Nov 19 still marked done', (await raw('article.session .tag')) === 'Done');
    await shot('setpaces-after');
    const after = await pacesOn(TEMPO_DAY);
    check('Nov 26 tempo uses 26:30, not the GPS 26:41', after.includes(tempoFor(GOOD)) && tempoFor(GOOD) !== tempoFor(GPS_SPLIT), `${JSON.stringify(after)}, want ${tempoFor(GOOD)}`);
  });

  // ---- Today and Settings ------------------------------------------------------
  await part('screens', async () => {
    await page.go('#/today');
    check('Today opens on Nov 19', /Nov 19/.test(await raw('.dayline .date') ?? '') && (await raw('article.session .eyebrow')) === 'Time trial', await raw('.dayline .date'));
    await shot('today');
    await page.go('#/settings');
    check('Settings shows the 5K: 26:30 on Nov 19', /Current: 26:30 on Thu,? Nov 19\b/.test(await text('#app')), (await text('section.card p'))?.slice(0, 60));
    await shot('settings');
    await page.reload();
    await page.go('#/today');
    check('paces survive a reload', /from 26:30 5K/.test(await text('#app')));
  });

  const kept = (k) => page.eval(`JSON.parse(sessionStorage.getItem('${k}') || '[]')`).catch((e) => [`could not read ${k}: ${e.message}`]);
  const errors = [...page.errors, ...(await kept('tt-errors'))];
  check('no page or console errors', errors.length === 0, errors.join(' / '));
  const outside = await kept('tt-outside');
  check('no calls to any other address', outside.length === 0, outside.join(' '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map((r) => r.name).join('; ')}` : ''}`);
  console.log(`screenshots: ${OUT}`);
  return failed.length === 0;
};
