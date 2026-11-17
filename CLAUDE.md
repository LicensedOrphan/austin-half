# Austin Half training app

Vanilla ES modules, no build step, no packages. Served from GitHub Pages; a push to `main` redeploys.

## Checks

- `npm test`: unit tests (node:test).
- `npm run browse`: drive the real app in headless Chrome. Don't write your own Chrome/DevTools script. It serves this folder, opens the page at iPhone size (390x844, touch on), prints console output and page errors, and exits 1 if the page threw. Works on the default Node 20 (it adds `--experimental-websocket` itself).
  - Quick look: `npm run browse -- '#/today' --shot /tmp/today.png` (then Read the png).
  - Read state: `npm run browse -- '#/settings' --eval 'document.title'` (repeat `--eval`; results print to stdout).
  - Clicks and flows: `npm run browse -- --steps /tmp/steps.mjs`, where the file is `export default async (page) => { ... }`. `page` has `go`, `reload`, `eval`, `click`, `tap`, `hold(sel, ms)`, `type`, `waitFor(sel)`, `waitUntil(js)`, `wait`, `geo(lat, lon)` (fakes GPS and grants permission), `shot`, `cdp`. Full list: `npm run browse -- --help`.
  - Each run starts with an empty profile (no runs, no settings). Pass `--profile /tmp/ah-profile` to keep IndexedDB between runs.
  - The service worker only registers on https, so the local page always loads fresh files.
  - The run screen ignores taps for 0.7 s after Start (on purpose); `wait(800)` before tapping its buttons.
- `npm run browse -- --steps scripts/flows/timetrial.mjs`: checks the whole Nov 19 time-trial day (log form, refused 5K times, Set paces card, day marked done, Today, Settings); exits 1 if any check fails, screenshots in /private/tmp/austin-tt-check/. A steps file that returns `false` makes browse exit 1.

## Rules

- Bump `VERSION` in `sw.js` on every release, and add new app files to its `FILES` list.
- The repo is public: never commit a hub address, key or real DOS link code.
- No Strava or other outside service. The only network calls are to Wesley's own DOS hub, and only after he links it in Settings (`js/sync.js`).
