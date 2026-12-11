// Tests for the pure parts of the Explore dialog: the histogram model and its text
// (js/ui/histogram.js), and the ranges, summary, solve card and records list of
// js/ui/explore-dialog.js. Importing both modules touches no DOM. The dialog itself runs on
// the fake DOM in tests/explore-dialog.test.mjs; the canvas drawing needs a browser and is
// checked there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FMC_BIN_STEPS,
  MAX_BINS,
  TIME_BIN_STEPS,
  binLabel,
  binWidthFor,
  countText,
  describeHistogram,
  distributionLine,
  histogramModel,
  lineText,
  percentText,
} from '../js/ui/histogram.js';
import {
  ALL,
  clampRange,
  detailItems,
  followWindow,
  isWindow,
  rangeLabel,
  rangePresets,
  recordKeys,
  recordRows,
  recordsHeadline,
  resolveRange,
  summaryItems,
  windowRange,
} from '../js/ui/explore-dialog.js';
import { valueRange } from '../js/ui/chart-view.js';
import { DNF, computeStats, solveValue, summaryOf } from '../js/stats.js';
import { getEvent } from '../js/events.js';
import { formatDate } from '../js/util/format.js';

const TIME = getEvent('333');
const BLD = getEvent('444bf');
const FMC = getEvent('333fm');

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

/** n results evenly spread from lo to hi ms, in hundredths as solveValue() makes them. */
const spread = (lo, hi, n = 50) => Array.from({ length: n }, (_, i) => Math.round((lo + ((hi - lo) * i) / (n - 1)) / 10) * 10);

let nextId = 0;
/** A live solve record (DESIGN.md 3.1); one minute apart. */
function solve(t, p = 0, e = '333') {
  nextId++;
  const d = 1_764_600_000_000 + nextId * 60_000;
  return { id: `id${String(nextId).padStart(6, '0')}`, e, s: 1, t, p, sc: '', d, u: d };
}
const solvesOf = (times, e = '333') => times.map((t) => (t === DNF ? solve(10000, -1, e) : solve(t, 0, e)));

/** Every bin holds the results it covers, the bins touch, and every result is counted once. */
function assertConsistent(model, values, label) {
  const finite = values.filter((v) => Number.isFinite(v) && v >= 0);
  assert.equal(model.total, finite.length, `${label}: total`);
  assert.equal(model.dnf, values.length - finite.length, `${label}: dnf`);
  const inBins = model.bins.reduce((sum, bin) => sum + bin.count, 0);
  assert.equal(inBins + (model.overflow?.count ?? 0), model.total, `${label}: every result counted once`);
  model.bins.forEach((bin, i) => {
    assert.equal(bin.hi - bin.lo, model.binWidth, `${label}: bin ${i} width`);
    assert.equal(bin.lo % model.binWidth, 0, `${label}: bin ${i} starts at a multiple of the width`);
    if (i > 0) assert.equal(bin.lo, model.bins[i - 1].hi, `${label}: bins touch`);
    const fence = model.overflow ? model.overflow.lo : Infinity;
    const expected = finite.filter((v) => v >= bin.lo && v < bin.hi && v <= fence).length;
    assert.equal(bin.count, expected, `${label}: bin ${i} count`);
  });
  assert.ok(model.bins.length <= MAX_BINS, `${label}: ${model.bins.length} bins`);
}

// ---- histogramModel ------------------------------------------------------------------------------

test('histogramModel: the bin width is the smallest step that needs at most 40 bins', () => {
  const cases = [
    // [lo, hi, expected width, expected bins]
    [10000, 11000, 100, 11], // 1 s apart: tenths
    [10000, 13900, 100, 40], // exactly 40 tenths
    [10000, 14000, 200, 21],
    [10000, 20000, 500, 21],
    [8000, 30000, 1000, 23],
    [60000, 120000, 2000, 31], // 1 to 2 minutes
    [180000, 1800000, 60000, 28], // 3 to 30 minutes (4BLD)
  ];
  for (const [lo, hi, width, bins] of cases) {
    const values = spread(lo, hi);
    const model = histogramModel(values, lo >= 180000 ? BLD : TIME);
    assert.equal(model.binWidth, width, `${lo}..${hi}`);
    assert.equal(model.bins.length, bins, `${lo}..${hi}`);
    assert.equal(model.overflow, null, `${lo}..${hi}: evenly spread, no outliers`);
    assertConsistent(model, values, `${lo}..${hi}`);
  }
});

