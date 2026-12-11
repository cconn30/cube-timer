// Cube Timer service worker: keeps a copy of the app on the device, so it opens quickly and
// works without a network connection.
//
//   - The app's own files (APP_SHELL below) and its page: cache first, from this version's
//     own cache, online or offline. Install saves that whole set straight from the server
//     and nothing else ever writes to it, so a page load always gets the files of one
//     version. A file that is somehow missing from it comes from the network (not saved).
//   - The vendored scramble library (js/vendor/cubing/): cache first. Those files only
//     change together with VERSION and some are large, so each is saved the first time it
//     is used, in this version's vendor cache, and then loads from the device.
//   - https://cdn.cubing.net: cache first, in its own long-lived cache. The app loads its
//     vendored copy of cubing.js, so normally nothing is requested from there.
//   - https://api.github.com and every other address: never intercepted. Sync talks to
//     GitHub directly; nothing it sends or receives is stored here.
//   - On a development server (localhost) the app's files come from the network first and
//     the saved copy is used only when the server can't be reached (see ON_DEV_SERVER).
//
// Updates: when this file changes, the browser installs the new version in the background
// (it saves every app file again, straight from the server) and then waits. It takes over
// only when the page sends the message 'SKIP_WAITING' (js/main.js does that when the user
// taps "Update"), or once every window of the app has been closed, so a session is never
// switched to new code in the middle of a solve.
//
// Cache keys never include the "#..." part of an address: a pairing link carries the sync
// token there.
//
// This is a classic script (no imports); js/main.js registers it as './sw.js' with scope
// './'.

'use strict';

// RELEASES: bump VERSION for every release, together with APP_VERSION in js/config.js (for
// example '1.0.0' -> '1.0.1'), and always when anything in js/vendor/cubing/ changes.
// Browsers only look at the app's files again when this file changes: without a new
// VERSION, devices keep opening the copy they saved, whatever is on the server. With one,
// every device saves a complete copy of the new version and deletes the old one when it
// takes over.
const VERSION = '1.1.0';

// Bump only to make devices download files from cdn.cubing.net again. Kept apart from
// VERSION because that cache is meant to outlive app releases.
const CDN_CACHE_VERSION = '1';

const SCOPE = self.registration.scope;

// Every cache of this app is named "cubetimer-<kind>-<version> <folder>". The origin can
// be shared with other sites (the owner's main site, or a second copy of this app in
// another folder), and cleaning up must only ever touch this copy's own caches. URL paths
// never contain a raw space, so the " <folder>" suffix identifies the folder exactly.
const CACHE_PREFIX = 'cubetimer-';
const SCOPE_SUFFIX = ` ${new URL(SCOPE).pathname}`;
const SHELL_CACHE = `${CACHE_PREFIX}shell-${VERSION}${SCOPE_SUFFIX}`;
const VENDOR_CACHE = `${CACHE_PREFIX}vendor-${VERSION}${SCOPE_SUFFIX}`;
const CDN_CACHE = `${CACHE_PREFIX}cdn-${CDN_CACHE_VERSION}${SCOPE_SUFFIX}`;

const CDN_ORIGIN = 'https://cdn.cubing.net';

// On this computer the app's files come from the server first, so a normal reload shows
// edits, and another project served later at the same address never gets the timer's
// saved files (this worker stays registered there until the site data is cleared).
const ON_DEV_SERVER = ['localhost', '127.0.0.1', '[::1]'].includes(self.location.hostname);

const resolveUrl = (path) => new URL(path, self.location.href).href;
const INDEX_URL = resolveUrl('./index.html');
const VENDOR_CUBING_URL = resolveUrl('./js/vendor/cubing/');

// Static files never vary by request header. Ignoring Vary also lets a page navigation
// (which sends its own Accept header) use the copy saved during install.
const MATCH_OPTIONS = { ignoreVary: true };

// Where the cache-first strategies save responses, and which responses are worth saving.
const VENDOR_STORE = { name: VENDOR_CACHE, accepts: isCompleteResponse };
const CDN_STORE = { name: CDN_CACHE, accepts: isUsableCdnResponse, maxEntries: 300 };

