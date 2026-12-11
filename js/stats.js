// Statistics (DESIGN.md section 5). Pure: no DOM, no storage.
//
// A value is a number (milliseconds, or moves for Fewest Moves), DNF (Infinity), or null
// for "no value". Singles are first reduced to WCA precision (wcaSingle). Averages and
// means come back already rounded the way they are displayed - wcaAverage() for timed
// events, hundredths of a move for Fewest Moves (as the WCA software does) - so every
// comparison (best average, personal bests) agrees with what the user sees.

import { statKind, statSize } from './events.js';
import { isMbldDnf, lacksTime, mbldPoints, wcaAverage, wcaSingle } from './util/format.js';

// Multi-Blind scoring is defined next to its formatting; it is part of this API too.
export { isMbldDnf, mbldPoints };

/** The value of a DNF. It compares greater than any time, so sorting puts DNFs last. */
export const DNF = Infinity;

/** A finite, non-negative number stays; anything else counts as DNF (never NaN). */
function asValue(v) {
  return typeof v === 'number' && v >= 0 && v < Infinity ? v : DNF;
}

const compareValues = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The value a solve contributes to statistics.
 *   time: DNF when p === -1, else wcaSingle(t + penalty, decimals)
 *   fmc:  DNF when p === -1, else the move count t
 *   mbld: DNF when isMbldDnf(solve), else the time t (rank results with compareMbld)
 * A timed or Fewest Moves solve without a result (lacksTime: a DNF typed without a time has
 * t: 0) is DNF whatever its penalty, so it can never count as a perfect 0.00. Malformed
 * records (no valid time) count as DNF instead of producing NaN.
 * @param {object} solve  solve record (DESIGN.md 3.1)
 * @param {{kind: string}} ev  event from js/events.js
 * @param {2|3} [decimals=2]
 * @returns {number} milliseconds, moves, or DNF
 */
export function solveValue(solve, ev, decimals = 2) {
  if (ev.kind === 'mbld') return isMbldDnf(solve) ? DNF : asValue(solve.t);
  if (solve.p === -1 || lacksTime(solve, ev)) return DNF;
  if (ev.kind === 'fmc') return asValue(solve.t);
  return asValue(wcaSingle(solve.t + (solve.p > 0 ? solve.p : 0), decimals));
}

/**
 * Number of results removed from EACH end of an average of n: 5% rounded up, like
 * csTimer (5 -> 1, 12 -> 1, 25 -> 2, 50 -> 3, 100 -> 5, 1000 -> 50).
 * 'mo' statistics are never trimmed.
 * @param {number} n
 * @returns {number}
 */
export function trimCount(n) {
  return Math.ceil((n * 5) / 100);
}

/**
 * sum / count rounded half up to hundredths (Fewest Moves means, Multi-Blind points).
 * Dividing 100 * sum, an exact integer, keeps exact halves exact: 641 / 40 = 16.025 gives
 * 16.03, where Math.round(100 * (641 / 40)) would give 16.02.
 */
function hundredthsMean(sum, count) {
  return Math.round((100 * sum) / count) / 100;
}

/** round(sum, count): the mean sum / count rounded the way it is displayed. */
function meanRounder(kind, decimals) {
  if (kind === 'fmc') return hundredthsMean;
  return (sum, count) => wcaAverage(sum / count, decimals);
}

const STAT_KEY = /^(?:ao|mo)[1-9]\d*$/;

/** { kind: 'ao' | 'mo', n } for a statistic key such as 'ao12' or 'mo3', else null. */
function parseStatKey(key) {
  if (typeof key !== 'string' || !STAT_KEY.test(key)) return null;
  const kind = statKind(key);
  const n = statSize(key);
  // A trimmed average needs at least one counting result.
  return kind === 'ao' && n < 3 ? null : { kind, n };
}

/** parseStatKey() for keys that must be valid (ev.stats, rolling()). */
function statOf(key) {
  const stat = parseStatKey(key);
  if (!stat) throw new RangeError(`Unknown statistic "${key}"`);
  return stat;
}

