// Formatting and parsing of results (DESIGN.md section 4). Pure: no DOM, no storage.
//
// Values across the app are a number of milliseconds (a move count for Fewest Moves),
// Infinity for DNF, or null for "no value".
//
// Two precisions exist on purpose:
//   - formatTime() is a plain clock display that truncates to the decimals shown
//     (the running timer, the times list);
//   - wcaSingle() and wcaAverage() reduce results to WCA precision (Regulations 9f1,
//     9f2) for statistics.
// All rounding works on whole milliseconds, never on fractional seconds, so binary
// floating point cannot turn 12.345 s into 12.34 s.

const NO_VALUE = '–'; // en dash
const TEN_MINUTES = 600_000;
const ONE_DAY = 86_400_000;
const DISPLAY_DECIMALS = [0, 2, 3];
const MAX_DATE = 8.64e15; // largest timestamp a Date can hold

const pad = (n, width) => String(n).padStart(width, '0');

/** True for a finite, non-negative number. */
function isDuration(v) {
  return typeof v === 'number' && v >= 0 && v < Infinity;
}

// ---- Clock display and WCA precision ---------------------------------------------------

/**
 * Plain clock display, truncated (never rounded) to `decimals`. Leading zero units are
 * left off (WCA A7b1): 3300 -> "3.30", 62345 -> "1:02.34", 3723450 -> "1:02:03.45",
 * 0 -> "0.00"; with decimals 0, 62345 -> "1:02". Does NOT apply the WCA 10-minute rule.
 * @param {number} ms  duration in milliseconds (fractions of a millisecond are dropped)
 * @param {0|2|3} [decimals=2]  any other value means 2
 * @returns {string} the time, "DNF" for Infinity, or "–" for a negative number, NaN or
 *   anything that is not a number
 */
export function formatTime(ms, decimals = 2) {
  if (typeof ms !== 'number' || !(ms >= 0)) return NO_VALUE;
  if (ms === Infinity) return 'DNF';
  const places = DISPLAY_DECIMALS.includes(decimals) ? decimals : 2;
  const perSecond = 10 ** places;
  const units = Math.floor(ms / (1000 / perSecond));
  const totalSeconds = Math.floor(units / perSecond);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = totalSeconds % 60;
  let clock;
  if (hours > 0) clock = `${hours}:${pad(minutes, 2)}:${pad(seconds, 2)}`;
  else if (minutes > 0) clock = `${minutes}:${pad(seconds, 2)}`;
  else clock = String(seconds);
  return places === 0 ? clock : `${clock}.${pad(units % perSecond, places)}`;
}

/**
 * A single reduced to WCA precision (Regulations 9f1, 9f2), in milliseconds.
 * decimals 2: under 10 minutes truncated to hundredths; 10 minutes or more truncated to
 * whole seconds (10:00.99 -> 10:00.00). decimals 3: truncated to the millisecond (no WCA
 * rule). Infinity (DNF) and null pass through; NaN, negative numbers and non-numbers
 * give null.
 * @param {number|null} ms
 * @param {2|3} [decimals=2]  any value other than 3 applies the WCA rule
 * @returns {number|null}
 */
export function wcaSingle(ms, decimals = 2) {
  if (!isDuration(ms)) return ms === Infinity ? Infinity : null;
  if (decimals === 3) return Math.floor(ms);
  return ms >= TEN_MINUTES ? Math.floor(ms / 1000) * 1000 : Math.floor(ms / 10) * 10;
}

/**
 * An average or mean rounded to WCA precision, in milliseconds. decimals 2: rounded half
 * up to the nearest hundredth (12345 -> 12350, 12344 -> 12340); over 10 minutes
 * (> 600000 ms) rounded half up to the nearest second. decimals 3: rounded to the
 * nearest millisecond. Same pass-through rules as wcaSingle().
 * @param {number|null} ms  the raw arithmetic mean
 * @param {2|3} [decimals=2]  any value other than 3 applies the WCA rule
 * @returns {number|null}
 */
export function wcaAverage(ms, decimals = 2) {
  if (!isDuration(ms)) return ms === Infinity ? Infinity : null;
  if (decimals === 3) return Math.round(ms);
  return ms > TEN_MINUTES ? Math.round(ms / 1000) * 1000 : Math.round(ms / 10) * 10;
}

/** "25.33" from a value that is already rounded to hundredths. */
function formatHundredths(value) {
  const hundredths = Math.round(value * 100);
  return `${Math.floor(hundredths / 100)}.${pad(hundredths % 100, 2)}`;
}

