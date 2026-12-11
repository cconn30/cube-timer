// Tests for js/events.js: the statistics every event tracks, and the choice of the two
// stat columns (columnsFor) and of the chart series (chartSeriesFor) from the per-device
// settings statColumns and chartSeries, which may hold anything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVENTS,
  getEvent,
  logColumns,
  columnsFor,
  chartSeriesFor,
  isStatColumns,
  isChartSeries,
} from '../js/events.js';

const TIME = getEvent('333'); // official format ao5
const BIG = getEvent('666'); // official format mo3
const BLD = getEvent('333bf');
const FMC = getEvent('333fm');
const MBLD = getEvent('333mbf');
const ALL_STATS = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'];

// Values the settings could hold after a bug, a hand edit or an older version.
const GARBAGE = [undefined, null, 0, 5, NaN, '', 'ao5,ao12', true, [], [['ao5', 'ao12']], () => {}];

// ---- statistics of each event ------------------------------------------------------------

test('every timed event tracks mo3, ao5, ao12, ao50, ao100 and ao1000; Multi-Blind none', () => {
  for (const ev of EVENTS) {
    assert.deepEqual([...ev.stats], ev.kind === 'mbld' ? [] : ALL_STATS, ev.id);
    assert.ok(Object.isFrozen(ev.stats), `${ev.id}: stats are frozen`);
  }
  // The means-of-3 events (6x6x6, 7x7x7, the blindfolded events, Fewest Moves) included.
  for (const id of ['666', '777', '333bf', '444bf', '555bf', '333fm']) {
    assert.ok(getEvent(id).stats.includes('ao1000'), id);
  }
});

test('logColumns: ao5 and ao12 for average-of-5 events, else mo3 and ao5', () => {
  for (const ev of EVENTS) {
    const expected = ev.kind === 'mbld' ? [] : ['ao5', 'bo5'].includes(ev.format) ? ['ao5', 'ao12'] : ['mo3', 'ao5'];
    assert.deepEqual(logColumns(ev), expected, ev.id);
  }
  assert.deepEqual(logColumns(BLD), ['ao5', 'ao12'], '3x3x3 Blindfolded is ranked by ao5');
  assert.deepEqual(logColumns(BIG), ['mo3', 'ao5']);
});

// ---- columnsFor -----------------------------------------------------------------------------

test('columnsFor: a valid choice is used as is, in its order', () => {
  assert.deepEqual(columnsFor(TIME, { 333: ['ao5', 'ao100'] }), ['ao5', 'ao100']);
  assert.deepEqual(columnsFor(TIME, { 333: ['ao1000', 'mo3'] }), ['ao1000', 'mo3'], 'the order is kept');
  assert.deepEqual(columnsFor(BIG, { 666: ['ao100', 'ao1000'] }), ['ao100', 'ao1000']);
  assert.deepEqual(columnsFor(FMC, { '333fm': ['ao12', 'ao50'], 333: ['ao5', 'ao100'] }), ['ao12', 'ao50']);
  // The same as the default is fine too.
  assert.deepEqual(columnsFor(TIME, { 333: ['ao5', 'ao12'] }), ['ao5', 'ao12']);
});

test('columnsFor: without a choice for the event, the default columns', () => {
  for (const ev of EVENTS) {
    assert.deepEqual(columnsFor(ev, {}), logColumns(ev), ev.id);
    assert.deepEqual(columnsFor(ev), logColumns(ev), `${ev.id}, no settings`);
  }
  // Another event's choice does not count.
  assert.deepEqual(columnsFor(TIME, { 222: ['ao50', 'ao100'] }), ['ao5', 'ao12']);
});

test('columnsFor: a choice of the wrong length, with duplicates or with keys the event does not track falls back', () => {
  const invalid = [
    [],
    ['ao5'],
    ['ao5', 'ao12', 'ao50'],
    ['ao5', 'ao5'],
    ['mo3', 'mo3'],
    ['ao5', 'ao25'], // not tracked by any event
    ['single', 'ao5'], // singles are not an average
    ['ao5', 'bo5'],
    ['AO5', 'ao12'],
    ['ao5', null],
    [5, 12],
    [['ao5'], 'ao12'],
    'ao5',
    { 0: 'ao5', 1: 'ao12', length: 2 },
  ];
  for (const pick of invalid) {
    assert.deepEqual(columnsFor(TIME, { 333: pick }), ['ao5', 'ao12'], JSON.stringify(pick));
    assert.deepEqual(columnsFor(BIG, { 666: pick }), ['mo3', 'ao5'], JSON.stringify(pick));
  }
  // A sparse array has two slots but not two keys.
  assert.deepEqual(columnsFor(TIME, { 333: [, 'ao5'] }), ['ao5', 'ao12']);
});

test('columnsFor never throws on garbage settings', () => {
  for (const chosen of GARBAGE) {
    assert.deepEqual(columnsFor(TIME, chosen), ['ao5', 'ao12'], String(chosen));
    assert.deepEqual(columnsFor(MBLD, chosen), [], String(chosen));
  }
  for (const entry of GARBAGE) assert.deepEqual(columnsFor(TIME, { 333: entry }), ['ao5', 'ao12'], String(entry));
  // Only the map's own entries count, never inherited ones.
  const inherited = Object.create({ 333: ['ao50', 'ao100'] });
  assert.deepEqual(columnsFor(TIME, inherited), ['ao5', 'ao12']);
});