// ---- Averages and means -------------------------------------------------------------------

/** Trimmed mean of the n values (DNF-safe), rounded with `round`. */
function trimmedMean(values, n, round) {
  const trim = trimCount(n);
  const sorted = values.slice().sort(compareValues);
  // DNFs sort last: if one is left after trimming, there were more DNFs than the trim.
  if (sorted[n - trim - 1] === DNF) return DNF;
  let sum = 0;
  for (let i = trim; i < n - trim; i++) sum += sorted[i];
  return round(sum, n - 2 * trim);
}

/** Plain mean, DNF if any value is DNF, rounded with `round`. */
function plainMean(values, round) {
  let sum = 0;
  for (const v of values) {
    if (v === DNF) return DNF;
    sum += v;
  }
  return round(sum, values.length);
}

/**
 * Trimmed mean of exactly n values (an 'ao' statistic). DNF when more than trimCount(n)
 * values are DNF (WCA 9f8/9f9: two DNFs make an ao5 a DNF); otherwise the values are
 * sorted, trimCount(n) are dropped from each end, and the mean of the rest is rounded
 * like every average (wcaAverage(), or hundredths of a move for kind 'fmc').
 * Anything that is not a finite non-negative number counts as DNF.
 * @param {number[]} values  values as produced by solveValue()
 * @param {number} n  window size (>= 3); returns null unless values.length === n
 * @param {{kind?: string, decimals?: 2|3}} [opts]  rounding: the event kind and decimals
 * @returns {number|null}
 */
export function average(values, n, { kind = 'time', decimals = 2 } = {}) {
  if (!Array.isArray(values) || !Number.isInteger(n) || n < 3 || values.length !== n) return null;
  return trimmedMean(values.map(asValue), n, meanRounder(kind, decimals));
}

/**
 * Mean of all values (an 'mo' statistic): DNF if any value is DNF (WCA 9f10/9f11),
 * otherwise rounded like every average. null for an empty list.
 * @param {number[]} values  values as produced by solveValue()
 * @param {{kind?: string, decimals?: 2|3}} [opts]  rounding: the event kind and decimals
 * @returns {number|null}
 */
export function mean(values, { kind = 'time', decimals = 2 } = {}) {
  if (!Array.isArray(values) || values.length === 0) return null;
  return plainMean(values.map(asValue), meanRounder(kind, decimals));
}

// ---- Rolling statistics ----------------------------------------------------------------------

/**
 * A multiset of finite values for a sliding window. Values are identified by their rank in
 * a fixed sorted list of distinct values; two Fenwick trees over those ranks hold the count
 * and the sum of the values present, so add, remove and "sum of the k smallest" each take
 * O(log m). Duplicates are just counts > 1.
 */
class RankWindow {
  #values;
  #size;
  #count;
  #sum;
  #topStep = 1;

  /** @param {Float64Array} distinct  sorted distinct values */
  constructor(distinct) {
    this.#values = distinct;
    this.#size = distinct.length;
    this.#count = new Int32Array(this.#size + 1);
    this.#sum = new Float64Array(this.#size + 1);
    while (this.#topStep * 2 <= this.#size) this.#topStep *= 2;
  }

  add(rank) {
    this.#update(rank, 1);
  }

  remove(rank) {
    this.#update(rank, -1);
  }

  #update(rank, delta) {
    const amount = delta * this.#values[rank];
    for (let i = rank + 1; i <= this.#size; i += i & -i) {
      this.#count[i] += delta;
      this.#sum[i] += amount;
    }
  }

  /** Sum of the k smallest values present (k must not exceed how many are present). */
  sumSmallest(k) {
    if (k <= 0) return 0;
    // Descend the tree to the last rank whose cumulative count is still below k; the
    // remaining values all equal the value at the next rank.
    let pos = 0;
    let left = k;
    let total = 0;
    for (let step = this.#topStep; step > 0; step >>= 1) {
      const next = pos + step;
      if (next <= this.#size && this.#count[next] < left) {
        pos = next;
        left -= this.#count[next];
        total += this.#sum[next];
      }
    }
    return total + left * this.#values[pos];
  }
}

