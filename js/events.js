// WCA events in the WCA's official order (rank field of the WCA's events.json):
// the 17 current events plus Face Turning Octahedron, official from 2027-01-02.
// (Clock stays until the WCA drops it after July 2027.)
//
//   id          WCA event id. cubing.js uses the same ids for scrambles and images.
//   name        official WCA event name
//   short       compact label for tight UI (mobile header, chart legends)
//   kind        'time' - the result is a time in milliseconds
//               'fmc'  - the result is a move count (Fewest Moves)
//               'mbld' - the result is solved/attempted cubes plus a time (Multi-Blind)
//   format      standard WCA round format: 'ao5' | 'mo3' | 'bo5' | 'bo3' | 'bo1'
//               (3x3x3 Blindfolded is Bo5 with Ao5 rankings since 2026-01-01)
//   bld         blindfolded: memorisation is part of the time, so there is never a
//               separate inspection phase and a memo split can be recorded
//   inspection  whether the user's "WCA inspection" setting applies to this event
//   image       whether a scramble picture is shown for this event
//   stats       rolling statistics shown for this event, in display order

// Every timed event tracks the same statistics. The two lists stay apart because the
// events behind them differ: averages of 5 (AO) or means of 3 (MO) are their official
// format, which picks the default columns of the times list (logColumns below).
const AO = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'];
const MO = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'];

function ev(id, name, short, kind, format, bld, stats) {
  return Object.freeze({
    id,
    name,
    short,
    kind,
    format,
    bld,
    inspection: kind === 'time' && !bld,
    image: kind !== 'mbld',
    stats: Object.freeze(stats),
  });
}

export const EVENTS = Object.freeze([
  ev('333', '3x3x3 Cube', '3x3', 'time', 'ao5', false, AO),
  ev('222', '2x2x2 Cube', '2x2', 'time', 'ao5', false, AO),
  ev('444', '4x4x4 Cube', '4x4', 'time', 'ao5', false, AO),
  ev('555', '5x5x5 Cube', '5x5', 'time', 'ao5', false, AO),
  ev('666', '6x6x6 Cube', '6x6', 'time', 'mo3', false, MO),
  ev('777', '7x7x7 Cube', '7x7', 'time', 'mo3', false, MO),
  ev('333bf', '3x3x3 Blindfolded', '3BLD', 'time', 'bo5', true, MO),
  ev('333fm', '3x3x3 Fewest Moves', 'FMC', 'fmc', 'mo3', false, MO),
  ev('333oh', '3x3x3 One-Handed', 'OH', 'time', 'ao5', false, AO),
  ev('clock', 'Clock', 'Clock', 'time', 'ao5', false, AO),
  ev('minx', 'Megaminx', 'Mega', 'time', 'ao5', false, AO),
  ev('pyram', 'Pyraminx', 'Pyra', 'time', 'ao5', false, AO),
  ev('skewb', 'Skewb', 'Skewb', 'time', 'ao5', false, AO),
  ev('sq1', 'Square-1', 'Sq-1', 'time', 'ao5', false, AO),
  ev('444bf', '4x4x4 Blindfolded', '4BLD', 'time', 'bo3', true, MO),
  ev('555bf', '5x5x5 Blindfolded', '5BLD', 'time', 'bo3', true, MO),
  ev('333mbf', '3x3x3 Multi-Blind', 'MBLD', 'mbld', 'bo1', true, []),
  ev('fto', 'Face Turning Octahedron', 'FTO', 'time', 'ao5', false, AO),
]);

export const DEFAULT_EVENT_ID = '333';

const BY_ID = new Map(EVENTS.map((e) => [e.id, e]));

/** True if `id` is one of the event ids above. */
export function isEventId(id) {
  return BY_ID.has(id);
}

/** Event metadata for `id`; falls back to 3x3x3 for unknown ids. */
export function getEvent(id) {
  return BY_ID.get(id) ?? BY_ID.get(DEFAULT_EVENT_ID);
}

/**
 * The two rolling stats shown as columns in the times list when the user has not picked
 * any (see columnsFor): ao5 and ao12 for events ranked by average of 5, else mo3 and ao5.
 */
export function logColumns(ev) {
  if (ev.kind === 'mbld') return [];
  return ev.format === 'ao5' || ev.format === 'bo5' ? ['ao5', 'ao12'] : ['mo3', 'ao5'];
}

/** A plain object such as JSON gives (not null, not an array). */
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** map[ev.id] when `map` is a plain object that has its own entry for the event. */
function entryOf(map, ev) {
  return isMap(map) && Object.hasOwn(map, ev.id) ? map[ev.id] : undefined;
}

/**
 * True when `value` is a valid choice of the two stat columns for `ev`: an array of exactly
 * 2 different keys of ev.stats. (Never true for Multi-Blind, which tracks no stats.)
 * @param {{stats: readonly string[]}} ev  event from EVENTS
 * @param {unknown} value
 * @returns {boolean}
 */
export function isStatColumns(ev, value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value[0] !== value[1] &&
    ev.stats.includes(value[0]) &&
    ev.stats.includes(value[1])
  );
}

/**
 * True when `value` is a valid list of chart series for `ev`: names from
 * ['single', ...ev.stats], each at most once, in any order. May be empty (nothing drawn).
 * @param {{stats: readonly string[]}} ev  event from EVENTS
 * @param {unknown} value
 * @returns {boolean}
 */
export function isChartSeries(ev, value) {
  if (!Array.isArray(value)) return false;
  const names = ['single', ...ev.stats];
  // Array.from turns holes into undefined, which every() would otherwise skip.
  return Array.from(value).every((name, i) => names.includes(name) && value.indexOf(name) === i);
}

/**
 * The two stats shown as times-list columns, under the timer and drawn by default:
 * chosen[ev.id] when it is an array of exactly 2 distinct keys of ev.stats, else
 * logColumns(ev). [] for Multi-Blind. `chosen` is settings.get('statColumns') (may be
 * undefined/garbage: never throws). Returns a new array.
 * @param {object} ev  event from EVENTS
 * @param {unknown} chosen  eventId -> [key, key]
 * @returns {string[]}
 */
export function columnsFor(ev, chosen) {
  if (ev.kind === 'mbld') return [];
  const pick = entryOf(chosen, ev);
  return isStatColumns(ev, pick) ? [...pick] : logColumns(ev);
}

/**
 * Visible chart series for ev, in draw order: a subset of ['single', ...ev.stats] in that
 * order. chartSeries[ev.id] when it is an array (unknown or duplicate names dropped;
 * [] allowed = nothing drawn), else ['single', ...columnsFor(ev, statColumns)].
 * [] for Multi-Blind. Neither argument has to be valid: this never throws.
 * @param {object} ev  event from EVENTS
 * @param {unknown} chartSeries  settings.get('chartSeries'): eventId -> names
 * @param {unknown} statColumns  settings.get('statColumns'): eventId -> [key, key]
 * @returns {string[]}
 */
export function chartSeriesFor(ev, chartSeries, statColumns) {
  if (ev.kind === 'mbld') return [];
  const saved = entryOf(chartSeries, ev);
  const wanted = Array.isArray(saved) ? saved : ['single', ...columnsFor(ev, statColumns)];
  return ['single', ...ev.stats].filter((name) => wanted.includes(name));
}

/** Window size for a stat key: 'ao12' -> 12, 'mo3' -> 3. */
export function statSize(key) {
  return Number(key.slice(2));
}

/** 'ao' (trimmed average) or 'mo' (plain mean) for a stat key. */
export function statKind(key) {
  return key.slice(0, 2);
}
