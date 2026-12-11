// Service worker (sw.js, DESIGN.md 12): runs it in a vm with a fake Cache Storage and a
// fake network whose files say which release they belong to, and checks the caching
// strategy end to end. Also checks that APP_SHELL lists every file the page loads. As
// tests/sw.test.mjs it finds ../sw.js (and the app next to it) by itself; elsewhere, set
// SW_PATH to the sw.js to check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const SW_PATH = process.env.SW_PATH ?? fileURLToPath(new URL('../sw.js', import.meta.url));
const SOURCE = readFileSync(SW_PATH, 'utf8');
const ORIGIN = 'https://example.com';
const FOLDER = `${ORIGIN}/cube-timer/`;

// ---- fakes ------------------------------------------------------------------------------

class FakeResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? '';
    this.headers = init.headers ?? {};
    this.type = init.type ?? 'default';
    this.redirected = init.redirected ?? false;
  }
  get ok() {
    return this.status >= 200 && this.status < 300;
  }
  clone() {
    return new FakeResponse(this.body, this);
  }
  async blob() {
    return this.body;
  }
  async text() {
    return String(this.body);
  }
}

class FakeRequest {
  constructor(input, init = {}) {
    const base = typeof input === 'string' ? { url: input } : input;
    this.url = base.url;
    this.method = init.method ?? base.method ?? 'GET';
    this.mode = init.mode ?? base.mode ?? 'cors';
    this.cache = init.cache ?? base.cache ?? 'default';
  }
}

const strip = (url, ignoreSearch) => {
  const u = new URL(url);
  u.hash = '';
  if (ignoreSearch) u.search = '';
  return u.href;
};
const urlOf = (r) => (typeof r === 'string' ? r : r.url);

class FakeCache {
  entries = []; // [{ url, response }]
  async match(req, opts = {}) {
    const want = strip(urlOf(req), opts.ignoreSearch);
    return this.entries.find((e) => strip(e.url, opts.ignoreSearch) === want)?.response;
  }
  async put(req, response) {
    const url = urlOf(req);
    this.entries = this.entries.filter((e) => strip(e.url) !== strip(url));
    this.entries.push({ url, response });
  }
  async keys() {
    return this.entries.map((e) => new FakeRequest(e.url));
  }
  async delete(req) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => strip(e.url) !== strip(urlOf(req)));
    return this.entries.length !== before;
  }
}

class FakeCacheStorage {
  map = new Map();
  async open(name) {
    if (!this.map.has(name)) this.map.set(name, new FakeCache());
    return this.map.get(name);
  }
  async keys() {
    return [...this.map.keys()];
  }
  async delete(name) {
    return this.map.delete(name);
  }
  async has(name) {
    return this.map.has(name);
  }
  async match(req, opts = {}) {
    if (opts.cacheName !== undefined) {
      const cache = this.map.get(opts.cacheName);
      return cache ? cache.match(req, opts) : undefined;
    }
    for (const cache of this.map.values()) {
      const hit = await cache.match(req, opts);
      if (hit) return hit;
    }
    return undefined;
  }
}

/** A server at `origin` whose files say which release they belong to. */
function makeNetwork({ origin = ORIGIN } = {}) {
  const net = {
    release: 'v1',
    offline: false,
    calls: [],
    missing: new Set(), // urls answered with 404
    failing: new Set(), // urls that fail with a network error
    serverError: new Set(), // urls answered with 500
    delays: new Map(), // url -> ms
    async fetch(input) {
      const req = typeof input === 'string' ? new FakeRequest(input) : input;
      const url = strip(req.url);
      net.calls.push({ url: req.url, cache: req.cache, mode: req.mode });
      const delay = net.delays.get(url);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      if (net.offline || net.failing.has(url)) throw new TypeError('Failed to fetch');
      if (net.missing.has(url)) return new FakeResponse('Not found', { status: 404, type: 'basic' });
      if (net.serverError.has(url)) return new FakeResponse('Oops', { status: 500, type: 'basic' });
      if (new URL(url).origin !== origin) return new FakeResponse(`/* cdn */ ${url}`, { status: 200, type: 'cors' });
      return new FakeResponse(`/* ${net.release} */ ${url}`, { status: 200, type: 'basic' });
    },
  };
  return net;
}

