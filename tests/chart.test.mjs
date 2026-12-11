// Tests for js/ui/chart-view.js (DESIGN.md 11.4): the pure helpers (scales, zoom and pan,
// what is drawn, tooltip and screen reader text), then mountChart() on the fake DOM of
// tests/helpers/fake-dom.mjs, with stand-ins for the canvas, ResizeObserver and computed
// styles. Importing the module touches no DOM. Pixels are checked in a browser.

import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_POINTS,
  MIN_SOLVES,
  END_LABEL_GAP,
  niceStep,
  tickValues,
  valueRange,
  decimate,
  toCanvasColor,
  chartModel,
  chartFrame,
  clampRange,
  positionAt,
  indexAt,
  xAt,
  zoomRange,
  panRange,
  dragRange,
  revealIndex,
  validWindow,
  legendItems,
  toggledSeries,
  labelsFit,
  endLabels,
  tooltipContent,
  tooltipSentence,
  describeChart,
  yAxis,
  mountChart,
} from '../js/ui/chart-view.js';
import { computeStats } from '../js/stats.js';
import { getEvent, isChartSeries, logColumns } from '../js/events.js';
import { formatDate, parseTimeInput } from '../js/util/format.js';
import { Settings } from '../js/settings.js';
import { Emitter } from '../js/util/bus.js';
import { installFakeDom, FakeEvent } from './helpers/fake-dom.mjs';

const TIME = getEvent('333');
const FMC = getEvent('333fm');
const BLD = getEvent('333bf');
const MBLD = getEvent('333mbf');

/** A usable axis: finite lo < hi, a label per tick, a few ascending ticks inside it. */
function assertUsable(axis, label) {
  assert.ok(Number.isFinite(axis.lo) && Number.isFinite(axis.hi) && axis.lo < axis.hi, `${label}: ${axis.lo}..${axis.hi}`);
  assert.equal(axis.labels.length, axis.ticks.length, `${label}: labels`);
  assert.ok(axis.ticks.length <= 50, `${label}: ${axis.ticks.length} ticks`);
  axis.ticks.forEach((v, i) => {
    assert.ok(v >= axis.lo && v <= axis.hi, `${label}: tick ${v} outside the axis`);
    if (i > 0) assert.ok(v > axis.ticks[i - 1], `${label}: ticks not ascending`);
  });
}

const axisOf = (min, hi, ev = TIME, height = 100) => yAxis({ range: { min, max: hi, hi }, ev }, height);

const DAY = Date.UTC(2026, 11, 1, 12);

/** Solves of `ev`, one a minute: a number is a time (or move count), an object a solve's fields. */
function solvesOf(results, ev = TIME) {
  return results.map((r, i) => {
    const d = DAY + i * 60_000;
    return { id: `s${i + 1}`, e: ev.id, s: 1, t: 0, p: 0, sc: '', d, u: d, ...(typeof r === 'number' ? { t: r } : r) };
  });
}

/** n everyday 3x3x3 times between 10 and 16 s, with DNFs at the given indexes. */
function everyday(n, dnfs = []) {
  return solvesOf(Array.from({ length: n }, (_, i) => ({ t: 10000 + ((i * 7919) % 6000), p: dnfs.includes(i) ? -1 : 0 })));
}

const modelOf = (solves, ev = TIME, decimals = 2) => chartModel(ev, solves, computeStats(solves, ev, { decimals }), decimals);
const defaultShown = (ev) => ['single', ...logColumns(ev)];

