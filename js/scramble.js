// Scramble service (DESIGN.md 7.1): random-state scrambles from the vendored cubing.js, one
// prefetched scramble per event, and the random-move fallback (js/scramble-fallback.js) when
// cubing.js is unavailable, fails, or is too slow.
//
// Facts about cubing.js 0.66.1 this file relies on:
// - After ONE rejected randomScrambleForEvent() call, every later call on the page fails (a
//   lock in its worker is never released). So it is only called with ids from js/events.js,
//   and the first rejection switches to the fallback until the page is reloaded.
// - The first scramble of an event is slow (the solver starts up; several seconds on phones);
//   later ones are fast. Calls are answered one at a time by a single worker.
// - Multi-Blind ('333mbf') returns ONE blindfolded 3x3x3 scramble per call.

import { Emitter } from './util/bus.js';
import { isEventId } from './events.js';
import { fallbackScramble } from './scramble-fallback.js';

const MBLD = '333mbf';
const MBLD_MIN = 2;
const MBLD_MAX = 200;
const FIRST_TIMEOUT_MS = 20000; // first scramble of an event
const LATER_TIMEOUT_MS = 12000;
const IMPORT_RETRY_MS = 60000;
const TIMED_OUT = Symbol('timed out');

const VENDOR = new URL('./vendor/cubing/', import.meta.url);

let vendorImports = 0; // attempts to import the vendored scrambler so far

/**
 * @typedef {object} Scramble
 * @property {string} eventId
 * @property {string} text  the scramble; Multi-Blind: the parts joined with '\n'
 * @property {string[] | null} parts  Multi-Blind: one blindfolded 3x3x3 scramble per cube
 * @property {'cubing' | 'fallback'} source  'fallback' = random-move scramble (offline)
 */

/**
 * URL of a vendored entry module. A browser may remember a failed module fetch for the rest
 * of the page's life, so a retry asks for the entry module under a new URL (the chunks it
 * imports keep their own URLs and are shared).
 */
function vendorUrl(path, attempt) {
  const url = new URL(path, VENDOR);
  if (attempt > 1) url.searchParams.set('retry', String(attempt - 1));
  return url.href;
}

/** Imports the vendored cubing.js scrambler (only when the first scramble is needed). */
async function loadVendoredCubing() {
  const attempt = ++vendorImports;
  const [scramble, search] = await Promise.all([
    import(vendorUrl('cubing/scramble.js', attempt)),
    import(vendorUrl('cubing/search.js', attempt)),
  ]);
  // logPerf: false stops a console warning per scramble. The vendored worker entry has a
  // content-hashed file name, so cubing.js's first way of starting its worker (an unhashed
  // URL) always fails with a 404 before it falls back to the hashed one; trying the hashed
  // one first skips that request (and is the only way that works in Node).
  search.setSearchDebug({ logPerf: false, prioritizeEsbuildWorkaroundForWorkerInstantiation: true });
  return { randomScrambleForEvent: scramble.randomScrambleForEvent };
}

/** Number of cube scrambles in one scramble of `eventId` (Multi-Blind: 2..200, else 1). */
function partCount(eventId, mbldCount = MBLD_MIN) {
  if (eventId !== MBLD) return 1;
  const n = Math.floor(Number(mbldCount));
  return Number.isFinite(n) ? Math.min(MBLD_MAX, Math.max(MBLD_MIN, n)) : MBLD_MIN;
}

/** @returns {Scramble} */
function makeScramble(eventId, parts, source) {
  const mbld = eventId === MBLD;
  return Object.freeze({
    eventId,
    text: mbld ? parts.join('\n') : parts[0],
    parts: mbld ? Object.freeze([...parts]) : null,
    source,
  });
}

/**
 * Scrambles for the timer. Never rejects; falls back to random-move scrambles.
 *
 * Events:
 *   'fallback' { eventId, reason }  a random-move scramble was handed out instead of a cubing.js
 *       one. reason: 'timeout' (cubing.js too slow), 'unavailable' (it could not be loaded, or
 *       was switched off after an error), 'error' (it failed this time), 'unsupported' (unknown
 *       event id), 'cancelled' (Multi-Blind: a newer request asked for another number of cubes
 *       before this one was finished, so it was stopped).
 */
export class ScrambleService extends Emitter {
  #loadCubing;
  #setTimeout;
  #clearTimeout;
  #now;
  #cubing = null; // the loaded module: { randomScrambleForEvent }
  #loading = null; // Promise while the import runs
  #importFailedAt = null;
  #disabled = false; // cubing.js rejected once: never call it again on this page
  #warm = new Set(); // events cubing.js has already produced a scramble for
  #prefetched = new Map(); // eventId -> job (one per event)
  #counts = new Map(); // eventId -> part count of the latest request (Multi-Blind)

