import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DNF,
  solveValue,
  trimCount,
  average,
  mean,
  rolling,
  computeStats,
  averageDetail,
  summaryOf,
  recordsOf,
  isMbldDnf,
  mbldPoints,
  compareMbld,
  multiBlindRecords,
  personalBests,
} from '../js/stats.js';
import { getEvent } from '../js/events.js';

const TIME = getEvent('333'); // stats: mo3 ao5 ao12 ao50 ao100 ao1000
const BIG = getEvent('666'); // a mean-of-3 event, with the same stats
const BLD = getEvent('333bf');
const FMC = getEvent('333fm');
const MBLD = getEvent('333mbf');
const KEYS = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'];

// ---- helpers ---------------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32) so failures are reproducible. */
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** count values made by `make(random, i)`, DNF with probability dnfRate(i). */
function series(count, seed, make, dnfRate = () => 0.03) {
  const random = prng(seed);
  return Array.from({ length: count }, (_, i) => (random() < dnfRate(i) ? DNF : make(random, i)));
}

/** Values as solveValue() produces them with decimals 2: hundredths, or seconds >= 10 min. */
const wcaTime = (ms) => (ms >= 600000 ? Math.floor(ms / 1000) * 1000 : Math.floor(ms / 10) * 10);
const randomTimes = (count, dnf, seed) =>
  series(count, seed, (random) => wcaTime(8000 + random() * 12000), () => dnf);

let nextId = 0;
/** A live solve record (DESIGN.md 3.1). */
function solve(e, t, p = 0, extra = {}) {
  nextId++;
  const d = 1_764_600_000_000 + nextId * 1000;
  return { id: `id${String(nextId).padStart(6, '0')}`, e, s: 1, t, p, sc: '', d, u: d, ...extra };
}
const timedSolves = (times, e = '333') => times.map((t) => (t === DNF ? solve(e, 10000, -1) : solve(e, t)));
const mbldSolve = (solved, attempted, t, p = 0) => solve('333mbf', t, p, { mb: [solved, attempted] });

/**
 * Exact half-up rounding of the mean sum / count with BigInt (independent of the module's
 * floating-point arithmetic). sum must be an integer.
 */
function exactMean(sum, count, kind, decimals) {
  const S = BigInt(sum);
  const C = BigInt(count);
  if (kind === 'fmc') return Number((200n * S + C) / (2n * C)) / 100;
  if (decimals === 3) return Number((2n * S + C) / (2n * C));
  if (S > 600000n * C) return Number((2n * S + 1000n * C) / (2000n * C)) * 1000;
  return Number((2n * S + 10n * C) / (20n * C)) * 10;
}

/** Naive window statistic: sort, count DNFs, trim ceil(n / 20) from each end. */
function bruteStat(window, key, kind, decimals) {
  const n = window.length;
  const dnfs = window.filter((v) => v === DNF).length;
  if (key.startsWith('mo')) {
    return dnfs > 0 ? DNF : exactMean(window.reduce((a, b) => a + b, 0), n, kind, decimals);
  }
  const trim = Math.ceil(n / 20);
  if (dnfs > trim) return DNF;
  const sorted = [...window].sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
  const kept = sorted.slice(trim, n - trim);
  return exactMean(kept.reduce((a, b) => a + b, 0), kept.length, kind, decimals);
}

function bruteRolling(values, key, kind = 'time', decimals = 2) {
  const n = Number(key.slice(2));
  return values.map((_, i) => (i < n - 1 ? null : bruteStat(values.slice(i - n + 1, i + 1), key, kind, decimals)));
}

/** Sample standard deviation (n - 1) of times under 10 minutes, rounded like their mean. */
function referenceSd(values, decimals = 2) {
  const avg = values.reduce((a, b) => a + b, 0) / values.length;
  const sd = Math.sqrt(values.reduce((a, v) => a + (v - avg) ** 2, 0) / (values.length - 1));
  return decimals === 3 ? Math.round(sd) : Math.round(sd / 10) * 10;
}