// Every file the page loads (docs/DESIGN.md section 2), relative to this file. When a
// file is added to the app, add it here too: a file missing from this list comes from the
// network on every load, so offline the app may not start at all (one missing module stops
// it), and online that file can be newer than the rest of the page after a release. The
// vendored cubing.js files are not listed: their names change with every cubing.js update
// and most are only needed for some events, so each is saved the first time it is used and
// carried over to new versions during install (see carryOverVendorFiles).
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',

  './css/base.css',
  './css/timer.css',
  './css/scramble.css',
  './css/panels.css',
  './css/chart.css',
  './css/explore.css',
  './css/settings.css',

  './js/main.js',
  './js/boot-theme.js',
  './js/config.js',
  './js/events.js',
  './js/settings.js',
  './js/store.js',
  './js/stats.js',
  './js/timer.js',
  './js/timer-input.js',
  './js/audio.js',
  './js/wakelock.js',
  './js/scramble.js',
  './js/scramble-fallback.js',
  './js/pairing.js',
  './js/data-io.js',

  './js/util/bus.js',
  './js/util/dom.js',
  './js/util/id.js',
  './js/util/format.js',
  './js/util/base64url.js',

  './js/sync/merge.js',
  './js/sync/github.js',
  './js/sync/sync.js',

  './js/ui/header.js',
  './js/ui/tabbar.js',
  './js/ui/timer-view.js',
  './js/ui/scramble-view.js',
  './js/ui/stats-view.js',
  './js/ui/average-dialog.js',
  './js/ui/log-view.js',
  './js/ui/solve-dialog.js',
  './js/ui/chart-view.js',
  './js/ui/chart-colors.js',
  './js/ui/explore-dialog.js',
  './js/ui/histogram.js',
  './js/ui/settings-dialog.js',
  './js/ui/dialog.js',
  './js/ui/toast.js',
  './js/ui/icons.js',

  './js/vendor/qrcode.js',

  './icons/icon.svg',
  './icons/favicon-32.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
];

// ---- lifecycle ------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  // No skipWaiting() here: an update waits for the user (see the top of this file). A
  // first install has nothing to wait for and activates right away.
  event.waitUntil(saveAppShell());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(keepLateVendorFiles().catch(() => {}).then(deleteOldCaches).then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  // js/main.js posts the plain string; the { type } form is accepted as well.
  const data = event.data;
  if (data === 'SKIP_WAITING' || data?.type === 'SKIP_WAITING') self.skipWaiting();
});

// ---- requests -------------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const { origin } = new URL(request.url);
  if (origin === self.location.origin) {
    if (!request.url.startsWith(SCOPE)) return; // another site on this origin
    if (request.url.startsWith(VENDOR_CUBING_URL)) {
      event.respondWith(cacheFirst(event, VENDOR_STORE));
    } else {
      event.respondWith(fromAppShell(request));
    }
  } else if (origin === CDN_ORIGIN) {
    event.respondWith(cacheFirst(event, CDN_STORE));
  }
  // Everything else, https://api.github.com in particular, goes to the network untouched.
});

/**
 * The app's own files, always from this version's cache, so one page never mixes files of
 * two versions (a new version arrives through install and "Update"). The page itself is
 * found whatever query or #fragment its address has. Anything that isn't saved comes from
 * the network and is not stored; offline, any other page address in this folder opens the
 * saved app page. On a development server the network comes first (ON_DEV_SERVER).
 */
async function fromAppShell(request) {
  const navigate = request.mode === 'navigate';
  if (!ON_DEV_SERVER) {
    const saved = await shellCopy(request, navigate);
    if (saved) return saved;
  }
  try {
    return await fetch(ON_DEV_SERVER ? revalidating(request) : request);
  } catch (err) {
    // No server: the saved copy (not tried yet on a development server), or for a page
    // address without one, the saved app page.
    const saved = (await shellCopy(request, navigate)) ?? (navigate ? await shellCopy(INDEX_URL, false) : undefined);
    if (saved) return saved;
    throw err;
  }
}

