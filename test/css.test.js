import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Two bugs came from CSS display rules beating the HTML `hidden` attribute:
// the run screen's hold-to-unlock overlay (display:flex) never went away, and the
// 5K time trial field (label.field display:block) showed for walks and rucks.
// A global `[hidden] { display: none !important; }` stops the whole class of bug.
test('app.css keeps the global [hidden] rule', () => {
  const css = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /(^|[\s}])\[hidden\]\s*\{\s*display\s*:\s*none\s*!important\s*;?\s*\}/);
});
