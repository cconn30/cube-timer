// Tests for the pure helpers of js/ui/chart-view.js (DESIGN.md 11.4). Importing the module
// touches no DOM; mountChart() needs a browser and is checked by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartModel, tickValues, yAxis } from '../js/ui/chart-view.js';
import { computeStats } from '../js/stats.js';
import { getEvent } from '../js/events.js';
import { parseTimeInput } from '../js/util/format.js';

const TIME = getEvent('333');
const FMC = getEvent('333fm');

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
  const BLD = getEvent('444bf');
  // 10:30.12 and 10:30.50 are both 10:30.00 as WCA singles. Truncated like a single, the
  // half-second lines read 10:29.00 | 10:29.00 | 10:30.00 | 10:30.00 | 10:31.00.
  assert.deepEqual(axisOf(630000, 630000, BLD).labels, ['10:29.00', '10:29.50', '10:30.00', '10:30.50', '10:31.00']);
  // Whole-second lines still drop the ".00".
  assert.deepEqual(axisOf(630000, 634000, BLD).labels, ['10:28', '10:30', '10:32', '10:34', '10:36']);
  const ranges = [[630000, 630000], [630000, 631000], [630000, 634000], [1234000, 1235000], [599990, 600000]];
  for (const [min, hi] of ranges) {
    for (const height of [100, 300]) {
      const { ticks, labels } = axisOf(min, hi, BLD, height);
      // Typed back into the timer, each label is exactly its line's value.
      assert.deepEqual(
        labels.map((label) => parseTimeInput(label, BLD).t),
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
  }
});