/** Sorted distinct finite values and each position's rank among them (-1 for DNF). */
function rankValues(values) {
  const sorted = Float64Array.from(values.filter((v) => v !== DNF)).sort();
  let size = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (size === 0 || sorted[i] !== sorted[size - 1]) sorted[size++] = sorted[i];
  }
  const distinct = sorted.subarray(0, size);
  const ranks = new Int32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    ranks[i] = values[i] === DNF ? -1 : lowerBound(distinct, values[i]);
  }
  return { distinct, ranks };
}

/** Index of the first element >= target in a sorted array. */
function lowerBound(sorted, target) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Rolling plain mean: a running sum and DNF count. O(N). */
function rollingMean(values, n, round) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  let dnf = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === DNF) dnf++;
    else sum += values[i];
    if (i >= n) {
      if (values[i - n] === DNF) dnf--;
      else sum -= values[i - n];
    }
    if (i >= n - 1) out[i] = dnf > 0 ? DNF : round(sum, n);
  }
  return out;
}

/** Rolling trimmed mean over a RankWindow. O(N log N). */
function rollingTrimmed(values, n, round, { distinct, ranks }) {
  const out = new Array(values.length).fill(null);
  const trim = trimCount(n);
  const inWindow = new RankWindow(distinct);
  let dnf = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === DNF) dnf++;
    else inWindow.add(ranks[i]);
    if (i >= n) {
      if (values[i - n] === DNF) dnf--;
      else inWindow.remove(ranks[i - n]);
    }
    if (i < n - 1) continue;
    // DNFs are the largest values, so when they fit in the trimmed top they are all
    // dropped and the counting results are the finite values ranked trim .. n - trim - 1.
    if (dnf > trim) out[i] = DNF;
    else out[i] = round(inWindow.sumSmallest(n - trim) - inWindow.sumSmallest(trim), n - 2 * trim);
  }
  return out;
}

/**
 * Rolling series of one statistic over clean values (numbers or DNF).
 * `getRanks` lazily supplies rankValues(values), so callers can share it between keys.
 */
function rollingSeries(values, stat, round, getRanks) {
  if (values.length < stat.n) return new Array(values.length).fill(null);
  if (stat.kind === 'mo') return rollingMean(values, stat.n, round);
  return rollingTrimmed(values, stat.n, round, getRanks());
}

/**
 * Rolling statistic: element i is the statistic over values[i-n+1..i], or null while
 * i < n-1. Trimmed averages use a sorted window (O(N log N)); means a running sum (O(N)).
 * @param {number[]} values  values as produced by solveValue(); anything that is not a
 *   finite non-negative number counts as DNF
 * @param {string} key  'ao5' | 'ao12' | 'ao50' | 'ao100' | 'ao1000' | 'mo3' (any aoN with
 *   N >= 3 or moN works)
 * @param {{kind?: string, decimals?: 2|3}} [opts]  rounding: the event kind and decimals
 * @returns {(number|null)[]}
 * @throws {RangeError} for an unknown key
 */
export function rolling(values, key, { kind = 'time', decimals = 2 } = {}) {
  const stat = statOf(key);
  const clean = Array.from(values, asValue);
  return rollingSeries(clean, stat, meanRounder(kind, decimals), () => rankValues(clean));
}

/**
 * Best (lowest) non-null entry among series[0..end) and its index; the earliest entry
 * wins ties, and a series of only DNFs gives its first DNF. null when there is none.
 */
function bestEntry(series, end = series.length) {
  let index = -1;
  for (let i = 0; i < end; i++) {
    const v = series[i];
    if (v !== null && (index === -1 || v < series[index])) index = i;
  }
  return index === -1 ? null : { value: series[index], index };
}

