// Settings: a 5K time that can't be read shows its message in the 5K card, not in "Your data".
//
//   npm run browse -- --steps scripts/flows/settings5k.mjs
//
// Opens Settings on a fresh phone, checks the empty 5K card never mentions "week-3", types "abc" in the 5K box, taps Save, and checks the message
// sits inside the 5K card (with aria-live) and "Your data"'s #msg stays empty. Then saves 26:30
// and checks the message is gone and the time is kept.
// Screenshots go to /private/tmp/austin-settings5k-check/ (or S5K_SHOTS). Exits 1 if any check fails.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.env.S5K_SHOTS || '/private/tmp/austin-settings5k-check';
const MESSAGE = 'Enter a 5K time like 27:45.';

export default async (page) => {
  mkdirSync(OUT, { recursive: true });
  let failed = 0;
  const check = (name, ok, detail = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  };
  const js = (fn, ...args) => page.eval(`(${fn})(...${JSON.stringify(args)})`);
  const setValue = (sel, v) => js((s, v) => { const e = document.querySelector(s); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); }, sel, v);

  await page.go('#/settings');
  await page.waitFor('#tt-save');

  // Fresh phone, no 5K time: the card's hint must not point at the (past) week-3 trial.
  const empty = await js(() => document.querySelector('#tt').closest('section')?.textContent ?? '');
  check('5K card with no time says "None yet"', /None yet: enter a recent 5K time/.test(empty), empty.replace(/\s+/g, ' ').trim());
  check('5K card with no time never says "week-3"', !/week-3/i.test(empty));
  await page.shot(join(OUT, '00-no-5k.png'));

  await setValue('#tt', 'abc');
  await page.tap('#tt-save');
  await page.wait(200);

  const bad = await js((m) => {
    const hit = [...document.querySelectorAll('p')].find((p) => p.textContent.trim() === m);
    const card = hit?.closest('section');
    const box = document.querySelector('#tt').getBoundingClientRect();
    const r = hit?.getBoundingClientRect();
    return {
      found: !!hit,
      inFiveKCard: !!card && card.contains(document.querySelector('#tt')) && card.querySelector('h3')?.textContent === '5K time',
      live: hit?.getAttribute('aria-live'),
      underBox: !!r && r.top >= box.bottom && r.top - box.bottom < 60,
      yourDataMsg: document.querySelector('#msg').textContent,
    };
  }, MESSAGE);
  check('message shows after Save with "abc"', bad.found);
  check('message is inside the 5K time card', bad.inFiveKCard);
  check('message is right under the 5K box', bad.underBox);
  check('message region is aria-live="polite"', bad.live === 'polite', String(bad.live));
  check('"Your data" #msg stays empty', bad.yourDataMsg === '', JSON.stringify(bad.yourDataMsg));
  await page.shot(join(OUT, '01-bad-5k.png'));

  await setValue('#tt', '26:30');
  await page.tap('#tt-save');
  await page.waitUntil(`document.querySelector('#tt-msg')?.textContent === '' && document.body.innerText.includes('Current: 26:30')`, 3000).catch(() => {});

  const good = await js(() => ({
    ttMsg: document.querySelector('#tt-msg')?.textContent,
    current: document.body.innerText.includes('Current: 26:30'),
  }));
  check('message clears after a good time is saved', good.ttMsg === '', JSON.stringify(good.ttMsg));
  check('good time is saved', good.current);
  await page.shot(join(OUT, '02-good-5k.png'));

  console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
  console.log(`Screenshots: ${OUT}`);
  return failed === 0;
};
