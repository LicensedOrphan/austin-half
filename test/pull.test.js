import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pullDistance, pullAllowed, THRESHOLD, MAX } from '../js/pull.js';

test('a pull moves half as far as the finger, and never past the cap', () => {
  assert.equal(pullDistance(40), 20);
  assert.equal(pullDistance(100), 50);
  assert.equal(pullDistance(1000), MAX);
});

test('dragging up, or not moving, is no pull at all', () => {
  assert.equal(pullDistance(0), 0);
  assert.equal(pullDistance(-80), 0);
});

test('a short drag stays under the refresh line; a long one crosses it', () => {
  assert.ok(pullDistance(100) < THRESHOLD); // about 1.5 cm on a phone: nothing happens
  assert.ok(pullDistance(2 * THRESHOLD - 1) < THRESHOLD);
  assert.ok(pullDistance(2 * THRESHOLD) >= THRESHOLD);
  assert.ok(MAX >= THRESHOLD, 'the cap must still let a pull reach the line');
});

test('pull works on the normal screens', () => {
  for (const h of ['', '#', '#/', '#/today', '#/day/2026-11-19', '#/plan', '#/progress', '#/log', '#/runs/abc', '#/settings']) {
    assert.equal(pullAllowed(h), true, h);
  }
});

test('pull never works on the run screen or the strength player, however the address is written', () => {
  for (const h of ['#/run', '#/run/free', '#/run/2026-11-19', '#run', '#run/free', '#/guide/strength/2026-11-19', '#guide/warmup/2026-11-19']) {
    assert.equal(pullAllowed(h), false, h);
  }
});

test('screens that merely start with "run" are not mistaken for the run screen', () => {
  assert.equal(pullAllowed('#/runs/abc'), true);
});