test('histogramModel: 12 to 40 bins for any spread, unless the finest step already gives fewer', () => {
  const random = prng(7);
  for (let k = 0; k < 400; k++) {
    const lo = Math.floor(random() * 120000);
    const span = Math.floor(random() ** 3 * 3_000_000);
    const values = Array.from({ length: 60 }, (_, i) => (i === 0 ? lo : i === 1 ? lo + span : lo + Math.floor(random() * span)));
    const model = histogramModel(values, TIME);
    const label = `${lo} + ${span}`;
    assertConsistent(model, values, label);
    if (model.binWidth !== TIME_BIN_STEPS[0]) assert.ok(model.bins.length >= 12, `${label}: ${model.bins.length} bins`);
    assert.ok(TIME_BIN_STEPS.includes(model.binWidth), `${label}: width ${model.binWidth} from the table`);
  }
});

test('binWidthFor: beyond the table, a multiple of its largest step', () => {
  assert.equal(binWidthFor(0, 60_000_000, TIME_BIN_STEPS), 1_800_000); // 1000 minutes: 30-minute bins
  assert.ok(binWidthFor(0, 1e10, TIME_BIN_STEPS) % 600000 === 0);
  for (const hi of [24_000_000, 50_000_000, 1e9, 1e10]) {
    const width = binWidthFor(0, hi, TIME_BIN_STEPS);
    assert.ok(Math.floor(hi / width) + 1 <= MAX_BINS, `${hi}: ${width}`);
  }
  assert.equal(binWidthFor(0, 1000, FMC_BIN_STEPS), 30); // 10 moves is the largest step
});

test('histogramModel for Fewest Moves: 1, 2, 5 or 10 moves per bin', () => {
  const tight = histogramModel([25, 27, 28, 28, 30, 33, 40], FMC);
  assert.equal(tight.binWidth, 1);
  assert.deepEqual(tight.bins.slice(0, 4), [
    { lo: 25, hi: 26, count: 1 },
    { lo: 26, hi: 27, count: 0 },
    { lo: 27, hi: 28, count: 1 },
    { lo: 28, hi: 29, count: 2 },
  ]);
  assert.equal(histogramModel([20, 80], FMC).binWidth, 2);
  assert.equal(histogramModel([10, 150], FMC).binWidth, 5);
  assert.equal(histogramModel([10, 300], FMC).binWidth, 10);
});

test('histogramModel: far outliers go into one overflow bin above the fence of valueRange()', () => {
  const values = [...spread(10000, 12000, 20), 60000, 75000];
  const model = histogramModel(values, TIME);
  const fence = valueRange(values).hi;
  assert.ok(fence < 60000);
  assert.deepEqual(model.overflow, { lo: fence, count: 2 });
  // The bins stop at the slowest result below the fence.
  assert.equal(model.bins[model.bins.length - 1].lo, 12000);
  assert.equal(model.binWidth, 100);
  assertConsistent(model, values, 'outliers');
  // Fewer than 8 results: no fence, so no overflow.
  assert.equal(histogramModel([10000, 11000, 12000, 60000], TIME).overflow, null);
});

test('histogramModel: DNFs (and anything that is not a result) are left out and counted', () => {
  const values = [12000, DNF, 13000, NaN, -5, null, 'x', 14000];
  const model = histogramModel(values, TIME);
  assert.equal(model.total, 3);
  assert.equal(model.dnf, 5);
  assert.equal(model.bins.reduce((sum, bin) => sum + bin.count, 0), 3);
  // Array-likes work too (the dialog passes Float64Array views).
  assert.deepEqual(histogramModel(Float64Array.from([12000, Infinity, 13000]), TIME).bins.length, 11);
});