/**
 * Format a statistics value (see js/stats.js).
 *   null (or any non-value) -> "–"; Infinity -> "DNF".
 *   kind 'time': singles with wcaSingle(), averages (average: true) with wcaAverage(),
 *     so a single of 10 minutes or more shows ".00" ("10:12.00").
 *   kind 'fmc': singles as integers ("28"), averages and means with two decimals
 *     ("25.33"). A non-integer single also gets two decimals instead of being hidden.
 *   kind 'mbld': a time in whole seconds; Multi-Blind results use formatSolve().
 * @param {number|null} value
 * @param {{kind: string}} ev  event from js/events.js
 * @param {{decimals?: 2|3, average?: boolean}} [opts]
 * @returns {string}
 */
export function formatValue(value, ev, { decimals = 2, average = false } = {}) {
  if (value === Infinity) return 'DNF';
  if (!isDuration(value)) return NO_VALUE;
  switch (ev?.kind) {
    case 'fmc':
      return average || !Number.isInteger(value) ? formatHundredths(value) : String(value);
    case 'mbld':
      return formatTime(value, 0);
    default:
      return formatTime(average ? wcaAverage(value, decimals) : wcaSingle(value, decimals), decimals);
  }
}

// ---- Solves --------------------------------------------------------------------------------

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "8/9" for a Multi-Blind solve, or null when it has no valid `mb`. */
function cubesLabel(solve) {
  const cubes = cubesOf(solve);
  return cubes ? `${cubes[0]}/${cubes[1]}` : null;
}

/**
 * True for a timed or Fewest Moves solve without a recorded result: a DNF typed with no time
 * is stored as { t: 0, p: -1 }. Such a solve can only be a DNF; taking its penalty away would
 * turn it into a perfect 0.00 (or 0 moves), so every penalty control refuses that.
 * @param {object} solve  solve record (DESIGN.md 3.1)
 * @param {{kind: string}} ev  event from js/events.js
 * @returns {boolean}
 */
export function lacksTime(solve, ev) {
  return Boolean(solve) && (ev?.kind === 'time' || ev?.kind === 'fmc') && !(solve.t > 0);
}

/**
 * Short result for lists.
 *   time: "12.34"; +2 -> "14.34+" (the final time, then "+"); DNF -> "DNF"
 *   fmc:  "28" or "DNF"
 *   mbld: "8/9 54:12" (time truncated to whole seconds, WCA 9f2); DNF -> "DNF (2/5 40:00)"
 * A timed or Fewest Moves solve without a result (lacksTime) is "DNF" whatever its penalty,
 * as in the statistics.
 * @param {object} solve  solve record (DESIGN.md 3.1)
 * @param {{kind: string}} ev
 * @param {0|2|3} [decimals=2]
 * @returns {string}
 */
export function formatSolve(solve, ev, decimals = 2) {
  if (!solve) return NO_VALUE;
  if (lacksTime(solve, ev)) return 'DNF';
  const { t, p } = solve;
  switch (ev?.kind) {
    case 'fmc':
      return p === -1 ? 'DNF' : String(t);
    case 'mbld': {
      const cubes = cubesLabel(solve);
      const result = cubes ? `${cubes} ${formatTime(t, 0)}` : formatTime(t, 0);
      return isMbldDnf(solve) ? `DNF (${result})` : result;
    }
    default:
      if (p === -1) return 'DNF';
      return p > 0 ? `${formatTime(t + p, decimals)}+` : formatTime(t, decimals);
  }
}

/**
 * Detailed result for dialogs and copied text.
 *   time: "12.34", "14.34 (12.34 + 2)", "DNF(12.34)"
 *   fmc:  "28 moves", "DNF (28 moves)"
 *   mbld: "8/9 in 54:12.34 (7 points)", "DNF (2/5 in 40:00.00)"
 * A timed or Fewest Moves solve without a result (lacksTime) is just "DNF", whatever its
 * penalty.
 * @param {object} solve  solve record (DESIGN.md 3.1)
 * @param {{kind: string}} ev
 * @param {0|2|3} [decimals=2]
 * @returns {string}
 */
export function formatSolveLong(solve, ev, decimals = 2) {
  if (!solve) return NO_VALUE;
  if (lacksTime(solve, ev)) return 'DNF';
  const { t, p } = solve;
  switch (ev?.kind) {
    case 'fmc':
      if (p === -1) return t > 0 ? `DNF (${plural(t, 'move')})` : 'DNF';
      return plural(t, 'move');
    case 'mbld': {
      const cubes = cubesLabel(solve);
      const result = cubes ? `${cubes} in ${formatTime(t, decimals)}` : formatTime(t, decimals);
      return isMbldDnf(solve) ? `DNF (${result})` : `${result} (${plural(mbldPoints(solve), 'point')})`;
    }
    default:
      if (p === -1) return t > 0 ? `DNF(${formatTime(t, decimals)})` : 'DNF';
      if (p > 0) return `${formatTime(t + p, decimals)} (${formatTime(t, decimals)} + ${p / 1000})`;
      return formatTime(t, decimals);
  }
}