function assertSameSeries(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: index ${i} is ${actual[i]}, expected ${expected[i]}`);
    }
  }
}

function timeIt(fn) {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

// ---- singles, trimming, averages -------------------------------------------------------------

test('trimCount: 5% per side, rounded up', () => {
  const expected = { 3: 1, 5: 1, 12: 1, 20: 1, 21: 2, 25: 2, 50: 3, 100: 5, 1000: 50 };
  for (const [n, trim] of Object.entries(expected)) assert.equal(trimCount(Number(n)), trim, `n = ${n}`);
});

test('solveValue for every kind', () => {
  assert.equal(solveValue(solve('333', 12345), TIME), 12340);
  assert.equal(solveValue(solve('333', 12345), TIME, 3), 12345);
  assert.equal(solveValue(solve('333', 12345, 2000), TIME), 14340);
  assert.equal(solveValue(solve('333', 12345, 4000), TIME, 3), 16345);
  assert.equal(solveValue(solve('333', 12345, -1), TIME), DNF);
  assert.equal(solveValue(solve('666', 600990), BIG), 600000); // 10:00.99 -> 10:00
  assert.equal(solveValue(solve('666', 600990), BIG, 3), 600990);
  assert.equal(solveValue(solve('666', 598990, 2000), BIG), 600000); // the penalty counts
  assert.equal(solveValue(solve('333fm', 28), FMC), 28);
  assert.equal(solveValue(solve('333fm', 28, -1), FMC), DNF);
  assert.equal(solveValue(mbldSolve(8, 9, 3252340), MBLD), 3252340);
  assert.equal(solveValue(mbldSolve(2, 5, 3252340), MBLD), DNF);
  assert.equal(solveValue(mbldSolve(8, 9, 3252340, -1), MBLD), DNF);
  // Malformed records never produce NaN.
  assert.equal(solveValue({ t: NaN, p: 0 }, TIME), DNF);
  assert.equal(solveValue({ p: 0 }, TIME), DNF);
  assert.equal(solveValue({ t: 12340 }, TIME), 12340);
});

test('a DNF typed without a time (t: 0) stays a DNF whatever its penalty', () => {
  for (const p of [-1, 0, 2000, 4000]) {
    assert.equal(solveValue(solve('333', 0, p), TIME), DNF, `time, p ${p}`);
    assert.equal(solveValue(solve('333', 0, p), TIME, 3), DNF, `time, 3 decimals, p ${p}`);
    assert.equal(solveValue(solve('333fm', 0, p), FMC), DNF, `fmc, p ${p}`);
  }
  // 12.34, 11.50, DNF, 13.02, 12.80, then the DNF's penalty is cleared (or set to +2).
  const typed = (p) => [12340, 11500, 0, 13020, 12800].map((t) => solve('333', t, t === 0 ? p : 0));
  const asDnf = computeStats(typed(-1), TIME);
  for (const p of [0, 2000]) {
    const stats = computeStats(typed(p), TIME);
    assert.deepEqual(stats.best, { value: 11500, index: 1 }, `p ${p}`);
    assert.equal(stats.mean, 12420);
    assert.equal(stats.dnf, 1);
    assert.deepEqual(stats.rows, asDnf.rows);
    assert.deepEqual(stats.rolling, asDnf.rolling);
  }
  assert.equal(asDnf.rows.find((row) => row.key === 'ao5').current, 12720);
  const detail = averageDetail(typed(0), TIME, 'ao5', 4);
  assert.deepEqual(
    detail.entries.map((entry) => [entry.value, entry.trimmed]),
    [[12340, false], [11500, true], [DNF, true], [13020, false], [12800, false]],
  );
  // A real best single still counts as a personal best afterwards.
  const before = typed(0);
  assert.deepEqual(personalBests(before, [...before, solve('333', 11000)], TIME), ['single', 'ao5']);
  // Fewest Moves: 28, 30, DNF, then OK on the DNF.
  const fmc = computeStats([28, 30, 0].map((t) => solve('333fm', t)), FMC);
  assert.deepEqual(fmc.best, { value: 28, index: 0 });
  assert.equal(fmc.mean, 29);
  assert.equal(fmc.dnf, 1);
  assert.equal(fmc.rows.find((row) => row.key === 'mo3').current, DNF);
});

test('WCA examples: an ao5 with one DNF counts it as the worst; two DNFs make it DNF', () => {
  assert.equal(average([10000, DNF, 12000, 11000, 13000], 5), 12000);
  assert.equal(average([10000, 15000, 12000, 11000, 13000], 5), 12000);
  assert.equal(average([DNF, 10000, DNF, 11000, 12000], 5), DNF);
  assert.equal(average([DNF, DNF, DNF, DNF, DNF], 5), DNF);
});

test('WCA examples: a mean of 3 with a DNF is DNF', () => {
  assert.equal(mean([10000, DNF, 12000]), DNF);
  assert.equal(mean([10000, 11000, 12000]), 11000);
  assert.equal(mean([DNF, DNF, DNF]), DNF);
});

test('averages round half up on the integer scale', () => {
  // Means of exactly 12.345 and 12.344 seconds.
  assert.equal(mean([12340, 12350]), 12350);
  assert.equal(mean([12345, 12345, 12345]), 12350);
  assert.equal(mean([12344, 12344, 12344]), 12340);
  // ao12: the ten counting times sum to 123450 (mean 12.345) and 123440 (mean 12.344).
  const half = [10000, ...Array(5).fill(12340), ...Array(5).fill(12350), 20000];
  assert.equal(average(half, 12), 12350);
  const below = [10000, ...Array(6).fill(12340), ...Array(4).fill(12350), 20000];
  assert.equal(average(below, 12), 12340);
  // decimals 3 rounds to the millisecond.
  assert.equal(mean([12344, 12345], { decimals: 3 }), 12345);
  assert.equal(mean([12344, 12344, 12345], { decimals: 3 }), 12344);
});

test('averages over 10 minutes round to the nearest second', () => {
  assert.equal(mean([612340, 612660]), 613000); // 10:12.50
  assert.equal(mean([612340, 612650]), 612000); // 10:12.495
  assert.equal(mean([599990, 600000]), 600000); // 9:59.995 is under 10 minutes
  assert.equal(average([590000, 605000, 610000, 615000, 700000], 5), 610000);
  assert.equal(mean([612340, 612650], { decimals: 3 }), 612495);
});

test('Fewest Moves means are rounded to hundredths of a move, halves up', () => {
  assert.equal(mean([25, 25, 26], { kind: 'fmc' }), 25.33);
  assert.equal(mean([26, 26, 25], { kind: 'fmc' }), 25.67);
  assert.equal(mean([25, 26], { kind: 'fmc' }), 25.5);
  assert.equal(average([20, 25, 25, 26, 40], 5, { kind: 'fmc' }), 25.33);
  // 641 / 40 = 16.025 exactly, but Math.round(100 * (641 / 40)) gives 1602 in floats.
  const moves = [...Array(39).fill(16), 17];
  assert.equal(mean(moves, { kind: 'fmc' }), 16.03);
  assert.equal(computeStats(moves.map((t) => solve('333fm', t)), FMC).mean, 16.03);
});

test('average / mean argument handling', () => {
  assert.equal(average([1, 2, 3, 4], 5), null);
  assert.equal(average([1, 2, 3, 4, 5, 6], 5), null);
  assert.equal(average([1, 2], 2), null);
  assert.equal(average('12345', 5), null);
  assert.equal(mean([]), null);
  assert.equal(mean(null), null);
  // Anything that is not a finite, non-negative number counts as DNF.
  assert.equal(average([10000, NaN, 12000, 11000, 13000], 5), 12000);
  assert.equal(average([10000, null, -5, 11000, 13000], 5), DNF);
  assert.equal(mean([10000, undefined]), DNF);
});

// ---- rolling ---------------------------------------------------------------------------------

test('rolling matches a brute-force reference for every key', () => {
  const datasets = {
    typical: randomTimes(2500, 0.03, 1),
    // The DNF rate drifts between 1% and 9%, so ao100/ao1000 windows cross their DNF limit.
    dnfDrift: series(2500, 2, (r) => wcaTime(8000 + r() * 12000), (i) => 0.05 + 0.04 * Math.sin(i / 150)),
    dnfHeavy: series(2500, 3, (r) => wcaTime(8000 + r() * 12000), (i) => (i % 500 < 250 ? 0.3 : 0.6)),
    duplicates: series(2500, 4, (r) => 10000 + 10 * Math.floor(r() * 3), () => 0.03),
  };
  for (const [name, values] of Object.entries(datasets)) {
    for (const key of KEYS) assertSameSeries(rolling(values, key), bruteRolling(values, key), `${name} ${key}`);
  }
});

test('rolling matches the reference around 10 minutes, with decimals 3, and for Fewest Moves', () => {
  const tenMinutes = series(600, 5, (r) => wcaTime(590000 + r() * 25000));
  const millis = series(600, 6, (r) => Math.floor(8000 + r() * 12000));
  const moves = series(600, 7, (r) => 20 + Math.floor(r() * 26), () => 0.05);
  for (const key of ['mo3', 'ao5', 'ao12', 'ao50', 'ao100']) {
    assertSameSeries(rolling(tenMinutes, key), bruteRolling(tenMinutes, key), `10 min ${key}`);
    assertSameSeries(rolling(millis, key, { decimals: 3 }), bruteRolling(millis, key, 'time', 3), `ms ${key}`);
    assertSameSeries(rolling(moves, key, { kind: 'fmc' }), bruteRolling(moves, key, 'fmc'), `fmc ${key}`);
  }
});

test('rolling: shapes, DNF limits and bad keys', () => {
  assert.deepEqual(rolling([], 'ao5'), []);
  assert.deepEqual(rolling([10000, 11000, 12000, 13000], 'ao5'), [null, null, null, null]);
  assert.deepEqual(rolling([10000, 11000, 12000, 13000, 14000, DNF, DNF], 'ao5'), [
    null, null, null, null, 12000, 13000, DNF,
  ]);
  assert.deepEqual(rolling([10000, 11000, 12000, DNF], 'mo3'), [null, null, 11000, DNF]);
  // ao1000 drops 50 from each end: 50 DNFs still count, 51 make it DNF.
  const fifty = [...Array(950).fill(10000), ...Array(50).fill(DNF)];
  assert.equal(rolling(fifty, 'ao1000')[999], 10000);
  assert.equal(rolling([...fifty, DNF], 'ao1000')[1000], DNF);
  assert.throws(() => rolling([1, 2, 3], 'ao2'), RangeError);
  assert.throws(() => rolling([1, 2, 3], 'bo5'), RangeError);
  assert.throws(() => rolling([1, 2, 3], 'single'), RangeError);
});

test('rolling ao1000 over 20 000 values (3% DNF) takes < 300 ms', () => {
  const values = randomTimes(20000, 0.03, 11);
  const ms = timeIt(() => rolling(values, 'ao1000'));
  assert.ok(ms < 300, `took ${ms.toFixed(1)} ms`);
});

test('rolling ao5 and ao12 over 100 000 values take < 300 ms', () => {
  const values = randomTimes(100000, 0.03, 12);
  for (const key of ['ao5', 'ao12']) {
    const ms = timeIt(() => rolling(values, key));
    assert.ok(ms < 300, `${key} took ${ms.toFixed(1)} ms`);
  }
});

test('computeStats and personalBests over 20 000 solves take < 300 ms', () => {
  const solves = timedSolves(randomTimes(20000, 0.03, 13));
  assert.ok(timeIt(() => computeStats(solves, TIME)) < 300);
  assert.ok(timeIt(() => personalBests(solves.slice(0, -1), solves, TIME)) < 300);
});

// ---- computeStats --------------------------------------------------------------------------------

test('computeStats: timed event shape and values', () => {
  const times = [12000, 11000, DNF, 13000, 10000, 12500, 11500];
  const solves = timedSolves(times);
  const stats = computeStats(solves, TIME);
  assert.deepEqual(Object.keys(stats), ['count', 'dnf', 'mean', 'sd', 'best', 'worst', 'rows', 'rolling', 'success']);
  assert.equal(stats.count, 7);
  assert.equal(stats.dnf, 1);
  assert.equal(stats.mean, 11670); // 70000 / 6 = 11666.67 -> 11.67
  // sample SD of the six non-DNF times: sqrt(5833333.33 / 5) = 1080.12 ms -> 1.08 s
  assert.equal(stats.sd, 1080);
  assert.deepEqual(stats.best, { value: 10000, index: 4 });
  assert.deepEqual(stats.worst, { value: DNF, index: 2 });
  assert.deepEqual(stats.rows, [
    { key: 'mo3', n: 3, current: 11330, best: 11330, bestIndex: 6 },
    { key: 'ao5', n: 5, current: 12330, best: 12000, bestIndex: 4 },
  ]);
  assert.deepEqual(stats.rolling.ao5, [null, null, null, null, 12000, 12170, 12330]);
  assert.deepEqual(Object.keys(stats.rolling), [...TIME.stats]);
  for (const key of TIME.stats) assert.equal(stats.rolling[key].length, 7);
  assert.deepEqual(stats.rolling.ao12, Array(7).fill(null));
  assert.deepEqual(stats.rolling.mo3, [null, null, DNF, DNF, DNF, 11830, 11330]);
  assert.equal(stats.success, null);
});

test('computeStats: no solves', () => {
  const stats = computeStats([], TIME);
  assert.equal(stats.count, 0);
  assert.equal(stats.dnf, 0);
  assert.equal(stats.mean, null);
  assert.equal(stats.sd, null);
  assert.equal(stats.best, null);
  assert.equal(stats.worst, null);
  assert.deepEqual(stats.rows, []);
  for (const key of TIME.stats) assert.deepEqual(stats.rolling[key], []);
  assert.equal(stats.success, null);
});

test('computeStats: one solve has no SD; only DNFs have no mean', () => {
  const one = computeStats(timedSolves([12345]), TIME);
  assert.equal(one.mean, 12340);
  assert.equal(one.sd, null);
  const dnfs = computeStats(timedSolves([DNF, DNF, DNF]), TIME);
  assert.equal(dnfs.mean, null);
  assert.equal(dnfs.sd, null);
  assert.deepEqual(dnfs.best, { value: DNF, index: 0 });
  assert.deepEqual(dnfs.worst, { value: DNF, index: 0 });
  assert.deepEqual(dnfs.rows, [{ key: 'mo3', n: 3, current: DNF, best: DNF, bestIndex: 2 }]);
});

test('computeStats: decimals 3 keeps milliseconds', () => {
  const solves = timedSolves([12345, 12346, 12347]);
  assert.equal(computeStats(solves, TIME).rows[0].current, 12340);
  assert.equal(computeStats(solves, TIME, { decimals: 3 }).rows[0].current, 12346);
  assert.deepEqual(computeStats(solves, TIME, { decimals: 3 }).best, { value: 12345, index: 0 });
});

test('computeStats: the best window keeps the earliest of equal windows', () => {
  const times = [10000, 11000, 12000, 13000, 14000, 20000, 20000, 20000, 20000, 10000, 11000, 12000, 13000, 14000];
  const stats = computeStats(timedSolves(times), TIME);
  // The ao5 windows ending at 4, 12 and 13 are all 12.00.
  const ao5 = stats.rows.find((r) => r.key === 'ao5');
  assert.deepEqual(ao5, { key: 'ao5', n: 5, current: 12000, best: 12000, bestIndex: 4 });
  assert.equal(stats.rolling.ao5[12], 12000);
  // The mo3 windows ending at 2 and 11 are both 11.00.
  const mo3 = stats.rows.find((r) => r.key === 'mo3');
  assert.deepEqual(mo3, { key: 'mo3', n: 3, current: 13000, best: 11000, bestIndex: 2 });
  assert.equal(stats.rolling.mo3[11], 11000);
  // The same holds for singles.
  assert.deepEqual(stats.best, { value: 10000, index: 0 });
  assert.deepEqual(stats.worst, { value: 20000, index: 5 });
});

test('computeStats: rows equal the rolling minimum for random data', () => {
  const values = randomTimes(1500, 0.05, 21);
  const stats = computeStats(timedSolves(values), TIME);
  for (const row of stats.rows) {
    const line = bruteRolling(values, row.key);
    const finite = line.filter((v) => v !== null);
    const min = Math.min(...finite);
    assert.equal(row.best, min, row.key);
    assert.equal(row.bestIndex, line.indexOf(min), row.key);
    assert.equal(row.current, line.at(-1), row.key);
  }
  assert.deepEqual(stats.rows.map((r) => r.key), ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000']);
});

test('computeStats: blindfolded events report the success rate', () => {
  const stats = computeStats(timedSolves([60000, DNF, 70000, DNF, 65000], '333bf'), BLD);
  assert.deepEqual(stats.success, { solved: 3, total: 5 });
  assert.equal(stats.dnf, 2);
  assert.equal(stats.mean, 65000);
  assert.deepEqual(stats.rows.map((r) => r.key), ['mo3', 'ao5']);
  assert.equal(stats.rows[1].current, DNF);
  assert.deepEqual(Object.keys(stats.rolling), [...BLD.stats]);
  assert.deepEqual(computeStats([], BLD).success, { solved: 0, total: 0 });
});

test('computeStats: Fewest Moves', () => {
  const solves = [28, 30, 25, 33, 27].map((t) => solve('333fm', t)).concat(solve('333fm', 31, -1));
  const stats = computeStats(solves, FMC);
  assert.equal(stats.count, 6);
  assert.equal(stats.dnf, 1);
  assert.equal(stats.mean, 28.6);
  assert.deepEqual(stats.best, { value: 25, index: 2 });
  assert.deepEqual(stats.worst, { value: DNF, index: 5 });
  assert.equal(stats.sd, 3.05); // sqrt(37.2 / 4) = 3.0496
  assert.deepEqual(stats.rows, [
    { key: 'mo3', n: 3, current: DNF, best: 27.67, bestIndex: 2 },
    { key: 'ao5', n: 5, current: 30, best: 28.33, bestIndex: 4 },
  ]);
  assert.deepEqual(stats.rolling.mo3, [null, null, 27.67, 29.33, 28.33, DNF]);
  assert.equal(stats.success, null);
});

test('computeStats: Multi-Blind shape', () => {
  const solves = [
    mbldSolve(5, 6, 3000000), // 4 points
    mbldSolve(2, 5, 1500000), // DNF
    mbldSolve(8, 9, 3252340), // 7 points
    mbldSolve(7, 7, 3500000), // 7 points, slower
    mbldSolve(9, 9, 3600000, -1), // DNF penalty
  ];
  const stats = computeStats(solves, MBLD);
  assert.deepEqual(stats, {
    count: 5,
    dnf: 2,
    mean: null,
    sd: null,
    best: { value: null, index: 2 },
    worst: null,
    rows: [],
    rolling: {},
    success: { solved: 3, total: 5 },
    points: { best: 7, mean: 6 },
  });
  const none = computeStats([], MBLD);
  assert.equal(none.best, null);
  assert.deepEqual(none.points, { best: null, mean: null });
  const onlyDnf = computeStats([mbldSolve(1, 2, 600000), mbldSolve(2, 5, 1200000)], MBLD);
  assert.deepEqual(onlyDnf.best, { value: null, index: 0 });
  assert.deepEqual(onlyDnf.points, { best: null, mean: null });
  assert.deepEqual(onlyDnf.success, { solved: 0, total: 2 });
});

// ---- averageDetail ---------------------------------------------------------------------------

const trimmedIndexes = (detail) => detail.entries.filter((e) => e.trimmed).map((e) => e.index);

test('averageDetail marks the best and worst of an ao5', () => {
  const solves = timedSolves([20000, 12000, 10000, 15000, 11000, 13000]);
  const detail = averageDetail(solves, TIME, 'ao5', 5);
  assert.equal(detail.key, 'ao5');
  assert.equal(detail.n, 5);
  assert.equal(detail.value, 12000);
  assert.deepEqual(detail.entries.map((e) => e.index), [1, 2, 3, 4, 5]);
  assert.deepEqual(detail.entries.map((e) => e.value), [12000, 10000, 15000, 11000, 13000]);
  assert.equal(detail.entries[0].solve, solves[1]);
  assert.deepEqual(trimmedIndexes(detail), [2, 3]);
});

test('averageDetail: DNFs are the worst; two DNFs make the average DNF', () => {
  const one = averageDetail(timedSolves([12000, DNF, 10000, 15000, 11000]), TIME, 'ao5', 4);
  assert.equal(one.value, 12670);
  assert.deepEqual(trimmedIndexes(one), [1, 2]);
  const two = averageDetail(timedSolves([DNF, 12000, 10000, DNF, 11000]), TIME, 'ao5', 4);
  assert.equal(two.value, DNF);
  assert.deepEqual(trimmedIndexes(two), [0, 2]); // the earliest DNF is the trimmed one
});

test('averageDetail: ties trim the earliest entry', () => {
  const same = averageDetail(timedSolves([12000, 12000, 12000, 12000, 12000]), TIME, 'ao5', 4);
  assert.equal(same.value, 12000);
  assert.deepEqual(trimmedIndexes(same), [0, 1]);
  const ties = averageDetail(timedSolves([13000, 10000, 13000, 10000, 12000]), TIME, 'ao5', 4);
  assert.deepEqual(trimmedIndexes(ties), [0, 1]);
});

test('averageDetail: larger averages, means, decimals and out-of-range windows', () => {
  const values = randomTimes(130, 0.05, 31);
  const solves = timedSolves(values);
  const ao12 = averageDetail(solves, TIME, 'ao12', 40);
  assert.equal(ao12.entries.length, 12);
  assert.equal(trimmedIndexes(ao12).length, 2);
  assert.equal(ao12.value, rolling(values, 'ao12')[40]);
  const ao100 = averageDetail(solves, TIME, 'ao100', 129);
  assert.equal(trimmedIndexes(ao100).length, 10);
  assert.equal(ao100.value, rolling(values, 'ao100')[129]);
  // The kept entries are exactly the middle of the sorted window, as the trimmed mean uses.
  const byValue = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
  const all = ao100.entries.map((e) => e.value).sort(byValue);
  const kept = ao100.entries.filter((e) => !e.trimmed).map((e) => e.value).sort(byValue);
  assert.deepEqual(kept, all.slice(5, 95));
  const mo3 = averageDetail(timedSolves([12345, 12345, 12346]), TIME, 'mo3', 2, { decimals: 3 });
  assert.equal(mo3.value, 12345);
  assert.deepEqual(trimmedIndexes(mo3), []);
  assert.equal(averageDetail(solves, TIME, 'ao5', 3), null);
  assert.equal(averageDetail(solves, TIME, 'ao5', 130), null);
  assert.equal(averageDetail(solves, TIME, 'ao5', 4.5), null);
  assert.equal(averageDetail(solves, TIME, 'single', 4), null);
  assert.equal(averageDetail([mbldSolve(8, 9, 3252340)], MBLD, 'mo3', 0), null);
});

test('averageDetail for Fewest Moves', () => {
  const solves = [28, 30, 25, 33, 27].map((t) => solve('333fm', t));
  const detail = averageDetail(solves, FMC, 'ao5', 4);
  assert.equal(detail.value, 28.33);
  assert.deepEqual(trimmedIndexes(detail), [2, 3]);
  assert.deepEqual([detail.best, detail.worst, detail.dnf, detail.trimmed], [25, 33, 0, 2]);
  // σ of the counted 28, 30 and 27 moves: sqrt(4.667 / 2) = 1.528, in hundredths of a move.
  assert.equal(detail.sd, 1.53);
});

/** The fields averageDetail() adds for the average dialog, as a list. */
const extras = (detail) => [detail.best, detail.worst, detail.dnf, detail.trimmed, detail.sd];

test('averageDetail: best, worst, DNFs, results not counted and σ of an ao5 with one DNF', () => {
  const detail = averageDetail(timedSolves([12000, DNF, 10000, 15000, 11000]), TIME, 'ao5', 4);
  assert.deepEqual(Object.keys(detail), ['key', 'n', 'value', 'entries', 'best', 'worst', 'dnf', 'trimmed', 'sd']);
  assert.equal(detail.value, 12670);
  // The DNF is the worst result. σ of the three counted results, 12.00, 15.00 and 11.00:
  // sqrt(8666666.67 / 2) = 2081.67 ms, rounded like the average.
  assert.deepEqual(extras(detail), [10000, DNF, 1, 2, 2080]);
  const clean = averageDetail(timedSolves([12000, 13000, 10000, 15000, 11000]), TIME, 'ao5', 4);
  assert.deepEqual(extras(clean), [10000, 15000, 0, 2, 1000], 'without a DNF the worst is the slowest time');
});

test('averageDetail: an ao5 with two DNFs is a DNF average without σ', () => {
  const two = averageDetail(timedSolves([DNF, 12000, 10000, DNF, 11000]), TIME, 'ao5', 4);
  assert.equal(two.value, DNF);
  assert.deepEqual(extras(two), [10000, DNF, 2, 2, null]);
  const all = averageDetail(timedSolves([DNF, DNF, DNF, DNF, DNF]), TIME, 'ao5', 4);
  assert.deepEqual(extras(all), [DNF, DNF, 5, 2, null], 'only DNFs: the best is a DNF too');
});

test('averageDetail: a mean of 3 counts every result', () => {
  const mo3 = averageDetail(timedSolves([12000, 11000, 13000]), TIME, 'mo3', 2);
  assert.equal(mo3.value, 12000);
  assert.deepEqual(extras(mo3), [11000, 13000, 0, 0, 1000]);
  const dnf = averageDetail(timedSolves([12000, DNF, 13000]), TIME, 'mo3', 2);
  assert.equal(dnf.value, DNF);
  assert.deepEqual(extras(dnf), [12000, DNF, 1, 0, null]);
  // σ is rounded like the mean: to hundredths with 2 decimals, to milliseconds with 3.
  const solves = timedSolves([12345, 12346, 12350]);
  assert.equal(averageDetail(solves, TIME, 'mo3', 2).sd, 10); // 12.34, 12.34, 12.35: σ 5.77 ms
  assert.equal(averageDetail(solves, TIME, 'mo3', 2, { decimals: 3 }).sd, 3); // σ 2.65 ms
});

test('averageDetail: ao12, ao100 and ao1000 leave out 2, 10 and 100 results', () => {
  // The best (10.00) and the DNF are not counted: σ of 10.50 to 15.00 in steps of 0.50.
  const times = [12000, 10000, 15000, DNF, 11000, 13000, 14000, 12500, 11500, 13500, 10500, 14500];
  const ao12 = averageDetail(timedSolves(times), TIME, 'ao12', 11);
  assert.equal(ao12.value, 12750);
  assert.deepEqual(extras(ao12), [10000, DNF, 1, 2, 1510]); // sqrt(20625000 / 9) = 1513.8 ms

  const values = randomTimes(1200, 0.02, 32);
  const solves = timedSolves(values);
  for (const [key, end, trimmed] of [['ao100', 150, 10], ['ao1000', 1199, 100]]) {
    const detail = averageDetail(solves, TIME, key, end);
    const window = values.slice(end - detail.n + 1, end + 1);
    assert.notEqual(detail.value, DNF, `${key}: a window that counts`);
    assert.equal(detail.trimmed, trimmed, key);
    assert.equal(detail.dnf, window.filter((v) => v === DNF).length, key);
    assert.equal(detail.best, Math.min(...window), key);
    assert.equal(detail.worst, Math.max(...window), key);
    const counted = detail.entries.filter((e) => !e.trimmed).map((e) => e.value);
    assert.equal(counted.length, detail.n - trimmed, key);
    assert.equal(detail.sd, referenceSd(counted), key);
  }
});

// ---- ranges and records (the Explore view) ---------------------------------------------------

/** mean, sd and median of a summaryOf() result. */
const rounded = ({ mean, sd, median }) => ({ mean, sd, median });

test('summaryOf: count, DNFs, best, worst, mean, σ and median of a range', () => {
  const values = [12000, 11000, DNF, 13000, 10000, 12500, 11500];
  const summary = summaryOf(values, TIME);
  assert.deepEqual(summary, {
    count: 7,
    dnf: 1,
    best: 10000,
    bestIndex: 4,
    worst: 13000, // the slowest time, not the DNF
    worstIndex: 3,
    mean: 11670,
    sd: 1080,
    median: 11750, // between 11.50 and 12.00
  });
  // mean and σ are those of computeStats() for the same solves.
  const stats = computeStats(timedSolves(values), TIME);
  assert.equal(summary.mean, stats.mean);
  assert.equal(summary.sd, stats.sd);
});

test('summaryOf: no results, only DNFs, one result', () => {
  const nothing = { count: 0, dnf: 0, best: null, bestIndex: null, worst: null, worstIndex: null, mean: null, sd: null, median: null };
  assert.deepEqual(summaryOf([], TIME), nothing);
  assert.deepEqual(summaryOf([DNF, DNF, DNF], TIME), { ...nothing, count: 3, dnf: 3 });
  assert.deepEqual(summaryOf([DNF, 12340], TIME), {
    count: 2,
    dnf: 1,
    best: 12340,
    bestIndex: 1,
    worst: 12340,
    worstIndex: 1,
    mean: 12340,
    sd: null, // needs two results
    median: 12340,
  });
});

test('summaryOf: the median of an odd and of an even number of results', () => {
  assert.equal(summaryOf([13000, 10000, 12000], TIME).median, 12000);
  assert.equal(summaryOf([DNF, 13000, DNF, 10000, 12000], TIME).median, 12000, 'DNFs are left out');
  assert.equal(summaryOf([13000, 10000, 12000, 11000], TIME).median, 11500);
  assert.equal(summaryOf([20000, DNF, 10000], TIME).median, 15000);
});

test('summaryOf: mean, σ and median are rounded like averages (2 or 3 decimals, Fewest Moves)', () => {
  // 12.34 and 12.35: the mean and median 12.345 round half up to 12.35; σ 7.07 ms to 0.01.
  assert.deepEqual(rounded(summaryOf([12340, 12350], TIME)), { mean: 12350, sd: 10, median: 12350 });
  // With 3 decimals the millisecond stays: 12.3415 -> 12.342, σ 2.12 ms -> 2 ms.
  assert.deepEqual(rounded(summaryOf([12340, 12343], TIME, { decimals: 3 })), { mean: 12342, sd: 2, median: 12342 });
  assert.deepEqual(rounded(summaryOf([12340, 12343], TIME)), { mean: 12340, sd: 0, median: 12340 });
  // Over 10 minutes means round to whole seconds: 10:13.50 -> 10:14.
  assert.deepEqual(rounded(summaryOf([612000, 615000], TIME)), { mean: 614000, sd: 2120, median: 614000 });
  // Fewest Moves: hundredths of a move.
  const fmc = summaryOf([28, 30, 25, 33, 27, DNF], FMC);
  assert.deepEqual(fmc, { count: 6, dnf: 1, best: 25, bestIndex: 2, worst: 33, worstIndex: 3, mean: 28.6, sd: 3.05, median: 28 });
  assert.deepEqual(rounded(summaryOf([25, 26], FMC)), { mean: 25.5, sd: 0.71, median: 25.5 });
  assert.deepEqual(rounded(summaryOf([25, 26, 26], FMC)), { mean: 25.67, sd: 0.58, median: 26 });
});

test('summaryOf: the earliest of equal results, indexes into the values given, any array-like', () => {
  const ties = summaryOf([11000, 10000, 12000, 10000, 12000], TIME);
  assert.deepEqual([ties.bestIndex, ties.worstIndex], [1, 2]);
  const part = summaryOf([15000, 9000, 12000, 11000, 14000].slice(2), TIME);
  assert.deepEqual([part.best, part.bestIndex, part.worst, part.worstIndex], [11000, 1, 14000, 2]);
  const typed = summaryOf(Float64Array.from([12000, DNF, 10000]), TIME);
  assert.deepEqual([typed.count, typed.dnf, typed.best, typed.bestIndex, typed.mean], [3, 1, 10000, 2, 11000]);
  // Anything that is not a finite, non-negative number counts as DNF.
  assert.deepEqual([summaryOf([12000, null, NaN, -5, undefined], TIME).dnf, summaryOf(['12000'], TIME).dnf], [4, 1]);
});

test('recordsOf: each result better than every earlier one, oldest first', () => {
  const values = [null, null, 12000, 13000, 11000, 11000, DNF, 10500, 12000];
  assert.deepEqual(recordsOf(values), [
    { index: 2, value: 12000, previous: null },
    { index: 4, value: 11000, previous: 12000 },
    { index: 7, value: 10500, previous: 11000 },
  ]);
});

test('recordsOf: nulls, DNFs and ties never set a record', () => {
  assert.deepEqual(recordsOf([]), []);
  assert.deepEqual(recordsOf([null, null, null]), []);
  assert.deepEqual(recordsOf([DNF, DNF, DNF]), []);
  assert.deepEqual(recordsOf([12000, 12000, 12000]), [{ index: 0, value: 12000, previous: null }]);
  // After only DNFs, the first finite result is the first record.
  assert.deepEqual(recordsOf([DNF, null, DNF, 15000, DNF, 14990]), [
    { index: 3, value: 15000, previous: null },
    { index: 5, value: 14990, previous: 15000 },
  ]);
  // Anything that is not a finite number is skipped.
  assert.deepEqual(recordsOf([NaN, undefined, '9000', -Infinity, 9000]), [{ index: 4, value: 9000, previous: null }]);
});

test('recordsOf matches a brute-force reference on singles and every rolling statistic', () => {
  const values = randomTimes(1200, 0.03, 33);
  const stats = computeStats(timedSolves(values), TIME);
  const reference = (series) => {
    const list = Array.from(series);
    const records = [];
    list.forEach((value, i) => {
      if (!Number.isFinite(value)) return;
      const earlier = list.slice(0, i).filter((v) => Number.isFinite(v));
      if (earlier.every((v) => value < v)) records.push({ index: i, value, previous: earlier.length ? Math.min(...earlier) : null });
    });
    return records;
  };
  assert.deepEqual(recordsOf(Float64Array.from(values)), reference(values), 'singles');
  for (const key of TIME.stats) {
    const records = recordsOf(stats.rolling[key]);
    assert.deepEqual(records, reference(stats.rolling[key]), key);
    assert.ok(records.length > 1 || key === 'ao1000', `${key}: several records`);
    // The last record is the best value the statistics table shows.
    assert.equal(records.at(-1)?.value, stats.rows.find((row) => row.key === key).best, key);
  }
});

// ---- Multi-Blind ----------------------------------------------------------------------------------

test('Multi-Blind DNF and points table (WCA 9f12c)', () => {
  const cases = [
    [1, 2, true, 0],
    [2, 2, false, 2],
    [2, 3, false, 1],
    [2, 4, false, 0],
    [2, 5, true, -1],
    [3, 6, false, 0],
    [1, 1, true, 1],
    [0, 2, true, -2],
    [8, 9, false, 7],
  ];
  for (const [solved, attempted, dnf, points] of cases) {
    const s = mbldSolve(solved, attempted, 1800000);
    assert.equal(isMbldDnf(s), dnf, `${solved}/${attempted} DNF`);
    assert.equal(mbldPoints(s), points, `${solved}/${attempted} points`);
  }
  assert.equal(isMbldDnf(mbldSolve(8, 9, 3252340, -1)), true);
  assert.equal(isMbldDnf({ t: 1000, p: 0 }), true); // no mb: cannot be scored
  assert.equal(mbldPoints({ t: 1000, p: 0 }), 0);
});

test('compareMbld: more points, then less time (whole seconds), then fewer unsolved', () => {
  const a = mbldSolve(8, 9, 3252340); // 7 points, 54:12
  const b = mbldSolve(7, 7, 3252990); // 7 points, 54:12, 0 unsolved
  const c = mbldSolve(7, 7, 3300000); // 7 points, 55:00
  const d = mbldSolve(9, 10, 3000000); // 8 points
  const e = mbldSolve(2, 4, 600000); // 0 points
  const f = mbldSolve(1, 2, 60000); // DNF
  const g = mbldSolve(9, 9, 3000000, -1); // DNF (penalty)
  const sorted = [f, e, a, g, c, b, d].sort(compareMbld);
  assert.deepEqual(sorted, [d, b, a, c, e, f, g]);
  assert.ok(compareMbld(b, a) < 0); // same points and second: fewer unsolved wins
  assert.ok(compareMbld(a, c) < 0);
  assert.ok(compareMbld(e, f) < 0); // any valid result beats a DNF
  assert.equal(compareMbld(f, g), 0);
  assert.equal(compareMbld(a, mbldSolve(8, 9, 3252990)), 0);
});

test('multiBlindRecords: each attempt that beats every earlier one by the WCA ranking', () => {
  const solves = [
    mbldSolve(2, 5, 1500000), // 0: DNF
    mbldSolve(5, 6, 3000000), // 1: 4 points in 50:00, the first record
    mbldSolve(5, 6, 3100000), // 2: 4 points, slower
    mbldSolve(5, 6, 3000500), // 3: 4 points in the same second: a tie is not a record
    mbldSolve(6, 7, 3500000), // 4: 5 points
    mbldSolve(1, 2, 600000), // 5: DNF
    mbldSolve(6, 6, 3600000), // 6: 6 points
    mbldSolve(9, 9, 1000000, -1), // 7: DNF (penalty)
    mbldSolve(6, 6, 3500000), // 8: 6 points, faster
  ];
  assert.deepEqual(multiBlindRecords(solves), [
    { index: 1, previousIndex: null },
    { index: 4, previousIndex: 1 },
    { index: 6, previousIndex: 4 },
    { index: 8, previousIndex: 6 },
  ]);
});

test('multiBlindRecords: fewer unsolved cubes break a tie; DNFs alone set no record', () => {
  // 7 points in 54:12 both times, the second with every cube solved.
  const tie = [mbldSolve(8, 9, 3252340), mbldSolve(7, 7, 3252990)];
  assert.deepEqual(multiBlindRecords(tie), [
    { index: 0, previousIndex: null },
    { index: 1, previousIndex: 0 },
  ]);
  assert.deepEqual(multiBlindRecords([]), []);
  assert.deepEqual(multiBlindRecords([mbldSolve(1, 2, 600000), mbldSolve(9, 9, 3600000, -1)]), []);
  // Random attempts against a brute-force reference.
  const random = prng(34);
  const attempts = Array.from({ length: 300 }, () => {
    const attempted = 2 + Math.floor(random() * 10);
    const solved = Math.floor(random() * (attempted + 1));
    return mbldSolve(solved, attempted, 600000 + Math.floor(random() * 3000000), random() < 0.05 ? -1 : 0);
  });
  const expected = [];
  attempts.forEach((attempt, i) => {
    if (isMbldDnf(attempt)) return;
    if (attempts.slice(0, i).every((earlier) => isMbldDnf(earlier) || compareMbld(attempt, earlier) < 0)) {
      expected.push({ index: i, previousIndex: expected.at(-1)?.index ?? null });
    }
  });
  const records = multiBlindRecords(attempts);
  assert.deepEqual(records, expected);
  assert.ok(records.length > 2);
  // The last record is the best attempt.
  assert.equal(compareMbld(attempts[records.at(-1).index], [...attempts].sort(compareMbld)[0]), 0);
});

// ---- personal bests ---------------------------------------------------------------------------

/** personalBests for the list without and with its last solve. */
const pbsOf = (solves, ev = TIME, opts) => personalBests(solves.slice(0, -1), solves, ev, opts);

test('personalBests: the first solve is not a PB', () => {
  assert.deepEqual(pbsOf(timedSolves([12000])), []);
  assert.deepEqual(personalBests([], [], TIME), []);
});

test('personalBests: singles must strictly improve on an existing time', () => {
  assert.deepEqual(pbsOf(timedSolves([12000, 11000])), ['single']);
  assert.deepEqual(pbsOf(timedSolves([12000, 12000])), []);
  assert.deepEqual(pbsOf(timedSolves([12000, 12004])), []); // same as displayed
  assert.deepEqual(pbsOf(timedSolves([12000, 13000])), []);
  assert.deepEqual(pbsOf(timedSolves([12000, DNF])), []);
  // After only DNFs there is no record yet.
  assert.deepEqual(pbsOf(timedSolves([DNF, DNF, 12000])), []);
  // decimals 3 tells 12.341 from 12.345.
  const close = timedSolves([12345, 12341]);
  assert.deepEqual(pbsOf(close), []);
  assert.deepEqual(pbsOf(close, TIME, { decimals: 3 }), ['single']);
});

test('personalBests: ao5 and mo3 records', () => {
  // The first ao5 is not a PB (nor is this mo3: 14.33 > 13.33).
  assert.deepEqual(pbsOf(timedSolves([12000, 15000, 13000, 14000, 16000])), []);
  // Base: ao5 = 14.00 (15, 13, 14 counting), best mo3 = 14.00, best single = 12.00.
  const base = [15000, 13000, 14000, 16000, 12000];
  // 12.50: ao5 13.17 and mo3 13.50 are records, the single is not.
  assert.deepEqual(pbsOf(timedSolves([...base, 12500])), ['mo3', 'ao5']);
  // 15.00: the new ao5 is 14.00 again - equal is not a PB.
  assert.deepEqual(pbsOf(timedSolves([...base, 15000])), []);
  // 11.00: a new best single that also sets mo3 and ao5 records.
  assert.deepEqual(pbsOf(timedSolves([...base, 11000])), ['single', 'mo3', 'ao5']);
  // A previous ao5 that was only ever DNF is not a record to beat.
  assert.deepEqual(pbsOf(timedSolves([DNF, DNF, 12000, 13000, 14000, 15000])), []);
});

test('personalBests also works when the new solve is not the newest', () => {
  const solves = timedSolves([12000, 13000, 14000, 15000, 16000, 17000]);
  const inserted = solve('333', 9000);
  const after = [solves[0], solves[1], inserted, ...solves.slice(2)];
  assert.deepEqual(personalBests(solves, after, TIME), ['single', 'mo3', 'ao5']);
});

test('personalBests agrees with full recomputation on random sequences', () => {
  const random = prng(41);
  const values = randomTimes(400, 0.08, 42);
  const all = timedSolves(values);
  const recordOf = (list, key) => {
    const stats = computeStats(list, TIME);
    if (key === 'single') return stats.best?.value ?? null;
    return stats.rows.find((r) => r.key === key)?.best ?? null;
  };
  for (let len = 1; len < all.length; len += 1 + Math.floor(random() * 7)) {
    const before = all.slice(0, len);
    // Alternate between appending and inserting the new solve somewhere in the middle.
    const at = len % 2 ? len : Math.floor(random() * len);
    const after = [...before.slice(0, at), all[len], ...before.slice(at)];
    const expected = ['single', ...TIME.stats].filter((key) => {
      const old = recordOf(before, key);
      const now = recordOf(after, key);
      return old !== null && old !== DNF && now < old;
    });
    assert.deepEqual(personalBests(before, after, TIME), expected, `length ${len}, inserted at ${at}`);
  }
});

test('personalBests reports every statistic up to ao1000, for mean-of-3 events too', () => {
  for (const ev of [TIME, BIG, BLD, FMC]) {
    // 1,001 results, each better than the one before: the last one improves every record.
    const solves = Array.from({ length: 1001 }, (_, i) => solve(ev.id, ev.kind === 'fmc' ? 2000 - i : 30000 - 10 * i));
    assert.ok(ev.stats.includes('ao1000'), ev.id);
    assert.deepEqual(pbsOf(solves, ev), ['single', ...ev.stats], ev.id);
  }
});

test('personalBests for Fewest Moves', () => {
  const solves = [30, 28, 29, 27].map((t) => solve('333fm', t));
  assert.deepEqual(pbsOf(solves, FMC), ['single', 'mo3']);
  assert.deepEqual(pbsOf([30, 28, 29, 28].map((t) => solve('333fm', t)), FMC), ['mo3']);
});

test('personalBests for Multi-Blind compares results with compareMbld', () => {
  assert.deepEqual(pbsOf([mbldSolve(5, 6, 3000000)], MBLD), []);
  assert.deepEqual(pbsOf([mbldSolve(5, 6, 3000000), mbldSolve(6, 7, 3500000)], MBLD), ['single']);
  assert.deepEqual(pbsOf([mbldSolve(5, 6, 3000000), mbldSolve(5, 6, 3000500)], MBLD), []);
  assert.deepEqual(pbsOf([mbldSolve(5, 6, 3000000), mbldSolve(5, 6, 2990000)], MBLD), ['single']);
  assert.deepEqual(pbsOf([mbldSolve(5, 6, 3000000), mbldSolve(2, 5, 600000)], MBLD), []);
  assert.deepEqual(pbsOf([mbldSolve(1, 2, 600000), mbldSolve(5, 6, 3000000)], MBLD), []);
});
