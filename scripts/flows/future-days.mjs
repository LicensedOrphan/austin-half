// Every training day still ahead (Dec 2, 2026 to race day, Feb 14, 2027), read the way Wesley meets it on his phone.
//
//   npm run browse -- --steps scripts/flows/future-days.mjs
//   FD_FROM=2027-02-08 FD_TO=2027-02-14 npm run browse -- --steps scripts/flows/future-days.mjs   (a shorter stretch)
//
// For each day, on a fresh profile, with the clock faked to 7:30 am that day (like timetrial.mjs), two phones:
//   fresh:   a brand-new install (the app's own seed data only, no 5K time), e.g. after a phone switch.
//   onplan:  a fresh install plus the 26:30 5K from Nov 19 and every session from Nov 11 to yesterday done as planned.
// It opens Today, the day itself (#/day/<date>), and the guide intro on strength and mobility days; once a week also
// Plan, Progress and Settings. It flags:
//   page or console errors; text pointing at a date or week already past; text that contradicts the day
//   (a rest day offering a run, a wrong week or day count); NaN / undefined / null / empty values;
//   paces that don't show (onplan) or a missing "Paces come from a recent 5K" note (fresh); anything cut off at 390 px.
// Writes every screen's text to texts/, findings.json, and screenshots of each kind of day to
// /private/tmp/austin-future-days/ (or FD_OUT). Exits 1 if anything is flagged.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEDULE, RESTART, weekOf, addDays, daysBetween, sessionFor, flattenSteps } from '../../js/plan.js';

const OUT = process.env.FD_OUT || '/private/tmp/austin-future-days';
const FROM = process.env.FD_FROM || '2026-12-02';
const TO = process.env.FD_TO || '2027-02-14';
const RACE_DAY = '2027-02-14';
const TT = { date: '2026-11-19', seconds: 1590, meters: 5000 }; // 26:30
const MODES = (process.env.FD_MODES || 'fresh,onplan').split(',');

// Before the app: the clock reads the day stored in sessionStorage (set by the flow before each reload), errors are kept.
const BEFORE_APP = `(() => {
  const Real = Date, want = sessionStorage.getItem('fd-now');
  const offset = want ? new Real(want).getTime() - Real.now() : 0;
  class FakeDate extends Real {
    constructor(...a) { if (a.length) super(...a); else super(Real.now() + offset); }
    static now() { return Real.now() + offset; }
  }
  globalThis.Date = FakeDate;
  const keep = (k, v) => sessionStorage.setItem(k, JSON.stringify([...JSON.parse(sessionStorage.getItem(k) || '[]'), v]));
  const ce = console.error.bind(console);
  console.error = (...a) => { keep('fd-errors', a.map(String).join(' ')); ce(...a); };
  addEventListener('error', (e) => keep('fd-errors', 'error: ' + (e.message || e.target?.src || e.target?.href || 'resource failed')), true);
  addEventListener('unhandledrejection', (e) => keep('fd-errors', 'unhandled rejection: ' + e.reason));
})();`;