test('columnsFor: Multi-Blind has no stat columns', () => {
  assert.deepEqual(columnsFor(MBLD, {}), []);
  assert.deepEqual(columnsFor(MBLD, { '333mbf': ['ao5', 'ao12'] }), []);
});

test('columnsFor returns a new array every time', () => {
  const chosen = { 333: ['ao50', 'ao100'] };
  const first = columnsFor(TIME, chosen);
  assert.notEqual(first, chosen[333]);
  first.push('ao1000');
  first[0] = 'mo3';
  assert.deepEqual(chosen[333], ['ao50', 'ao100'], 'the settings value is untouched');
  assert.deepEqual(columnsFor(TIME, chosen), ['ao50', 'ao100']);
  const fallback = columnsFor(TIME, {});
  fallback.length = 0;
  assert.deepEqual(columnsFor(TIME, {}), ['ao5', 'ao12']);
});

// ---- chartSeriesFor -------------------------------------------------------------------------

test('chartSeriesFor: by default the singles and the two stat columns, in draw order', () => {
  assert.deepEqual(chartSeriesFor(TIME, {}, {}), ['single', 'ao5', 'ao12']);
  assert.deepEqual(chartSeriesFor(TIME), ['single', 'ao5', 'ao12']);
  assert.deepEqual(chartSeriesFor(BIG, {}, {}), ['single', 'mo3', 'ao5']);
  assert.deepEqual(chartSeriesFor(TIME, {}, { 333: ['ao100', 'ao5'] }), ['single', 'ao5', 'ao100'], 'ev.stats order, not column order');
  assert.deepEqual(chartSeriesFor(FMC, { 333: [] }, { '333fm': ['ao1000', 'mo3'] }), ['single', 'mo3', 'ao1000']);
  // An invalid column choice falls back like columnsFor() does.
  assert.deepEqual(chartSeriesFor(TIME, {}, { 333: ['ao5', 'ao5'] }), ['single', 'ao5', 'ao12']);
});

test('chartSeriesFor: a saved list wins, [] included (nothing drawn)', () => {
  assert.deepEqual(chartSeriesFor(TIME, { 333: [] }, { 333: ['ao50', 'ao100'] }), []);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['ao50'] }, { 333: ['ao5', 'ao12'] }), ['ao50']);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['single'] }, {}), ['single']);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['single', ...ALL_STATS] }, {}), ['single', ...ALL_STATS]);
});

test('chartSeriesFor: unknown and duplicate names are dropped, and the order is always the draw order', () => {
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['ao1000', 'single', 'ao5'] }, {}), ['single', 'ao5', 'ao1000']);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['ao12', 'ao12', 'single', 'single'] }, {}), ['single', 'ao12']);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['ao25', 'DNF', 'Single', null, 5, 'ao5'] }, {}), ['ao5']);
  assert.deepEqual(chartSeriesFor(TIME, { 333: ['nope'] }, {}), [], 'nothing left: nothing drawn');
});

test('chartSeriesFor: Multi-Blind draws no series', () => {
  assert.deepEqual(chartSeriesFor(MBLD, {}, {}), []);
  assert.deepEqual(chartSeriesFor(MBLD, { '333mbf': ['single'] }, {}), []);
});

test('chartSeriesFor never throws on garbage settings and returns a new array', () => {
  for (const series of GARBAGE) {
    for (const columns of GARBAGE) {
      assert.deepEqual(chartSeriesFor(TIME, series, columns), ['single', 'ao5', 'ao12'], `${String(series)} / ${String(columns)}`);
    }
  }
  // A saved entry that is not an array means "no saved choice".
  for (const entry of [null, 'single', { 0: 'single' }, 5]) {
    assert.deepEqual(chartSeriesFor(TIME, { 333: entry }, {}), ['single', 'ao5', 'ao12'], String(entry));
  }
  const saved = { 333: ['single', 'ao5'] };
  const series = chartSeriesFor(TIME, saved, {});
  assert.notEqual(series, saved[333]);
  series.push('ao12');
  assert.deepEqual(saved[333], ['single', 'ao5']);
});

// ---- the validity checks the settings use ----------------------------------------------------

test('isStatColumns: exactly two different keys the event tracks', () => {
  assert.equal(isStatColumns(TIME, ['ao5', 'ao12']), true);
  assert.equal(isStatColumns(BIG, ['ao1000', 'mo3']), true);
  for (const value of [['ao5'], ['ao5', 'ao5'], ['ao5', 'ao12', 'ao50'], ['single', 'ao5'], ['ao5', 'ao7'], 'ao5', null, undefined, {}]) {
    assert.equal(isStatColumns(TIME, value), false, JSON.stringify(value));
  }
  assert.equal(isStatColumns(MBLD, ['ao5', 'ao12']), false, 'Multi-Blind tracks no stats');
});

test('isChartSeries: names from single and the tracked stats, each once, any order, may be empty', () => {
  assert.equal(isChartSeries(TIME, []), true);
  assert.equal(isChartSeries(TIME, ['ao1000', 'single']), true);
  assert.equal(isChartSeries(TIME, ['single', ...ALL_STATS]), true);
  assert.equal(isChartSeries(MBLD, ['single']), true);
  for (const value of [['single', 'single'], ['ao5', 'ao25'], ['dnf'], [null], 'single', null, undefined, {}]) {
    assert.equal(isChartSeries(TIME, value), false, JSON.stringify(value));
  }
  assert.equal(isChartSeries(MBLD, ['ao5']), false);
  assert.equal(isChartSeries(TIME, [, 'single']), false, 'a hole is not a name');
});
