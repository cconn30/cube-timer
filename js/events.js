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

const AO = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'];
const MO = ['mo3', 'ao5', 'ao12', 'ao50', 'ao100'];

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

/** The two rolling stats shown as columns in the times list. */
export function logColumns(ev) {
  if (ev.kind === 'mbld') return [];
  return ev.format === 'ao5' || ev.format === 'bo5' ? ['ao5', 'ao12'] : ['mo3', 'ao5'];
}

/** Window size for a stat key: 'ao12' -> 12, 'mo3' -> 3. */
export function statSize(key) {
  return Number(key.slice(2));
}

/** 'ao' (trimmed average) or 'mo' (plain mean) for a stat key. */
export function statKind(key) {
  return key.slice(0, 2);
}