// Runs in the page: every visible text block on screen, plus anything sticking out past the screen edge.
const READ_SCREEN = `(() => {
  const vis = (e) => e.checkVisibility ? e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : !!e.getClientRects().length;
  const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.classList.length ? '.' + [...e.classList].join('.') : '');
  const where = (e) => { const out = []; for (let x = e; x && x.id !== 'app' && x !== document.body && out.length < 3; x = x.parentElement) out.unshift(name(x)); return out.join(' > '); };
  const BLOCK = 'p,li,h1,h2,h3,header,a,button,label,td,th,.eyebrow,.meta,.date,.stat,.what,.note,span.pace,div';
  const blocks = [], seen = new Set();
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) {
    if (!n.textContent.trim() || !n.parentElement || !vis(n.parentElement)) continue;
    if (n.parentElement.closest('script,style,svg')) continue;
    const b = n.parentElement.closest(BLOCK) || n.parentElement;
    if (seen.has(b)) continue;
    seen.add(b);
    blocks.push({ where: where(b), text: b.innerText.replace(/\\s+/g, ' ').trim(),
      runlist: !!b.closest('.runlist'), plan: !!b.closest('.week, .ladder'), dayline: !!b.closest('.dayline .date'), session: !!b.closest('article.session') });
  }
  const W = innerWidth, cut = [];
  for (const e of document.querySelectorAll('#app *, body > .sheet-bg *')) {
    if (!vis(e) || e.closest('svg')) continue;
    const r = e.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cs = getComputedStyle(e);
    const clips = cs.overflowX !== 'visible' || cs.textOverflow === 'ellipsis';
    const text = (e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
    if (r.right > W + 0.5 || r.left < -0.5) cut.push({ where: where(e), text, why: 'past the screen edge (' + Math.round(r.left) + ' to ' + Math.round(r.right) + ' px)' });
    else if (clips && e.scrollWidth > e.clientWidth + 1 && text) cut.push({ where: where(e), text, why: 'text clipped (' + e.scrollWidth + ' px wide in a ' + e.clientWidth + ' px box)' });
  }
  if (document.scrollingElement.scrollWidth > W + 1) cut.push({ where: 'page', text: '', why: 'page scrolls sideways (' + document.scrollingElement.scrollWidth + ' px)' });
  const app = document.getElementById('app');
  return {
    text: app.innerText,
    blocks, cut,
    eyebrow: document.querySelector('article.session .eyebrow')?.textContent.trim() ?? null,
    title: document.querySelector('article.session h1')?.textContent.trim() ?? null,
    meta: document.querySelector('.dayline .meta')?.innerText.replace(/\\s+/g, ' ').trim() ?? null,
    steps: [...document.querySelectorAll('article.session .steps li')].map((li) => ({ fx: [...li.classList].find((c) => c.startsWith('fx-'))?.slice(3), label: li.children[1]?.innerText.replace(/\\s+/g, ' ').trim(), pace: li.querySelector('.pace')?.innerText.trim() ?? null })),
    paceCard: [...document.querySelectorAll('section .card .steps li')].filter((li) => !li.closest('article')).map((li) => ({ label: li.children[1]?.innerText.trim(), pace: li.querySelector('.pace')?.innerText.trim() ?? null })),
    tomorrow: document.querySelector('section .day .what')?.textContent.trim() ?? null,
    buttons: [...document.querySelectorAll('#app a.btn, #app button')].filter(vis).map((b) => b.innerText.trim()),
  };
})()`;

const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const EYEBROW = { quality: 'Quality run', long: 'Long run', race: 'Race', easy: 'Easy run', strength: 'Strength', rest: 'Rest', mobility: 'Recovery' };

function kindOf(s) {
  if (s.type === 'race') return 'race-day';
  if (s.week === 16) return `race-week-${s.type}`;
  if (s.type !== 'quality') return s.type;
  const fx = flattenSteps(s.steps).map((x) => x.effort);
  return ['interval', 'hill', 'tempo', 'hmp', 'stride'].find((e) => fx.includes(e)) || 'quality';
}