// ---- Summary statistics ------------------------------------------------------------------------

/**
 * Sample standard deviation (n - 1) of the values that are not DNF, or null when fewer
 * than 2 are. Rounded like a mean (`round`) so it displays with the same precision.
 */
function sampleSd(values, round) {
  let count = 0;
  let sum = 0;
  for (const v of values) {
    if (v === DNF) continue;
    count++;
    sum += v;
  }
  if (count < 2) return null;
  const avg = sum / count;
  let squares = 0;
  for (const v of values) if (v !== DNF) squares += (v - avg) ** 2;
  return round(Math.sqrt(squares / (count - 1)), 1);
}

/** count, dnf, mean, sd, best and worst of a list of single values. */
function summarizeSingles(values, round) {
  let dnf = 0;
  let sum = 0;
  let best = null;
  let worst = null;
  values.forEach((value, index) => {
    if (value === DNF) dnf++;
    else sum += value;
    if (best === null || value < best.value) best = { value, index };
    if (worst === null || value > worst.value) worst = { value, index };
  });
  const solved = values.length - dnf;
  return {
    count: values.length,
    dnf,
    mean: solved > 0 ? round(sum, solved) : null,
    sd: sampleSd(values, round),
    best,
    worst,
  };
}

/** Index of the best attempt by compareMbld (earliest on ties), or -1 for none. */
function bestMbldIndex(solves) {
  let index = -1;
  solves.forEach((solve, i) => {
    if (index === -1 || compareMbld(solve, solves[index]) < 0) index = i;
  });
  return index;
}

function multiBlindStats(solves, ev) {
  let dnf = 0;
  let scored = 0;
  let pointsSum = 0;
  for (const solve of solves) {
    if (isMbldDnf(solve)) {
      dnf++;
    } else {
      scored++;
      pointsSum += mbldPoints(solve);
    }
  }
  const bestIndex = bestMbldIndex(solves);
  const bestSolve = solves[bestIndex];
  return {
    count: solves.length,
    dnf,
    mean: null,
    sd: null,
    best: bestIndex === -1 ? null : { value: null, index: bestIndex },
    worst: null,
    rows: [],
    rolling: {},
    success: ev.bld ? { solved: solves.length - dnf, total: solves.length } : null,
    points: {
      best: bestSolve && !isMbldDnf(bestSolve) ? mbldPoints(bestSolve) : null,
      mean: scored > 0 ? hundredthsMean(pointsSum, scored) : null,
    },
  };
}

/**
 * Statistics for a list of solves.
 * @param {object[]} solves  live solves in scope, sorted oldest -> newest
 * @param {object} ev  event from js/events.js
 * @param {{decimals?: 2|3}} [opts]
 * @returns {{
 *   count: number, dnf: number,
 *   mean: number|null,          // mean of the non-DNF singles, rounded (csTimer "mean")
 *   sd: number|null,            // sample standard deviation (n - 1) of the non-DNF singles,
 *                               // rounded like a mean (format it with average: true)
 *   best: {value: number, index: number}|null,   // best single, earliest on ties
 *   worst: {value: number, index: number}|null,  // worst single (DNF counts as worst)
 *   rows: {key: string, n: number, current: number, best: number, bestIndex: number}[],
 *                               // one per ev.stats key with count >= n; best = lowest
 *                               // window (DNF only if every window is DNF; ties keep the
 *                               // earliest); bestIndex = index of that window's last solve
 *   rolling: Object<string, (number|null)[]>,    // every ev.stats key, same length as solves
 *   success: {solved: number, total: number}|null // blindfolded events only
 * }}
 * Multi-Blind returns { count, dnf, mean: null, sd: null, best: {value: null, index}|null
 * (by compareMbld), worst: null, rows: [], rolling: {}, success, points: {best, mean} },
 * where points.best is the best attempt's points and points.mean the mean points of the
 * non-DNF attempts (two decimals); both are null without a non-DNF attempt.
 */
