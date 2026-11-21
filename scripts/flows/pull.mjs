// Pull-to-refresh: a long drag down from the top of Today reloads the app; a short one does nothing.
//
//   npm run browse -- --steps scripts/flows/pull.mjs
//
// Drags with real touch events (Chrome DevTools Input.dispatchTouchEvent) and tells a reload apart
// from no reload by a marker set on window: a reload wipes it. Also checks that a drag does nothing
// while the page is scrolled down, or on the run screen.
// Screenshots go to /private/tmp/austin-pull/ (or PULL_SHOTS); 01-today-mid-pull.png is the
// indicator mid-pull. Exits 1 if any check fails.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.env.PULL_SHOTS || '/private/tmp/austin-pull';
const X = 195;
const Y0 = 200;

export default async (page) => {
  mkdirSync(OUT, { recursive: true });
  let failed = 0;
  const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  };
  const touch = (type, y) => page.cdp('Input.dispatchTouchEvent', { type, touchPoints: y == null ? [] : [{ x: X, y }] });
  // Finger down at Y0, move down by dy in small steps, optionally pause for a look, then lift.
  const drag = async (dy, { during } = {}) => {
    await touch('touchStart', Y0);
    for (let d = 10; d <= dy; d += 10) await touch('touchMove', Y0 + d);
    if (during) await during();
    await touch('touchEnd');
  };
  const mark = () => page.eval('window.__ptrMark = 1');
  const marked = async () => { try { return await page.eval('window.__ptrMark === 1'); } catch { return false; } };
  const indicator = () => page.eval(`(() => { const p = document.querySelector('.ptr');
    return p && { opacity: Number(p.style.opacity), ready: p.classList.contains('ready'), busy: p.classList.contains('busy'),
      label: p.querySelector('.ptr-label').textContent }; })()`);

  await page.go('#/today');
  await page.waitFor('.ptr');

  // Short drag: 100 px of finger is 50 px of pull, under the 70 px line.
  await mark();
  let mid;
  await drag(100, { during: async () => { mid = await indicator(); } });
  check('short drag shows the indicator, not yet ready', mid.opacity > 0 && !mid.ready && mid.label === 'Pull to refresh', JSON.stringify(mid));
  await page.wait(600);
  check('short drag does not reload', await marked());
  const after = await indicator();
  check('short drag: indicator hides again', after.opacity === 0 && !after.busy, JSON.stringify(after));

  // Long drag: 200 px of finger is 100 px of pull, past the line. Screenshot it mid-pull.
  await mark();
  await drag(200, { during: async () => {
    mid = await indicator();
    await page.shot(join(OUT, '01-today-mid-pull.png'));
  } });
  check('long drag mid-pull says "Release to refresh"', mid.ready && mid.label === 'Release to refresh', JSON.stringify(mid));
  let reloaded = false;
  for (let i = 0; i < 30 && !reloaded; i++) { await page.wait(100); reloaded = !(await marked()); }
  check('long drag reloads the app', reloaded);
  await page.waitFor('.ptr');
  check('after the reload the app is back on Today', await page.eval('location.hash') === '#/today');
  await page.shot(join(OUT, '02-today-after-reload.png'));

  // Scrolled down (normal scrolling, finger moving down): no pull.
  await page.go('#/plan');
  await page.waitFor('.ptr');
  await page.eval('window.scrollTo(0, 600)');
  await page.wait(100);
  const scrolled = await page.eval('window.scrollY');
  check('Plan page is scrolled down for the test', scrolled > 0, `scrollY ${scrolled}`);
  await mark();
  await drag(200, { during: async () => { mid = await indicator(); } });
  await page.wait(600);
  check('drag while scrolled down: no indicator', mid.opacity === 0, JSON.stringify(mid));
  check('drag while scrolled down: no reload', await marked());

  // Run screen: never.
  await page.go('#/run/free');
  await page.waitFor('.runscreen');
  await page.wait(800);
  await mark();
  await drag(200, { during: async () => { mid = await indicator(); } });
  await page.wait(600);
  check('drag on the run screen: no indicator', mid.opacity === 0, JSON.stringify(mid));
  check('drag on the run screen: no reload', await marked());

  console.log(failed ? `${failed} check(s) failed` : 'all pull checks passed');
  return failed === 0;
};