/**
 * The same request, checked with the server instead of answered from the browser's HTTP
 * cache, so an edited file shows up on a normal reload. Page navigations can't be copied
 * this way; a reload checks them anyway.
 */
function revalidating(request) {
  if (request.mode === 'navigate') return request;
  try {
    return new Request(request, { cache: 'no-cache' });
  } catch {
    return request;
  }
}

/** This version's saved copy of `request`, or undefined (also when storage fails). */
async function shellCopy(request, ignoreSearch) {
  try {
    return await caches.match(request, { ...MATCH_OPTIONS, ignoreSearch, cacheName: SHELL_CACHE });
  } catch {
    return undefined;
  }
}

/**
 * Cache first, for files that never change at the same address: the saved copy when
 * there is one, otherwise the network, saving its answer for next time.
 */
function cacheFirst(event, store) {
  const { request } = event;
  const saved = caches
    .open(store.name)
    .then((cache) => cache.match(request, store === VENDOR_STORE ? { ...MATCH_OPTIONS, ignoreSearch: true } : MATCH_OPTIONS))
    .catch(() => undefined); // unreadable storage: behave as if nothing were saved
  const network = saved.then((hit) => (hit ? null : fetch(request)));
  event.waitUntil(network.then((response) => response && saveCopy(store, request, response), () => {}));
  return saved.then((hit) => hit ?? network);
}

/**
 * Save a copy of `response` when the store accepts it. The copy is cloned right away (the
 * page reads the original) and written in the background; the promise never rejects.
 */
function saveCopy(store, request, response) {
  if (!store.accepts(response)) return undefined;
  const copy = response.clone();
  const url = store === VENDOR_STORE ? withoutQuery(request.url) : withoutFragment(request.url);
  return (async () => {
    try {
      const cache = await caches.open(store.name);
      await cache.put(url, await withoutRedirectFlag(copy));
      if (store.maxEntries) await trimCache(cache, store.maxEntries);
    } catch (err) {
      console.warn(`[sw] Could not save ${url} for offline use:`, err);
    }
  })();
}