export function computeStats(solves, ev, { decimals = 2 } = {}) {
  if (ev.kind === 'mbld') return multiBlindStats(solves, ev);
  const values = solves.map((solve) => solveValue(solve, ev, decimals));
  const round = meanRounder(ev.kind, decimals);
  const summary = summarizeSingles(values, round);
  let ranks = null;
  const getRanks = () => (ranks ??= rankValues(values));
  const rows = [];
  const series = {};
  for (const key of ev.stats) {
    const stat = statOf(key);
    const line = rollingSeries(values, stat, round, getRanks);
    series[key] = line;
    if (values.length >= stat.n) {
      const best = bestEntry(line);
      rows.push({ key, n: stat.n, current: line[line.length - 1], best: best.value, bestIndex: best.index });
    }
  }
  return {
    ...summary,
    rows,
    rolling: series,
    success: ev.bld ? { solved: summary.count - summary.dnf, total: summary.count } : null,
  };
}

/**
 * Marks the trimmed entries of an average: the `trim` best, then the `trim` worst of the
 * rest (DNFs are the worst). Among equal values the earliest entry is the one trimmed.
 */
function markTrimmed(entries, trim) {
  const byBest = [...entries].sort((a, b) => compareValues(a.value, b.value) || a.index - b.index);
  for (const entry of byBest.slice(0, trim)) entry.trimmed = true;
  const byWorst = entries
    .filter((entry) => !entry.trimmed)
    .sort((a, b) => compareValues(b.value, a.value) || a.index - b.index);
  for (const entry of byWorst.slice(0, trim)) entry.trimmed = true;
}

/**
 * The window of statistic `key` that ends at endIndex (inclusive), for the average dialog.
 * @param {object[]} solves  the same list given to computeStats()
 * @param {object} ev
 * @param {string} key  an ev.stats key such as 'ao5' or 'mo3'
 * @param {number} endIndex  index of the window's last solve
 * @param {{decimals?: 2|3}} [opts]
 * @returns {{key: string, n: number, value: number,
 *   entries: {solve: object, index: number, value: number, trimmed: boolean}[],
 *   best: number, worst: number, dnf: number, trimmed: number, sd: number|null} | null}
 *   entries are in solve order; `trimmed` marks the trimCount(n) best and trimCount(n)
 *   worst entries ('mo' keys trim nothing). Over the whole window: best is the lowest
 *   value (DNF when all are DNF), worst the highest (DNF when any is DNF), dnf the number
 *   of DNFs, trimmed the number of entries not counted (2 x trimCount(n) for 'ao', 0 for
 *   'mo'), and sd the sample standard deviation of the counted entries, rounded like
 *   computeStats().sd (null when the value is DNF or fewer than 2 entries count).
 *   null for Multi-Blind, an unknown key, or a window that does not fit in `solves`.
 */
export function averageDetail(solves, ev, key, endIndex, { decimals = 2 } = {}) {
  const stat = parseStatKey(key);
  if (ev.kind === 'mbld' || !stat || !Number.isInteger(endIndex)) return null;
  const start = endIndex - stat.n + 1;
  if (start < 0 || endIndex >= solves.length) return null;
  const entries = solves.slice(start, endIndex + 1).map((solve, i) => ({
    solve,
    index: start + i,
    value: solveValue(solve, ev, decimals),
    trimmed: false,
  }));
  const values = entries.map((entry) => entry.value);
  const round = meanRounder(ev.kind, decimals);
  const trim = stat.kind === 'ao' ? trimCount(stat.n) : 0;
  let value;
  if (stat.kind === 'mo') {
    value = plainMean(values, round);
  } else {
    markTrimmed(entries, trim);
    value = trimmedMean(values, stat.n, round);
  }
  // Counted entries are never DNF unless the value is: DNFs are the first to be trimmed.
  const counted = entries.filter((entry) => !entry.trimmed).map((entry) => entry.value);
  return {
    key,
    n: stat.n,
    value,
    entries,
    best: values.reduce((a, b) => Math.min(a, b)),
    worst: values.reduce((a, b) => Math.max(a, b)),
    dnf: values.filter((v) => v === DNF).length,
    trimmed: 2 * trim,
    sd: value === DNF ? null : sampleSd(counted, round),
  };
}