// ---- Typed input ------------------------------------------------------------------------------

const MESSAGES = Object.freeze({
  timeEmpty: 'Type a time, like 12.34',
  timeInvalid: 'Type a time like 12.34, 1:02.34 or 1234',
  timeZero: 'The time must be more than zero',
  timeTooLong: 'Times must be under 24 hours',
  plus: 'With "+", type the final time including the +2 (over 2.00)',
  moves: 'Type the number of moves, like 28',
  movesRange: 'Fewest Moves solutions have 1 to 80 moves',
  mbld: 'Type cubes solved/attempted and the time, like 8/9 54:12',
  mbldCubes: 'Multi-Blind needs at least 2 cubes',
  mbldSolved: 'Solved cubes cannot exceed attempted cubes',
});

/** "1234" read from the right as cc, ss, mm, h: 12.34 s (csTimer). Milliseconds. */
function fromDigits(digits) {
  const d = digits.padStart(7, '0');
  const hours = Number(d.slice(0, -6));
  const minutes = Number(d.slice(-6, -4));
  const seconds = Number(d.slice(-4, -2));
  const hundredths = Number(d.slice(-2));
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + hundredths * 10;
}

/**
 * "12.34", "12.3", "1:02.34", "1:2.34", "1:02", "1:02:03.45" -> milliseconds, or null.
 * The leading unit may be any size ("75.5" s, "75:00" min); the units after it must be
 * below 60. Digits past the third decimal are truncated.
 */