/** `url` without its "#..." part, which is never stored or logged. */
function withoutFragment(url) {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/** A complete, successful same-origin answer: not partial, not an error page. */
function isCompleteResponse(response) {
  return response.status === 200 && response.type === 'basic';
}

/** Successful CDN answers. Opaque ones (no-cors requests) cannot be inspected, so keep them. */
function isUsableCdnResponse(response) {
  return (response.ok && response.status !== 206) || response.type === 'opaque';
}

/**
 * Browsers refuse a redirected response as the answer to a page navigation, so a copy
 * that came through a redirect is saved as a plain response with the same content.
 */
async function withoutRedirectFlag(response) {
  if (!response.redirected) return response;
  return new Response(await response.blob(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Keep the newest `maxEntries` entries (Cache.keys() lists the oldest first). */
async function trimCache(cache, maxEntries) {
  const keys = await cache.keys();
  const excess = keys.slice(0, Math.max(0, keys.length - maxEntries));
  await Promise.all(excess.map((key) => cache.delete(key)));
}

// ---- install and activate -------------------------------------------------------------

/**
 * Save every app file of this version, straight from the server. A version is saved
 * completely or not at all: when a file can't be downloaded (no connection, a server
 * error), the install fails, the current version stays in charge, and the browser tries
 * again on a later visit. Only a file the server doesn't have (404) is skipped with a
 * warning, because no page could load it either.
 */
async function saveAppShell() {
  const cache = await caches.open(SHELL_CACHE);
  const results = await Promise.allSettled(APP_SHELL.map((path) => saveShellFile(cache, resolveUrl(path))));
  const failures = results.filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message ?? r.reason));
  if (failures.length > 0) {
    console.warn(`[sw] Version ${VERSION} not installed; it is tried again later. Failed:\n${failures.join('\n')}`);
    throw new Error(`${failures.length} of ${APP_SHELL.length} app files could not be downloaded`);
  }
  const missing = APP_SHELL.filter((path, i) => results[i].value === false);
  if (missing.length > 0) console.warn(`[sw] Not on the server, so not saved:\n${missing.join('\n')}`);
  await carryOverVendorFiles();
  await removeOtherEntries(cache);
}

/** Download one app file into `cache`. Resolves false when the server doesn't have it. */
async function saveShellFile(cache, url) {
  try {
    return await download(cache, url);
  } catch (err) {
    throw new Error(`${url}: ${err.message}`);
  }
}

/**
 * The vendored cubing.js files this device has used before (saved by older versions) are
 * downloaded again for this version, so scrambles and pictures keep working offline right
 * after an update. A file this version no longer has is dropped; any other failure only
 * means the file is saved again on first use.
 */
async function carryOverVendorFiles() {
  const cache = await caches.open(VENDOR_CACHE);
  const urls = new Set();
  for (const old of await earlierCaches()) {
    for (const request of await old.keys()) {
      if (request.url.startsWith(VENDOR_CUBING_URL)) urls.add(withoutQuery(request.url));
    }
  }
  await Promise.allSettled([...urls].map((url) => download(cache, url)));
}

/**
 * Fetch `url` from the server and save the complete response. Resolves true when saved,
 * false for a 404 (an older copy under that address is removed too); rejects otherwise.
 */
async function download(cache, url) {
  // 'reload' skips the HTTP cache: GitHub Pages lets browsers reuse files for 10 minutes,
  // and an install right after a release must not save the previous release's files.
  const response = await fetch(new Request(url, { cache: 'reload' }));
  if (response.status === 404) {
    await cache.delete(url);
    return false;
  }
  if (!isCompleteResponse(response)) throw new Error(`HTTP ${response.status}`);
  await cache.put(url, await withoutRedirectFlag(response));
  return true;
}

/**
 * Leave only this version's app files in its shell cache. Normally there is nothing else;
 * this matters when an earlier worker with the same VERSION used the same cache, so none
 * of its copies (or any address with a "#...") stays around to be served.
 */
async function removeOtherEntries(cache) {
  const keep = new Set(APP_SHELL.map(resolveUrl));
  const stale = (await cache.keys()).filter((request) => !keep.has(request.url));
  await Promise.all(stale.map((request) => cache.delete(request)));
}

/** True for caches that belong to this copy of the app. */
function isOwnCache(name) {
  return name.startsWith(CACHE_PREFIX) && name.endsWith(SCOPE_SUFFIX);
}

/**
 * This copy's shell and vendor caches, except this version's vendor cache: where earlier
 * workers kept the vendored files they used (the first ones kept them with the shell).
 */
async function earlierCaches() {
  const kinds = [`${CACHE_PREFIX}shell-`, `${CACHE_PREFIX}vendor-`];
  const names = (await caches.keys()).filter(
    (name) => isOwnCache(name) && kinds.some((kind) => name.startsWith(kind)) && name !== VENDOR_CACHE,
  );
  return Promise.all(names.map((name) => caches.open(name)));
}

/** Delete this copy's caches from older versions; every other cache is left alone. */
async function deleteOldCaches() {
  const keep = new Set([SHELL_CACHE, VENDOR_CACHE, CDN_CACHE]);
  const names = await caches.keys();
  await Promise.all(names.filter((name) => isOwnCache(name) && !keep.has(name)).map((name) => caches.delete(name)));
}

/** `url` without its "?..." and "#..." parts (vendored files are the same whatever the query). */
function withoutQuery(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return u.href;
}

/**
 * Vendored files that an older version saved after this one installed (while it waited):
 * downloaded for this version, or when that fails (offline), the saved copy is kept.
 */
async function keepLateVendorFiles() {
  const cache = await caches.open(VENDOR_CACHE);
  const have = new Set((await cache.keys()).map((r) => r.url));
  const jobs = [];
  for (const old of await earlierCaches()) {
    for (const request of await old.keys()) {
      const url = withoutQuery(request.url);
      if (!url.startsWith(VENDOR_CUBING_URL) || have.has(url)) continue;
      have.add(url);
      jobs.push(
        download(cache, url).catch(async () => {
          const saved = await old.match(request, MATCH_OPTIONS);
          if (saved) await cache.put(url, saved);
        }),
      );
    }
  }
  await Promise.allSettled(jobs);
}