// ---- Ranges and records (the Explore view) -------------------------------------------------

/**
 * Summary of the single values of a range of solves:
 * { count, dnf, best, bestIndex, worst, worstIndex, mean, sd, median }.
 * count includes the DNFs. best, worst, mean, sd and median cover the finite values only:
 * null when there are none (sd also with fewer than 2). best is the fastest and worst the
 * slowest finite value, the earliest one on ties; indexes are relative to `values`.
 * mean, sd and median (the middle value, or the mean of the two middle ones) are rounded
 * like computeStats() rounds means for the event kind: format them with `average: true`.
 * @param {ArrayLike<number>} values  solveValue() numbers (Infinity = DNF); anything that
 *   is not a finite non-negative number counts as DNF
 * @param {{kind: string}} ev  event from js/events.js
 * @param {{decimals?: 2|3}} [opts]  the decimals the values were made with
 * @returns {{count: number, dnf: number, best: number|null, bestIndex: number|null,
 *   worst: number|null, worstIndex: number|null, mean: number|null, sd: number|null,
 *   median: number|null}}
 */
export function summaryOf(values, ev, { decimals = 2 } = {}) {
  const clean = Array.from(values, asValue);
  const round = meanRounder(ev.kind, decimals);
  let dnf = 0;
  let sum = 0;
  let bestIndex = null;
  let worstIndex = null;
  clean.forEach((v, i) => {
    if (v === DNF) {
      dnf++;
      return;
    }
    sum += v;
    if (bestIndex === null || v < clean[bestIndex]) bestIndex = i;
    if (worstIndex === null || v > clean[worstIndex]) worstIndex = i;
  });
  const finite = clean.length - dnf;
  return {
    count: clean.length,
    dnf,
    best: bestIndex === null ? null : clean[bestIndex],
    bestIndex,
    worst: worstIndex === null ? null : clean[worstIndex],
    worstIndex,
    mean: finite > 0 ? round(sum, finite) : null,
    sd: sampleSd(clean, round),
    median: medianOf(clean, round),
  };
}

/** Median of the values that are not DNF (null without any), rounded with `round`. */
function medianOf(values, round) {
  const sorted = Float64Array.from(values.filter((v) => v !== DNF)).sort();
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? round(sorted[mid], 1) : round(sorted[mid - 1] + sorted[mid], 2);
}

/**
 * Records in a series: every finite value strictly lower than all earlier finite values,
 * oldest first. null (not enough solves) and non-finite (DNF) never set a record, and a
 * value that only equals the record is not a new one. The first finite value is the
 * first record (previous: null).
 * @param {ArrayLike<number|null>} values  e.g. stats.rolling.ao5 or the single values
 * @returns {{index: number, value: number, previous: number|null}[]}
 */
export function recordsOf(values) {
  const records = [];
  let previous = null;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!Number.isFinite(value) || (previous !== null && value >= previous)) continue;
    records.push({ index, value, previous });
    previous = value;
  }
  return records;
}

// ---- Multi-Blind ranking and personal bests ---------------------------------------------------

/**
 * Compare two Multi-Blind attempts by WCA ranking: more points, then less time (whole
 * seconds), then fewer unsolved cubes. DNFs rank after every valid result and tie with
 * each other. Usable as an Array.prototype.sort comparator (best first).
 * @param {{t: number, p: number, mb?: [number, number]}} a  Multi-Blind solve
 * @param {{t: number, p: number, mb?: [number, number]}} b  Multi-Blind solve
 * @returns {number} negative if `a` ranks better, positive if worse, 0 if equal
 */