export default async (page) => {
  mkdirSync(join(OUT, 'texts'), { recursive: true });
  const findings = [];
  const flag = (f) => { findings.push(f); console.log(`FLAG  ${f.date} ${f.mode} ${f.screen}: ${f.what}${f.text ? `  "${f.text.slice(0, 140)}"` : ''}`); };
  const js = (fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);
  const shotted = new Set();
  const fullShot = async (file) => {
    const { data } = await page.cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT, file), Buffer.from(data, 'base64'));
    return file;
  };
  const shotOnce = async (key, file) => { if (shotted.has(key)) return null; shotted.add(key); return fullShot(file); };

  // Reset the phone to a fresh install for this day and mode, then load the app at #/today.
  const setUp = async (date, mode) => {
    const done = mode === 'onplan' ? SCHEDULE.filter((s) => s.date >= RESTART.date && s.date < date) : [];
    await js((now, done, tt) => new Promise((ok, fail) => {
      sessionStorage.setItem('fd-now', now);
      const r = indexedDB.open('austin-half');
      r.onerror = () => fail(r.error);
      r.onsuccess = () => {
        const t = r.result.transaction(['runs', 'logs', 'kv'], 'readwrite');
        for (const s of ['runs', 'logs', 'kv']) t.objectStore(s).clear();
        if (tt) t.objectStore('kv').put(tt, 'timeTrial');
        for (const s of done) {
          const at = new Date(s.date + 'T07:30').getTime();
          if (s.miles) {
            const id = 'fd-' + s.date;
            t.objectStore('runs').put({ id, kind: 'run', date: s.date, startedAt: at, endedAt: at + s.miles * 600e3, manual: true, miles: s.miles, seconds: Math.round(s.miles * 600), title: s.title, points: [], splits: [], ...(s.timeTrial ? { timeTrialSeconds: tt.seconds } : {}) });
            t.objectStore('logs').put({ date: s.date, status: 'done', runId: id, rpe: 4, stretched: true, ...(s.strength ? { strengthDone: true } : {}) });
          } else t.objectStore('logs').put({ date: s.date, status: 'done' });
        }
        t.oncomplete = () => { r.result.close(); ok(); };
        t.onerror = () => fail(t.error);
      };
    }), `${date}T07:30:00`, done.map((s) => ({ date: s.date, title: s.title, timeTrial: !!s.timeTrial, strength: !!s.strength, miles: ['easy', 'quality', 'long', 'race'].includes(s.type) ? s.distance : 0 })), mode === 'onplan' ? TT : null);
    await page.eval(`sessionStorage.removeItem('fd-errors'); location.hash = '#/today'`);
    await page.reload();
    await page.waitUntil(`!!document.querySelector('#app .tabs') && document.getAnimations().every((a) => a.playState !== 'running')`, 5000);
  };

  const open = async (hash) => {
    await page.eval(`location.hash = ${JSON.stringify(hash)}`);
    await page.wait(120);
    await page.waitUntil(`!!document.querySelector('#app .tabs, #app .player') && document.getAnimations().every((a) => a.playState !== 'running')`, 3000);
  };

  // Checks that apply to any screen.
  const generic = (scr, ctx) => {
    const { date, mode, screen } = ctx;
    const wk = weekOf(date);
    for (const b of scr.blocks) {
      if (/\b(NaN|undefined|null|Infinity)\b|\[object/.test(b.text)) flag({ ...ctx, what: 'broken value', text: b.text, where: b.where });
      const twice = b.text.match(/(\+ ?[a-z]+(?: [a-z]+)?) \1\b/i);
      if (twice) flag({ ...ctx, what: `says "${twice[1]}" twice`, text: b.text, where: b.where });
      if (b.runlist || b.dayline) continue;
      // Dates already past ("Nov 19"). The plan list's own day numbers and logged runs are history on purpose.
      for (const m of b.text.matchAll(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\.? (\d{1,2})\b/g)) {
        const d = iso(MON[m[1]] >= 9 ? 2026 : 2027, MON[m[1]], +m[2]);
        if (d < date && !(screen === 'settings' && /^Sets every training pace\. Current:/.test(b.text))) flag({ ...ctx, what: `refers to ${m[0]}, already past`, text: b.text, where: b.where });
      }
      if (!b.plan) for (const m of b.text.matchAll(/\b(?:week|wk)s?[\s-]*(\d{1,2})\b/gi)) {
        if (wk && +m[1] < wk && !/\bof 16\b/.test(b.text.slice(m.index, m.index + 14))) flag({ ...ctx, what: `refers to ${m[0]}, already past (now week ${wk})`, text: b.text, where: b.where });
      }
      if (/^\d+ days? to race$|days to race/.test(b.text)) {
        const n = +(b.text.match(/(\d+) days? to race/) || [])[1];
        if (n === 1 && /1 days/.test(b.text)) flag({ ...ctx, what: '"1 days to race" (plural for one)', text: b.text, where: b.where });
        if (n === 0) flag({ ...ctx, what: '"0 days to race" on race day', text: b.text, where: b.where });
      }
    }
    for (const c of scr.cut) flag({ ...ctx, what: `cut off: ${c.why}`, text: c.text, where: c.where });
  };

  // Checks for Today and #/day/<date>.
  const dayChecks = (scr, ctx, s) => {
    const { date, mode } = ctx;
    const wk = weekOf(date);
    const want = s.timeTrial ? 'Time trial' : EYEBROW[s.optional && s.type === 'mobility' ? 'mobility' : s.type];
    if (scr.eyebrow !== want) flag({ ...ctx, what: `label says "${scr.eyebrow}", the day is ${s.type}`, text: scr.eyebrow });
    if (scr.title !== s.title) flag({ ...ctx, what: `title "${scr.title}" is not the plan's "${s.title}"`, text: scr.title });
    if (!scr.title) flag({ ...ctx, what: 'empty title' });
    const daysLeft = daysBetween(date, RACE_DAY);
    const wantCount = daysLeft > 1 ? `${daysLeft} days to race` : daysLeft === 1 ? 'Race tomorrow' : 'Race day';
    if (!scr.meta?.includes(`Week ${wk} of 16`)) flag({ ...ctx, what: `week line wrong (want Week ${wk} of 16)`, text: scr.meta });
    if (!(scr.meta || '').endsWith(wantCount)) flag({ ...ctx, what: `countdown wrong (want "${wantCount}")`, text: scr.meta });
    const card = scr.blocks.filter((b) => b.session).map((b) => b.text);
    const tt = card.find((t) => /time trial/i.test(t));
    if (!s.timeTrial && tt) flag({ ...ctx, what: 'talks about a time trial on a day that isn\'t one', text: tt });
    const runDay = ['easy', 'quality', 'long', 'race'].includes(s.type);
    const offersRun = scr.buttons.some((b) => /^Start (this )?run/.test(b));
    if (!runDay && offersRun) flag({ ...ctx, what: `a ${s.type} day offers a run`, text: scr.buttons.join(' | ') });
    if (runDay && !offersRun) flag({ ...ctx, what: 'a run day with no Start run button', text: scr.buttons.join(' | ') });
    if (scr.buttons.some((b) => /early/.test(b))) flag({ ...ctx, what: 'today\'s run offered as "early"', text: scr.buttons.join(' | ') });
    if (s.type === 'rest' && /\b(run|jog)\b/i.test(scr.blocks.find((b) => b.where.includes('p.why'))?.text || '')) flag({ ...ctx, what: 'rest day text mentions running', text: scr.blocks.find((b) => b.where.includes('p.why')).text });
    const next = sessionFor(addDays(date, 1));
    if (ctx.screen === 'today' && next && scr.tomorrow !== next.title) flag({ ...ctx, what: `Tomorrow shows "${scr.tomorrow}", plan says "${next.title}"` });
    for (const st of scr.steps) {
      if (!st.label) flag({ ...ctx, what: 'a step with no text' });
      if (st.fx === 'easy' && st.pace !== 'by feel') flag({ ...ctx, what: `easy step shows "${st.pace}", not "by feel"`, text: st.label });
      if (mode === 'onplan' && st.fx !== 'easy' && !st.pace) flag({ ...ctx, what: `no pace on a ${st.fx} step, with a 5K time set`, text: st.label });
    }
    if (mode === 'onplan') {
      if (!/from 26:30 5K/.test(scr.text)) flag({ ...ctx, what: 'training paces card missing' });
      for (const p of scr.paceCard) if (!p.pace || /–:––/.test(p.pace)) flag({ ...ctx, what: `paces card: no pace for ${p.label}`, text: p.pace });
      if (/Welcome back/.test(scr.text)) flag({ ...ctx, what: 'Welcome back shown while every session is done', text: scr.blocks.find((b) => /Welcome back/.test(b.text))?.text });
    } else if (!/Paces come from a recent 5K time/.test(scr.text)) flag({ ...ctx, what: 'no 5K time, and no note saying where paces come from' });
  };

  const save = (ctx, scr) => writeFileSync(join(OUT, 'texts', `${ctx.date}-${ctx.mode}-${ctx.screen}.txt`), scr.text);
  const errorsNow = async (ctx) => {
    const kept = await page.eval(`JSON.parse(sessionStorage.getItem('fd-errors') || '[]')`).catch((e) => [`could not read errors: ${e.message}`]);
    const pageErr = page.errors.splice(0);
    for (const e of [...pageErr, ...kept]) flag({ ...ctx, screen: 'console', what: 'page or console error', text: e });
    await page.eval(`sessionStorage.removeItem('fd-errors')`).catch(() => {});
  };

  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: BEFORE_APP });
  await page.go('#/today');
  await page.waitFor('#app .tabs');

  const kinds = {}; // kind -> dates
  const daysSeen = [];
  for (let date = FROM; date <= TO; date = addDays(date, 1)) {
    const s = sessionFor(date);
    const kind = kindOf(s);
    (kinds[kind] ||= []).push(date);
    daysSeen.push(date);
    const weekly = date === FROM || s.dow === 0 || date === RACE_DAY;
    for (const mode of MODES) {
      const base = { date, mode, kind };
      try {
        await setUp(date, mode);
        let ctx = { ...base, screen: 'today' };
        let scr = await page.eval(READ_SCREEN);
        if (!new RegExp(`\\b${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+date.slice(5, 7) - 1]} ${+date.slice(8)}\\b`).test(scr.blocks.find((b) => b.dayline)?.text || '')) flag({ ...ctx, what: 'Today does not open on this date', text: scr.blocks.find((b) => b.dayline)?.text });
        generic(scr, ctx); dayChecks(scr, ctx, s); save(ctx, scr);
        const shotKind = mode === 'onplan' ? kind : `${kind}`;
        await shotOnce(`${mode}:${shotKind}`, `${shotKind}-${date}-${mode}-today.png`);

        ctx = { ...base, screen: 'day' };
        await open(`#/day/${date}`);
        scr = await page.eval(READ_SCREEN);
        generic(scr, ctx); dayChecks(scr, ctx, s); save(ctx, scr);

        const guide = s.type === 'strength' || s.strength ? 'strength' : s.type === 'mobility' ? 'mobility' : null;
        if (guide) {
          ctx = { ...base, screen: `guide-${guide}` };
          await open(`#/guide/${guide}/${date}`);
          scr = await page.eval(READ_SCREEN);
          generic(scr, ctx); save(ctx, scr);
          const want = guide === 'mobility' ? 'Leg swings' : s.strength === 'intro' ? 'Bodyweight only' : (s.level || s.strength) === 'light' ? 'Bodyweight only' : 'Add dumbbells';
          if (!scr.text.includes(want)) flag({ ...ctx, what: `guide intro doesn't say "${want}"`, text: scr.text.slice(0, 160) });
          const lvl = guide === 'mobility' ? 'mobility' : `strength-${s.level || s.strength}`;
          await shotOnce(`${mode}:guide-${lvl}`, `guide-${lvl}-${date}-${mode}.png`);
        }

        if (weekly) for (const screen of ['plan', 'progress', 'settings']) {
          ctx = { ...base, screen };
          await open(`#/${screen}`);
          scr = await page.eval(READ_SCREEN);
          generic(scr, ctx); save(ctx, scr);
          if (screen === 'plan' && !(await page.eval(`!!document.querySelector('.week.now #wk-${weekOf(date)}, #wk-${weekOf(date)}.now')`))) flag({ ...ctx, what: `Plan does not mark week ${weekOf(date)} as now` });
          if (screen === 'progress' && !scr.text.includes(`Week ${weekOf(date)} of 16`)) flag({ ...ctx, what: `Progress shows the wrong week (want ${weekOf(date)})`, text: scr.meta });
          await shotOnce(`${mode}:${screen}:${date.slice(0, 7)}`, `${screen}-${date}-${mode}.png`);
        }
        await errorsNow(base);
      } catch (e) {
        flag({ ...base, screen: 'flow', what: 'the flow could not finish this day', text: e.message.split('\n')[0] });
        await fullShot(`error-${date}-${mode}.png`).catch(() => {});
      }
    }
    process.stdout.write(`${date} `);
  }
  console.log();

  // Group repeats: one line per (screen, what, text), with every date it shows on.
  const groups = new Map();
  for (const f of findings) {
    const key = `${f.mode}|${f.screen}|${f.what}|${f.text ?? ''}`;
    if (!groups.has(key)) groups.set(key, { ...f, dates: [] });
    groups.get(key).dates.push(f.date);
  }
  const grouped = [...groups.values()].map(({ date, ...g }) => g);
  const clean = Object.fromEntries(MODES.map((m) => {
    const flagged = new Set(findings.filter((f) => f.mode === m).map((f) => f.date));
    return [m, daysSeen.filter((d) => !flagged.has(d))];
  }));
  writeFileSync(join(OUT, 'findings.json'), JSON.stringify({ from: FROM, to: TO, modes: MODES, kinds, clean, findings: grouped }, null, 2));
  console.log(`\n${findings.length} flags in ${grouped.length} groups over ${daysSeen.length} days`);
  for (const m of MODES) console.log(`clean days (${m}): ${clean[m].length ? clean[m].join(' ') : 'none'}`);
  console.log(`findings: ${join(OUT, 'findings.json')}  screenshots: ${OUT}`);
  return findings.length === 0;
};