  /**
   * @param {object} [options]
   * @param {() => Promise<{randomScrambleForEvent: (eventId: string) => Promise<unknown>}>} [options.loadCubing]
   *        default: imports the vendored copy in js/vendor/cubing/ on first use
   * @param {(fn: () => void, ms: number) => unknown} [options.setTimeout]  injectable for tests
   * @param {(id: unknown) => void} [options.clearTimeout]
   * @param {() => number} [options.now]  wall clock in ms (import retry interval)
   */
  constructor({
    loadCubing = loadVendoredCubing,
    setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout = (id) => globalThis.clearTimeout(id),
    now = () => Date.now(),
  } = {}) {
    super();
    this.#loadCubing = loadCubing;
    this.#setTimeout = setTimeout;
    this.#clearTimeout = clearTimeout;
    this.#now = now;
  }

  /**
   * The next scramble for `eventId`: the prefetched one when it is ready, otherwise a new one.
   * Then prefetches the following scramble for the same event in the background.
   * Gives a fallback scramble when cubing.js fails, cannot be loaded, or takes longer than
   * 20 s (first scramble of an event) / 12 s (later ones).
   *
   * @param {string} eventId
   * @param {{ mbldCount?: number }} [options]  Multi-Blind: number of cubes (2..200, default 2)
   * @returns {Promise<Scramble>} never rejects
   */
  async next(eventId, options = {}) {
    let count = partCount(eventId);
    try {
      count = partCount(eventId, options?.mbldCount);
      if (!isEventId(eventId)) return this.#fallback(eventId, count, 'unsupported');
      this.#counts.set(eventId, count);
      const job = this.#takePrefetched(eventId, count) ?? this.#start(eventId, count);
      const outcome = await this.#wait(job);
      if (outcome === TIMED_OUT) {
        // Let it finish in the background: it becomes this event's prefetched scramble.
        this.#keep(job);
        return this.#fallback(eventId, count, 'timeout');
      }
      if (!outcome) return this.#fallback(eventId, count, job.reason);
      this.#prefetchIfIdle(eventId);
      return outcome;
    } catch (err) {
      console.warn('Scramble generation failed; using a random-move scramble.', err);
      return this.#fallback(eventId, count, 'error');
    }
  }

  /**
   * Starts generating a scramble for `eventId` in the background (unless one is already
   * prefetched), so the next call to next() can return at once.
   *
   * Multi-Blind: with the number of cubes of the latest next() call (2 before the first one).
   *
   * @param {string} eventId
   */
  prefetch(eventId) {
    if (isEventId(eventId)) this.#prefetchIfIdle(eventId);
  }

  // ---- jobs: one cubing.js scramble (Multi-Blind: `count` of them, made one after another) ----