test('histogramModel: median and quartiles, interpolated and rounded like averages', () => {
  const odd = histogramModel([10000, 11000, 12000, 13000, 14000], TIME);
  assert.deepEqual([odd.q1, odd.median, odd.q3], [11000, 12000, 13000]);
  const even = histogramModel([13000, 10000, 12000, 11000], TIME); // order does not matter
  assert.deepEqual([even.q1, even.median, even.q3], [10750, 11500, 12250]);
  // Rounded to hundredths (half up), as averages are.
  const halves = histogramModel([10010, 10020], TIME);
  assert.equal(halves.median, 10020);
  // Three decimals: to the millisecond.
  assert.equal(histogramModel([12345, 12346], TIME, { decimals: 3 }).median, 12346);
  // Fewest Moves: hundredths of a move.
  const fmc = histogramModel([28, 29, 30, 31, DNF], FMC);
  assert.deepEqual([fmc.q1, fmc.median, fmc.q3, fmc.dnf], [28.75, 29.5, 30.25, 1]);
});

test('histogramModel: the median is the one summaryOf() gives the summary line', () => {
  const random = prng(11);
  for (let k = 0; k < 50; k++) {
    const values = Array.from({ length: 1 + Math.floor(random() * 80) }, () =>
      random() < 0.1 ? DNF : Math.floor((6000 + random() * 20000) / 10) * 10,
    );
    for (const decimals of [2, 3]) {
      assert.equal(histogramModel(values, TIME, { decimals }).median, summaryOf(values, TIME, { decimals }).median, `case ${k}`);
    }
  }
});

test('histogramModel: no results, one, two, and all equal', () => {
  const none = histogramModel([], TIME);
  assert.deepEqual(none, { binWidth: 100, bins: [], overflow: null, total: 0, dnf: 0, median: null, q1: null, q3: null });
  const dnfs = histogramModel([DNF, DNF], TIME);
  assert.equal(dnfs.total, 0);
  assert.equal(dnfs.dnf, 2);
  assert.deepEqual(dnfs.bins, []);

  const one = histogramModel([12340], TIME);
  assert.deepEqual(one.bins, [{ lo: 12300, hi: 12400, count: 1 }]);
  assert.deepEqual([one.q1, one.median, one.q3], [12340, 12340, 12340]);

  const two = histogramModel([12340, 15000], TIME);
  assert.equal(two.binWidth, 100);
  assert.equal(two.bins.length, 28);
  assert.equal(two.bins[0].count + two.bins[27].count, 2);

  const same = histogramModel(Array(30).fill(9990), TIME);
  assert.deepEqual(same.bins, [{ lo: 9900, hi: 10000, count: 30 }]);
  assert.equal(same.overflow, null);
  assert.deepEqual([same.q1, same.median, same.q3], [9990, 9990, 9990]);
});

// ---- histogram text --------------------------------------------------------------------------------

test('binLabel: what a bin covers, as results are written', () => {
  const model = histogramModel(spread(14000, 15900), TIME); // 0.1 s bins
  assert.equal(model.binWidth, 100);
  assert.equal(binLabel(model, 0, TIME), '14.00–14.09 s');
  assert.equal(binLabel(model, 0, TIME, 3), '14.000–14.099 s');
  const half = histogramModel(spread(10000, 25000), TIME); // 0.5 s bins
  assert.equal(half.binWidth, 500);
  assert.equal(binLabel(half, 8, TIME), '14.00–14.49 s');
  // From a minute on the clock format speaks for itself.
  const minutes = histogramModel(spread(60000, 120000), TIME);
  assert.equal(binLabel(minutes, 0, TIME), '1:00.00–1:01.99');
  assert.equal(binLabel(minutes, 30, TIME), '2:00.00–2:01.99');
  // A bin across the minute mark.
  assert.equal(binLabel({ bins: [{ lo: 59000, hi: 61000, count: 1 }], overflow: null }, 0, TIME), '59.00–1:00.99');
  // Fewest Moves: one move per bin, or a span of moves.
  const fmc = histogramModel([25, 28, 30], FMC);
  assert.equal(binLabel(fmc, 0, FMC), '25 moves');
  assert.equal(binLabel(histogramModel([20, 80], FMC), 4, FMC), '28–29 moves');
  assert.equal(binLabel(model, 99, TIME), '');
});