test('tickValues: the multiples of the step from lo to hi', () => {
  assert.deepEqual(tickValues(0, 10, 2), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(tickValues(1, 9, 2), [2, 4, 6, 8]);
  assert.deepEqual(tickValues(-5, 5, 2), [-4, -2, 0, 2, 4]);
  assert.deepEqual(tickValues(7000, 7000, 500), [7000]);
  assert.deepEqual(tickValues(3, 2, 1), []);
  assert.equal(tickValues(0, 999, 1).length, 1000);
});

test('tickValues always ends, even where counting by one no longer changes a number', () => {
  const cases = [
    [5e18, 5e18, 10], // the review's example: from k = 5e17 on, k + 1 === k
    [-5e18, -5e18, 10],
    [2 ** 53 - 4, 2 ** 53 + 4, 1],
    [0, 1e9, 1], // far more lines than a screen has room for
    [0, 1, 5e-324],
    [0, 10, 0],
    [0, 10, -1],
    [0, 10, NaN],
    [0, 10, Infinity],
    [NaN, 10, 1],
    [0, Infinity, 1],
    [-Infinity, 0, 1],
  ];
  for (const [lo, hi, step] of cases) assert.deepEqual(tickValues(lo, hi, step), [], `${lo}..${hi} by ${step}`);
});

test('yAxis: everyday ranges get a few round grid lines', () => {
  assert.deepEqual(axisOf(10000, 14000), {
    lo: 8000,
    hi: 16000,
    ticks: [8000, 10000, 12000, 14000, 16000],
    labels: ['8', '10', '12', '14', '16'],
  });
  // Equal values widen to at least a second around them.
  assert.deepEqual(axisOf(12000, 12000).labels, ['11.00', '11.50', '12.00', '12.50', '13.00']);
  // The padding stops at zero.
  assert.deepEqual(axisOf(0, 0).ticks, [0, 200, 400, 600]);
  // Fewest Moves counts moves, at least 4 apart.
  assert.deepEqual(axisOf(28, 28, FMC), { lo: 24, hi: 32, ticks: [24, 26, 28, 30, 32], labels: ['24', '26', '28', '30', '32'] });
});

test('yAxis labels every grid line with its own position, also from 10 minutes on', () => {
  const BLD4 = getEvent('444bf');
  // 10:30.12 and 10:30.50 are both 10:30.00 as WCA singles. Truncated like a single, the
  // half-second lines read 10:29.00 | 10:29.00 | 10:30.00 | 10:30.00 | 10:31.00.
  assert.deepEqual(axisOf(630000, 630000, BLD4).labels, ['10:29.00', '10:29.50', '10:30.00', '10:30.50', '10:31.00']);
  // Whole-second lines still drop the ".00".
  assert.deepEqual(axisOf(630000, 634000, BLD4).labels, ['10:28', '10:30', '10:32', '10:34', '10:36']);
  const ranges = [[630000, 630000], [630000, 631000], [630000, 634000], [1234000, 1235000], [599990, 600000]];
  for (const [min, hi] of ranges) {
    for (const height of [100, 300]) {
      const { ticks, labels } = axisOf(min, hi, BLD4, height);
      // Typed back into the timer, each label is exactly its line's value.
      assert.deepEqual(
        labels.map((label) => parseTimeInput(label, BLD4).t),
        ticks,
        `${min}..${hi}, ${height}px: ${labels.join(' | ')}`,
      );
    }
  }
});

test('yAxis stays usable for huge, tiny, equal and negative values', () => {
  const sizes = [0, 5e-324, 1e-300, 0.5, 7, 12345, 3.6e6, 1e10, 2 ** 53, 1e16, 5e18, 1e100, 1e300, 1.7e308, Number.MAX_VALUE];
  for (const ev of [TIME, FMC]) {
    for (const size of sizes) {
      for (const sign of [1, -1]) {
        for (const spread of [0, 1e-12, 0.5, 3]) {
          const a = sign * size;
          const b = sign * size * (1 + spread);
          if (!Number.isFinite(b)) continue;
          const [min, hi] = [Math.min(a, b), Math.max(a, b)];
          for (const height of [0, 100, 1000]) {
            const label = `${ev.id} ${min}..${hi}, ${height}px`;
            const axis = axisOf(min, hi, ev, height);
            assertUsable(axis, label);
            const yOf = (v) => (v - axis.lo) / (axis.hi - axis.lo);
            assert.ok(Number.isFinite(yOf(min)) && Number.isFinite(yOf(hi)), `${label}: off the scale`);
            // Short of the very largest numbers the data is inside a real grid.
            if (size < 1e308) {
              assert.ok(axis.lo <= min && axis.hi >= hi, `${label}: data outside ${axis.lo}..${axis.hi}`);
              assert.ok(axis.ticks.length >= 2, `${label}: ${axis.ticks.length} ticks`);
            }
          }
        }
      }
    }
  }
});

test("the review's example: two solves of 5e18 ms get an axis instead of freezing the page", () => {
  for (const [ev, t] of [[TIME, 5e18], [FMC, 1e16]]) {
    const solves = [1, 2].map((i) => ({ id: `huge${i}`, e: ev.id, s: 1, t, p: 0, sc: '', d: i, u: i }));
    const model = chartModel(ev, solves, computeStats(solves, ev), 2);
    assert.equal(model.visible, true);
    assert.deepEqual(model.range, { min: t, max: t, hi: t });
    const axis = yAxis(model, 100); // a 132 px plot less the mark band and the solve numbers
    assertUsable(axis, ev.id);
    assert.ok(axis.ticks.length >= 2 && axis.lo < t && axis.hi > t, `${ev.id}: ${axis.lo}..${axis.hi}`);
    // The same axis comes from what a paint draws.
    assert.deepEqual(yAxis({ range: chartFrame(model, defaultShown(ev)).range, ev }, 100), axis);
  }
});

// ---- scales and values ----------------------------------------------------------------------

test('niceStep: the smallest table step that fits, then multiples of the largest', () => {
  assert.equal(niceStep(10, 5), 2);
  assert.equal(niceStep(10, 10), 1);
  assert.equal(niceStep(0, 5), 1);
  assert.equal(niceStep(1000, 4), 250);
  assert.equal(niceStep(7, 0), 10); // no room: one interval
  // Past the table (counts up to 50000): the next multiple of 50000.
  assert.equal(niceStep(1e6, 5), 200000);
  assert.equal(niceStep(1.1e6, 5), 250000);
  assert.equal(niceStep(4500, 4, [10, 100, 1000]), 2000);
});

test('valueRange: min and max of the finite values; hi caps a far outlier', () => {
  assert.equal(valueRange([]), null);
  assert.equal(valueRange([null, Infinity, NaN, 'x']), null);
  assert.deepEqual(valueRange([12000, null, 9000, Infinity, 15000]), { min: 9000, max: 15000, hi: 15000 });
  // Typed arrays (the singles) and plain arrays give the same answer.
  assert.deepEqual(valueRange(Float64Array.from([3, 1, 2])), { min: 1, max: 3, hi: 3 });
  // A forgotten timer among everyday times: the axis stops at the fence, Q3 + 3 x IQR.
  // Of these 9 times Q1 is the 3rd (12.00) and Q3 the 7th (14.00): 14 + 3 x 2 = 20 s.
  const times = [10000, 11000, 12000, 12500, 13000, 13500, 14000, 15000, 600000];
  assert.deepEqual(valueRange(times), { min: 10000, max: 600000, hi: 20000 });
  // The order of the values does not matter.
  assert.deepEqual(valueRange([...times].reverse()), { min: 10000, max: 600000, hi: 20000 });
  // Very steady times: the fence is at least 3 x 10% of Q3 above Q3.
  const steady = [10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 13500];
  assert.equal(valueRange(steady).hi, 13000);
  // Fewer than 8 values: no fence.
  assert.equal(valueRange([10000, 11000, 600000]).hi, 600000);
});

test('decimate: every point up to the limit; beyond it each bucket keeps its extremes and first gap', () => {
  assert.equal(decimate([1, 2, 3], 3), null);
  const values = Array.from({ length: 3000 }, (_, i) => (i % 100 === 50 ? null : 10000 + ((i * 7919) % 5000)));
  values[1234] = 1; // a record
  values[2222] = 99999; // a spike
  const picks = decimate(values, 300);
  assert.ok(picks.length <= 300, `${picks.length} picks`);
  assert.ok(picks.every((i, k) => k === 0 || i > picks[k - 1]), 'ascending, no repeats');
  assert.ok(picks.includes(1234) && picks.includes(2222), 'the record and the spike survive');
  assert.ok(picks.includes(50) && picks.includes(2950), 'gaps survive');
});

test('decimate works on the solves in view: zoomed in far enough, every point is drawn', () => {
  const values = Array.from({ length: 20000 }, (_, i) => 10000 + (i % 977));
  assert.ok(Array.isArray(decimate(values)), 'all 20,000');
  assert.equal(decimate(values, MAX_POINTS, 5000, 5000 + MAX_POINTS - 1), null, 'exactly MAX_POINTS in view');
  const picks = decimate(values, 300, 5000, 9999);
  assert.ok(picks.length <= 300 && picks.length > 0);
  assert.ok(picks[0] >= 5000 && picks[picks.length - 1] <= 9999, 'only solves in view');
});

test('toCanvasColor: color(srgb ...) becomes rgba(); anything else is kept', () => {
  assert.equal(toCanvasColor('color(srgb 1 0.5 0)'), 'rgba(255, 128, 0, 1)');
  assert.equal(toCanvasColor('color(srgb 0.2 0.2 0.2 / 0.5)'), 'rgba(51, 51, 51, 0.5)');
  assert.equal(toCanvasColor('color(srgb 0 0 0 / 40%)'), 'rgba(0, 0, 0, 0.4)');
  assert.equal(toCanvasColor('rgb(1, 2, 3)'), 'rgb(1, 2, 3)');
  assert.equal(toCanvasColor('#abcdef'), '#abcdef');
});

// ---- the model and the frame ------------------------------------------------------------------

test('chartModel: singles, every tracked statistic, and when there is something to chart', () => {
  const model = modelOf(everyday(40, [3]));
  assert.equal(model.n, 40);
  assert.equal(model.dnf, 1);
  assert.equal(model.singles[3], Infinity);
  assert.deepEqual(
    model.series.map((s) => [s.key, s.hasValue]),
    [['mo3', true], ['ao5', true], ['ao12', true], ['ao50', false], ['ao100', false], ['ao1000', false]],
  );
  assert.equal(model.visible, true);
  // Hidden: one solve, only DNFs, Multi-Blind.
  assert.equal(modelOf(everyday(1)).visible, false);
  assert.equal(modelOf(everyday(3, [0, 1, 2])).visible, false);
  const mbld = solvesOf([{ t: 3000000, mb: [5, 6] }, { t: 3100000, mb: [6, 7] }], MBLD);
  assert.equal(modelOf(mbld, MBLD).visible, false);
  assert.deepEqual(modelOf(mbld, MBLD).series, []);
});

test('chartFrame: the shown lines in ev.stats order, and a y range over what is shown in view', () => {
  const solves = everyday(60);
  solves[30].t = 600000; // a forgotten timer
  const model = modelOf(solves);
  const all = chartFrame(model, ['ao12', 'single', 'ao5']);
  assert.deepEqual([all.from, all.to, all.singles], [0, 59, true]);
  assert.deepEqual(all.lines.map((l) => l.key), ['ao5', 'ao12'], 'draw order: the longest window last');
  assert.ok(all.range.hi < 600000, 'the outlier is a mark above the plot');
  assert.equal(all.range.min, 10000);

  // Without the singles the axis fits the lines.
  const lines = chartFrame(model, ['ao12']);
  const ao12 = model.series.find((s) => s.key === 'ao12').values.filter(Number.isFinite);
  assert.equal(lines.singles, false);
  assert.equal(lines.range.min, Math.min(...ao12));
  assert.equal(lines.range.max, Math.max(...ao12));
  assert.ok(lines.range.min > all.range.min);

  // Zoomed in, only the solves in view count.
  const view = chartFrame(model, ['single'], { from: 40, to: 49 });
  const inView = model.singles.slice(40, 50); // WCA singles: 10.193 s counts as 10.19
  assert.deepEqual([view.from, view.to], [40, 49]);
  assert.deepEqual([view.range.min, view.range.max], [Math.min(...inView), Math.max(...inView)]);

  // A statistic without a value in scope is not drawn; nothing shown falls back to all singles.
  assert.deepEqual(chartFrame(model, ['ao100']).lines, []);
  assert.deepEqual(chartFrame(model, []).range, model.range);
});

test('chartFrame decimates the solves in view, so zooming in shows every point', () => {
  const model = modelOf(everyday(5000, [10, 4000]));
  const all = chartFrame(model, ['single', 'ao5']);
  assert.ok(all.singlePicks.length <= MAX_POINTS && all.lines[0].picks.length <= MAX_POINTS);
  assert.ok(all.singlePicks.includes(10) && all.singlePicks.includes(4000), 'DNFs keep their marks');
  const zoomed = chartFrame(model, ['single', 'ao5'], { from: 1000, to: 1999 });
  assert.equal(zoomed.singlePicks, null);
  assert.equal(zoomed.lines[0].picks, null);
  // DNF marks are drawn even with the singles hidden: their picks are always there.
  assert.ok(chartFrame(model, ['ao5']).singlePicks.includes(4000));
});

test('describeChart: the solves in view, the singles when shown, DNFs, and each line', () => {
  const model = modelOf(everyday(40, [7]));
  const text = describeChart(model);
  assert.match(text, /^Progress chart of 40 solves, best single 10\.\d\d, worst 15\.\d\d, 1 DNF, ao5 (improved|rose) from \S+ to \S+, ao12 /);
  assert.equal(describeChart(model, chartFrame(model, defaultShown(TIME))), text);
  const zoomed = describeChart(model, chartFrame(model, ['ao5'], { from: 10, to: 19 }));
  assert.match(zoomed, /^Progress chart of solves 11 to 20 of 40, ao5 /);
  assert.doesNotMatch(zoomed, /best single|DNF/);
  assert.equal(describeChart(model, chartFrame(model, [], { from: 0, to: 9 })), 'Progress chart of solves 1 to 10 of 40, 1 DNF, all lines hidden.');
  assert.equal(describeChart(modelOf(everyday(2, [0, 1]))), 'Progress chart of 2 solves, none completed.');
});

// ---- views: zoom, pan, pointer ------------------------------------------------------------------

test('clampRange: a view inside the solves, at least MIN_SOLVES wide; null is every solve', () => {
  assert.equal(MIN_SOLVES, 2);
  assert.deepEqual(clampRange(null, 100), { from: 0, to: 99 });
  assert.deepEqual(clampRange({ from: 10, to: 20 }, 100), { from: 10, to: 20 });
  assert.deepEqual(clampRange({ from: 20, to: 10 }, 100), { from: 10, to: 20 });
  assert.deepEqual(clampRange({ from: 90, to: 140 }, 100), { from: 90, to: 99 }, 'solves were deleted');
  assert.deepEqual(clampRange({ from: 5, to: 5 }, 100), { from: 5, to: 6 });
  assert.deepEqual(clampRange({ from: 99, to: 99 }, 100), { from: 98, to: 99 });
  assert.deepEqual(clampRange({ from: 3.4, to: 7.6 }, 100), { from: 3, to: 8 });
  assert.deepEqual(clampRange({ from: NaN, to: 4 }, 100), { from: 0, to: 99 });
  assert.deepEqual(clampRange({ from: 0, to: 9 }, 1), { from: 0, to: 0 });
  assert.deepEqual(clampRange(null, 0), { from: 0, to: -1 });
});

test('positionAt, indexAt and xAt map pixels to solves and back', () => {
  const box = { left: 20, right: 420 };
  assert.equal(positionAt(20, box, 0, 100), 0);
  assert.equal(positionAt(420, box, 0, 100), 100);
  assert.equal(positionAt(220, box, 0, 100), 50);
  assert.equal(positionAt(-50, box, 0, 100), 0, 'kept inside the view');
  assert.equal(positionAt(9999, box, 10, 20), 20);
  assert.equal(positionAt(NaN, box, 10, 20), 10);
  assert.equal(indexAt(23, box, 0, 100), 1, 'the nearest solve');
  assert.equal(indexAt(21, box, 0, 100), 0);
  assert.equal(indexAt(300, box, 5, 5), 5);
  for (const i of [0, 7, 50, 100]) assert.equal(indexAt(xAt(i, box, 0, 100), box, 0, 100), i);
  assert.equal(xAt(5, box, 5, 5), 220, 'one solve sits in the middle');
});

test('zoomRange zooms around an anchor that stays put, between MIN_SOLVES and every solve', () => {
  const n = 1000;
  // Around the middle, the left edge and the right edge.
  assert.deepEqual(zoomRange({ from: 0, to: 999 }, 0.5, 499.5, n), { from: 250, to: 749 });
  assert.deepEqual(zoomRange({ from: 0, to: 999 }, 0.5, 0, n), { from: 0, to: 499 });
  assert.deepEqual(zoomRange({ from: 0, to: 999 }, 0.5, 999, n), { from: 500, to: 999 });
  // The anchor keeps its place: a quarter of the way across before and after.
  const r = zoomRange({ from: 100, to: 500 }, 0.5, 200, n);
  assert.equal(r.to - r.from + 1, 201);
  assert.ok(Math.abs((200 - r.from) / (r.to - r.from) - 0.25) < 0.01, JSON.stringify(r));
  // Limits: never below MIN_SOLVES, never more than every solve, never outside them.
  assert.deepEqual(zoomRange({ from: 10, to: 12 }, 0.01, 11, n), { from: 11, to: 12 });
  assert.deepEqual(zoomRange({ from: 900, to: 999 }, 100, 950, n), { from: 0, to: 999 });
  assert.deepEqual(zoomRange({ from: 900, to: 999 }, 2, 999, n), { from: 800, to: 999 });
  // A factor too small to change the count changes nothing.
  assert.deepEqual(zoomRange({ from: 10, to: 19 }, 1.01, 15, n), { from: 10, to: 19 });
  assert.deepEqual(zoomRange({ from: 10, to: 19 }, NaN, 15, n), { from: 10, to: 19 });
});

test('panRange keeps the size and stops at the first and the last solve', () => {
  assert.deepEqual(panRange({ from: 100, to: 199 }, 50, 1000), { from: 150, to: 249 });
  assert.deepEqual(panRange({ from: 100, to: 199 }, -500, 1000), { from: 0, to: 99 });
  assert.deepEqual(panRange({ from: 100, to: 199 }, 5000, 1000), { from: 900, to: 999 });
  assert.deepEqual(panRange({ from: 0, to: 999 }, 10, 1000), { from: 0, to: 999 });
});

test('dragRange: the solves under the band, at least MIN_SOLVES', () => {
  assert.deepEqual(dragRange(10.2, 20.7, 100), { from: 11, to: 20 });
  assert.deepEqual(dragRange(20.7, 10.2, 100), { from: 11, to: 20 }, 'dragging to the left');
  assert.deepEqual(dragRange(10.2, 10.8, 100), { from: 10, to: 11 }, 'between two solves');
  assert.deepEqual(dragRange(10.2, 11.4, 100), { from: 10, to: 11 }, 'one solve');
  assert.deepEqual(dragRange(98.9, 99, 100), { from: 98, to: 99 });
  assert.deepEqual(dragRange(0, 0.1, 100), { from: 0, to: 1 });
});

test('revealIndex moves the view just enough to show a solve', () => {
  assert.deepEqual(revealIndex({ from: 100, to: 199 }, 150, 1000), { from: 100, to: 199 });
  assert.deepEqual(revealIndex({ from: 100, to: 199 }, 200, 1000), { from: 101, to: 200 });
  assert.deepEqual(revealIndex({ from: 100, to: 199 }, 90, 1000), { from: 90, to: 189 });
  assert.deepEqual(revealIndex({ from: 100, to: 199 }, 0, 1000), { from: 0, to: 99 });
});

test('validWindow: a highlight is drawn only when it lies inside the solves', () => {
  assert.deepEqual(validWindow({ from: 3, to: 7 }, 10), { from: 3, to: 7 });
  assert.deepEqual(validWindow({ from: 9, to: 9 }, 10), { from: 9, to: 9 });
  for (const win of [null, undefined, 5, { from: 3 }, { from: -1, to: 2 }, { from: 5, to: 10 }, { from: 6, to: 5 }, { from: 1.5, to: 2 }, { from: '1', to: 2 }]) {
    assert.equal(validWindow(win, 10), null, JSON.stringify(win));
  }
});

// ---- legend, labels, tooltip -------------------------------------------------------------------

test('legendItems: single and each statistic with a value in scope; toggles keep the canonical order', () => {
  const model = modelOf(everyday(13));
  assert.deepEqual(legendItems(model, ['single', 'ao5', 'ao12']), [
    { key: 'single', pressed: true },
    { key: 'mo3', pressed: false },
    { key: 'ao5', pressed: true },
    { key: 'ao12', pressed: true },
  ]);
  assert.deepEqual(toggledSeries(TIME, ['single', 'ao5', 'ao12'], 'ao5'), ['single', 'ao12']);
  assert.deepEqual(toggledSeries(TIME, ['single', 'ao12'], 'ao100'), ['single', 'ao12', 'ao100']);
  assert.deepEqual(toggledSeries(TIME, ['ao12', 'single'], 'mo3'), ['single', 'mo3', 'ao12']);
  assert.deepEqual(toggledSeries(TIME, ['single'], 'single'), [], 'everything may be hidden');
  for (const [shown, key] of [[['single', 'ao5'], 'ao1000'], [[], 'single'], [['mo3'], 'mo3']]) {
    assert.ok(isChartSeries(TIME, toggledSeries(TIME, shown, key)), `${shown} ${key}`);
  }
});

test('labelsFit: end labels only when no two are closer than 14 px', () => {
  assert.equal(END_LABEL_GAP, 14);
  assert.equal(labelsFit([]), true);
  assert.equal(labelsFit([50]), true);
  assert.equal(labelsFit([10, 24, 80]), true);
  assert.equal(labelsFit([80, 10, 23]), false);
  assert.equal(labelsFit([40, 40]), false);
});

test('endLabels: at the last value of each line in view, or none when two would collide', () => {
  // 50 slow solves, then 10 fast ones: ao5 ends far below ao50.
  const model = modelOf(solvesOf([...Array(50).fill(20000), ...Array(10).fill(10000)]));
  const frame = chartFrame(model, ['single', 'ao5', 'ao50'], { from: 0, to: 55 });
  const last = (key) => model.series.find((s) => s.key === key).values[55];
  assert.deepEqual([last('ao5'), last('ao50')], [10000, 19320]);
  assert.deepEqual(endLabels(frame, (v) => v / 100, 0, 300), [
    { key: 'ao5', y: 100 },
    { key: 'ao50', y: 193.2 },
  ]);
  // On a scale where they end 1 px apart, neither is labeled.
  assert.deepEqual(endLabels(frame, (v) => v / 10000, 0, 300), []);
  // Kept inside the plot.
  assert.deepEqual(endLabels(chartFrame(model, ['ao5']), () => -40, 16, 300), [{ key: 'ao5', y: 16 }]);
});

test('tooltipContent: the solve, then each shown thing with a value there', () => {
  const solves = solvesOf([12000, 13000, { t: 12340, p: 2000 }, { t: 15000, p: -1 }, 11000, 14000]);
  const model = modelOf(solves);
  const frame = chartFrame(model, ['single', 'ao5', 'ao12']);
  assert.deepEqual(tooltipContent(model, frame, 2), { title: `#3 · ${formatDate(solves[2].d)}`, rows: [{ key: 'single', text: '14.34+' }] });
  assert.deepEqual(tooltipContent(model, frame, 3).rows, [{ key: 'single', text: 'DNF' }]);
  const fifth = tooltipContent(model, frame, 4);
  assert.deepEqual(fifth.rows.map((r) => r.key), ['single', 'ao5'], 'ao12 has no value yet');
  assert.equal(fifth.rows[1].text, '13.11'); // (13.00 + 14.34 + 12.00) / 3, DNF and 11.00 trimmed
  // Hidden things are left out.
  assert.deepEqual(tooltipContent(model, chartFrame(model, ['ao5']), 4).rows, [{ key: 'ao5', text: '13.11' }]);
  assert.equal(
    tooltipSentence(model, frame, 4),
    `Solve 5 of 6, ${formatDate(solves[4].d)}: single 11.00, ao5 13.11.`,
  );
  assert.equal(tooltipSentence(model, chartFrame(model, []), 0), `Solve 1 of 6, ${formatDate(solves[0].d)}.`);
  // Solve numbers as in the times list, counts with a thousands separator.
  const many = modelOf(everyday(1234));
  assert.equal(tooltipContent(many, chartFrame(many, []), 1233).title, `#1234 · ${formatDate(many.solves[1233].d)}`);
  assert.match(tooltipSentence(many, chartFrame(many, []), 1233), /^Solve 1234 of 1,234, /);
  // Fewest Moves: move counts, means with two decimals.
  const fmc = solvesOf([28, 30, 31], FMC);
  const fmcModel = modelOf(fmc, FMC);
  assert.deepEqual(tooltipContent(fmcModel, chartFrame(fmcModel, ['single', 'mo3']), 2).rows, [
    { key: 'single', text: '31' },
    { key: 'mo3', text: '29.67' },
  ]);
});

// ---- mountChart on the fake DOM ------------------------------------------------------------------

describe('mountChart', () => {
  let restore;
  const saved = {};
  const observers = new Set();
  const STUBS = {
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback;
        this.observed = [];
        observers.add(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      disconnect() {
        this.observed = [];
        observers.delete(this);
      }
    },
    // The probe asks for one token at a time: black for --bg, a light gray for the rest.
    getComputedStyle: (el) => ({ color: el.style.color === 'var(--bg)' ? 'rgb(0, 0, 0)' : 'rgb(200, 200, 200)', fontFamily: 'system-ui' }),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  before(() => {
    restore = installFakeDom();
    for (const key of Object.keys(STUBS)) {
      saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
      globalThis[key] = STUBS[key];
    }
    // Every element can be a 400 x 200 canvas: a context that records what is drawn.
    const proto = globalThis.HTMLElement.prototype;
    proto.getContext = function getContext() {
      this._g ??= recordingContext();
      return this._g;
    };
    proto.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200 });
  });

  after(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    restore();
  });

  const mounted = [];
  afterEach(() => {
    for (const chart of mounted.splice(0)) chart.destroy();
  });

  function recordingContext() {
    const calls = [];
    const target = { calls, measureText: (text) => ({ width: String(text).length * 6 }) };
    return new Proxy(target, {
      get: (t, key) => (key in t ? t[key] : (...args) => calls.push([key, ...args])),
      set: (t, key, value) => {
        t[key] = value;
        return true;
      },
    });
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  /** An event as the browser sends it, with any extra fields. */
  function fire(el, type, fields = {}) {
    const event = Object.assign(new FakeEvent(type, { bubbles: true }), { pointerId: 1, isPrimary: true, button: 0, ...fields });
    el.dispatchEvent(event);
    return event;
  }

  /** Focus `el` as the Tab key does: it then matches :focus-visible. */
  function keyboardFocus(el) {
    const matches = el.matches.bind(el);
    el.matches = (selector) => selector === ':focus-visible' || matches(selector);
    el.focus();
  }

  /** Focus `el` as a click does: it does not match :focus-visible. */
  function mouseFocus(el) {
    const matches = el.matches.bind(el);
    el.matches = (selector) => selector !== ':focus-visible' && matches(selector);
    el.focus();
  }

  /** Count live subscriptions of an emitter, so destroy() can be checked. */
  function counted(emitter) {
    let live = 0;
    const on = emitter.on.bind(emitter);
    emitter.on = (type, fn) => {
      live++;
      const off = on(type, fn);
      return () => {
        live--;
        off();
      };
    };
    return () => live;
  }

  /** Mount a chart; `sized: false` leaves it without a size (nothing drawn) until the test sizes it. */
  async function setup({ variant, solves = everyday(40, [7]), ev = TIME, sized = true } = {}) {
    const settings = new Settings({ getItem: () => null, setItem() {} });
    const bus = new Emitter();
    const live = { bus: counted(bus), settings: counted(settings) };
    let list = solves;
    let stats = computeStats(list, ev, { decimals: 2 });
    const calls = { explore: [], solve: [], select: [], range: [] };
    const ctx = {
      settings,
      bus,
      view: { solves: () => list, stats: () => stats, event: () => ev },
      actions: {
        openExplore: (opts) => calls.explore.push(opts),
        openSolve: (id) => calls.solve.push(id),
      },
    };
    const container = globalThis.document.createElement('div');
    globalThis.document.body.append(container);
    const before = new Set(observers);
    const chart = mountChart(ctx, container, {
      variant,
      onSelect: (index) => calls.select.push(index),
      onRangeChange: (range) => calls.range.push(range),
    });
    mounted.push(chart);
    const observer = [...observers].find((o) => !before.has(o));
    if (sized) observer.callback([{ contentRect: { width: 400, height: 200 } }]);
    await settle();
    const plot = container.querySelector('.chart-plot');
    const [, band, cursorLayer] = container.querySelectorAll('canvas');
    return {
      ctx,
      chart,
      container,
      plot,
      band,
      cursorLayer,
      calls,
      live,
      observer,
      figure: container.querySelector('figure'),
      tip: container.querySelector('.chart-tip'),
      liveRegion: container.querySelector('[aria-live]'),
      toggles: () => container.querySelectorAll('button').map((b) => [b.dataset.series, b.getAttribute('aria-pressed')]),
      toggle: (key) => container.querySelectorAll('button').find((b) => b.dataset.series === key),
      async setSolves(next) {
        list = next;
        stats = computeStats(list, ev, { decimals: 2 });
        bus.emit('data', { eventId: ev.id });
        await settle();
      },
    };
  }

  test('the sidebar chart shows itself, describes itself and lists its lines as toggles', async () => {
    const c = await setup();
    assert.equal(c.figure.hidden, false);
    assert.match(c.figure.className, /\bchart-compact\b/);
    assert.equal(c.plot.getAttribute('tabindex'), '0');
    assert.match(c.container.querySelector('canvas').getAttribute('aria-label'), /^Progress chart of 40 solves, best single /);
    assert.deepEqual(c.toggles(), [
      ['single', 'true'],
      ['mo3', 'false'],
      ['ao5', 'true'],
      ['ao12', 'true'],
    ]);
    // A DNF key (not a toggle) because one solve is a DNF.
    assert.equal(c.container.querySelector('.chart-legend-dnf').textContent, 'DNF');
    // The line keys carry the colors of js/ui/chart-colors.js; the names keep the theme's.
    const ao5Key = c.toggle('ao5').querySelector('.chart-key-line');
    assert.equal(ao5Key.style.color, '#338ced');
    assert.equal(c.toggle('ao5').style.color, '');
    assert.equal(c.container.querySelector('.chart-hint'), null, 'the drag hint is for the Explore chart');
  });

  test('a legend toggle saves what this event draws and keeps the other events', async () => {
    const c = await setup();
    c.ctx.settings.set('chartSeries', { 222: ['ao5'] });
    await settle();
    const ao5 = c.toggle('ao5');
    ao5.focus();
    ao5.click();
    assert.deepEqual(c.ctx.settings.get('chartSeries'), { 222: ['ao5'], 333: ['single', 'ao12'] });
    await settle();
    assert.equal(c.toggle('ao5'), ao5, 'the same button: keyboard focus stays on it');
    assert.equal(globalThis.document.activeElement, ao5);
    assert.equal(ao5.getAttribute('aria-pressed'), 'false');
    c.toggle('mo3').click();
    c.toggle('single').click();
    assert.deepEqual(c.ctx.settings.get('chartSeries')[333], ['mo3', 'ao12']);
    await settle();
    assert.match(c.container.querySelector('canvas').getAttribute('aria-label'), /^Progress chart of 40 solves, 1 DNF, mo3 /);
  });

  test('the arrow keys move a cursor that is shown and announced; Enter opens Explore there', async () => {
    const c = await setup();
    keyboardFocus(c.plot);
    await settle();
    assert.match(c.liveRegion.textContent, /^Solve 40 of 40, /, 'keyboard focus starts at the latest solve');
    assert.equal(c.tip.hidden, false);
    assert.match(c.tip.textContent, /^#40 · /);
    const left = fire(c.plot, 'keydown', { key: 'ArrowLeft' });
    assert.equal(left.defaultPrevented, true, 'no page scroll');
    await settle();
    assert.match(c.liveRegion.textContent, /^Solve 39 of 40, .*: single \d+\.\d\d, ao5 /);
    assert.match(c.tip.textContent, /^#39 · /);
    fire(c.plot, 'keydown', { key: 'ArrowLeft', shiftKey: true });
    assert.match(c.liveRegion.textContent, /^Solve 29 of 40/);
    fire(c.plot, 'keydown', { key: 'Home' });
    assert.match(c.liveRegion.textContent, /^Solve 1 of 40/);
    fire(c.plot, 'keydown', { key: 'ArrowLeft' });
    assert.match(c.liveRegion.textContent, /^Solve 1 of 40/, 'stops at the first solve');
    fire(c.plot, 'keydown', { key: 'End' });
    fire(c.plot, 'keydown', { key: 'ArrowLeft' });
    const enter = fire(c.plot, 'keydown', { key: 'Enter' });
    assert.equal(enter.defaultPrevented, true);
    assert.deepEqual(c.calls.explore, [{ index: 38 }]);
    // Keys with Ctrl or Cmd belong to the browser; other keys are left alone.
    assert.equal(fire(c.plot, 'keydown', { key: 'ArrowLeft', metaKey: true }).defaultPrevented, false);
    assert.equal(fire(c.plot, 'keydown', { key: 'Backspace' }).defaultPrevented, false);
    c.plot.blur();
    await settle();
    assert.equal(c.tip.hidden, true);
  });

  test('keyboard focus that comes before the first paint shows the cursor once the chart is drawn', async () => {
    // The Explore dialog focuses its chart as it opens, before the chart has a size.
    const c = await setup({ variant: 'full', solves: everyday(100), sized: false });
    c.chart.setSelected(60);
    keyboardFocus(c.plot);
    await settle();
    assert.equal(c.liveRegion.textContent, '', 'nothing is drawn yet');
    c.observer.callback([{ contentRect: { width: 400, height: 200 } }]);
    await settle();
    assert.match(c.liveRegion.textContent, /^Solve 61 of 100, /, 'the selected solve, read out');
    assert.equal(c.tip.hidden, false);
    assert.match(c.tip.textContent, /^#61 · /);
    assert.deepEqual(c.calls.select, [], 'showing it selects nothing');
    // Focus that comes while new data waits for its paint (Explore gives focus back to its
    // chart after the selected solve was deleted) waits for that paint too.
    const e = await setup();
    const painted = e.setSolves(everyday(39, [7]));
    keyboardFocus(e.plot);
    await painted;
    assert.match(e.liveRegion.textContent, /^Solve 39 of 39, /);
    assert.equal(e.tip.hidden, false);
    // Focus that leaves before the paint, or a click's focus, shows nothing.
    for (const focus of [(el) => (keyboardFocus(el), el.blur()), mouseFocus]) {
      const d = await setup({ sized: false });
      focus(d.plot);
      d.observer.callback([{ contentRect: { width: 400, height: 200 } }]);
      await settle();
      assert.equal(d.liveRegion.textContent, '');
      assert.equal(d.tip.hidden, true);
    }
  });

  test("while its keyboard cursor shows, the sidebar chart keeps the Explore chart's zoom keys from the penalty shortcuts", async () => {
    const zoomKeys = ['+', '=', '-', '_', '0'];
    const c = await setup();
    // The focus a click leaves, or a mouse pointing at the chart, shows no keyboard cursor:
    // the keys go on to the shortcuts (js/main.js), as everywhere outside a text field.
    mouseFocus(c.plot);
    fire(c.plot, 'pointermove', { clientX: 200, clientY: 50, pointerType: 'mouse' });
    await settle();
    for (const key of zoomKeys) assert.equal(fire(c.plot, 'keydown', { key }).defaultPrevented, false, key);
    // With the keyboard cursor they do nothing: '-' or '=' would change the newest solve.
    fire(c.plot, 'pointerleave', { pointerType: 'mouse' });
    c.plot.blur();
    keyboardFocus(c.plot);
    await settle();
    assert.match(c.liveRegion.textContent, /^Solve 40 of 40/);
    for (const key of zoomKeys) assert.equal(fire(c.plot, 'keydown', { key }).defaultPrevented, true, key);
    assert.equal(fire(c.plot, 'keydown', { key: 'Backspace' }).defaultPrevented, false, 'other shortcuts still work');
    assert.deepEqual(c.calls.explore, [], 'and nothing opens');
    // The next solve takes the cursor away; the keys work the penalties again.
    await c.setSolves(everyday(41, [7]));
    assert.equal(fire(c.plot, 'keydown', { key: '-' }).defaultPrevented, false);
  });

  test('a mouse shows the tooltip and a finger does not; a click or tap opens Explore at that solve', async () => {
    const c = await setup();
    fire(c.plot, 'pointermove', { clientX: 399, clientY: 50, pointerType: 'mouse' });
    await settle();
    assert.equal(c.tip.hidden, false);
    assert.match(c.tip.textContent, /^#40 · .*single.*ao5.*ao12/);
    assert.match(c.tip.style.transform, /^translate\(\d+px, \d+px\)$/);
    fire(c.plot, 'pointerleave', { pointerType: 'mouse' });
    await settle();
    assert.equal(c.tip.hidden, true);
    fire(c.plot, 'pointermove', { clientX: 200, clientY: 50, pointerType: 'touch' });
    await settle();
    assert.equal(c.tip.hidden, true);
    fire(c.plot, 'click', { clientX: 0, clientY: 50, pointerType: 'touch' });
    fire(c.plot, 'click', { clientX: 399, clientY: 50, pointerType: 'mouse' });
    assert.deepEqual(c.calls.explore, [{ index: 0 }, { index: 39 }]);
  });

  test('the sidebar chart draws the bus highlight inside the solves, and drops it on new data', async () => {
    const c = await setup();
    const drawn = () => c.band.getContext('2d').calls.some(([name]) => name === 'fillRect');
    c.ctx.bus.emit('highlight', { from: 30, to: 34 });
    await settle();
    assert.equal(drawn(), true);
    for (const outside of [{ from: 35, to: 45 }, { from: -1, to: 2 }, 'nonsense', null]) {
      c.band.getContext('2d').calls.length = 0;
      c.ctx.bus.emit('highlight', outside);
      await settle();
      assert.equal(drawn(), false, JSON.stringify(outside));
    }
    c.ctx.bus.emit('highlight', { from: 0, to: 0 });
    await settle();
    c.band.getContext('2d').calls.length = 0;
    await c.setSolves(everyday(41, [7]));
    assert.equal(drawn(), false);
    assert.match(c.container.querySelector('canvas').getAttribute('aria-label'), /41 solves/);
  });

  test('the chart hides itself for Multi-Blind and until two solves with one completed', async () => {
    const c = await setup({ solves: everyday(1) });
    assert.equal(c.figure.hidden, true);
    await c.setSolves(everyday(2, [0]));
    assert.equal(c.figure.hidden, false);
    await c.setSolves(everyday(2, [0, 1]));
    assert.equal(c.figure.hidden, true);
    const mbld = await setup({ ev: MBLD, solves: solvesOf([{ t: 3000000, mb: [5, 6] }, { t: 3100000, mb: [6, 7] }], MBLD) });
    assert.equal(mbld.figure.hidden, true);
  });

  test('destroy removes every listener, observer, pending paint and the chart itself', async () => {
    for (const variant of ['compact', 'full']) {
      const c = await setup({ variant });
      const legend = c.container.querySelector('.chart-legend');
      assert.ok(c.live.bus() > 0 && c.live.settings() > 0);
      c.chart.redraw(); // a paint waits for the next frame
      const painted = c.container.querySelector('canvas').getContext('2d').calls;
      painted.length = 0;
      c.chart.destroy();
      await settle();
      assert.equal(painted.length, 0, `${variant}: the pending paint never ran`);
      assert.equal(c.live.bus(), 0, `${variant}: bus`);
      assert.equal(c.live.settings(), 0, `${variant}: settings`);
      assert.equal(observers.has(c.observer), false, `${variant}: the ResizeObserver is disconnected`);
      assert.equal(c.container.childNodes.length, 0, `${variant}: the chart is gone`);
      for (const el of [c.plot, legend]) {
        for (const [type, list] of el._listeners) assert.equal(list.length, 0, `${variant}: a ${type} listener is left`);
      }
      c.chart.destroy(); // twice is fine
    }
  });

  test('Explore chart: a click selects the solve under the pointer; Escape clears it and goes no further', async () => {
    const c = await setup({ variant: 'full' });
    assert.match(c.figure.className, /\bchart-full\b/);
    assert.ok(c.container.querySelector('.chart-hint'));
    fire(c.plot, 'pointermove', { clientX: 399, pointerType: 'mouse' });
    fire(c.plot, 'pointerdown', { clientX: 399, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointerup', { clientX: 401, clientY: 81, pointerType: 'mouse' });
    assert.deepEqual(c.calls.select, [39]);
    // Clicking the selected solve again changes nothing.
    fire(c.plot, 'pointerdown', { clientX: 399, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointerup', { clientX: 399, clientY: 80, pointerType: 'mouse' });
    assert.deepEqual(c.calls.select, [39]);
    const escape = fire(c.plot, 'keydown', { key: 'Escape' });
    assert.deepEqual(c.calls.select, [39, null]);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(escape._stop, true, 'the dialog does not see it, so it stays open');
    const again = fire(c.plot, 'keydown', { key: 'Escape' });
    assert.equal(again.defaultPrevented, false, 'without a selection Escape is for the dialog');
    assert.equal(again._stop, false);
    // A tap selects too.
    fire(c.plot, 'pointerdown', { clientX: 0, clientY: 80, pointerType: 'touch', pointerId: 7 });
    fire(c.plot, 'pointerup', { clientX: 2, clientY: 82, pointerType: 'touch', pointerId: 7 });
    assert.deepEqual(c.calls.select, [39, null, 0]);
  });

  test('Explore chart: a mouse drag zooms to the solves under it; a finger does not drag', async () => {
    const c = await setup({ variant: 'full' });
    fire(c.plot, 'pointerdown', { clientX: 120, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointermove', { clientX: 200, clientY: 90, pointerType: 'mouse' });
    await settle();
    assert.match(c.tip.textContent, /^Solves \d+–\d+$/, 'the band says what it will show');
    fire(c.plot, 'pointermove', { clientX: 280, clientY: 90, pointerType: 'mouse' });
    fire(c.plot, 'pointerup', { clientX: 280, clientY: 90, pointerType: 'mouse' });
    assert.equal(c.calls.select.length, 0, 'a drag is not a click');
    assert.equal(c.calls.range.length, 1);
    const [{ from, to }] = c.calls.range;
    assert.ok(from > 5 && to < 34 && to - from + 1 >= MIN_SOLVES, `${from}..${to}`);
    // A drag the width of one solve still shows two.
    fire(c.plot, 'pointerdown', { clientX: 200, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointermove', { clientX: 206, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointerup', { clientX: 206, clientY: 80, pointerType: 'mouse' });
    const last = c.calls.range.at(-1);
    assert.ok(last.to - last.from + 1 >= MIN_SOLVES);
    // A finger moving across the plot neither zooms nor selects.
    const before = c.calls.range.length;
    fire(c.plot, 'pointerdown', { clientX: 120, clientY: 80, pointerType: 'touch', pointerId: 3 });
    fire(c.plot, 'pointermove', { clientX: 280, clientY: 80, pointerType: 'touch', pointerId: 3 });
    fire(c.plot, 'pointerup', { clientX: 280, clientY: 80, pointerType: 'touch', pointerId: 3 });
    assert.equal(c.calls.range.length, before);
    assert.equal(c.calls.select.length, 0);
    // Escape during a drag cancels it.
    fire(c.plot, 'pointerdown', { clientX: 120, clientY: 80, pointerType: 'mouse' });
    fire(c.plot, 'pointermove', { clientX: 280, clientY: 80, pointerType: 'mouse' });
    const escape = fire(c.plot, 'keydown', { key: 'Escape' });
    assert.equal(escape.defaultPrevented, true);
    fire(c.plot, 'pointerup', { clientX: 280, clientY: 80, pointerType: 'mouse' });
    assert.equal(c.calls.range.length, before);
  });

  test('Explore chart: Ctrl + wheel zooms around the pointer, a sideways wheel pans, a plain wheel scrolls', async () => {
    const c = await setup({ variant: 'full', solves: everyday(400) });
    const zoom = fire(c.plot, 'wheel', { clientX: 399, deltaY: -300, deltaX: 0, deltaMode: 0, ctrlKey: true });
    assert.equal(zoom.defaultPrevented, true, 'the page does not zoom');
    assert.equal(c.calls.range.length, 1);
    const zoomed = c.calls.range[0];
    assert.equal(zoomed.to, 399, 'the solve under the pointer stays put');
    assert.ok(zoomed.from > 100, JSON.stringify(zoomed));
    await settle();
    const pan = fire(c.plot, 'wheel', { clientX: 200, deltaX: -400, deltaY: 0, deltaMode: 0 });
    assert.equal(pan.defaultPrevented, true);
    const panned = c.calls.range.at(-1);
    assert.ok(panned.from < zoomed.from && panned.to - panned.from === zoomed.to - zoomed.from, JSON.stringify(panned));
    // Shift + wheel pans too (some browsers keep the delta in deltaY).
    fire(c.plot, 'wheel', { clientX: 200, deltaX: 0, deltaY: 400, deltaMode: 0, shiftKey: true });
    assert.ok(c.calls.range.at(-1).from > panned.from);
    const count = c.calls.range.length;
    const plain = fire(c.plot, 'wheel', { clientX: 200, deltaX: 0, deltaY: 120, deltaMode: 0 });
    assert.equal(plain.defaultPrevented, false);
    assert.equal(c.calls.range.length, count);
    // Zooming all the way out reports "every solve" as null.
    fire(c.plot, 'wheel', { clientX: 200, deltaY: 5000, deltaX: 0, deltaMode: 0, ctrlKey: true });
    assert.equal(c.calls.range.at(-1), null);
  });

  test('Explore chart: keys select, reveal, zoom, reset and open the solve', async () => {
    const solves = everyday(100);
    const c = await setup({ variant: 'full', solves });
    keyboardFocus(c.plot);
    await settle();
    assert.match(c.liveRegion.textContent, /^Solve 100 of 100/);
    assert.deepEqual(c.calls.select, [], 'focus alone selects nothing');
    fire(c.plot, 'keydown', { key: 'ArrowLeft' });
    assert.deepEqual(c.calls.select, [98]);
    assert.equal(fire(c.plot, 'keydown', { key: '+' }).defaultPrevented, true);
    assert.deepEqual(c.calls.range, [{ from: 49, to: 98 }]);
    fire(c.plot, 'keydown', { key: '=' });
    assert.deepEqual(c.calls.range.at(-1), { from: 74, to: 98 });
    // Moving past the edge of the view moves the view.
    fire(c.plot, 'keydown', { key: 'Home' });
    assert.deepEqual(c.calls.select.at(-1), 0);
    assert.deepEqual(c.calls.range.at(-1), { from: 0, to: 24 });
    fire(c.plot, 'keydown', { key: 'ArrowRight', shiftKey: true });
    assert.equal(c.calls.select.at(-1), 10);
    fire(c.plot, 'keydown', { key: '-' });
    assert.equal(c.calls.range.at(-1).to - c.calls.range.at(-1).from + 1, 50);
    fire(c.plot, 'keydown', { key: '0' });
    assert.equal(c.calls.range.at(-1), null);
    const count = c.calls.range.length;
    fire(c.plot, 'keydown', { key: '0' });
    assert.equal(c.calls.range.length, count, 'already showing every solve');
    fire(c.plot, 'keydown', { key: 'Enter' });
    assert.deepEqual(c.calls.solve, [solves[10].id]);
  });

  test('Explore chart: the setters never call back, and another event or scope starts over quietly', async () => {
    const c = await setup({ variant: 'full', solves: everyday(100) });
    c.chart.setRange({ from: 10, to: 30 });
    c.chart.setSelected(20);
    c.chart.setHighlight({ from: 15, to: 19 });
    await settle();
    assert.match(c.container.querySelector('canvas').getAttribute('aria-label'), /^Progress chart of solves 11 to 31 of 100/);
    assert.deepEqual([c.calls.select, c.calls.range], [[], []]);
    // Escape still clears a selection made by the dialog.
    assert.equal(fire(c.plot, 'keydown', { key: 'Escape' }).defaultPrevented, true);
    assert.deepEqual(c.calls.select, [null]);
    c.chart.setSelected(20);
    c.ctx.bus.emit('scope', { scope: 'all', session: 1 });
    await settle();
    assert.match(c.container.querySelector('canvas').getAttribute('aria-label'), /^Progress chart of 100 solves/);
    assert.equal(fire(c.plot, 'keydown', { key: 'Escape' }).defaultPrevented, false, 'nothing selected any more');
    assert.deepEqual(c.calls.select, [null]);
    // A sidebar chart has no zoom or selection to set.
    const compact = await setup();
    compact.chart.setRange({ from: 1, to: 5 });
    compact.chart.setSelected(3);
    await settle();
    assert.match(compact.container.querySelector('canvas').getAttribute('aria-label'), /^Progress chart of 40 solves/);
  });
});