  #start(eventId, count) {
    const job = {
      eventId,
      count,
      result: undefined, // undefined while running, then a Scramble or null (failed)
      reason: null, // why it failed
      timedOut: false, // a next() call already gave up waiting for it once
      cancelled: false, // nobody wants it any more: make no further cubing.js calls
      onProgress: new Set(), // called after each finished part
    };
    job.promise = this.#run(job);
    return job;
  }

  async #run(job) {
    const settle = (result, reason = null) => {
      job.result = result;
      job.reason = reason;
      return result;
    };
    try {
      const cubing = await this.#getCubing();
      if (!cubing) return settle(null, 'unavailable');
      const parts = [];
      while (parts.length < job.count) {
        if (this.#disabled) return settle(null, 'unavailable');
        // Stop early when nobody wants it any more. The single cubing.js worker answers calls in
        // order, so the parts of a stale Multi-Blind scramble would delay the one asked for now.
        if (job.cancelled || job.count !== this.#wantedCount(job.eventId)) return settle(null, 'cancelled');
        const text = await this.#generate(cubing, job.eventId);
        if (text === null) return settle(null, 'error');
        parts.push(text);
        this.#warm.add(job.eventId);
        for (const fn of job.onProgress) fn();
      }
      return settle(makeScramble(job.eventId, parts, 'cubing'));
    } catch {
      return settle(null, 'error');
    }
  }

  async #generate(cubing, eventId) {
    let alg;
    try {
      alg = await cubing.randomScrambleForEvent(eventId);
    } catch (err) {
      this.#disabled = true;
      console.warn('cubing.js could not make a scramble; using random-move scrambles until the page is reloaded.', err);
      return null;
    }
    const text = String(alg ?? '').trim();
    return text || null;
  }

  /**
   * Resolves to the job's Scramble, null when it failed, or TIMED_OUT. The timeout restarts
   * after every finished Multi-Blind part, so each cubing.js call gets the full time. A job
   * that already timed out once is not waited for again: whoever asks gets a fallback at once
   * until it finishes (its result is then used by the next call).
   */
  #wait(job) {
    if (job.result !== undefined) return Promise.resolve(job.result);
    if (job.timedOut) return Promise.resolve(TIMED_OUT);
    return new Promise((resolve) => {
      let timer = null;
      const finish = (value) => {
        this.#clearTimeout(timer);
        job.onProgress.delete(arm);
        resolve(value);
      };
      const arm = () => {
        this.#clearTimeout(timer);
        const ms = this.#warm.has(job.eventId) ? LATER_TIMEOUT_MS : FIRST_TIMEOUT_MS;
        timer = this.#setTimeout(() => {
          job.timedOut = true;
          finish(TIMED_OUT);
        }, ms);
      };
      job.onProgress.add(arm);
      job.promise.then(finish);
      arm();
    });
  }

  /** The prefetched job for `eventId` if it can serve a request for `count` parts. */
  #takePrefetched(eventId, count) {
    const job = this.#prefetched.get(eventId);
    if (!job) return null;
    this.#prefetched.delete(eventId);
    if (job.count !== count || job.result === null) {
      job.cancelled = true;
      return null;
    }
    return job;
  }

  /** Keeps a job that timed out as the event's prefetched scramble (unless a usable one exists). */
  #keep(job) {
    const current = this.#prefetched.get(job.eventId);
    if (current && current.result !== null) {
      job.cancelled = true;
      return;
    }
    if (current) current.cancelled = true;
    this.#prefetched.set(job.eventId, job);
  }

  /** Parts wanted for `eventId` now: the latest requested Multi-Blind count, else the default. */
  #wantedCount(eventId) {
    return this.#counts.get(eventId) ?? partCount(eventId);
  }

  #prefetchIfIdle(eventId) {
    if (this.#disabled) return;
    const count = this.#wantedCount(eventId);
    const current = this.#prefetched.get(eventId);
    if (current && current.count === count && current.result !== null) return;
    if (current) current.cancelled = true;
    this.#prefetched.set(eventId, this.#start(eventId, count));
  }

  // ---- loading cubing.js ----

  /** The cubing.js module, or null while it is unavailable. Retries a failed import after a minute. */
  #getCubing() {
    if (this.#disabled) return Promise.resolve(null);
    if (this.#cubing) return Promise.resolve(this.#cubing);
    if (this.#loading) return this.#loading;
    if (this.#importFailedAt !== null && this.#now() - this.#importFailedAt < IMPORT_RETRY_MS) {
      return Promise.resolve(null);
    }
    // Every step runs asynchronously, so #loading is assigned before the finally() clears it.
    this.#loading = Promise.resolve()
      .then(() => this.#loadCubing())
      .then((mod) => {
        if (typeof mod?.randomScrambleForEvent !== 'function') {
          throw new TypeError('The cubing.js loader returned no randomScrambleForEvent()');
        }
        this.#cubing = mod;
        this.#importFailedAt = null;
        return mod;
      })
      .catch((err) => {
        this.#importFailedAt = this.#now();
        console.warn('Could not load cubing.js; using random-move scrambles for now.', err);
        return null;
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }

  #fallback(eventId, count, reason) {
    const id = isEventId(eventId) ? eventId : '333';
    const parts = Array.from({ length: count }, () => fallbackScramble(id));
    this.emit('fallback', { eventId, reason });
    return makeScramble(eventId, parts, 'fallback');
  }
}

/**
 * Lines to display a scramble on: Megaminx one per row (each row ends with U or U'), every
 * other event the whole text as one line.
 *
 * @param {string} eventId
 * @param {string} text
 * @returns {string[]}
 */
export function displayLines(eventId, text) {
  const value = String(text ?? '');
  return eventId === 'minx' ? megaminxRows(value) : [value];
}

function megaminxRows(text) {
  const rows = [];
  let row = [];
  for (const move of text.split(/\s+/).filter(Boolean)) {
    row.push(move);
    if (move === 'U' || move === "U'") {
      rows.push(row.join(' '));
      row = [];
    }
  }
  if (row.length) rows.push(row.join(' '));
  return rows;
}
