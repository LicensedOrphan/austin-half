#!/usr/bin/env node
// Drive the app in headless Chrome: serve this folder, open a page at phone size,
// run steps, print console output and page errors, take screenshots.
// No packages: Chrome DevTools Protocol over Node's built-in WebSocket.
//
//   npm run browse -- '#/today' --shot /tmp/today.png
//   npm run browse -- '#/log' --eval 'document.title' --eval 'document.querySelectorAll("button").length'
//   npm run browse -- --steps /tmp/steps.mjs
//
// A steps file exports a default async function that gets a `page`:
//   export default async (page) => {
//     await page.go('#/today');
//     await page.click('nav a[href="#/settings"]');
//     await page.waitFor('#dos-paste');
//     console.log(await page.eval('document.querySelector("h1").textContent'));
//     await page.shot('/tmp/settings.png');
//   };
// page: go(hashOrPath), reload(), eval(js), click(sel), tap(sel), hold(sel, ms), type(sel, text),
//       waitFor(sel, ms), waitUntil(js, ms), wait(ms), geo(lat, lon), shot(file), cdp(method, params), url.
// A steps file that returns false makes the run exit 1 (use it for checks; see scripts/flows/).
//
// Options: --size 390x844 (default, iPhone-ish), --scale 3, --profile <dir> (keep IndexedDB
// between runs; default is a fresh empty profile), --wait <ms> after load (default 300),
// --chrome <path> (or CHROME env), --headed. Exits 1 if the page threw an uncaught error.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, resolve, normalize, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Node 20 only has WebSocket behind a flag; re-run ourselves with it.
if (typeof WebSocket === 'undefined') {
  const r = spawnSync(process.execPath, ['--experimental-websocket', ...process.argv.slice(1)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const o = { evals: [], size: '390x844', scale: 3, wait: 300, start: null, steps: null, shot: null, profile: null, chrome: process.env.CHROME, headed: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--eval') o.evals.push(val());
    else if (a === '--shot') o.shot = val();
    else if (a === '--steps') o.steps = val();
    else if (a === '--size') o.size = val();
    else if (a === '--scale') o.scale = Number(val());
    else if (a === '--wait') o.wait = Number(val());
    else if (a === '--profile') o.profile = val();
    else if (a === '--chrome') o.chrome = val();
    else if (a === '--headed') o.headed = true;
    else if (a === '-h' || a === '--help') { o.help = true; }
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else o.start = a;
  }
  return o;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2',
  '.gpx': 'application/gpx+xml', '.txt': 'text/plain; charset=utf-8',
};

function serve() {
  const server = createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      if (p.endsWith('/')) p += 'index.html';
      const file = normalize(join(ROOT, p));
      if (file !== ROOT && !file.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
      if (!(await stat(file)).isFile()) throw new Error('not a file');
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(await readFile(file));
    } catch { res.writeHead(404).end('not found'); }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

function findChrome(given) {
  const list = [given,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean);
  const hit = list.find((p) => existsSync(p));
  if (!hit) throw new Error('Chrome not found; pass --chrome <path> or set CHROME');
  return hit;
}

async function launch(chromePath, profile, headed) {
  const args = [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--mute-audio', '--hide-scrollbars', 'about:blank'];
  if (!headed) args.unshift('--headless=new');
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((ok, fail) => {
    let buf = '';
    const t = setTimeout(() => fail(new Error(`Chrome did not start:\n${buf}`)), 15000);
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); ok(m[1]); }
    });
    proc.on('exit', (c) => { clearTimeout(t); fail(new Error(`Chrome exited (${c}):\n${buf}`)); });
  });
  return { proc, wsUrl };
}

