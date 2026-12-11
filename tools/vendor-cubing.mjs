#!/usr/bin/env node
// Refreshes the vendored copy of cubing.js in js/vendor/cubing/ from the official CDN build.
//
//   node tools/vendor-cubing.mjs            download into a temporary folder, then replace
//                                           js/vendor/cubing/{cubing,chunks} with it
//   node tools/vendor-cubing.mjs --check    download and compare only (no changes)
//
// Environment: CUBING_CDN_BASE overrides the source (default https://cdn.cubing.net/v0/js/),
// e.g. to test against a local mirror.
//
// How it works: starting from the four entry modules the app imports, it follows every
// relative import (static `from "..."`, dynamic `import("...")`, `new URL("...")` and
// `import.meta.resolve("...")`) and saves each file. The downloaded code is treated as data:
// it is never executed here. Entry modules are served without an extension, so they are saved
// with `.js` (their imports are `../chunks/...`, which still resolve from the same folder).
// A referenced file that the CDN answers with 404 is reported and skipped: cubing.js has a few
// fallback paths that only exist in other builds.

import { mkdirSync, writeFileSync, rmSync, cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ENTRIES = ['cubing/scramble', 'cubing/search', 'cubing/puzzles', 'cubing/twisty'];
const BASE = new URL(process.env.CUBING_CDN_BASE || 'https://cdn.cubing.net/v0/js/');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'js', 'vendor', 'cubing');
const CHECK_ONLY = process.argv.includes('--check');
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|new URL\(\s*|import\.meta\.resolve\(\s*)(["'])(\.{1,2}\/[^"']+)\1/g;

async function fetchWithRetry(url) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 200 || res.status === 404) return res;
      lastError = new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
  }
  throw lastError;
}

/** Local path (relative to the vendor folder) for a CDN URL. */
function localPath(url) {
  let rel = decodeURIComponent(url.pathname.slice(BASE.pathname.length));
  if (!rel.endsWith('.js') && !rel.endsWith('.wasm')) rel += '.js';
  if (rel.includes('..') || rel.startsWith('/')) throw new Error(`Refusing unsafe path: ${rel}`);
  return rel;
}

async function download(outDir) {
  const seen = new Set();
  const missing = [];
  const queue = ENTRIES.map((entry) => new URL(entry, BASE));
  let bytes = 0;
  while (queue.length) {
    const url = queue.shift();
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    if (url.origin !== BASE.origin || !url.pathname.startsWith(BASE.pathname)) {
      throw new Error(`Import points outside the CDN folder: ${url.href}`);
    }
    const res = await fetchWithRetry(url);
    if (res.status === 404) {
      missing.push(url.href);
      continue;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const dest = join(outDir, localPath(url));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
    bytes += buf.length;
    for (const match of buf.toString('utf8').matchAll(IMPORT_RE)) {
      queue.push(new URL(match[2], url));
    }
  }
  return { files: seen.size - missing.length, bytes, missing };
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.filter((f) => f.endsWith('.js') || f.endsWith('.wasm')).sort();
}

function compare(oldDir, newDir) {
  const before = new Set(listFiles(oldDir));
  const after = new Set(listFiles(newDir));
  const added = [...after].filter((f) => !before.has(f));
  const removed = [...before].filter((f) => !after.has(f));
  const changed = [...after].filter((f) => before.has(f)
    && !readFileSync(join(oldDir, f)).equals(readFileSync(join(newDir, f))));
  return { added, removed, changed };
}

const tmp = join(tmpdir(), `cubing-vendor-${process.pid}`);
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });
try {
  console.log(`Downloading cubing.js from ${BASE.href}`);
  const result = await download(tmp);
  console.log(`Downloaded ${result.files} files, ${(result.bytes / 1024).toFixed(0)} KB.`);
  for (const url of result.missing) console.log(`  (not on the CDN, skipped: ${url})`);
  const diff = compare(TARGET, tmp);
  console.log(`Compared with js/vendor/cubing: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed.`);
  if (CHECK_ONLY || (diff.added.length + diff.removed.length + diff.changed.length === 0)) {
    console.log(CHECK_ONLY ? 'Check only: nothing was changed.' : 'Already up to date.');
  } else {
    for (const sub of ['cubing', 'chunks']) {
      rmSync(join(TARGET, sub), { recursive: true, force: true });
      cpSync(join(tmp, sub), join(TARGET, sub), { recursive: true });
    }
    console.log('Updated js/vendor/cubing. Update the version in js/vendor/cubing/README.md,');
    console.log('bump VERSION in sw.js, and test every event before publishing.');
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