test('binLabel: the overflow bin is "> fence", and the bin before it ends at the fence', () => {
  const values = [...spread(10000, 12000, 20), 60000, 75000];
  const model = histogramModel(values, TIME);
  const fence = model.overflow.lo; // not a round number
  const fenceText = `${Math.floor(fence / 1000)}.${String(Math.floor((fence % 1000) / 10)).padStart(2, '0')}`;
  assert.equal(binLabel(model, model.bins.length, TIME), `> ${fenceText} s`);
  // Minutes: no unit.
  const slow = histogramModel([...spread(50000, 60000, 20), 300000], TIME);
  assert.match(binLabel(slow, slow.bins.length, TIME), /^> 1:\d\d\.\d\d$/);
  // The last regular bin never claims results that went into the overflow bin.
  const tight = { binWidth: 500, bins: [{ lo: 18000, hi: 18500, count: 3 }], overflow: { lo: 18404.5, count: 1 } };
  assert.equal(binLabel(tight, 0, TIME), '18.00–18.40 s');
  assert.equal(binLabel(tight, 1, TIME), '> 18.40 s');
  // Fewest Moves: whole moves.
  const fmc = { binWidth: 1, bins: [{ lo: 30, hi: 31, count: 9 }], overflow: { lo: 45.3, count: 1 } };
  assert.equal(binLabel(fmc, 1, FMC), '> 45 moves');
});

test('percentText and countText: the tooltip and table numbers', () => {
  assert.equal(percentText(123, 1242), '9.9%');
  assert.equal(percentText(30, 250), '12%');
  assert.equal(percentText(5, 5), '100%');
  assert.equal(percentText(2999, 3000), '99.9%'); // a part is never the whole
  assert.equal(percentText(1, 3000), '<0.1%');
  assert.equal(percentText(0, 10), '0%');
  assert.equal(percentText(0, 0), '0%');
  assert.equal(countText(123, 1242), '123 solves (9.9%)');
  assert.equal(countText(1, 4), '1 solve (25%)');
  assert.equal(countText(1234, 2468), '1,234 solves (50%)');
});

test('distributionLine: the median, the middle half and the DNFs left out', () => {
  const model = histogramModel([12000, 15900, 14010, DNF, 13400, 17000], TIME);
  assert.equal(lineText(distributionLine(model, TIME)), 'Median 14.01 · middle half 13.40–15.90 · 1 DNF not shown');
  assert.equal(lineText(distributionLine(histogramModel([12000, 12000], TIME), TIME)), 'Median 12.00');
  assert.equal(lineText(distributionLine(histogramModel([DNF, DNF], TIME), TIME)), '2 DNF not shown');
  assert.equal(lineText(distributionLine(histogramModel([28, 29, 30, 31], FMC), FMC)), 'Median 29.50 · middle half 28.75–30.25');
});

test('describeHistogram: a text alternative for the bars', () => {
  const values = [...spread(10000, 12000, 20), 12000, 12000, 60000, DNF];
  const text = describeHistogram(histogramModel(values, TIME), TIME);
  assert.match(text, /^Distribution chart of 23 solves, the most in 12\.00–12\.09 s: 3 solves \(13%\), 1 much slower solve grouped as > \d+\.\d\d s, 1 DNF not shown\.$/);
  assert.equal(describeHistogram(histogramModel([DNF], TIME), TIME), 'Distribution chart: the one solve is a DNF.');
  assert.equal(describeHistogram(histogramModel([DNF, DNF, NaN], TIME), TIME), 'Distribution chart: all 3 solves are DNF.');
  assert.equal(describeHistogram(histogramModel([], TIME), TIME), 'Distribution chart: no solves.');
});

// ---- ranges --------------------------------------------------------------------------------------

test('rangePresets: All, and each "Last k" smaller than the number of solves', () => {
  const ids = (n) => rangePresets(n).map((preset) => preset.id);
  assert.deepEqual(ids(0), ['all']);
  assert.deepEqual(ids(50), ['all']);
  assert.deepEqual(ids(51), ['all', 'last50']);
  assert.deepEqual(ids(100), ['all', 'last50']);
  assert.deepEqual(ids(101), ['all', 'last100', 'last50']);
  assert.deepEqual(ids(1001), ['all', 'last1000', 'last100', 'last50']);
  assert.deepEqual(
    rangePresets(5000).map((preset) => preset.label),
    ['All', 'Last 1,000', 'Last 100', 'Last 50'],
  );
});

