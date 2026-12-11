// Tests for js/scramble-fallback.js and js/scramble.js (DESIGN.md 7.1, 7.2).
//
// The last part uses the vendored cubing.js (js/vendor/cubing/) when it runs in this Node:
// its puzzle models check that fallback scrambles can be drawn, and a child process makes one
// real scramble per event. Both skip with a message when the vendored build cannot run.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { fallbackScramble } from '../js/scramble-fallback.js';
import { ScrambleService, displayLines } from '../js/scramble.js';
import { EVENTS, isEventId } from '../js/events.js';

const ALL_IDS = EVENTS.map((e) => e.id);
const VENDOR = new URL('../js/vendor/cubing/cubing/', import.meta.url);

/** Deterministic random numbers in [0, 1) (mulberry32). */
function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const moves = (text) => text.trim().split(/\s+/);

/** Many fallback scrambles of one event, from fixed seeds. */
function samples(eventId, count = 150) {
  return Array.from({ length: count }, (_, i) => fallbackScramble(eventId, seededRng(1000 + i)));
}

// ---- notation checkers (shared by the fallback tests and the real cubing.js smoke test) ----

const CUBE_AXIS = { U: 0, D: 0, L: 1, R: 1, F: 2, B: 2 };
const FTO_AXIS = { U: 0, D: 0, F: 1, B: 1, L: 2, BR: 2, R: 3, BL: 3 };
const CUBE_MOVE = /^(\d?)([UDLRFB])(w?)(['2]?)$/;
const ROTATION = /^[xyz]['2]?$/;
const CLOCK_SEQUENCE = 'U R D L ALL UR DR DL UL y2 U R D L ALL';

/** Face and axis of a cube move ("3Rw'" -> R); null for rotations. */
function cubeFace(move) {
  const match = CUBE_MOVE.exec(move);
  return match ? { face: match[2], axis: CUBE_AXIS[match[2]] } : null;
}

/** The first move that breaks "never the same face twice, never three on one axis", or null. */
function ruleBreak(faces) {
  for (let i = 1; i < faces.length; i++) {
    if (faces[i].face === faces[i - 1].face) return `same face twice at move ${i + 1}`;
    if (i >= 2 && faces[i].axis === faces[i - 1].axis && faces[i].axis === faces[i - 2].axis) {
      return `three moves on one axis at move ${i + 1}`;
    }
  }
  return null;
}

/** The layer a cube move turns, without its amount: "Rw'" -> "Rw". */
const layerOf = (move) => move.replace(/['2]$/, '');

function assertCubeMoves(list, allowedLayers, context) {
  for (const move of list) {
    assert.match(move, CUBE_MOVE, `${context}: "${move}" is not cube notation`);
    assert.ok(allowedLayers.has(layerOf(move)), `${context}: unexpected layer in "${move}"`);
  }
}

function checkMegaminx(text) {
  const lines = text.split('\n');
  assert.equal(lines.length, 7, 'Megaminx has 7 lines');
  for (const line of lines) {
    const list = moves(line);
    assert.equal(list.length, 11, `Megaminx line "${line}" has 11 moves`);
    list.slice(0, 10).forEach((move, i) => assert.match(move, i % 2 === 0 ? /^R(\+\+|--)$/ : /^D(\+\+|--)$/));
    assert.equal(list[10], list[9] === 'D++' ? 'U' : "U'", `U follows the last D in "${line}"`);
  }
}

function checkClock(text) {
  const list = moves(text);
  assert.equal(list.map((m) => m.replace(/\d[+-]$/, '')).join(' '), CLOCK_SEQUENCE);
  for (const move of list) {
    if (move !== 'y2') assert.match(move, /^[A-Z]+([0-6]\+|[1-5]-)$/, `clock move "${move}"`);
  }
}

function checkPyraminx(text, { exactLength = null } = {}) {
  const list = moves(text);
  const main = list.filter((m) => /^[ULRB]'?$/.test(m));
  const tips = list.slice(main.length);
  if (exactLength !== null) assert.equal(main.length, exactLength);
  for (const tip of tips) assert.match(tip, /^[brlu]'?$/, `Pyraminx tip "${tip}"`);
  const order = tips.map((t) => 'brlu'.indexOf(t[0]));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'tips in cubing.js order b r l u');
  assert.equal(new Set(order).size, order.length, 'each tip at most once');
  for (let i = 1; i < main.length; i++) assert.notEqual(main[i][0], main[i - 1][0], 'never the same face twice');
}

function checkSkewb(text) {
  const list = moves(text);
  for (const move of list) assert.match(move, /^[ULRB]'?$/, `Skewb move "${move}"`);
  for (let i = 1; i < list.length; i++) assert.notEqual(list[i][0], list[i - 1][0], 'never the same face twice');
  return list;
}

function checkFto(text) {
  const list = moves(text);
  for (const move of list) assert.match(move, /^(U|F|L|R|B|D|BL|BR)'?$/, `FTO move "${move}"`);
  const faces = list.map((m) => ({ face: m.replace("'", ''), axis: FTO_AXIS[m.replace("'", '')] }));
  for (let i = 1; i < faces.length; i++) assert.notEqual(faces[i].face, faces[i - 1].face, 'never the same face twice');
  return faces;
}

const SQ1_FORMAT = /^(\/ )?\(-?\d, -?\d\)( \/ \(-?\d, -?\d\))*( \/)?$/;

/**
 * Independent Square-1 checker: tracks the piece in each twelfth of both layers and returns
 * a description of the first illegal slice, or null. (js/scramble-fallback.js tracks only
 * where pieces meet; this keeps whole pieces.) Positions count clockwise seen from above from
 * one end of the slice; corners fill two positions. "(x, y)": top x twelfths clockwise from
 * above, bottom y twelfths clockwise from below. "/" flips positions 0..5 of both layers.
 */
function square1Problem(scramble) {
  let top = ['a', 'a', 'b', 'c', 'c', 'd', 'e', 'e', 'f', 'g', 'g', 'h'];
  let bottom = ['i', 'i', 'j', 'k', 'k', 'l', 'm', 'm', 'n', 'o', 'o', 'p'];
  const mod = (n) => ((n % 12) + 12) % 12;
  const straddles = (layer) => layer[11] === layer[0] || layer[5] === layer[6];
  let step = 0;
  for (const [token, x, y] of scramble.matchAll(/\((-?\d+), (-?\d+)\)|\//g)) {
    step++;
    if (token === '/') {
      if (straddles(top) || straddles(bottom)) return `step ${step}: a piece blocks the slice`;
      const newTop = top.slice();
      const newBottom = bottom.slice();
      for (let p = 0; p < 6; p++) {
        newTop[5 - p] = bottom[p];
        newBottom[5 - p] = top[p];
      }
      top = newTop;
      bottom = newBottom;
    } else {
      const newTop = new Array(12);
      const newBottom = new Array(12);
      for (let p = 0; p < 12; p++) {
        newTop[mod(p + Number(x))] = top[p];
        newBottom[mod(p - Number(y))] = bottom[p];
      }
      top = newTop;
      bottom = newBottom;
    }
  }
  return null;
}

function checkSquare1(text) {
  assert.match(text, SQ1_FORMAT, 'Square-1 format "(x, y) / (x, y) / ..."');
  for (const [, x, y] of text.matchAll(/\((-?\d), (-?\d)\)/g)) {
    for (const n of [Number(x), Number(y)]) assert.ok(n >= -5 && n <= 6, `turn ${n} within -5..6`);
  }
  assert.equal(square1Problem(text), null, `legal: ${text}`);
}

// ---- fallback scrambles -------------------------------------------------------------

describe('fallbackScramble', () => {
  test('covers every event and is deterministic for a seeded rng', () => {
    for (const id of ALL_IDS) {
      const a = fallbackScramble(id, seededRng(42));
      assert.equal(typeof a, 'string');
      assert.ok(a.length > 0, id);
      assert.equal(fallbackScramble(id, seededRng(42)), a, `${id} repeats for the same seed`);
      assert.notEqual(fallbackScramble(id, seededRng(43)), a, `${id} differs for another seed`);
    }
  });

  test('works with Math.random and rejects unknown events', () => {
    for (const id of ALL_IDS) assert.ok(fallbackScramble(id).length > 0);
    assert.throws(() => fallbackScramble('444mbf'), RangeError);
    assert.throws(() => fallbackScramble(''), RangeError);
  });

  test('cubes: lengths, move sets, no same face twice, no three on one axis', () => {
    const faces = ['U', 'D', 'L', 'R', 'F', 'B'];
    const wide = (prefix, list = faces) => list.map((f) => `${prefix}${f}w`);
    const specs = {
      222: { length: 11, layers: ['R', 'U', 'F'] },
      333: { length: 25, layers: faces },
      '333oh': { length: 25, layers: faces },
      444: { length: 40, layers: [...faces, ...wide('', ['U', 'R', 'F'])] },
      555: { length: 60, layers: [...faces, ...wide('')] },
      666: { length: 80, layers: [...faces, ...wide(''), ...wide('3', ['U', 'R', 'F'])] },
      777: { length: 100, layers: [...faces, ...wide(''), ...wide('3')] },
    };
    for (const [id, spec] of Object.entries(specs)) {
      const allowed = new Set(spec.layers);
      const seen = new Set();
      for (const text of samples(id)) {
        const list = moves(text);
        assert.equal(list.length, spec.length, `${id} length`);
        assertCubeMoves(list, allowed, id);
        assert.equal(ruleBreak(list.map(cubeFace)), null, `${id}: ${text}`);
        for (const move of list) seen.add(layerOf(move));
      }
      assert.deepEqual([...seen].sort(), [...allowed].sort(), `${id} uses every layer`);
    }
  });

  test('blindfolded: random-move cube scramble plus a random orientation', () => {
    const faces = ['U', 'D', 'L', 'R', 'F', 'B'];
    const specs = {
      '333bf': { length: 25, layers: faces, first: /^(Rw|Fw)['2]?$/, second: /^Dw['2]?$/ },
      '333mbf': { length: 25, layers: faces, first: /^(Rw|Fw)['2]?$/, second: /^Dw['2]?$/ },
      '444bf': { length: 40, layers: [...faces, 'Uw', 'Rw', 'Fw'], first: /^[xz]['2]?$/, second: /^y['2]?$/ },
      '555bf': { length: 60, layers: [...faces, ...faces.map((f) => `${f}w`)], first: /^3(Rw|Fw)['2]?$/, second: /^3Uw['2]?$/ },
    };
    for (const [id, spec] of Object.entries(specs)) {
      const allowed = new Set(spec.layers);
      const endings = new Set();
      for (const text of samples(id, 300)) {
        const list = moves(text);
        const body = list.slice(0, spec.length);
        const tail = list.slice(spec.length);
        assertCubeMoves(body, allowed, id);
        assert.ok(tail.length <= 2, `${id}: at most two orientation moves`);
        if (tail.length === 2) {
          assert.match(tail[0], spec.first);
          assert.match(tail[1], spec.second);
        } else if (tail.length === 1) {
          assert.ok(spec.first.test(tail[0]) || spec.second.test(tail[0]), `${id} orientation "${tail[0]}"`);
        }
        // The rules hold across the orientation moves too (rotations have no face).
        assert.equal(ruleBreak(list.map(cubeFace).filter(Boolean)), null, `${id}: ${text}`);
        endings.add(tail.join(' '));
      }
      assert.equal(endings.size, 24, `${id}: all 24 orientations occur`);
    }
  });

  test('Fewest Moves: R\' U\' F + 25 moves + R\' U\' F without cancellations', () => {
    for (const text of samples('333fm')) {
      const list = moves(text);
      assert.equal(list.length, 31);
      assert.deepEqual(list.slice(0, 3), ["R'", "U'", 'F']);
      assert.deepEqual(list.slice(-3), ["R'", "U'", 'F']);
      assertCubeMoves(list, new Set(['U', 'D', 'L', 'R', 'F', 'B']), '333fm');
      assert.equal(ruleBreak(list.map(cubeFace)), null, text);
    }
  });

  test('Megaminx: 7 Pochmann lines ending in U or U\'', () => {
    for (const text of samples('minx')) checkMegaminx(text);
  });

  test('Clock: the pin order cubing.js uses, amounts -5..6', () => {
    const amounts = new Set();
    for (const text of samples('clock')) {
      checkClock(text);
      for (const move of moves(text)) {
        if (move !== 'y2') amounts.add(move.replace(/^[A-Z]+/, ''));
      }
    }
    assert.equal(amounts.size, 12, 'every amount 0+..6+, 1-..5- occurs');
  });

  test('Pyraminx: 11 moves plus tips', () => {
    let tipCount = 0;
    for (const text of samples('pyram')) {
      checkPyraminx(text, { exactLength: 11 });
      tipCount += moves(text).length - 11;
    }
    assert.ok(tipCount > 0, 'tips occur');
  });

  test('Skewb: 11 moves over U L R B', () => {
    for (const text of samples('skewb')) assert.equal(checkSkewb(text).length, 11);
  });

  test('FTO: 30 moves over U F L R B D BL BR, no same face twice, no three on one axis', () => {
    const seen = new Set();
    for (const text of samples('fto')) {
      const faces = checkFto(text);
      assert.equal(faces.length, 30);
      assert.equal(ruleBreak(faces), null, text);
      for (const { face } of faces) seen.add(face);
    }
    assert.deepEqual([...seen].sort(), ['B', 'BL', 'BR', 'D', 'F', 'L', 'R', 'U']);
  });

  test('Square-1: 16 legal slices, checked by an independent model', () => {
    for (const text of samples('sq1', 400)) {
      checkSquare1(text);
      assert.equal(text.match(/\//g).length, 16);
      // Two slices in a row would cancel: no "(0, 0)" before a slice.
      assert.doesNotMatch(text, /\(0, 0\)/);
    }
  });

  test('the Square-1 checker itself agrees with real cubing.js scrambles', () => {
    const real = [
      '(-5, 0) / (-4, -1) / (3, 0) / (0, 3) / (0, -3) / (-2, 1) / (-1, 6) / (3, 3) / (-3, 0) / (-4, 0) / (0, 2) / (2, 0) / (0, -1) / (0, 3)',
      '(0, -1) / (3, 0) / (3, 0) / (0, 3) / (4, -5) / (3, -3) / (-1, -3) / (0, 3) / (1, 0) / (-4, 0) / (4, 0) / (6, 0) / (0, -2)',
      '(1, 3) / (5, 2) / (-5, 1) / (0, 3) / (5, 0) / (3, 0) / (1, 2) / (-4, 3) / (4, 0) / (5, 0) / (-2, -1)',
      '(0, -1) / (0, -3) / (-3, 0) / (-2, -5) / (2, 5) / (-3, 0) / (0, -5) / (0, 3) / (1, 0) / (2, -2) / (-2, -2) / (-4, 0) /',
      '(4, 0) / (-4, -1) / (0, 6) / (-2, -5) / (-1, -4) / (-3, 0) / (0, -2) / (0, 3) / (-5, 2) / (4, 2) / (-3, 0) / (4, 0) / (0, 2)',
      '(-5, -3) / (0, 3) / (3, 0) / (-3, 0) / (-1, -1) / (3, -3) / (0, -5) / (3, 0) / (0, 3) / (5, 3) / (1, 2) / (0, -1) / (0, 2)',
    ];
    for (const text of real) checkSquare1(text);
    // From the solved puzzle: the top turns 1 or -2 to line up, the bottom -1 or 2.
    for (const legal of ['(1, 0) /', '(0, -1) /', '(-2, 2) /', '(3, 3) /', '/ (6, 6) /']) assert.equal(square1Problem(legal), null, legal);
    for (const illegal of ['(-1, 0) /', '(0, 1) /', '(2, 0) /', '(1, 1) /', '(1, 0) / (1, 0) /']) {
      assert.notEqual(square1Problem(illegal), null, illegal);
    }
  });
});

// ---- displayLines ----------------------------------------------------------------------

describe('displayLines', () => {
  const minx = fallbackScramble('minx', seededRng(5));

  test('Megaminx: one line per row', () => {
    const lines = displayLines('minx', minx);
    assert.equal(lines.length, 7);
    assert.deepEqual(lines, minx.split('\n'));
    for (const line of lines) assert.match(line, /U'?$/);
  });

  test('Megaminx written on one line is split into its rows', () => {
    assert.deepEqual(displayLines('minx', minx.replaceAll('\n', ' ')), minx.split('\n'));
    assert.deepEqual(displayLines('minx', '  R++ D-- U\n\nR-- D++ U\'  R++ '), ['R++ D-- U', "R-- D++ U'", 'R++']);
    assert.deepEqual(displayLines('minx', ''), []);
  });

  test('Multi-Blind: the whole text (the view lists scramble.parts instead)', () => {
    assert.deepEqual(displayLines('333mbf', "R U F\nD2 B'"), ["R U F\nD2 B'"]);
  });

  test('other events: the whole text', () => {
    assert.deepEqual(displayLines('333', "R U R' U'"), ["R U R' U'"]);
    const sq1 = '(1, 0) / (-1, 0) /';
    assert.deepEqual(displayLines('sq1', sq1), [sq1]);
    assert.deepEqual(displayLines('clock', 'UR3+ y2 ALL1-'), ['UR3+ y2 ALL1-']);
  });
});

// ---- ScrambleService --------------------------------------------------------------------

/** Lets every pending promise reaction run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Timers the test moves forward by hand. */
class FakeClock {
  #now = 0;
  #seq = 0;
  #timers = new Map();

  now = () => this.#now;

  setTimeout = (fn, ms) => {
    const id = ++this.#seq;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return id;
  };

  clearTimeout = (id) => {
    this.#timers.delete(id);
  };

  /** Moves time forward by `ms`, running due timers in order (and pending promises between). */
  async advance(ms) {
    const target = this.#now + ms;
    for (;;) {
      await flush();
      const due = [...this.#timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.#timers.delete(due[0]);
      this.#now = due[1].at;
      due[1].fn();
    }
    this.#now = target;
    await flush();
  }
}

/** Stands in for cubing.js: records calls; answers them at once (auto) or when told to. */
class FakeCubing {
  calls = [];
  inFlight = 0;
  maxInFlight = 0;
  #count = 0;

  constructor({ auto = true } = {}) {
    this.auto = auto;
  }

  randomScrambleForEvent = (eventId) => {
    assert.ok(isEventId(eventId), `cubing.js must never be called with "${eventId}"`);
    const call = { eventId, settled: false, text: null };
    this.calls.push(call);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    const promise = new Promise((resolve, reject) => {
      const settle = () => {
        assert.equal(call.settled, false, 'a call is answered once');
        call.settled = true;
        this.inFlight--;
      };
      call.resolve = (text = `${eventId} scramble ${++this.#count}`) => {
        settle();
        call.text = text;
        resolve({ toString: () => text }); // like cubing.js's Alg
      };
      call.reject = (err = new Error('cubing.js failed')) => {
        settle();
        reject(err);
      };
    });
    if (this.auto) queueMicrotask(() => call.resolve());
    return promise;
  };

  pending() {
    return this.calls.filter((c) => !c.settled);
  }
}

function makeService({ cubing = new FakeCubing(), loadCubing } = {}) {
  const clock = new FakeClock();
  const fallbacks = [];
  const service = new ScrambleService({
    loadCubing: loadCubing ?? (async () => cubing),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
  });
  service.on('fallback', (detail) => fallbacks.push(detail));
  return { service, clock, cubing, fallbacks };
}

/** Starts next() and records its result when it settles. */
function track(promise) {
  const box = { value: undefined };
  promise.then((value) => {
    box.value = value;
  });
  return box;
}

describe('ScrambleService', () => {
  test('returns a cubing.js scramble, then prefetches the next one', async () => {
    const { service, cubing } = makeService();
    const first = await service.next('333');
    assert.deepEqual({ ...first }, { eventId: '333', text: cubing.calls[0].text, parts: null, source: 'cubing' });
    assert.ok(Object.isFrozen(first));
    await flush();
    assert.equal(cubing.calls.length, 2, 'the next scramble is prefetched');
    const second = await service.next('333');
    assert.equal(second.text, cubing.calls[1].text, 'the prefetched scramble is used');
    await flush();
    assert.equal(cubing.calls.length, 3, 'and the one after that is prefetched');
  });

  test('keeps one prefetched scramble per event', async () => {
    const { service, cubing } = makeService();
    await service.next('333');
    await service.next('pyram');
    await flush();
    const prefetchedPyram = cubing.calls.filter((c) => c.eventId === 'pyram')[1].text;
    const prefetched333 = cubing.calls.filter((c) => c.eventId === '333')[1].text;
    assert.equal((await service.next('333')).text, prefetched333);
    assert.equal((await service.next('pyram')).text, prefetchedPyram);
    service.prefetch('pyram'); // already prefetched: no new call
    await flush();
    assert.equal(cubing.calls.filter((c) => c.eventId === 'pyram').length, 3);
  });

  test('prefetch() starts a scramble that next() then returns at once', async () => {
    const { service, cubing } = makeService();
    service.prefetch('skewb');
    await flush();
    assert.equal(cubing.calls.length, 1);
    assert.equal((await service.next('skewb')).text, cubing.calls[0].text);
  });

  test('first scramble of an event: falls back after 20 s, keeps the late result', async () => {
    const { service, cubing, clock, fallbacks } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const result = track(service.next('444'));
    await clock.advance(19999);
    assert.equal(result.value, undefined, 'still waiting just before 20 s');
    await clock.advance(1);
    assert.equal(result.value.source, 'fallback');
    assert.equal(result.value.eventId, '444');
    assert.equal(moves(result.value.text).length, 40, 'a 4x4x4 random-move scramble');
    assert.deepEqual(fallbacks, [{ eventId: '444', reason: 'timeout' }]);

    // Asked again before cubing.js answers: no second wait, no second call.
    const again = track(service.next('444'));
    await flush();
    assert.equal(again.value?.source, 'fallback', 'a timed-out scramble is not waited for twice');
    assert.equal(cubing.calls.length, 1);

    cubing.calls[0].resolve('late 444 scramble');
    await flush();
    const late = await service.next('444');
    assert.equal(late.source, 'cubing');
    assert.equal(late.text, 'late 444 scramble', 'the late answer became the prefetched scramble');
  });

  test('later scrambles of an event fall back after 12 s', async () => {
    const { service, cubing, clock } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const first = track(service.next('333'));
    await flush();
    cubing.calls[0].resolve();
    await flush();
    assert.equal(first.value.source, 'cubing');
    assert.equal(cubing.pending().length, 1, 'the prefetch is running');

    const second = track(service.next('333'));
    await clock.advance(11999);
    assert.equal(second.value, undefined);
    await clock.advance(1);
    assert.equal(second.value.source, 'fallback');
  });

  test('a scramble that answers in time is returned (no timeout)', async () => {
    const { service, cubing, clock } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const result = track(service.next('sq1'));
    await clock.advance(15000);
    cubing.calls[0].resolve('(1, 0) /');
    await flush();
    assert.equal(result.value.source, 'cubing');
    assert.equal(result.value.text, '(1, 0) /');
  });

  test('a rejected call switches cubing.js off for the rest of the session', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { service, cubing, fallbacks } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const result = track(service.next('333'));
    await flush();
    cubing.calls[0].reject();
    await flush();
    assert.equal(result.value.source, 'fallback');
    assert.deepEqual(fallbacks, [{ eventId: '333', reason: 'error' }]);

    cubing.auto = true;
    for (const id of ['333', '222', 'sq1', '333mbf']) {
      assert.equal((await service.next(id)).source, 'fallback', id);
    }
    service.prefetch('444');
    await flush();
    assert.equal(cubing.calls.length, 1, 'never called again');
  });

  test('a rejection stops a Multi-Blind scramble that is still being made', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { service, cubing } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const result = track(service.next('333mbf', { mbldCount: 5 }));
    await flush();
    cubing.calls[0].resolve();
    await flush();
    cubing.calls[1].reject();
    await flush();
    assert.equal(result.value.source, 'fallback');
    assert.equal(result.value.parts.length, 5);
    assert.equal(cubing.calls.length, 2, 'no further parts were requested');
  });

  test('falls back when cubing.js cannot be loaded, retries the import after a minute', async (t) => {
    t.mock.method(console, 'warn', () => {});
    let loads = 0;
    let offline = true;
    const cubing = new FakeCubing();
    const { service, clock, fallbacks } = makeService({
      cubing,
      loadCubing: async () => {
        loads++;
        if (offline) throw new TypeError('Failed to fetch dynamically imported module');
        return cubing;
      },
    });
    assert.equal(loads, 0, 'nothing is loaded before the first scramble');
    const first = await service.next('333');
    assert.equal(first.source, 'fallback');
    assert.deepEqual(fallbacks, [{ eventId: '333', reason: 'unavailable' }]);
    assert.equal(loads, 1);

    offline = false;
    await clock.advance(59000);
    assert.equal((await service.next('333')).source, 'fallback');
    assert.equal(loads, 1, 'no new import within a minute');

    await clock.advance(1000);
    const third = await service.next('333');
    assert.equal(loads, 2, 'the import is tried again');
    assert.equal(third.source, 'cubing');
    await service.next('222');
    assert.equal(loads, 2, 'the loaded module is reused');
  });

  test('a loader that throws or returns no scrambler falls back', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const throwing = makeService({
      loadCubing: () => {
        throw new Error('sync failure');
      },
    });
    assert.equal((await throwing.service.next('clock')).source, 'fallback');
    const empty = makeService({ loadCubing: async () => ({}) });
    assert.equal((await empty.service.next('clock')).source, 'fallback');
  });

  test('Multi-Blind: N sequential calls, parts joined with newlines', async () => {
    const { service, cubing } = makeService();
    const s = await service.next('333mbf', { mbldCount: 3 });
    assert.equal(s.source, 'cubing');
    assert.equal(s.parts.length, 3);
    assert.deepEqual(s.parts, cubing.calls.slice(0, 3).map((c) => c.text));
    assert.equal(s.text, s.parts.join('\n'));
    assert.ok(Object.isFrozen(s.parts));
    assert.equal(cubing.maxInFlight, 1, 'one call at a time');
    assert.ok(cubing.calls.every((c) => c.eventId === '333mbf'));
  });

  test('Multi-Blind: a prefetched scramble is used only when the cube count matches', async () => {
    const { service, cubing } = makeService();
    await service.next('333mbf', { mbldCount: 3 });
    await flush();
    assert.equal(cubing.calls.length, 6, 'three more parts were prefetched');
    const prefetched = cubing.calls.slice(3, 6).map((c) => c.text);

    const same = await service.next('333mbf', { mbldCount: 3 });
    assert.deepEqual(same.parts, prefetched);
    await flush();
    const unused = cubing.calls.slice(6).map((c) => c.text);
    assert.equal(unused.length, 3);

    const more = await service.next('333mbf', { mbldCount: 4 });
    assert.equal(more.parts.length, 4);
    assert.ok(more.parts.every((p) => !unused.includes(p)), 'the 3-cube prefetch was not used');
    await flush();
    const next4 = cubing.calls.slice(-4).map((c) => c.text);
    assert.deepEqual((await service.next('333mbf', { mbldCount: 4 })).parts, next4, 'the new prefetch has 4 cubes');
  });

  test('Multi-Blind: each part gets the full timeout', async () => {
    const { service, cubing, clock } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const result = track(service.next('333mbf', { mbldCount: 3 }));
    for (let i = 0; i < 3; i++) {
      await clock.advance(11000); // each part well within its own limit, 33 s in all
      cubing.calls[i].resolve();
      await flush();
    }
    assert.equal(result.value.source, 'cubing');
    assert.equal(result.value.parts.length, 3);
  });

  test('Multi-Blind: a request for another number of cubes stops the older one early', async () => {
    const { service, cubing, fallbacks } = makeService({ cubing: new FakeCubing({ auto: false }) });
    const older = track(service.next('333mbf', { mbldCount: 5 }));
    await flush();
    cubing.calls[0].resolve();
    await flush();
    assert.equal(cubing.calls.length, 2, 'the older request is making its second cube');

    const newer = track(service.next('333mbf', { mbldCount: 3 }));
    await flush();
    cubing.calls[1].resolve();
    await flush();
    assert.equal(older.value.source, 'fallback', 'the older request stopped after its second cube');
    assert.equal(older.value.parts.length, 5);
    assert.deepEqual(fallbacks, [{ eventId: '333mbf', reason: 'cancelled' }]);

    for (let i = 2; i < 5; i++) {
      cubing.calls[i].resolve();
      await flush();
    }
    assert.equal(newer.value.source, 'cubing');
    assert.deepEqual(newer.value.parts, cubing.calls.slice(2, 5).map((c) => c.text));
    assert.equal(cubing.calls.length, 6, '2 cubes for the older request, 3 for the newer, then the prefetch');
  });

  test('prefetch() makes a Multi-Blind scramble with the latest number of cubes', async () => {
    const { service, cubing } = makeService();
    service.prefetch('333mbf');
    await flush();
    assert.equal(cubing.calls.length, 2, '2 cubes before any request');
    const first = await service.next('333mbf', { mbldCount: 2 });
    assert.deepEqual(first.parts, cubing.calls.slice(0, 2).map((c) => c.text), 'the prefetched scramble was used');

    await service.next('333mbf', { mbldCount: 4 });
    await flush();
    const before = cubing.calls.length; // the following 4-cube scramble is prefetched
    service.prefetch('333mbf'); // so this has nothing to do
    await flush();
    assert.equal(cubing.calls.length, before);
    const next = await service.next('333mbf', { mbldCount: 4 });
    assert.deepEqual(next.parts, cubing.calls.slice(before - 4, before).map((c) => c.text), 'served from the prefetch');
  });

  test('Multi-Blind fallback has one random-move scramble per cube', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { service } = makeService({ loadCubing: async () => Promise.reject(new Error('offline')) });
    const s = await service.next('333mbf', { mbldCount: 7 });
    assert.equal(s.source, 'fallback');
    assert.equal(s.parts.length, 7);
    assert.equal(new Set(s.parts).size, 7);
    assert.equal(s.text, s.parts.join('\n'));
    assert.equal((await service.next('333mbf', { mbldCount: 500 })).parts.length, 200, 'at most 200 cubes');
    assert.equal((await service.next('333mbf', { mbldCount: 1 })).parts.length, 2, 'at least 2 cubes');
    assert.equal((await service.next('333mbf', {})).parts.length, 2, 'default 2 cubes');
  });

  test('never calls cubing.js with an unknown event id', async () => {
    let loads = 0;
    const cubing = new FakeCubing();
    const { service, fallbacks } = makeService({
      cubing,
      loadCubing: async () => {
        loads++;
        return cubing;
      },
    });
    const s = await service.next('magic');
    assert.equal(s.source, 'fallback');
    assert.equal(s.eventId, 'magic');
    assert.equal(s.parts, null);
    assert.equal(moves(s.text).length, 25, 'a 3x3x3 random-move scramble');
    assert.deepEqual(fallbacks, [{ eventId: 'magic', reason: 'unsupported' }]);
    service.prefetch('magic');
    service.prefetch('__proto__');
    await flush();
    assert.equal(loads, 0);
    assert.equal(cubing.calls.length, 0);
  });

  test('next() never rejects', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const odd = [
      () => null,
      () => '',
      () => {
        throw new Error('synchronous throw');
      },
      () => ({
        toString() {
          throw new Error('broken alg');
        },
      }),
    ];
    for (const randomScrambleForEvent of odd) {
      const { service } = makeService({ loadCubing: async () => ({ randomScrambleForEvent }) });
      for (const id of [...ALL_IDS, 'nope', undefined]) {
        const s = await service.next(id, { mbldCount: 'many' });
        assert.equal(s.source, 'fallback');
        assert.equal(typeof s.text, 'string');
        assert.ok(s.text.length > 0);
      }
    }
  });
});

// ---- the real (vendored) cubing.js ---------------------------------------------------------

/** cubing.js's own puzzle models, or null when the vendored build cannot be imported here. */
async function loadPuzzles() {
  try {
    return await import(new URL('puzzles.js', VENDOR).href);
  } catch {
    return null;
  }
}

async function assertDrawable(puzzles, eventId, text) {
  const kpuzzle = await puzzles.puzzles[puzzles.eventInfo(eventId).puzzleID].kpuzzle();
  assert.doesNotThrow(() => kpuzzle.algToTransformation(text), `${eventId}: cubing.js reads "${text}"`);
}

/** Notation checks that apply to real and fallback scrambles alike. */
function checkNotation(eventId, text) {
  if (eventId === 'minx') return checkMegaminx(text);
  if (eventId === 'clock') return checkClock(text);
  if (eventId === 'pyram') return checkPyraminx(text);
  if (eventId === 'skewb') return checkSkewb(text);
  if (eventId === 'fto') return checkFto(text);
  if (eventId === 'sq1') return checkSquare1(text);
  for (const move of moves(text)) assert.ok(CUBE_MOVE.test(move) || ROTATION.test(move), `${eventId}: "${move}"`);
  return undefined;
}

// Runs in a child process as CommonJS --eval code: an "--input-type=module" flag would be
// inherited by cubing.js's worker thread, which then refuses to start. The service's timers
// never fire here, so a slow machine waits for cubing.js instead of falling back.
const CHILD = `
(async () => {
  const { ScrambleService } = await import(process.env.SCRAMBLE_MODULE);
  const { EVENTS } = await import(process.env.EVENTS_MODULE);
  const service = new ScrambleService({ setTimeout: () => 0, clearTimeout: () => {} });
  const fallbacks = [];
  service.on('fallback', (detail) => fallbacks.push(detail));
  const scrambles = {};
  for (const ev of EVENTS) {
    const s = await service.next(ev.id, { mbldCount: 2 });
    scrambles[ev.id] = { source: s.source, text: s.text, parts: s.parts };
  }
  process.stdout.write(JSON.stringify({ scrambles, fallbacks }), () => process.exit(0));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

/**
 * One scramble per event from a ScrambleService with its default (vendored) loader, made in a
 * child process: { scrambles, fallbacks }, or { error } when the child gave no answer.
 */
function realScrambles(timeoutMs) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      SCRAMBLE_MODULE: new URL('../js/scramble.js', import.meta.url).href,
      EVENTS_MODULE: new URL('../js/events.js', import.meta.url).href,
    };
    delete env.NODE_TEST_CONTEXT; // the child is not a test file
    const child = spawn(process.execPath, ['-e', CHILD], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        const firstError = stderr.trim().split('\n').find((line) => /error/i.test(line));
        resolve({ error: timedOut ? `no answer within ${timeoutMs / 1000} s` : firstError ?? `exit code ${code}` });
      }
    });
  });
}

describe('vendored cubing.js', () => {
  test('can read every fallback scramble (so the picture can draw it)', async (t) => {
    const puzzles = await loadPuzzles();
    if (!puzzles) {
      t.skip('js/vendor/cubing/cubing/puzzles.js cannot be imported in this Node');
      return;
    }
    for (const id of ALL_IDS) {
      for (const text of samples(id, 40)) await assertDrawable(puzzles, id, text);
    }
  });

  test('smoke test: one real scramble per event, same notation as the fallback', { timeout: 240000 }, async (t) => {
    if (!existsSync(fileURLToPath(new URL('scramble.js', VENDOR)))) {
      t.skip('js/vendor/cubing is missing');
      return;
    }
    const { scrambles, fallbacks, error } = await realScrambles(200000);
    if (error) {
      t.skip(`the vendored cubing.js cannot make scrambles in this Node (${error})`);
      return;
    }
    if (fallbacks.length > 0 && fallbacks.every((f) => f.reason === 'unavailable')) {
      t.skip('the vendored cubing.js cannot be imported in this Node');
      return;
    }
    assert.deepEqual(fallbacks, [], 'every scramble came from cubing.js');
    const puzzles = await loadPuzzles();
    for (const id of ALL_IDS) {
      const s = scrambles[id];
      assert.equal(s.source, 'cubing', id);
      if (id === '333mbf') {
        assert.equal(s.parts.length, 2);
        assert.equal(s.text, s.parts.join('\n'));
      } else {
        assert.equal(s.parts, null, id);
      }
      for (const text of s.parts ?? [s.text]) {
        assert.ok(text.length > 0, id);
        checkNotation(id, text);
        if (puzzles) await assertDrawable(puzzles, id, text);
      }
      checkNotation(id, fallbackScramble(id, seededRng(9))); // the fallback passes the same checks
    }
  });
});