export function compareMbld(a, b) {
  const aDnf = isMbldDnf(a);
  const bDnf = isMbldDnf(b);
  if (aDnf || bDnf) return aDnf === bDnf ? 0 : aDnf ? 1 : -1;
  const unsolved = (solve) => solve.mb[1] - solve.mb[0];
  return (
    mbldPoints(b) - mbldPoints(a) ||
    Math.floor(a.t / 1000) - Math.floor(b.t / 1000) ||
    unsolved(a) - unsolved(b)
  );
}

/**
 * Multi-Blind records: each non-DNF attempt that beats every earlier non-DNF attempt by
 * compareMbld (an attempt that only ties with the record is not a new one); the first
 * non-DNF attempt is the first record.
 * @param {object[]} solves  Multi-Blind solves, oldest first
 * @returns {{index: number, previousIndex: number|null}[]}  previousIndex: the record it
 *   beat (null for the first)
 */
export function multiBlindRecords(solves) {
  const records = [];
  let best = null;
  for (let index = 0; index < solves.length; index++) {
    const solve = solves[index];
    if (isMbldDnf(solve) || (best !== null && compareMbld(solve, solves[best]) >= 0)) continue;
    records.push({ index, previousIndex: best });
    best = index;
  }
  return records;
}

/** True when `candidate` improves on an existing (finite) record. */
function beats(candidate, record) {
  return record != null && record !== DNF && candidate != null && candidate < record;
}

/** The new list is the old one plus one solve at the end (the usual case). */
function isAppended(before, after) {
  return (
    after.length === before.length + 1 &&
    before.every((solve, i) => solve === after[i] || (solve.id === after[i].id && solve.u === after[i].u))
  );
}

function multiBlindBests(before, after) {
  const recordIndex = bestMbldIndex(before);
  if (recordIndex === -1 || isMbldDnf(before[recordIndex])) return [];
  const bestIndex = bestMbldIndex(after);
  return compareMbld(after[bestIndex], before[recordIndex]) < 0 ? ['single'] : [];
}

/**
 * Records improved by adding ONE solve: compares the all-time best single and the best
 * value of each ev.stats key before and after, e.g. ['single', 'ao5']. A key is reported
 * only when a previous record existed (a finite value: a first solve, or a first success
 * after only DNFs, is not a PB) and the new best is strictly better as displayed.
 * Multi-Blind reports 'single' when the best attempt improves by compareMbld.
 * @param {object[]} solvesBefore  all solves of the event before the new one (sorted)
 * @param {object[]} solvesAfter   all solves of the event including the new one (sorted)
 * @param {object} ev
 * @param {{decimals?: 2|3}} [opts]
 * @returns {string[]} 'single' and/or ev.stats keys, in that order
 */
export function personalBests(solvesBefore, solvesAfter, ev, { decimals = 2 } = {}) {
  if (ev.kind === 'mbld') return multiBlindBests(solvesBefore, solvesAfter);
  const round = meanRounder(ev.kind, decimals);
  const after = solvesAfter.map((solve) => solveValue(solve, ev, decimals));
  // When the new solve is the newest, every window of the old list is also a window of
  // the new one, so a single pass over the new list yields both records.
  const appended = isAppended(solvesBefore, solvesAfter);
  const before = appended ? after.slice(0, solvesBefore.length) : solvesBefore.map((s) => solveValue(s, ev, decimals));
  const improved = [];
  if (beats(bestEntry(after)?.value, bestEntry(before)?.value)) improved.push('single');
  let afterRanks = null;
  let beforeRanks = null;
  for (const key of ev.stats) {
    const stat = statOf(key);
    if (before.length < stat.n) continue;
    const afterLine = rollingSeries(after, stat, round, () => (afterRanks ??= rankValues(after)));
    const record = appended
      ? bestEntry(afterLine, before.length)
      : bestEntry(rollingSeries(before, stat, round, () => (beforeRanks ??= rankValues(before))));
    if (beats(bestEntry(afterLine)?.value, record?.value)) improved.push(key);
  }
  return improved;
}