test('resolveRange: presets are the newest solves and follow new ones', () => {
  const last100 = { kind: 'preset', id: 'last100' };
  assert.deepEqual(resolveRange(last100, 500), { from: 400, to: 499 });
  assert.deepEqual(resolveRange(last100, 501), { from: 401, to: 500 }); // a new solve: still the last 100
  assert.deepEqual(resolveRange({ kind: 'preset', id: 'last1000' }, 1200), { from: 200, to: 1199 });
  assert.deepEqual(resolveRange({ kind: 'preset', id: 'last50' }, 51), { from: 1, to: 50 });
  assert.equal(resolveRange(last100, 100), null); // as many as there are: every solve
  assert.equal(resolveRange(ALL, 500), null);
  assert.equal(resolveRange({ kind: 'preset', id: 'nope' }, 500), null);
  assert.equal(resolveRange(null, 500), null);
});

test('resolveRange and clampRange: a zoom is clamped when solves disappear', () => {
  const zoom = { kind: 'zoom', from: 200, to: 449 };
  assert.deepEqual(resolveRange(zoom, 1000), { from: 200, to: 449 }); // new solves change nothing
  assert.deepEqual(resolveRange(zoom, 300), { from: 200, to: 299 });
  assert.equal(resolveRange(zoom, 201), null); // one solve left in it: back to every solve
  assert.equal(resolveRange({ kind: 'zoom', from: 0, to: 449 }, 450), null); // all of them
  assert.deepEqual(clampRange({ from: -5, to: 10 }, 100), { from: 0, to: 10 });
  assert.deepEqual(clampRange({ from: 98, to: 99 }, 100), { from: 98, to: 99 });
  assert.equal(clampRange({ from: 5, to: 5 }, 100), null);
  assert.equal(clampRange({ from: 7, to: 3 }, 100), null);
  assert.equal(clampRange({ from: 0, to: 1 }, 1), null);
  assert.equal(clampRange({ from: 1.5, to: 10 }, 100), null);
  assert.equal(clampRange({ from: NaN, to: 10 }, 100), null);
  assert.equal(clampRange(null, 100), null);
});

test('windowRange: an average padded by max(5, a quarter of its size) on each side, clamped', () => {
  assert.deepEqual(windowRange({ from: 100, to: 104 }, 500), { from: 95, to: 109 }); // ao5: 5
  assert.deepEqual(windowRange({ from: 100, to: 111 }, 500), { from: 95, to: 116 }); // ao12: 5
  assert.deepEqual(windowRange({ from: 100, to: 149 }, 500), { from: 87, to: 162 }); // ao50: 13
  assert.deepEqual(windowRange({ from: 300, to: 399 }, 500), { from: 275, to: 424 }); // ao100: 25
  assert.deepEqual(windowRange({ from: 2000, to: 2999 }, 5000), { from: 1750, to: 3249 }); // ao1000: 250
  assert.deepEqual(windowRange({ from: 2, to: 6 }, 500), { from: 0, to: 11 }); // at the start
  assert.deepEqual(windowRange({ from: 495, to: 499 }, 500), { from: 490, to: 499 }); // at the end
  assert.deepEqual(windowRange({ from: 7, to: 7 }, 500), { from: 2, to: 12 }); // one solve
  assert.equal(windowRange({ from: 0, to: 999 }, 1200), null); // padded, it is every solve
});

test('isWindow and rangeLabel', () => {
  assert.equal(isWindow({ from: 3, to: 7 }, 10), true);
  assert.equal(isWindow({ from: 7, to: 7 }, 10), true);
  assert.equal(isWindow({ from: 7, to: 3 }, 10), false);
  assert.equal(isWindow({ from: 3, to: 10 }, 10), false);
  assert.equal(isWindow({ from: -1, to: 3 }, 10), false);
  assert.equal(isWindow({ from: '3', to: 7 }, 10), false);
  assert.equal(isWindow(null, 10), false);
  assert.equal(rangeLabel({ from: 200, to: 449 }), 'Solves 201–450');
});

test('followWindow: a highlighted window follows its solves by id', () => {
  const solves = solvesOf(spread(10000, 12000, 20));
  const mark = { endId: solves[9].id, size: 5 };
  assert.deepEqual(followWindow(mark, solves), { from: 5, to: 9 });
  // New solves after it change nothing; one deleted before it shifts it.
  assert.deepEqual(followWindow(mark, [...solves, solve(11000)]), { from: 5, to: 9 });
  assert.deepEqual(followWindow(mark, solves.filter((_, i) => i !== 2)), { from: 4, to: 8 });
  // Its last solve deleted, or no longer room for it: gone.
  assert.equal(followWindow(mark, solves.filter((_, i) => i !== 9)), null);
  assert.equal(followWindow({ endId: solves[3].id, size: 5 }, solves), null);
  assert.equal(followWindow(null, solves), null);
});