// Minimal CDP client: one browser socket, flattened sessions.
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail, method } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
    const n = ++id;
    pending.set(n, { ok, fail, method });
    ws.send(JSON.stringify({ id: n, method, params, sessionId }));
  });
  const opened = new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('DevTools socket failed')); });
  return { opened, send, on: (fn) => listeners.push(fn), close: () => ws.close() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makePage(cdp, base, opts) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const target = targetInfos.find((t) => t.type === 'page');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const s = (method, params) => cdp.send(method, params, sessionId);
  const errors = [];
  let loadWaiters = [];

  cdp.on((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Page.loadEventFired') { loadWaiters.forEach((f) => f()); loadWaiters = []; }
    else if (m.method === 'Runtime.consoleAPICalled') {
      const text = m.params.args.map((a) => a.value ?? a.description ?? a.unserializableValue ?? a.type).join(' ');
      console.error(`[console.${m.params.type}] ${text}`);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      const text = d.exception?.description || d.text;
      errors.push(text);
      console.error(`[page error] ${text}`);
    } else if (m.method === 'Log.entryAdded') {
      const e = m.params.entry;
      if (e.level === 'error' || e.level === 'warning') console.error(`[${e.source} ${e.level}] ${e.text}${e.url ? ' ' + e.url : ''}`);
    }
  });

  const [w, h] = opts.size.split('x').map(Number);
  await Promise.all([s('Page.enable'), s('Runtime.enable'), s('Log.enable')]);
  await s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: opts.scale, mobile: true });
  await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  const evaluate = async (expression) => {
    const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  in: ${expression}`);
    return r.result.value;
  };
  const center = async (sel) => {
    const c = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
      el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!c) throw new Error(`no element matches ${sel}`);
    return c;
  };
  const mouse = (type, { x, y }) => s('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: 'mouse' });
  const settle = () => sleep(opts.wait);

  const page = {
    errors,
    cdp: s,
    get url() { return evaluate('location.href'); },
    async go(where = '') {
      const url = /^https?:/.test(where) ? where : where.startsWith('#') ? `${base}/${where}` : `${base}/${where.replace(/^\//, '')}`;
      const loaded = new Promise((r) => loadWaiters.push(r));
      await s('Page.navigate', { url });
      await Promise.race([loaded, sleep(10000)]);
      await settle();
    },
    async reload() {
      const loaded = new Promise((r) => loadWaiters.push(r));
      await s('Page.reload', { ignoreCache: true });
      await Promise.race([loaded, sleep(10000)]);
      await settle();
    },
    eval: evaluate,
    async click(sel) { const c = await center(sel); await mouse('mouseMoved', c); await mouse('mousePressed', c); await mouse('mouseReleased', c); await settle(); },
    async tap(sel) {
      const { x, y } = await center(sel);
      await s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await settle();
    },
    async hold(sel, ms = 1200) { const c = await center(sel); await mouse('mouseMoved', c); await mouse('mousePressed', c); await sleep(ms); await mouse('mouseReleased', c); await settle(); },
    async type(sel, text) { await page.click(sel); await s('Input.insertText', { text }); await settle(); },
    async waitFor(sel, ms = 5000) { await page.waitUntil(`!!document.querySelector(${JSON.stringify(sel)})`, ms, sel); },
    async waitUntil(js, ms = 5000, label = js) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await evaluate(js).catch(() => false)) return; await sleep(100); }
      throw new Error(`timed out waiting for ${label}`);
    },
    wait: sleep,
    async geo(latitude, longitude, accuracy = 5) {
      await cdp.send('Browser.grantPermissions', { origin: base, permissions: ['geolocation'] });
      await s('Emulation.setGeolocationOverride', { latitude, longitude, accuracy });
    },
    async shot(file) {
      const { data } = await s('Page.captureScreenshot', { format: 'png' });
      await writeFile(file, Buffer.from(data, 'base64'));
      console.log(`screenshot: ${resolve(file)}`);
    },
  };
  return page;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log((await readFile(fileURLToPath(import.meta.url), 'utf8')).split('\n').slice(1, 25).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return 0; }
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = opts.profile ? resolve(opts.profile) : await mkdtemp(join(tmpdir(), 'austin-half-chrome-'));
  const { proc, wsUrl } = await launch(findChrome(opts.chrome), profile, opts.headed);
  const cdp = connect(wsUrl);
  let failed = false;
  try {
    await cdp.opened;
    const page = await makePage(cdp, base, opts);
    if (opts.steps) {
      const mod = await import(pathToFileURL(resolve(opts.steps)).href);
      if (opts.start != null) await page.go(opts.start);
      if ((await mod.default(page, { base })) === false) failed = true;
    } else {
      await page.go(opts.start ?? '');
      for (const e of opts.evals) { const v = await page.eval(e); console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2)); }
    }
    if (opts.shot) await page.shot(opts.shot);
    return page.errors.length || failed ? 1 : 0;
  } finally {
    cdp.close();
    proc.kill();
    server.close();
    if (!opts.profile) await sleep(200).then(() => rm(profile, { recursive: true, force: true })).catch(() => {});
  }
}

main().then((code) => process.exit(code), (e) => { console.error(e.message); process.exit(2); });