function fromClock(text) {
  const parts = text.split(':');
  if (parts.length > 3) return null;
  const last = parts.pop();
  const secondsMatch = parts.length === 0 ? /^(\d*)\.(\d*)$/.exec(last) : /^(\d{1,2})(?:\.(\d*))?$/.exec(last);
  if (!secondsMatch || secondsMatch[0] === '.') return null;
  const seconds = Number(secondsMatch[1]);
  if (parts.length > 0 && seconds >= 60) return null;
  if (!parts.every((part) => /^\d+$/.test(part))) return null;
  const [hours, minutes] = parts.length === 2 ? parts.map(Number) : [0, Number(parts[0] ?? 0)];
  if (parts.length === 2 && (parts[1].length > 2 || minutes >= 60)) return null;
  const millis = Number((secondsMatch[2] ?? '').padEnd(3, '0').slice(0, 3));
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

/** A typed duration -> { ms } (positive, under 24 h) or { error }. */
function readDuration(text) {
  // Some phone keypads only offer a decimal comma.
  const normalized = text.replace(',', '.');
  const ms = /^\d+$/.test(normalized) ? fromDigits(normalized) : fromClock(normalized);
  if (ms === null) return { error: MESSAGES.timeInvalid };
  if (ms === 0) return { error: MESSAGES.timeZero };
  if (ms >= ONE_DAY) return { error: MESSAGES.timeTooLong };
  return { ms };
}

/**
 * For "DNF", "DNF(x)", "DNF (x)" or "DNFx" (any case) returns the text after DNF without
 * parentheses ('' for a bare DNF); returns null when the input is not a DNF.
 */
function afterDnf(input) {
  const match = /^dnf\s*(.*)$/i.exec(input);
  if (!match) return null;
  const inParens = /^\(\s*(.*?)\s*\)$/.exec(match[1]);
  return inParens ? inParens[1] : match[1];
}

function parseTimed(input) {
  if (input === '') return { error: MESSAGES.timeEmpty };
  const dnf = afterDnf(input);
  if (dnf !== null) {
    if (dnf === '') return { t: 0, p: -1 };
    const read = readDuration(dnf);
    return read.error ? read : { t: read.ms, p: -1 };
  }
  // csTimer: a trailing "+" means the typed value is the final time, +2 included.
  const plus = /^(.*?)\s*\+$/.exec(input);
  if (plus) {
    const read = readDuration(plus[1]);
    if (read.error) return read;
    return read.ms > 2000 ? { t: read.ms - 2000, p: 2000 } : { error: MESSAGES.plus };
  }
  const read = readDuration(input);
  return read.error ? read : { t: read.ms, p: 0 };
}

/** A typed move count -> { moves } (1..80) or { error }. */
function readMoves(text) {
  if (!/^\d+$/.test(text)) return { error: MESSAGES.moves };
  const moves = Number(text);
  return moves >= 1 && moves <= 80 ? { moves } : { error: MESSAGES.movesRange };
}

function parseMoves(input) {
  if (input === '') return { error: MESSAGES.moves };
  const dnf = afterDnf(input);
  if (dnf === '') return { t: 0, p: -1 };
  const read = readMoves(dnf ?? input);
  if (read.error) return read;
  return { t: read.moves, p: dnf === null ? 0 : -1 };
}

function parseMultiBlind(input) {
  const match = /^(\d+)\s*\/\s*(\d+)\s+(\S.*)$/.exec(input);
  if (!match) return { error: MESSAGES.mbld };
  const solved = Number(match[1]);
  const attempted = Number(match[2]);
  if (attempted < 2) return { error: MESSAGES.mbldCubes };
  if (solved > attempted) return { error: MESSAGES.mbldSolved };
  const read = readDuration(match[3]);
  return read.error ? read : { t: read.ms, p: 0, mb: [solved, attempted] };
}

/**
 * Parse a typed result. Surrounding whitespace is ignored.
 * kind 'time' (csTimer-compatible):
 *   digits only, read from the right as cc, ss, mm, h: "1234" -> 12.34, "10234" -> 1:02.34,
 *   "1000000" -> 1:00:00.00, "5" -> 0.05; "12" is 0.12.
 *   "12.34", "12.3" (12.30), "1:02.34", "1:2.34", "1:02" (62.00), "1:02:03.45";
 *   "1.02.34" is invalid. A decimal comma ("12,34") is accepted too.
 *   A trailing "+" means the typed value is the FINAL time including +2:
 *   "14.34+" -> { t: 12340, p: 2000 } (the value must be over 2.00).
 *   "DNF" (any case) -> { t: 0, p: -1 }; "DNF(12.34)" / "DNF12.34" -> { t: 12340, p: -1 }.
 *   Empty input, zero and 24 hours or more are rejected.
 * kind 'fmc': a whole number of moves 1..80 ("28"), "DNF" -> { t: 0, p: -1 }, or
 *   "DNF(28)" -> { t: 28, p: -1 }.
 * kind 'mbld': "8/9 54:12.34" or "8/9 54:12" (solved/attempted, then the time, any of the
 *   time forms above) -> { t, p: 0, mb: [8, 9] }; at least 2 cubes attempted.
 * @param {string} text
 * @param {{kind: string}} ev
 * @returns {{t: number, p: number, mb?: [number, number]} | {error: string}}
 */
export function parseTimeInput(text, ev) {
  const input = typeof text === 'string' ? text.trim() : '';
  switch (ev?.kind) {
    case 'fmc':
      return parseMoves(input);
    case 'mbld':
      return parseMultiBlind(input);
    default:
      return parseTimed(input);
  }
}

// ---- Dates ----------------------------------------------------------------------------------------

let dateTimeFormatter = null;
let dateFormatter = null;

const isTimestamp = (ms) => typeof ms === 'number' && Math.abs(ms) <= MAX_DATE;

/**
 * Locale date and time in the runtime's default locale, e.g. "Dec 1, 2026, 9:58 PM".
 * @param {number} ms  epoch milliseconds
 * @returns {string} or "–" for an invalid timestamp
 */
export function formatDateTime(ms) {
  if (!isTimestamp(ms)) return NO_VALUE;
  dateTimeFormatter ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  return dateTimeFormatter.format(ms);
}

/**
 * Locale date only, e.g. "Dec 1, 2026".
 * @param {number} ms  epoch milliseconds
 * @returns {string} or "–" for an invalid timestamp
 */
export function formatDate(ms) {
  if (!isTimestamp(ms)) return NO_VALUE;
  dateFormatter ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  return dateFormatter.format(ms);
}

// ---- Multi-Blind scoring (WCA 9f12c, DESIGN.md 7.4) -----------------------------------------
// Defined here because formatting needs them; js/stats.js re-exports both as part of the
// statistics API (stats.js already imports this module, so the reverse would be a cycle).

/** [solved, attempted] of a Multi-Blind solve, or null when missing or malformed. */
function cubesOf(solve) {
  const mb = solve?.mb;
  return Array.isArray(mb) && mb.length === 2 && Number.isInteger(mb[0]) && Number.isInteger(mb[1]) ? mb : null;
}

/**
 * Multi-Blind points: solved - (attempted - solved). 0 for a solve without `mb`.
 * @param {{mb?: [number, number]}} solve
 * @returns {number}
 */
export function mbldPoints(solve) {
  const cubes = cubesOf(solve);
  if (!cubes) return 0;
  const [solved, attempted] = cubes;
  return solved - (attempted - solved);
}

/**
 * True when a Multi-Blind attempt is a DNF: DNF penalty (p === -1), fewer than 0 points,
 * or at most one cube solved (1/2 and 1/1 are DNF, 2/4 = 0 points is valid, 2/5 is DNF).
 * An attempt without a valid `mb` cannot be scored and counts as DNF.
 * @param {{p: number, mb?: [number, number]}} solve
 * @returns {boolean}
 */
export function isMbldDnf(solve) {
  const cubes = cubesOf(solve);
  return !cubes || solve.p === -1 || mbldPoints(solve) < 0 || cubes[0] <= 1;
}