// ---- summary and the solve card --------------------------------------------------------------------

const summaryText = (values, ev = TIME, decimals = 2) => lineText(summaryItems(summaryOf(values, ev, { decimals }), ev, decimals));

test('summaryItems: "N solves · k DNF · best · mean · median · σ" for a range', () => {
  assert.equal(summaryText([10000, 12000, DNF, 14000]), '4 solves · 1 DNF · best 10.00 · mean 12.00 · median 12.00 · σ 2.00');
  // σ is the sample standard deviation (n − 1), rounded like an average.
  assert.equal(summaryText([10000, 12000, 14000, 14100]), '4 solves · best 10.00 · mean 12.53 · median 13.00 · σ 1.94');
  assert.equal(summaryText([12340]), '1 solve · best 12.34 · mean 12.34 · median 12.34');
  assert.equal(summaryText([DNF, DNF]), '2 solves · 2 DNF');
  assert.equal(summaryText([]), '0 solves');
  assert.equal(summaryText(Array(1234).fill(10000)), '1,234 solves · best 10.00 · mean 10.00 · median 10.00 · σ 0.00');
  // Fewest Moves: whole moves for the best, hundredths for the rest.
  assert.equal(summaryText([28, 29, 31], FMC), '3 solves · best 28 · mean 29.33 · median 29.00 · σ 1.53');
  // The values are the bold parts; σ explains itself.
  const parts = summaryItems(summaryOf([10000, 12000], TIME), TIME);
  assert.deepEqual(parts[0], { value: '2', label: 'solves', valueFirst: true });
  assert.deepEqual(parts.at(-1), { label: 'σ', value: '1.41', title: 'Standard deviation' });
});

test('detailItems: the result and every statistic that has a value at that solve', () => {
  const times = [12000, 13000, 11000, 14000, DNF, 12500, 12340, 15000, 12000, 13000, 11000, 14000];
  const solves = solvesOf(times);
  solves[6] = { ...solves[6], p: 2000 };
  const stats = computeStats(solves, TIME);
  assert.deepEqual(detailItems(solves, 1, TIME, stats), [{ key: 'single', text: '13.00' }]);
  assert.deepEqual(detailItems(solves, 2, TIME, stats), [
    { key: 'single', text: '11.00' },
    { key: 'mo3', text: '12.00' },
  ]);
  assert.deepEqual(detailItems(solves, 4, TIME, stats), [
    { key: 'single', text: 'DNF' },
    { key: 'mo3', text: 'DNF' },
    { key: 'ao5', text: '13.00' },
  ]);
  assert.deepEqual(
    detailItems(solves, 6, TIME, stats).map((item) => item.key),
    ['single', 'mo3', 'ao5'],
  );
  assert.equal(detailItems(solves, 6, TIME, stats)[0].text, '14.34+');
  assert.deepEqual(
    detailItems(solves, 11, TIME, stats).map((item) => item.key),
    ['single', 'mo3', 'ao5', 'ao12'],
  );
  assert.deepEqual(detailItems(solves, 12, TIME, stats), []);
});

// ---- records --------------------------------------------------------------------------------------

test('recordRows: each new best single, newest first, with how much it improved', () => {
  const solves = solvesOf([15000, 14000, 14500, 13000, DNF, 12900, 12900]);
  const values = solves.map((s) => solveValue(s, TIME));
  const rows = recordRows(solves, TIME, 'single', values);
  assert.deepEqual(
    rows.map(({ index, text, change, covers }) => ({ index, text, change, covers })),
    [
      { index: 5, text: '12.90', change: '−0.10', covers: 'Solve #6' },
      { index: 3, text: '13.00', change: '−1.00', covers: 'Solve #4' },
      { index: 1, text: '14.00', change: '−1.00', covers: 'Solve #2' },
      { index: 0, text: '15.00', change: 'first', covers: 'Solve #1' },
    ],
  );
  assert.equal(rows[0].date, formatDate(solves[5].d));
  assert.equal(rows[0].from, 5);
  assert.equal(recordsHeadline(rows), `4 records · first 15.00 on ${formatDate(solves[0].d)}`);
  assert.equal(recordsHeadline(rows.slice(-1)), `1 record · first 15.00 on ${formatDate(solves[0].d)}`);
  assert.equal(recordsHeadline([]), 'No records yet.');
});