/** Load sw.js as a worker of `version` with the given scope, sharing `caches`. */
function loadWorker({ caches, net, version = '1.0.0', scope = FOLDER, warnings = [] }) {
  const listeners = {};
  const g = {
    caches,
    fetch: (r) => net.fetch(r),
    Request: FakeRequest,
    Response: FakeResponse,
    URL,
    Set,
    Map,
    Promise,
    String,
    console: { warn: (...a) => warnings.push(a.join(' ')), error: (...a) => warnings.push(a.join(' ')), log() {} },
    setTimeout,
    clearTimeout,
  };
  g.self = g;
  g.location = new URL(`${scope}sw.js`);
  g.registration = { scope };
  g.skipped = 0;
  g.skipWaiting = () => {
    g.skipped += 1;
    return Promise.resolve();
  };
  g.clients = { claim: () => Promise.resolve() };
  g.addEventListener = (type, fn) => {
    (listeners[type] ??= []).push(fn);
  };
  assert.match(SOURCE, /const VERSION = '[^']*';/, 'VERSION line found');
  const source = SOURCE.replace(/const VERSION = '[^']*';/, `const VERSION = '${version}';`);
  vm.runInNewContext(source, g, { filename: 'sw.js' });

  const lifecycle = async (type) => {
    const waits = [];
    for (const fn of listeners[type] ?? []) fn({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  return {
    g,
    warnings,
    install: () => lifecycle('install'),
    activate: () => lifecycle('activate'),
    message: (data) => listeners.message.forEach((fn) => fn({ data })),
    /** Dispatch a fetch; resolves { intercepted, response }. */
    async fetch(url, { mode = 'no-cors', method = 'GET' } = {}) {
      let responded = null;
      const waits = [];
      const request = new FakeRequest(url, { mode, method });
      for (const fn of listeners.fetch) {
        fn({ request, respondWith: (p) => (responded = Promise.resolve(p)), waitUntil: (p) => waits.push(p) });
      }
      if (!responded) return { intercepted: false };
      let response;
      let error;
      try {
        response = await responded;
      } catch (err) {
        error = err;
      }
      await Promise.allSettled(waits);
      return { intercepted: true, response, error, text: response && (await response.text()) };
    },
  };
}

function shellList() {
  // APP_SHELL from the source, so the harness follows the real list.
  const list = SOURCE.match(/const APP_SHELL = \[([\s\S]*?)\];/)[1];
  return [...list.matchAll(/'([^']+)'/g)].map((m) => new URL(m[1], `${FOLDER}sw.js`).href);
}

async function installed(version = '1.0.0', opts = {}) {
  const caches = opts.caches ?? new FakeCacheStorage();
  const net = opts.net ?? makeNetwork();
  const w = loadWorker({ caches, net, version, scope: opts.scope });
  await w.install();
  await w.activate();
  return { caches, net, w };
}

// ---- tests ------------------------------------------------------------------------------

test('install saves every app file, bypassing the HTTP cache', async () => {
  const { caches, net } = await installed();
  const shell = caches.map.get('cubetimer-shell-1.0.0 /cube-timer/');
  assert.ok(shell, 'versioned, folder-suffixed shell cache');
  assert.deepEqual(
    shell.entries.map((e) => e.url).sort(),
    shellList().sort(),
  );
  for (const call of net.calls) assert.equal(call.cache, 'reload', `${call.url} fetched with cache: reload`);
});

test('every app file and the page come from the cache, never the network, online or offline', async () => {
  const { net, w } = await installed();
  net.release = 'v2'; // the server already has the next release
  net.calls.length = 0;
  for (const url of shellList()) {
    const r = await w.fetch(url, { mode: url.endsWith('/') ? 'navigate' : 'no-cors' });
    assert.ok(r.intercepted);
    assert.match(r.text, /\/\* v1 \*\//, url);
  }
  assert.equal(net.calls.length, 0, 'no network requests');
  net.offline = true;
  const page = await w.fetch(FOLDER, { mode: 'navigate' });
  assert.match(page.text, /v1/);
});

test('one page load never mixes versions, whatever the network does', async () => {
  const { net, w } = await installed();
  net.release = 'v2';
  net.delays.set(`${FOLDER}js/stats.js`, 50);
  const results = await Promise.all(shellList().map((u) => w.fetch(u)));
  assert.ok(results.every((r) => /v1/.test(r.text)));
});

test('fetch handlers never write network answers into the shell cache', async () => {
  const { caches, net, w } = await installed();
  const shell = caches.map.get('cubetimer-shell-1.0.0 /cube-timer/');
  const before = shell.entries.map((e) => `${e.url} ${e.response.body}`);
  net.release = 'v2';
  await w.fetch(`${FOLDER}some/other/file.txt`);
  await w.fetch(`${FOLDER}?utm=1`, { mode: 'navigate' });
  await w.fetch(`${FOLDER}deep/link`, { mode: 'navigate' });
  // a file that went missing from the cache comes from the network and is not stored
  await shell.delete(`${FOLDER}js/stats.js`);
  const missing = await w.fetch(`${FOLDER}js/stats.js`);
  assert.match(missing.text, /v2/);
  const after = shell.entries.map((e) => `${e.url} ${e.response.body}`);
  assert.deepEqual(after, before.filter((x) => !x.startsWith(`${FOLDER}js/stats.js `)));
});

test('a missing shell file falls back to the network; offline it fails without crashing', async () => {
  const { caches, net, w } = await installed();
  await caches.delete('cubetimer-shell-1.0.0 /cube-timer/'); // e.g. evicted
  const online = await w.fetch(`${FOLDER}js/main.js`);
  assert.equal(online.response.status, 200);
  net.offline = true;
  const offline = await w.fetch(`${FOLDER}js/main.js`);
  assert.ok(offline.error instanceof TypeError, 'a network error, like an uncontrolled page');
});

test('navigations: query and #fragment still find the page; offline, unknown pages open the app', async () => {
  const { caches, net, w } = await installed();
  net.offline = true;
  const pair = await w.fetch(`${FOLDER}#pair=eyJ0b2tlbiI6InNlY3JldCJ9`, { mode: 'navigate' });
  assert.match(pair.text, /v1 \*\/ https:\/\/example\.com\/cube-timer\/$/);
  const query = await w.fetch(`${FOLDER}index.html?source=pwa#x`, { mode: 'navigate' });
  assert.match(query.text, /index\.html/);
  const unknown = await w.fetch(`${FOLDER}nope/page`, { mode: 'navigate' });
  assert.match(unknown.text, /index\.html/);
  for (const cache of caches.map.values()) {
    for (const e of cache.entries) assert.ok(!e.url.includes('#'), `no fragment stored: ${e.url}`);
  }
});

test('vendored cubing.js: cache first, saved on first use without the #fragment', async () => {
  const { caches, net, w } = await installed();
  const url = `${FOLDER}js/vendor/cubing/chunks/chunk-ABC.js`;
  const first = await w.fetch(`${url}#frag`);
  assert.match(first.text, /v1/);
  const vendor = caches.map.get('cubetimer-vendor-1.0.0 /cube-timer/');
  assert.deepEqual(vendor.entries.map((e) => e.url), [url]);
  net.release = 'v2';
  net.calls.length = 0;
  const second = await w.fetch(url);
  assert.match(second.text, /v1/);
  assert.equal(net.calls.length, 0);
  const shell = caches.map.get('cubetimer-shell-1.0.0 /cube-timer/');
  assert.ok(!shell.entries.some((e) => e.url.includes('/vendor/cubing/')), 'not in the shell cache');
});

test('api.github.com, other origins, non-GET and paths outside the folder are not intercepted', async () => {
  const { w } = await installed();
  assert.equal((await w.fetch('https://api.github.com/repos/a/b')).intercepted, false);
  assert.equal((await w.fetch('https://other.example/x.js')).intercepted, false);
  assert.equal((await w.fetch(`${ORIGIN}/index.html`)).intercepted, false);
  assert.equal((await w.fetch(`${ORIGIN}/other-app/js/main.js`)).intercepted, false);
  assert.equal((await w.fetch(`${FOLDER}js/main.js`, { method: 'POST' })).intercepted, false);
});

test('cdn.cubing.net: cache first in its own cache', async () => {
  const { caches, net, w } = await installed();
  const url = 'https://cdn.cubing.net/v0/js/cubing/twisty';
  await w.fetch(url);
  net.calls.length = 0;
  await w.fetch(url);
  assert.equal(net.calls.length, 0);
  assert.ok(caches.map.get('cubetimer-cdn-1 /cube-timer/').entries.length === 1);
});

test('a new version installs beside the old one; activate deletes only this copy\'s old caches', async () => {
  const { caches, net, w: v1 } = await installed('1.0.0');
  await v1.fetch(`${FOLDER}js/vendor/cubing/cubing/scramble.js`);
  // another copy of the app in another folder, and some other site's cache
  await installed('1.0.0', { caches, net, scope: `${ORIGIN}/other/` });
  await caches.open('main-site-cache');

  net.release = 'v2';
  net.calls.length = 0;
  const v2 = loadWorker({ caches, net, version: '1.0.1' });
  await v2.install();
  // waiting: the old worker still serves v1, nothing mixed
  assert.match((await v1.fetch(`${FOLDER}js/main.js`)).text, /v1/);
  assert.match((await v1.fetch(`${FOLDER}js/vendor/cubing/cubing/scramble.js`)).text, /v1/);
  // the new version saved its shell and carried over the vendored file this device used
  assert.ok(net.calls.some((c) => c.url === `${FOLDER}js/vendor/cubing/cubing/scramble.js` && c.cache === 'reload'));
  v2.message('SKIP_WAITING');
  assert.equal(v2.g.skipped, 1);
  await v2.activate();
  const names = [...caches.map.keys()].sort();
  assert.deepEqual(names, [
    'cubetimer-shell-1.0.0 /other/',
    'cubetimer-shell-1.0.1 /cube-timer/',
    'cubetimer-vendor-1.0.0 /other/',
    'cubetimer-vendor-1.0.1 /cube-timer/',
    'main-site-cache',
  ]);
  assert.match((await v2.fetch(`${FOLDER}js/main.js`)).text, /v2/);
  assert.match((await v2.fetch(`${FOLDER}js/vendor/cubing/cubing/scramble.js`)).text, /v2/);
});

for (const offline of [false, true]) {
  test(`vendored files first used while an update waits are kept when it activates (${offline ? 'offline' : 'online'})`, async () => {
    const { caches, net, w: v1 } = await installed('1.0.0');
    net.release = 'v2';
    const v2 = loadWorker({ caches, net, version: '1.0.1' });
    await v2.install();
    // While 1.0.1 waits, the page (still run by 1.0.0) uses an event for the first time.
    const late = `${FOLDER}js/vendor/cubing/chunks/chunk-LATE.js`;
    const gone = `${FOLDER}js/vendor/cubing/chunks/chunk-GONE.js`;
    await v1.fetch(late);
    await v1.fetch(gone);
    const oldVendor = caches.map.get('cubetimer-vendor-1.0.0 /cube-timer/');
    assert.ok(oldVendor.entries.some((e) => e.url === late), 'saved by the old version');
    assert.ok(!caches.map.get('cubetimer-vendor-1.0.1 /cube-timer/')?.entries.some((e) => e.url === late));
    if (!offline) net.missing.add(gone); // the new release no longer has this file
    net.offline = offline;
    net.calls.length = 0;
    await v2.activate();
    assert.ok(!caches.map.has('cubetimer-vendor-1.0.0 /cube-timer/'), 'old caches deleted');
    const kept = caches.map.get('cubetimer-vendor-1.0.1 /cube-timer/');
    assert.ok(kept.entries.some((e) => e.url === late), 'the late file survives activation');
    assert.equal(kept.entries.some((e) => e.url === gone), offline, 'a file the release dropped (404) is not kept');
    // Only files missing from the new cache are fetched at activation.
    assert.ok(net.calls.every((c) => c.url === late || c.url === gone), JSON.stringify(net.calls));
    net.offline = true;
    const res = await v2.fetch(late);
    assert.ok(res.response && !res.error, 'served offline from the new cache');
    assert.match(res.text, /chunk-LATE/);
  });
}

test('vendored files are saved and found without their ?query (retried imports)', async () => {
  const { caches, net, w } = await installed('1.0.0');
  const plain = `${FOLDER}js/vendor/cubing/cubing/scramble.js`;
  // The first import failed earlier; the retry asks for the same file with ?retry=1.
  await w.fetch(`${plain}?retry=1`);
  const vendor = caches.map.get('cubetimer-vendor-1.0.0 /cube-timer/');
  assert.deepEqual(vendor.entries.map((e) => e.url), [plain]);
  // A later offline launch asks for the plain address (or another retry) and finds it.
  net.offline = true;
  for (const url of [plain, `${plain}?retry=2`]) {
    const res = await w.fetch(url);
    assert.ok(res.response && !res.error, `${url} served offline`);
  }
  // An older version that saved a ?retry key: the next version keeps the file under its plain key.
  net.offline = false;
  vendor.entries = [{ url: `${plain}?retry=3`, response: vendor.entries[0].response }];
  net.release = 'v2';
  const v2 = loadWorker({ caches, net, version: '1.0.1' });
  await v2.install();
  await v2.activate();
  assert.deepEqual(caches.map.get('cubetimer-vendor-1.0.1 /cube-timer/').entries.map((e) => e.url), [plain]);
  net.offline = true;
  assert.match((await v2.fetch(plain)).text, /v2/);
});

test('install is all or nothing: a network failure or server error fails it, a 404 is skipped', async () => {
  const caches = new FakeCacheStorage();
  const net = makeNetwork();
  net.failing.add(`${FOLDER}js/stats.js`);
  const w = loadWorker({ caches, net });
  await assert.rejects(w.install());
  net.failing.clear();
  net.serverError.add(`${FOLDER}js/stats.js`);
  await assert.rejects(loadWorker({ caches, net }).install());
  net.serverError.clear();
  net.missing.add(`${FOLDER}icons/icon.svg`);
  const ok = loadWorker({ caches, net });
  await ok.install();
  assert.ok(ok.warnings.some((x) => x.includes('icons/icon.svg')));
});

test('a reinstall with the same VERSION leaves only the app files in the shell cache', async () => {
  const caches = new FakeCacheStorage();
  const net = makeNetwork();
  const shell = await caches.open('cubetimer-shell-1.0.0 /cube-timer/');
  await shell.put(`${FOLDER}#pair=secret`, new FakeResponse('old page'));
  await shell.put(`${FOLDER}js/vendor/cubing/cubing/search.js`, new FakeResponse('old vendor', { type: 'basic' }));
  await shell.put(`${FOLDER}js/old-module.js`, new FakeResponse('old'));
  const w = loadWorker({ caches, net });
  await w.install();
  assert.deepEqual(shell.entries.map((e) => e.url).sort(), shellList().sort());
  const vendor = caches.map.get('cubetimer-vendor-1.0.0 /cube-timer/');
  assert.deepEqual(vendor.entries.map((e) => e.url), [`${FOLDER}js/vendor/cubing/cubing/search.js`]);
});

test('log messages never contain a #fragment', async () => {
  const caches = new FakeCacheStorage();
  const net = makeNetwork();
  const warnings = [];
  const w = loadWorker({ caches, net, warnings });
  await w.install();
  await w.activate();
  // make saving fail for a vendored file requested with a fragment
  const realOpen = caches.open.bind(caches);
  caches.open = async (name) => {
    const c = await realOpen(name);
    if (name.startsWith('cubetimer-vendor-')) return { ...c, match: c.match.bind(c), put: async () => { throw new Error('quota'); } };
    return c;
  };
  await w.fetch(`${FOLDER}js/vendor/cubing/x.js#pair=secret`);
  assert.ok(warnings.length > 0);
  assert.ok(warnings.every((x) => !x.includes('secret')), warnings.join('\n'));
});

// ---- development server (localhost) -------------------------------------------------------

const entriesOf = (cache) => cache.entries.map((e) => `${e.url} ${e.response.body}`);

for (const host of ['localhost:8080', '127.0.0.1:8080', '[::1]:8080']) {
  test(`on ${host} the network comes first: edits show, and another project there keeps its own files`, async () => {
    const scope = `http://${host}/`;
    const net = makeNetwork({ origin: new URL(scope).origin });
    const { caches, w } = await installed('1.0.0', { net, scope });
    const shell = caches.map.get('cubetimer-shell-1.0.0 /');
    const saved = entriesOf(shell);

    net.release = 'edited';
    net.calls.length = 0;
    assert.match((await w.fetch(scope, { mode: 'navigate' })).text, /edited/);
    assert.match((await w.fetch(`${scope}js/main.js`)).text, /edited/);
    assert.equal(net.calls.at(-1).cache, 'no-cache', 'files are checked with the server, not the HTTP cache');

    // Another project served later on the same port: its own files, even where the timer has
    // a file at the same address, and its own 404s.
    net.release = 'other-project';
    assert.match((await w.fetch(`${scope}index.html`, { mode: 'navigate' })).text, /other-project/);
    assert.match((await w.fetch(`${scope}css/base.css`)).text, /other-project/);
    net.missing.add(`${scope}js/main.js`);
    assert.equal((await w.fetch(`${scope}js/main.js`)).response.status, 404);
    assert.deepEqual(entriesOf(shell), saved, 'nothing written into the shell cache');

    // Server stopped: the saved copy answers, as offline on the published site.
    net.offline = true;
    assert.match((await w.fetch(`${scope}?source=pwa`, { mode: 'navigate' })).text, /v1 \*\/ http:\/\/[^/]+\/$/);
    assert.match((await w.fetch(`${scope}js/stats.js`)).text, /v1/);
    assert.match((await w.fetch(`${scope}some/page`, { mode: 'navigate' })).text, /v1 .*index\.html/);
    assert.ok((await w.fetch(`${scope}not-saved.js`)).error instanceof TypeError);
  });
}

test('a published site is never treated as a development server', async () => {
  for (const scope of ['https://localhost.example.com/', 'https://example.com/localhost/']) {
    const net = makeNetwork({ origin: new URL(scope).origin });
    const { w } = await installed('1.0.0', { net, scope });
    net.release = 'v2';
    assert.match((await w.fetch(`${scope}js/main.js`)).text, /v1/, scope);
  }
});

// ---- APP_SHELL is complete ------------------------------------------------------------------

const APP_ROOT = dirname(SW_PATH);
// Relative module specifiers: static imports and re-exports (also bare `import './x.js'`),
// and dynamic import() with a plain string.
const IMPORT_RE =
  /(?:^|[\s;])(?:import|export)\s[^'"`;]*?\sfrom\s*['"](\.{1,2}\/[^'"]+)['"]|(?:^|[\s;])import\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;

/** Every file index.html loads, directly or through imports (vendored cubing.js aside). */
function filesThePageLoads() {
  const html = readFileSync(join(APP_ROOT, 'index.html'), 'utf8');
  const queue = [...html.matchAll(/\s(?:href|src)="([^"#?:]+)"/g)].map((m) => m[1]);
  const manifest = JSON.parse(readFileSync(join(APP_ROOT, 'manifest.webmanifest'), 'utf8'));
  queue.push(...manifest.icons.map((icon) => icon.src));
  const seen = new Set();
  while (queue.length > 0) {
    const file = posix.normalize(queue.shift());
    if (seen.has(file) || file.startsWith('js/vendor/cubing/')) continue;
    seen.add(file);
    if (!file.endsWith('.js') || !existsSync(join(APP_ROOT, file))) continue;
    const code = readFileSync(join(APP_ROOT, file), 'utf8');
    for (const m of code.matchAll(IMPORT_RE)) queue.push(posix.join(posix.dirname(file), m[1] ?? m[2] ?? m[3]));
  }
  return [...seen];
}

test('APP_SHELL lists every file the page loads, and every listed file exists', () => {
  const listed = shellList().map((url) => url.slice(FOLDER.length));
  const loaded = filesThePageLoads();
  assert.ok(loaded.includes('js/main.js') && loaded.includes('js/ui/settings-dialog.js'), 'the walk follows imports');
  const unlisted = loaded.filter((file) => !listed.includes(file));
  assert.deepEqual(unlisted, [], 'add these to APP_SHELL in sw.js, or the app may not start offline');
  const absent = listed.filter((file) => file !== '' && !existsSync(join(APP_ROOT, file)));
  assert.deepEqual(absent, [], 'APP_SHELL lists files that do not exist');
});
