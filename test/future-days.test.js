// Wording on the days still ahead (Dec 2 to race day), found by scripts/flows/future-days.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCHEDULE, sessionFor, raceCountdown, inRestartWeek, guardrails, weekOf } from '../js/plan.js';
import { effortLine, stepRows } from '../js/ui.js';
import { planView } from '../js/views.js';
import { trainingPaces } from '../js/paces.js';

const text = (tpl) => (tpl?.__html ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('the countdown never says "1 days" or "0 days"', () => {
  assert.equal(raceCountdown('2026-12-02'), '74 days to race');
  assert.equal(raceCountdown('2027-02-12'), '2 days to race');
  assert.equal(raceCountdown('2027-02-13'), 'Race tomorrow');
  assert.equal(raceCountdown('2027-02-14'), 'Race day');
  assert.equal(raceCountdown('2027-02-15'), 'Race done');
});

test('race day is run at half-marathon pace, not "all-out" like the time trial', () => {
  const race = effortLine(sessionFor('2027-02-14'));
  assert.match(text(race), /^Half-marathon pace:/);
  assert.doesNotMatch(text(race), /Time trial|all-out/);
  // The Nov 19 time trial keeps its own line.
  assert.match(text(effortLine(sessionFor('2026-11-19'))), /^Time trial:/);
});

test('the Plan list says "+ strength" once', () => {
  const page = text(planView());
  assert.doesNotMatch(page, /\+ strength \+ strength/);
  assert.match(page, /3 mi easy \+ strength/); // Sat Dec 5 still shows it
});

test('hill repeats say "by effort" instead of a blank pace', () => {
  const p = trainingPaces(5000, 1590);
  for (const date of ['2026-12-17', '2026-12-31']) {
    const rows = stepRows(sessionFor(date), p).__html;
    assert.match(rows, /strong uphill.*<span class="pace">by effort<\/span>/s, date);
  }
});

test('the Nov 11 restart note only fits the restart week', () => {
  assert.ok(inRestartWeek('2026-11-11'));
  assert.ok(inRestartWeek('2026-11-15'));
  assert.ok(!inRestartWeek('2026-11-10'));
  assert.ok(!inRestartWeek('2026-11-16'));
  assert.ok(!inRestartWeek('2027-02-14'));
});

test('Settings guardrails never name a week already past', () => {
  for (let week = 1; week <= 16; week++) {
    const g = guardrails(week);
    for (const line of [g.fueling, g.shoes]) {
      for (const m of line.matchAll(/week (\d+)/g)) assert.ok(+m[1] >= week, `week ${week}: "${line}"`);
    }
  }
  assert.match(guardrails(1).shoes, /before week 3/);
  assert.match(guardrails(14).shoes, /Nothing new on race day/);
  assert.match(guardrails(10).fueling, /gel or chews about every 40 min/);
});

test('every future day has a countdown and a week', () => {
  for (const s of SCHEDULE.filter((x) => x.date >= '2026-12-02')) {
    assert.ok(weekOf(s.date) >= 6, s.date);
    assert.doesNotMatch(raceCountdown(s.date), /\b[01] days\b/, s.date);
  }
});