test('recordRows for an average: the solves it covers, ending at its last one', () => {
  const solves = solvesOf([12000, 13000, 11000, 14000, 12500, 10000, 15000, 12000, 9000, 11000]);
  const stats = computeStats(solves, TIME);
  const rows = recordRows(solves, TIME, 'ao5', stats.rolling.ao5);
  assert.deepEqual(
    rows.map(({ index, from, text, change, covers }) => ({ index, from, text, change, covers })),
    [
      { index: 9, from: 5, text: '11.00', change: '−0.50', covers: 'Solves 6–10' },
      { index: 8, from: 4, text: '11.50', change: '−0.67', covers: 'Solves 5–9' },
      { index: 5, from: 1, text: '12.17', change: '−0.33', covers: 'Solves 2–6' },
      { index: 4, from: 0, text: '12.50', change: 'first', covers: 'Solves 1–5' },
    ],
  );
  assert.equal(rows[0].date, formatDate(solves[9].d));
  assert.equal(recordsHeadline(rows), `4 records · first 12.50 on ${formatDate(solves[4].d)}`);
});

test('recordRows: big gaps, 3 decimals and Fewest Moves', () => {
  const big = solvesOf([125000, 61000]);
  assert.equal(recordRows(big, TIME, 'single', big.map((s) => solveValue(s, TIME)))[0].change, '−1:04.00');
  const precise = solvesOf([12345, 12101]);
  const rows3 = recordRows(precise, TIME, 'single', precise.map((s) => solveValue(s, TIME, 3)), 3);
  assert.deepEqual([rows3[0].text, rows3[0].change], ['12.101', '−0.244']);
  const fmc = solvesOf([30, 28, 29, 27, 26], '333fm');
  const singles = recordRows(fmc, FMC, 'single', fmc.map((s) => solveValue(s, FMC)));
  assert.deepEqual(
    singles.map((row) => [row.text, row.change]),
    [
      ['26', '−1'],
      ['27', '−1'],
      ['28', '−2'],
      ['30', 'first'],
    ],
  );
  const means = recordRows(fmc, FMC, 'mo3', computeStats(fmc, FMC).rolling.mo3);
  assert.deepEqual(
    means.map((row) => [row.text, row.change, row.covers]),
    [
      ['27.33', '−0.67', 'Solves 3–5'],
      ['28.00', '−1.00', 'Solves 2–4'],
      ['29.00', 'first', 'Solves 1–3'],
    ],
  );
});

test('recordRows: a gain of 10 minutes or more keeps its hundredths (it is not a result)', () => {
  // A single of 10 minutes or more has no hundredths (WCA), but the gain is a plain duration.
  const singles = solvesOf([1200000, 599500], '444bf');
  assert.deepEqual(
    recordRows(singles, BLD, 'single', singles.map((s) => solveValue(s, BLD))).map((row) => [row.text, row.change]),
    [
      ['9:59.50', '−10:00.50'],
      ['20:00.00', 'first'],
    ],
  );
  // A mean above 10 minutes is rounded to the second (16:40.00), the gain is not: 11:39.99.
  const means = solvesOf([2400000, 300000, 300010, 300020], '444bf');
  assert.deepEqual(
    recordRows(means, BLD, 'mo3', computeStats(means, BLD).rolling.mo3).map((row) => [row.text, row.change]),
    [
      ['5:00.01', '−11:39.99'],
      ['16:40.00', 'first'],
    ],
  );
});

test('recordKeys: single, then each statistic with a value that is not DNF', () => {
  const solves = solvesOf(spread(10000, 14000, 120));
  assert.deepEqual(recordKeys(TIME, computeStats(solves, TIME)), ['single', 'mo3', 'ao5', 'ao12', 'ao50', 'ao100']);
  assert.deepEqual(recordKeys(TIME, computeStats(solves.slice(0, 4), TIME)), ['single', 'mo3']);
  const dnfs = solvesOf([12000, 13000, DNF, 11000, 14000]);
  assert.deepEqual(recordKeys(TIME, computeStats(dnfs, TIME)), ['single', 'ao5']); // every mo3 is DNF
  assert.deepEqual(recordKeys(TIME, null), ['single']);
});
