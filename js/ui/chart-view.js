// Progress charts (DESIGN.md 11.4): the small chart under the statistics table ('compact')
// and the big zoomable chart of the Explore dialog ('full'). Singles are dots, the chosen
// statistics are lines in their own fixed colors (js/ui/chart-colors.js), DNFs are marks
// along the top edge.
//
// Plain canvas, no dependencies. Three canvases sit on top of each other: the data, the
// highlight band, and the crosshair with the hovered and selected solve. Only a change of
// the data, theme, size, lines or zoom repaints the data, so moving the pointer or the
// keyboard cursor stays cheap. Paints wait for the next animation frame (changes in the same
// frame paint once), and the backing stores follow devicePixelRatio.

import { h, setChildren } from '../util/dom.js';
import { chartSeriesFor, logColumns } from '../events.js';
import { THEME_KEYS } from '../settings.js';
import { formatDate, formatSolve, formatTime, formatValue } from '../util/format.js';
import { solveValue } from '../stats.js';
import { isDarkBackground, seriesColor } from './chart-colors.js';

/** Above this many solves in view the chart draws a subset that keeps every bucket's extremes. */
export const MAX_POINTS = 1500;

/** A zoomed view always shows at least this many solves. */
export const MIN_SOLVES = 2;

/** Direct labels at the end of the lines ('full') need this much room (px) between any two. */
export const END_LABEL_GAP = 14;

/** A press that moves less than this (px) is a click or a tap, not a drag. */
export const CLICK_SLOP = 5;

// Grid steps: times in ms (whole seconds and minutes once the range is wide) and counts
// (solve numbers, Fewest Moves move counts).
const TIME_STEPS = [
  10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000,
  1800000, 3600000,
];
const COUNT_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000];

// The two sizes. markBand: strip above the plot for DNF and off-scale marks; axisBottom: room
// for the solve numbers.
const COMPACT = { font: 11, markBand: 14, axisBottom: 18, line: 1.5 };
const FULL = { font: 12, markBand: 16, axisBottom: 20, line: 2 };
const PAD_RIGHT = 6;
const END_KEY = 10; // length of the line key before an end label
const MIN_WIDTH = 60;
const MIN_HEIGHT = 40;
// More grid lines than any screen has room for: tickValues() gives up beyond this.
const MAX_TICKS = 1000;
// The y axis spans at least this fraction of the values' size. Far from zero a fixed
// minimum span (1 s) is lost in floating point (1e18 + 500 === 1e18), and the axis would
// collapse to a single value.
const MIN_RELATIVE_SPAN = 1e-6;
const HIGHLIGHT_ALPHA = 0.12;
const DRAG_ALPHA = 0.2;
const TIP_OFFSET = 12; // px between the crosshair and the tooltip
const KEY_ZOOM = 2; // '+' halves the solves in view, '-' doubles them
const ZOOM_KEYS = new Set(['+', '=', '-', '_', '0']); // zoom in, zoom out, every solve
const WHEEL_ZOOM = 0.0025; // per pixel of Ctrl + wheel: e^(100 x 0.0025) = 1.28x per notch
const LINE_PX = 16; // a wheel "line" in pixels
const TAU = Math.PI * 2;

// Layers to paint in the next frame.
const DATA = 1;
const BAND = 2;
const CURSOR = 4;

// Settings besides the theme that change what is drawn.
const CHART_KEYS = new Set(['decimals', 'chartSeries', 'statColumns']);

const HINT = 'Drag across the chart to zoom in. Click a point to see that solve.';
const COMPACT_LABEL = 'Progress chart. Left and Right arrow keys move between solves. Enter opens Explore.';
const FULL_LABEL =
  'Progress chart. Left and Right arrow keys pick a solve and Enter opens it. Plus and minus zoom, 0 shows all solves.';

const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Smallest step from `steps` that splits `span` into at most `maxTicks` intervals; beyond
 * the table, a multiple of its largest step.
 * @param {number} span
 * @param {number} maxTicks
 * @param {number[]} [steps]  ascending
 * @returns {number}
 */
export function niceStep(span, maxTicks, steps = COUNT_STEPS) {
  const target = span / Math.max(1, maxTicks);
  for (const step of steps) if (step >= target) return step;
  const largest = steps[steps.length - 1];
  return largest * Math.ceil(target / largest);
}

/**
 * Multiples of `step` from lo to hi (inclusive). Empty when there are none, when an argument
 * is not a usable number, or when there would be more than MAX_TICKS of them.
 * @param {number} lo
 * @param {number} hi
 * @param {number} step  > 0
 * @returns {number[]}
 */
export function tickValues(lo, hi, step) {
  const first = Math.ceil(lo / step);
  const last = Math.floor(hi / step);
  // Beyond 2^53 a counter stops moving (k + 1 === k), so the loop below would never end.
  if (!(step > 0 && step < Infinity) || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return [];
  if (last - first >= MAX_TICKS) return [];
  const ticks = [];
  for (let k = first; k <= last; k++) ticks.push(k * step);
  return ticks;
}

/** valueRange() of values that are all finite and sorted ascending (at least one). */
function rangeOfSorted(sorted) {
  const n = sorted.length;
  const min = sorted[0];
  const max = sorted[n - 1];
  let hi = max;
  if (n >= 8) {
    const q1 = sorted[Math.floor((n - 1) / 4)];
    const q3 = sorted[Math.ceil(((n - 1) * 3) / 4)];
    const fence = q3 + 3 * Math.max(q3 - q1, q3 * 0.1);
    if (max > fence) hi = fence;
  }
  return { min, max, hi };
}

/**
 * Range of the finite values for the y axis. `hi` caps far outliers (above
 * Q3 + 3 x max(IQR, 10% of Q3), with at least 8 values) so one forgotten timer does not
 * flatten every other point; values above `hi` are drawn as marks on the top edge.
 * @param {ArrayLike<number|null>} values
 * @returns {{min: number, max: number, hi: number} | null} null without a finite value
 */
export function valueRange(values) {
  return finiteSorted([values], 0, values.length - 1);
}

/** valueRange() over values[from..to] of every list in `lists`, or null without a finite one. */
function finiteSorted(lists, from, to) {
  let count = 0;
  for (const values of lists) for (let i = from; i <= to; i++) if (isFiniteNumber(values[i])) count++;
  if (count === 0) return null;
  const finite = new Float64Array(count);
  let k = 0;
  for (const values of lists) {
    for (let i = from; i <= to; i++) if (isFiniteNumber(values[i])) finite[k++] = values[i];
  }
  finite.sort(); // a typed array sorts by value
  return rangeOfSorted(finite);
}

/**
 * Indices to draw when more than `maxPoints` solves are in view (values[from..to]), or null
 * to draw every one of them. The view is cut into buckets; each keeps its lowest and highest
 * finite value and its first gap (null or DNF), in index order, so spikes, records and
 * breaks in a line survive. Zoomed in far enough, every point is drawn.
 * @param {ArrayLike<number|null>} values
 * @param {number} [maxPoints]
 * @param {number} [from]  first index in view
 * @param {number} [to]  last index in view (included)
 * @returns {number[] | null}  indices into values, ascending
 */
export function decimate(values, maxPoints = MAX_POINTS, from = 0, to = values.length - 1) {
  const start = Math.max(0, from);
  const n = Math.min(values.length - 1, to) - start + 1;
  if (n <= maxPoints) return null;
  const buckets = Math.max(1, Math.floor(maxPoints / 3));
  const picks = [];
  for (let b = 0; b < buckets; b++) {
    const end = start + Math.floor(((b + 1) * n) / buckets);
    let low = -1;
    let high = -1;
    let gap = -1;
    for (let i = start + Math.floor((b * n) / buckets); i < end; i++) {
      const v = values[i];
      if (v == null || !Number.isFinite(v)) {
        if (gap === -1) gap = i;
      } else {
        if (low === -1 || v < values[low]) low = i;
        if (high === -1 || v > values[high]) high = i;
      }
    }
    for (const i of [low, high, gap].filter((x) => x !== -1).sort((a, b) => a - b)) {
      if (picks[picks.length - 1] !== i) picks.push(i);
    }
  }
  return picks;
}

const SRGB = /^color\(\s*srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)\s*(?:\/\s*([^\s)]+)\s*)?\)$/i;

/**
 * A computed CSS color in a form every canvas accepts. Browsers serialize color-mix()
 * results (the theme's --muted, --border, ...) as "color(srgb r g b / a)", which some
 * canvas implementations reject; that form becomes rgba(). Anything else is returned as is.
 * @param {string} css
 * @returns {string}
 */
export function toCanvasColor(css) {
  const m = SRGB.exec(String(css).trim());
  if (!m) return css;
  const channel = (v) => Math.round(Math.min(1, Math.max(0, parseFloat(v) || 0)) * 255);
  let alpha = m[4] === undefined ? 1 : parseFloat(m[4]) / (m[4].endsWith('%') ? 100 : 1);
  if (!Number.isFinite(alpha)) alpha = 1;
  return `rgba(${channel(m[1])}, ${channel(m[2])}, ${channel(m[3])}, ${alpha})`;
}

/**
 * The data behind the chart: the single values, every rolling statistic of the event (taken
 * from stats.rolling, with whether it has any value in scope), the range of the singles, and
 * whether there is anything to chart. What is drawn, and where, is chartFrame().
 * @param {object} ev  event from js/events.js
 * @param {object[]} solves  live solves in scope, oldest first
 * @param {object} stats  computeStats(solves, ev, { decimals })
 * @param {2|3} decimals
 */
export function chartModel(ev, solves, stats, decimals) {
  const n = solves.length;
  const singles = new Float64Array(n);
  let dnf = 0;
  for (let i = 0; i < n; i++) {
    singles[i] = solveValue(solves[i], ev, decimals);
    if (singles[i] === Infinity) dnf++;
  }
  const series =
    ev.kind === 'mbld'
      ? []
      : ev.stats
          .map((key) => ({ key, values: stats?.rolling?.[key] }))
          .filter((s) => Array.isArray(s.values) && s.values.length === n)
          .map((s) => ({ ...s, hasValue: s.values.some((v) => v != null) }));
  const range = valueRange(singles);
  return {
    ev,
    decimals,
    n,
    solves,
    singles,
    dnf,
    range,
    series,
    visible: ev.kind !== 'mbld' && n >= 2 && range !== null,
  };
}

// ---- views: which solves, zoom and pan ------------------------------------------------------

/**
 * The solves a view shows, as indexes into the n solves: `range` put inside 0..n-1 and
 * widened to MIN_SOLVES; every solve for null (or a range that is not a pair of numbers).
 * @param {{from: number, to: number} | null} range
 * @param {number} n
 * @returns {{from: number, to: number}}  `to` is included; { from: 0, to: -1 } without solves
 */
export function clampRange(range, n) {
  if (n <= 0) return { from: 0, to: -1 };
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to)) return { from: 0, to: n - 1 };
  let from = clamp(Math.round(Math.min(range.from, range.to)), 0, n - 1);
  let to = clamp(Math.round(Math.max(range.from, range.to)), 0, n - 1);
  const least = Math.min(MIN_SOLVES, n);
  if (to - from + 1 < least) {
    to = Math.min(n - 1, from + least - 1);
    from = to - least + 1;
  }
  return { from, to };
}

/**
 * Where x falls on a view drawn from box.left (solve `from`) to box.right (solve `to`), as a
 * fractional solve index, kept inside from..to.
 * @param {number} x  px, in the same coordinates as the box
 * @param {{left: number, right: number}} box
 * @param {number} from
 * @param {number} to
 * @returns {number}
 */
export function positionAt(x, box, from, to) {
  if (!(to > from) || !(box.right > box.left) || !Number.isFinite(x)) return from;
  return clamp(from + ((x - box.left) / (box.right - box.left)) * (to - from), from, to);
}

/** The solve nearest to x (see positionAt()): the crosshair snaps to it. */
export function indexAt(x, box, from, to) {
  return Math.round(positionAt(x, box, from, to));
}

/** The x position (px) of solve `index` on a view from `from` to `to` (see positionAt()). */
export function xAt(index, box, from, to) {
  if (!(to > from)) return (box.left + box.right) / 2;
  return box.left + ((index - from) * (box.right - box.left)) / (to - from);
}

/**
 * Zoom a view by `factor` (below 1 shows fewer solves) around `anchor`, a fractional solve
 * index that stays where it is on screen. Keeps at least MIN_SOLVES and at most all n solves.
 * @param {{from: number, to: number}} range  a valid view (see clampRange())
 * @param {number} factor
 * @param {number} anchor
 * @param {number} n
 * @returns {{from: number, to: number}}
 */
export function zoomRange({ from, to }, factor, anchor, n) {
  const count = to - from + 1;
  const next = Number.isFinite(factor) && factor > 0 ? clamp(Math.round(count * factor), Math.min(MIN_SOLVES, n), n) : count;
  if (next === count) return { from, to };
  const at = Number.isFinite(anchor) ? clamp(anchor, from, to) : (from + to) / 2;
  const share = to > from ? (at - from) / (to - from) : 0.5;
  const start = clamp(Math.round(at - share * (next - 1)), 0, n - next);
  return { from: start, to: start + next - 1 };
}

/**
 * Move a view by `delta` solves (negative: towards older ones), keeping its size and
 * stopping at the first and the last solve.
 * @param {{from: number, to: number}} range
 * @param {number} delta
 * @param {number} n
 * @returns {{from: number, to: number}}
 */
export function panRange({ from, to }, delta, n) {
  const count = to - from + 1;
  const start = clamp(from + Math.round(delta || 0), 0, Math.max(0, n - count));
  return { from: start, to: start + count - 1 };
}

/**
 * The view a drag selects: the solves between two fractional positions (see positionAt()),
 * at least MIN_SOLVES of them (centred on the drag when it covers fewer).
 * @param {number} a
 * @param {number} b
 * @param {number} n
 * @returns {{from: number, to: number}}
 */
export function dragRange(a, b, n) {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  let from = Math.ceil(lo);
  let to = Math.floor(hi);
  const least = Math.min(MIN_SOLVES, n);
  if (to - from + 1 < least) {
    from = clamp(Math.round((lo + hi) / 2 - (least - 1) / 2), 0, n - least);
    to = from + least - 1;
  }
  return { from: clamp(from, 0, n - 1), to: clamp(to, 0, n - 1) };
}

/** The view moved just enough to show solve `index` (the same view when it already does). */
export function revealIndex({ from, to }, index, n) {
  if (index >= from && index <= to) return { from, to };
  return panRange({ from, to }, index < from ? index - from : index - to, n);
}

/**
 * A highlight window ({ from, to }, bus event 'highlight') checked against n solves: the
 * same window, or null when it is not a pair of indexes inside 0..n-1 with from <= to.
 * @param {unknown} win
 * @param {number} n
 * @returns {{from: number, to: number} | null}
 */
export function validWindow(win, n) {
  if (!win || typeof win !== 'object') return null;
  const { from, to } = win;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to >= n) return null;
  return { from, to };
}

// ---- what is drawn ---------------------------------------------------------------------------

/**
 * What one paint draws: the solves in view (all for a null range), whether the singles are
 * shown, the shown statistics that have a value in scope (in ev.stats order, so the longest
 * window is drawn last, on top), the y range over everything shown in view, and the decimated
 * indices of each (see decimate()). DNF marks follow `singlePicks` even when the singles are
 * hidden. Without anything shown in view, the y range is the one of all singles.
 * @param {ReturnType<typeof chartModel>} model
 * @param {string[]} shown  chartSeriesFor() names: 'single' and stat keys
 * @param {{from: number, to: number} | null} [range]  indexes into the solves
 */
export function chartFrame(model, shown, range = null) {
  const { from, to } = clampRange(range, model.n);
  const singles = shown.includes('single');
  const lines = model.series.filter((s) => s.hasValue && shown.includes(s.key));
  const layers = [...(singles ? [model.singles] : []), ...lines.map((s) => s.values)];
  return {
    from,
    to,
    singles,
    singlePicks: decimate(model.singles, MAX_POINTS, from, to),
    lines: lines.map(({ key, values }) => ({ key, values, picks: decimate(values, MAX_POINTS, from, to) })),
    range: finiteSorted(layers, from, to) ?? model.range,
  };
}

/**
 * The legend's toggles: 'single', then each statistic with a value in scope, each with
 * whether it is shown.
 * @param {ReturnType<typeof chartModel>} model
 * @param {string[]} shown
 * @returns {{key: string, pressed: boolean}[]}
 */
export function legendItems(model, shown) {
  return [
    { key: 'single', pressed: shown.includes('single') },
    ...model.series.filter((s) => s.hasValue).map((s) => ({ key: s.key, pressed: shown.includes(s.key) })),
  ];
}

/**
 * The chartSeries entry after a legend toggle: `key` added to or removed from `shown`, in
 * the order of ['single', ...ev.stats]. May be empty (nothing drawn).
 * @param {{stats: readonly string[]}} ev
 * @param {string[]} shown  chartSeriesFor() for this event
 * @param {string} key
 * @returns {string[]}
 */
export function toggledSeries(ev, shown, key) {
  const on = !shown.includes(key);
  return ['single', ...ev.stats].filter((name) => (name === key ? on : shown.includes(name)));
}

/**
 * True when labels at these heights (px) are each at least `gap` apart.
 * @param {number[]} ys
 * @param {number} [gap]
 * @returns {boolean}
 */
export function labelsFit(ys, gap = END_LABEL_GAP) {
  const sorted = [...ys].sort((a, b) => a - b);
  return sorted.every((y, i) => i === 0 || y - sorted[i - 1] >= gap);
}

/**
 * Direct labels for the lines of a frame: one per line with a finite value in view, at the
 * height of its last one (kept between top and bottom). Empty when any two would be closer
 * than `gap`: then the legend and the tooltip name the lines.
 * @param {ReturnType<typeof chartFrame>} frame
 * @param {(value: number) => number} yOf  value -> px
 * @param {number} top
 * @param {number} bottom
 * @param {number} [gap]
 * @returns {{key: string, y: number}[]}
 */
export function endLabels(frame, yOf, top, bottom, gap = END_LABEL_GAP) {
  const labels = [];
  for (const { key, values } of frame.lines) {
    const value = lastFinite(values, frame.from, frame.to);
    if (value !== undefined) labels.push({ key, y: clamp(yOf(value), top, bottom) });
  }
  return labelsFit(labels.map((label) => label.y), gap) ? labels : [];
}

/**
 * What the tooltip says about one solve: "#1234 · Dec 3, 2026", then one row per shown
 * thing with a value at that solve, in draw order. A DNF single reads "DNF"; a statistic
 * without a value at that solve is left out.
 * @param {ReturnType<typeof chartModel>} model
 * @param {ReturnType<typeof chartFrame>} frame
 * @param {number} index  into the solves
 * @returns {{title: string, rows: {key: string, text: string}[]}}
 */
export function tooltipContent(model, frame, index) {
  const { ev, decimals } = model;
  const solve = model.solves[index];
  const rows = [];
  if (frame.singles) rows.push({ key: 'single', text: formatSolve(solve, ev, decimals) });
  for (const { key, values } of frame.lines) {
    const value = values[index];
    if (value != null) rows.push({ key, text: formatValue(value, ev, { decimals, average: true }) });
  }
  return { title: `#${index + 1} · ${formatDate(solve?.d)}`, rows };
}

/**
 * The tooltip as one sentence for screen readers:
 * "Solve 12 of 40, Dec 3, 2026: single 14.36, ao5 14.67."
 * @param {ReturnType<typeof chartModel>} model
 * @param {ReturnType<typeof chartFrame>} frame
 * @param {number} index
 * @returns {string}
 */
export function tooltipSentence(model, frame, index) {
  const { rows } = tooltipContent(model, frame, index);
  // Solve numbers as in the times list (#1234); the count as everywhere else (1,234 solves).
  const head = `Solve ${index + 1} of ${model.n.toLocaleString()}, ${formatDate(model.solves[index]?.d)}`;
  return rows.length ? `${head}: ${rows.map((row) => `${row.key} ${row.text}`).join(', ')}.` : `${head}.`;
}

function firstFinite(values, from, to) {
  for (let i = from; i <= to; i++) if (isFiniteNumber(values[i])) return values[i];
  return undefined;
}

function lastFinite(values, from, to) {
  for (let i = to; i >= from; i--) if (isFiniteNumber(values[i])) return values[i];
  return undefined;
}

/**
 * Text alternative for the chart (its aria-label): the solves in view, best and worst single
 * (when the singles are shown), DNFs, and how each shown statistic moved from its first value
 * in view to its last.
 * @param {ReturnType<typeof chartModel>} model
 * @param {ReturnType<typeof chartFrame>} [frame]  defaults to every solve, the singles and
 *   logColumns(ev)
 * @returns {string}
 */
export function describeChart(model, frame = chartFrame(model, ['single', ...logColumns(model.ev)])) {
  const { ev, decimals, n, range, singles } = model;
  const solves = `${n.toLocaleString()} ${n === 1 ? 'solve' : 'solves'}`;
  if (!range) return `Progress chart of ${solves}, none completed.`;
  const { from, to } = frame;
  const single = (v) => formatValue(v, ev, { decimals });
  const average = (v) => formatValue(v, ev, { decimals, average: true });
  const parts = [
    from === 0 && to === n - 1
      ? `Progress chart of ${solves}`
      : `Progress chart of solves ${from + 1} to ${to + 1} of ${n.toLocaleString()}`,
  ];
  let best = Infinity;
  let worst = -Infinity;
  let dnf = 0;
  for (let i = from; i <= to; i++) {
    const v = singles[i];
    if (v === Infinity) dnf++;
    else if (Number.isFinite(v)) {
      best = Math.min(best, v);
      worst = Math.max(worst, v);
    }
  }
  if (frame.singles && best !== Infinity) parts.push(`best single ${single(best)}`, `worst ${single(worst)}`);
  if (dnf) parts.push(`${dnf.toLocaleString()} DNF`);
  for (const { key, values } of frame.lines) {
    const first = firstFinite(values, from, to);
    if (first === undefined) continue;
    const last = lastFinite(values, from, to);
    parts.push(
      first === last
        ? `${key} steady at ${average(last)}`
        : `${key} ${last < first ? 'improved' : 'rose'} from ${average(first)} to ${average(last)}`,
    );
  }
  if (!frame.singles && frame.lines.length === 0) parts.push('all lines hidden');
  return `${parts.join(', ')}.`;
}

// ---- drawing ------------------------------------------------------------------------------

/** The default (black) theme of css/base.css, for a page without computed styles. */
const FALLBACK_THEME = { accent: '#4ea1ff', fg: '#ffffff', muted: '#9e9e9e', border: '#242424', bg: '#000000', dark: true };

/** Theme colors resolved through a probe element (color-mix() included) and the UI font. */
function readTheme(probe, host, fontPx) {
  if (typeof getComputedStyle !== 'function') return { ...FALLBACK_THEME, font: `${fontPx}px system-ui, sans-serif` };
  const raw = (token) => {
    probe.style.color = `var(${token})`;
    return getComputedStyle(probe).color;
  };
  const bg = raw('--bg');
  return {
    accent: toCanvasColor(raw('--accent')),
    fg: toCanvasColor(raw('--fg')),
    muted: toCanvasColor(raw('--muted')),
    border: toCanvasColor(raw('--border')),
    bg: toCanvasColor(bg),
    dark: isDarkBackground(bg),
    font: `${fontPx}px ${getComputedStyle(host).fontFamily || 'system-ui, sans-serif'}`,
  };
}

/** First position in the ascending list `picks` whose value is >= `value`. */
function lowerBound(picks, value) {
  let lo = 0;
  let hi = picks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (picks[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** fn(i) for each index from..to, or for each of `picks` in from..to (see decimate()). */
function forEachIndex(picks, from, to, fn) {
  if (!picks) {
    for (let i = from; i <= to; i++) fn(i);
    return;
  }
  for (let k = lowerBound(picks, from); k < picks.length && picks[k] <= to; k++) fn(picks[k]);
}

// A grid line marks a position on the scale, not a result, so its label skips the WCA
// truncation of singles: from 10 minutes on, a line at 10:29.50 would read 10:29.00.
function tickLabel(value, step, ev) {
  if (ev.kind !== 'time') return formatValue(value, ev, { decimals: 2 });
  const text = formatTime(value, 2);
  return step % 1000 === 0 ? text.replace(/\.00$/, '') : text;
}

/**
 * y scale: the value range padded, widened to a minimum span and snapped to grid steps.
 * Any finite range gives a finite lo < hi; short of the very largest numbers, with a few
 * distinct ticks between them.
 * @param {{range: {min: number, hi: number}, ev: object}} model  chartModel(), or a frame's
 *   range with the event
 * @param {number} plotHeight  CSS pixels
 * @returns {{lo: number, hi: number, ticks: number[], labels: string[]}}
 */
export function yAxis({ range, ev }, plotHeight) {
  const magnitude = Math.max(Math.abs(range.min), Math.abs(range.hi));
  const minSpan = Math.max(ev.kind === 'fmc' ? 4 : 1000, magnitude * MIN_RELATIVE_SPAN);
  let lo = range.min;
  let hi = range.hi;
  if (hi - lo < minSpan) {
    const mid = lo / 2 + hi / 2; // (lo + hi) / 2 overflows near the largest number
    lo = mid - minSpan / 2;
    hi = mid + minSpan / 2;
  }
  const pad = (hi - lo) * 0.06;
  // Results are never negative: the padding stops at zero, unless the data itself is below it.
  lo = range.min >= 0 ? Math.max(0, lo - pad) : lo - pad;
  hi += pad;
  const step = niceStep(hi - lo, Math.max(2, Math.floor(plotHeight / 24)), ev.kind === 'fmc' ? COUNT_STEPS : TIME_STEPS);
  lo = Math.floor(lo / step) * step;
  hi = Math.max(Math.ceil(hi / step) * step, lo + step);
  // Only values near the largest number (about 1.8e308) overflow above: a plain scale, no grid.
  if (!(Number.isFinite(lo) && Number.isFinite(hi) && lo < hi)) {
    return { lo: Math.min(range.min, 0), hi: Math.max(range.hi, 0) || 1, ticks: [], labels: [] };
  }
  const ticks = tickValues(lo, hi, step);
  return { lo, hi, ticks, labels: ticks.map((v) => tickLabel(v, step, ev)) };
}

function drawGrid(g, box, axis, yOf, theme) {
  g.lineWidth = 1;
  g.strokeStyle = theme.border;
  g.beginPath();
  for (const v of axis.ticks) {
    const py = Math.round(yOf(v)) + 0.5;
    g.moveTo(box.left, py);
    g.lineTo(box.right, py);
  }
  g.stroke();
  g.fillStyle = theme.muted;
  g.textAlign = 'right';
  g.textBaseline = 'middle';
  axis.ticks.forEach((v, i) => g.fillText(axis.labels[i], box.left - 6, yOf(v)));
}

function drawSolveNumbers(g, box, from, to, xOf, width, theme) {
  const step = niceStep(Math.max(1, to - from), Math.max(1, Math.floor((box.right - box.left) / 56)));
  let ticks = tickValues(from + 1, to + 1, step);
  if (ticks.length === 0) ticks = [from + 1, to + 1];
  g.fillStyle = theme.muted;
  g.textAlign = 'center';
  g.textBaseline = 'top';
  let lastRight = -Infinity;
  for (const k of ticks) {
    const label = String(k);
    const half = g.measureText(label).width / 2;
    const cx = Math.min(Math.max(xOf(k - 1), half), width - half);
    if (cx - half < lastRight + 6) continue;
    g.fillText(label, cx, box.bottom + 5);
    lastRight = cx + half;
  }
}

function drawTopMarks(g, dnfs, above, markY, theme) {
  g.strokeStyle = theme.muted;
  g.lineWidth = 1.5;
  g.lineCap = 'round';
  g.beginPath();
  for (const px of dnfs) {
    g.moveTo(px - 3, markY - 3);
    g.lineTo(px + 3, markY + 3);
    g.moveTo(px + 3, markY - 3);
    g.lineTo(px - 3, markY + 3);
  }
  g.stroke();
  g.fillStyle = theme.muted;
  g.beginPath();
  for (const px of above) {
    g.moveTo(px, markY - 3.5);
    g.lineTo(px + 3.5, markY + 2.5);
    g.lineTo(px - 3.5, markY + 2.5);
    g.closePath();
  }
  g.fill();
}

/** Dot size for the number of solves in view. */
function dotRadius(count) {
  return count > 600 ? 1.25 : count > 150 ? 1.75 : 2.5;
}

function drawSingles(g, geom, theme) {
  const { model, frame, radius } = geom;
  const dnfs = [];
  const above = [];
  g.fillStyle = theme.muted;
  g.beginPath();
  forEachIndex(frame.singlePicks, frame.from, frame.to, (i) => {
    const v = model.singles[i];
    const px = geom.xOf(i);
    if (v === Infinity) dnfs.push(px);
    else if (!frame.singles) return;
    else if (v > geom.hi) above.push(px);
    else {
      const py = geom.yOf(v);
      g.moveTo(px + radius, py);
      g.arc(px, py, radius, 0, TAU);
    }
  });
  g.fill();
  drawTopMarks(g, dnfs, above, geom.markY, theme);
}

function drawLines(g, geom, theme, width) {
  const { box, frame } = geom;
  g.save();
  g.beginPath();
  g.rect(box.left, box.top, box.right - box.left, box.bottom - box.top);
  g.clip();
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.lineWidth = width;
  g.setLineDash([]);
  for (const { key, values, picks } of frame.lines) {
    const color = seriesColor(key, theme.dark);
    // A value with gaps on both sides is no line at all: it becomes a dot.
    const lone = [];
    let run = 0;
    let last = null;
    g.strokeStyle = color;
    g.beginPath();
    forEachIndex(picks, frame.from, frame.to, (i) => {
      const v = values[i];
      if (v == null || !Number.isFinite(v)) {
        if (run === 1) lone.push(last);
        run = 0;
        return;
      }
      last = [geom.xOf(i), geom.yOf(v)];
      if (run > 0) g.lineTo(last[0], last[1]);
      else g.moveTo(last[0], last[1]);
      run++;
    });
    if (run === 1) lone.push(last);
    g.stroke();
    if (lone.length) {
      g.fillStyle = color;
      g.beginPath();
      for (const [x, y] of lone) {
        g.moveTo(x + width, y);
        g.arc(x, y, width, 0, TAU);
      }
      g.fill();
    }
  }
  g.restore();
}

function drawEndLabels(g, box, labels, theme) {
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.lineWidth = 2;
  g.lineCap = 'round';
  for (const { key, y } of labels) {
    g.strokeStyle = seriesColor(key, theme.dark);
    g.beginPath();
    g.moveTo(box.right + 6, y);
    g.lineTo(box.right + 6 + END_KEY, y);
    g.stroke();
    g.fillStyle = theme.muted;
    g.fillText(key, box.right + 10 + END_KEY, y);
  }
}

/** Size a canvas's backing store for `ratio`; a canvas whose size changes is cleared. */
function fitCanvas(canvas, width, height, ratio) {
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
}

/** A cleared 2D context for a layer canvas, scaled to CSS pixels, or null. */
function clearLayer(canvas, ratio) {
  const g = canvas.getContext?.('2d');
  if (!g) return null;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width || 0, canvas.height || 0);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  return g;
}

/**
 * Paint the data layer and size the other layers. Returns the geometry the overlays and the
 * pointer use, or null when the plot is too small to draw.
 */
function paintData(canvases, size, model, frame, theme, layout, full) {
  const ratio = globalThis.devicePixelRatio || 1;
  const { width, height } = size;
  for (const canvas of canvases) fitCanvas(canvas, width, height, ratio);
  const g = clearLayer(canvases[0], ratio);
  if (!g) return null;
  g.font = theme.font;

  const top = layout.markBand;
  const bottom = height - layout.axisBottom;
  const axis = yAxis({ range: frame.range, ev: model.ev }, bottom - top);
  const yOf = (v) => bottom - ((v - axis.lo) / (axis.hi - axis.lo)) * (bottom - top);
  const labelWidth = Math.max(0, ...axis.labels.map((label) => g.measureText(label).width));
  const labels = full ? endLabels(frame, yOf, top, bottom) : [];
  const gutter = labels.length
    ? Math.ceil(Math.max(...labels.map((label) => g.measureText(label.key).width))) + END_KEY + 14
    : PAD_RIGHT;
  const box = { left: Math.ceil(labelWidth) + 8, right: width - gutter, top, bottom };
  if (box.right - box.left < 40 || box.bottom - box.top < 24) return null;
  const { from, to } = frame;
  const geom = {
    model,
    frame,
    box,
    from,
    to,
    lo: axis.lo,
    hi: axis.hi,
    width,
    height,
    ratio,
    markY: layout.markBand / 2,
    radius: dotRadius(to - from + 1),
    xOf: (i) => xAt(i, box, from, to),
    yOf,
  };

  drawGrid(g, box, axis, yOf, theme);
  drawSolveNumbers(g, box, from, to, geom.xOf, width, theme);
  drawSingles(g, geom, theme);
  drawLines(g, geom, theme, layout.line);
  drawEndLabels(g, box, labels, theme);
  return geom;
}

/** A dot of radius r in `fill` with a 2px ring in `ring` (the background) around it. */
function ringedDot(g, x, y, r, fill, ring) {
  g.fillStyle = ring;
  g.beginPath();
  g.arc(x, y, r + 2, 0, TAU);
  g.fill();
  g.fillStyle = fill;
  g.beginPath();
  g.arc(x, y, r, 0, TAU);
  g.fill();
}

/** Where solve `index`'s single is drawn (its dot, or its mark on the top edge), or null. */
function singlePoint(geom, index) {
  const v = geom.model.singles[index];
  const x = geom.xOf(index);
  if (v === Infinity) return { x, y: geom.markY };
  if (!geom.frame.singles || !Number.isFinite(v)) return null;
  return { x, y: v > geom.hi ? geom.markY : geom.yOf(v) };
}

const inView = (geom, index) => index !== null && index >= geom.from && index <= geom.to && index < geom.model.n;

/** The highlight band over a window, and its single dots in --fg. */
function drawHighlight(g, geom, win, theme) {
  const { box, frame, model } = geom;
  const from = Math.max(win.from, geom.from);
  const to = Math.min(win.to, geom.to);
  if (from > to) return;
  const step = geom.to > geom.from ? (box.right - box.left) / (geom.to - geom.from) : 0;
  const pad = Math.max(3, step / 2);
  const x0 = Math.max(box.left, geom.xOf(from) - pad);
  const x1 = Math.min(box.right, geom.xOf(to) + pad);
  g.globalAlpha = HIGHLIGHT_ALPHA;
  g.fillStyle = theme.accent;
  g.fillRect(x0, box.top, x1 - x0, box.bottom - box.top);
  g.globalAlpha = 1;
  if (!frame.singles) return;
  g.fillStyle = theme.fg;
  g.beginPath();
  forEachIndex(frame.singlePicks, from, to, (i) => {
    const v = model.singles[i];
    if (!Number.isFinite(v) || v > geom.hi) return;
    const px = geom.xOf(i);
    const py = geom.yOf(v);
    g.moveTo(px + geom.radius, py);
    g.arc(px, py, geom.radius, 0, TAU);
  });
  g.fill();
}

function drawDragBand(g, geom, x0, x1, theme) {
  const { box } = geom;
  const left = clamp(Math.min(x0, x1), box.left, box.right);
  const right = clamp(Math.max(x0, x1), box.left, box.right);
  g.globalAlpha = DRAG_ALPHA;
  g.fillStyle = theme.accent;
  g.fillRect(left, box.top, right - left, box.bottom - box.top);
  g.globalAlpha = 1;
  g.strokeStyle = theme.accent;
  g.lineWidth = 1;
  g.beginPath();
  for (const x of [Math.round(left) + 0.5, Math.round(right) - 0.5]) {
    g.moveTo(x, box.top);
    g.lineTo(x, box.bottom);
  }
  g.stroke();
}

/** The selected solve ('full'): a faint line across the plot and a ring around its single. */
function drawSelected(g, geom, index, theme) {
  const x = Math.round(geom.xOf(index)) + 0.5;
  g.globalAlpha = 0.5;
  g.strokeStyle = theme.accent;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x, geom.box.top);
  g.lineTo(x, geom.box.bottom);
  g.stroke();
  g.globalAlpha = 1;
  const at = singlePoint(geom, index);
  if (!at) return;
  ringedDot(g, at.x, at.y, 4, theme.fg, theme.bg);
  g.strokeStyle = theme.accent;
  g.lineWidth = 2;
  g.beginPath();
  g.arc(at.x, at.y, 8, 0, TAU);
  g.stroke();
}

/** The crosshair at solve `index`, a marker on each line there, and the solve's own dot. */
function drawCursor(g, geom, index, theme) {
  const { box, frame } = geom;
  const x = Math.round(geom.xOf(index)) + 0.5;
  g.strokeStyle = theme.muted;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x, box.top);
  g.lineTo(x, box.bottom);
  g.stroke();
  for (const { key, values } of frame.lines) {
    const v = values[index];
    if (!isFiniteNumber(v) || v > geom.hi || v < geom.lo) continue;
    ringedDot(g, geom.xOf(index), geom.yOf(v), 3, seriesColor(key, theme.dark), theme.bg);
  }
  const at = singlePoint(geom, index);
  if (at) ringedDot(g, at.x, at.y, 4, theme.fg, theme.bg);
}

/** The colored key beside a name: a dot for the singles, a short line for a statistic. */
function keySwatch(key, dark) {
  if (key === 'single') return h('span', { class: 'chart-key chart-key-single', 'aria-hidden': 'true' });
  // The color sits on the key only; the text beside it keeps the theme's colors.
  return h('span', { class: 'chart-key chart-key-line', 'aria-hidden': 'true', style: { color: seriesColor(key, dark) } });
}

const nextFrame = (fn) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : setTimeout(fn, 16));
const cancelFrame = (id) => (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame(id) : clearTimeout(id));

/**
 * Mount a progress chart into `container` and keep it current. It repaints on the bus events
 * 'event', 'scope' and 'data', on theme, 'decimals', 'chartSeries' and 'statColumns' setting
 * changes, on resize (ResizeObserver) and when the device pixel ratio changes. It hides itself
 * for Multi-Blind and until there are two solves with at least one completed.
 *
 * 'compact' (the sidebar): every solve in scope. Pointing with a mouse or pen, or moving the
 * cursor with the arrow keys while the plot has focus, shows the tooltip. A click or tap, or
 * Enter, calls ctx.actions.openExplore({ index }) for that solve. While the keyboard cursor
 * shows, the zoom keys of 'full' (+ = - _ 0) do nothing, so they never reach the penalty
 * shortcuts. It draws the bus event 'highlight' ({ from, to } or null).
 *
 * 'full' (Explore): fills its container (give it a height). A click or tap selects a solve
 * (onSelect(index)); a mouse drag zooms to the solves under it, Ctrl/Cmd + wheel (or a
 * pinch) zooms around the pointer, a sideways or Shift + wheel pans, each calling
 * onRangeChange({ from, to }), or onRangeChange(null) once every solve is in view again. Keys:
 * Left/Right (Shift: 10 solves)/Home/End select, Enter opens the selected solve, + and -
 * zoom around it, 0 shows every solve, Escape clears the selection (and is stopped there, so
 * the dialog stays open; without a selection Escape is left alone).
 *
 * Indexes are into ctx.view.solves(). The setters never call onSelect or onRangeChange.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {HTMLElement} container  emptied and filled with the chart
 * @param {{ variant?: 'compact' | 'full',
 *           onSelect?: (index: number | null) => void,
 *           onRangeChange?: (range: {from: number, to: number} | null) => void }} [options]
 * @returns {{ redraw(): void, destroy(): void,
 *             setRange(range: {from: number, to: number} | null): void,
 *             setSelected(index: number | null): void,
 *             setHighlight(window: {from: number, to: number} | null): void,
 *             focus(): void }}  setRange and setSelected do nothing on a 'compact' chart
 */
export function mountChart(ctx, container, options = {}) {
  const full = options.variant === 'full';
  const layout = full ? FULL : COMPACT;
  const onSelect = typeof options.onSelect === 'function' ? options.onSelect : () => {};
  const onRangeChange = typeof options.onRangeChange === 'function' ? options.onRangeChange : () => {};

  const descId = `chart-desc-${Math.random().toString(36).slice(2, 9)}`;
  const canvas = h('canvas', { class: 'chart-canvas', id: descId, role: 'img', 'aria-label': 'Progress chart' });
  const bandLayer = h('canvas', { class: 'chart-layer', 'aria-hidden': 'true' });
  const cursorLayer = h('canvas', { class: 'chart-layer', 'aria-hidden': 'true' });
  const tip = h('div', { class: 'chart-tip', hidden: true, 'aria-hidden': 'true' });
  // Arrow keys move along the solves; role="application" lets them reach the chart while a
  // screen reader is in its reading mode. The canvas's description is read on focus.
  const plot = h(
    'div',
    {
      class: 'chart-plot',
      tabindex: '0',
      role: 'application',
      'aria-label': full ? FULL_LABEL : COMPACT_LABEL,
      'aria-describedby': descId,
    },
    canvas,
    bandLayer,
    cursorLayer,
    tip,
  );
  const legend = h('ul', { class: 'chart-legend', role: 'list', 'aria-label': 'Lines on the chart' });
  const hint = full ? h('p', { class: 'chart-hint' }, HINT) : null;
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite' });
  const probe = h('span', { class: 'chart-probe', 'aria-hidden': 'true' });
  const figure = h('figure', { class: `chart chart-${full ? 'full' : 'compact'}`, hidden: true }, plot, legend, hint, live, probe);
  setChildren(container, figure);

  let memo = null;
  let theme = null;
  let size = { width: 0, height: 0 };
  let geom = null; // the last paint of the data (see paintData()), null when nothing is drawn
  let version = 0; // counts data paints: the tooltip is rebuilt after one
  let legendKey = '';
  const toggles = new Map(); // series name -> its legend button
  // Interaction. Indexes are into ctx.view.solves().
  let range = null; // 'full': the solves in view { from, to }, null for all of them
  let selected = null; // 'full': the selected solve
  let cursor = null; // the solve under the crosshair
  let cursorBy = null; // what put it there: 'pointer' or 'key'
  let highlight = null; // { from, to } to highlight, checked against the solves when drawn
  let press = null; // 'full': a press that becomes a click, a tap or a drag
  let focusEarly = false; // keyboard focus came before the paint that can show its cursor
  let zoomCarry = 0; // wheel zoom (log scale) and pan (solves) too small to change the view yet
  let panCarry = 0;
  let tipKey = '';
  let frameId = 0;
  let dirty = 0;
  let destroyed = false;

  // computeStats() runs again after every data change, so the stats object doubles as
  // a version stamp for the derived chart data.
  function currentModel() {
    const ev = ctx.view.event();
    const stats = ctx.view.stats();
    const decimals = ctx.settings.get('decimals');
    if (!memo || memo.ev !== ev || memo.stats !== stats || memo.decimals !== decimals) {
      memo = { ...chartModel(ev, ctx.view.solves(), stats, decimals), stats };
    }
    return memo;
  }

  const shownNames = (ev) => chartSeriesFor(ev, ctx.settings.get('chartSeries'), ctx.settings.get('statColumns'));

  function request(layers) {
    dirty |= layers;
    if (!frameId && !destroyed) frameId = nextFrame(run);
  }

  function run() {
    frameId = 0;
    if (destroyed) return;
    const layers = dirty;
    dirty = 0;
    try {
      if (layers & DATA) repaintData();
      if (layers & (DATA | BAND)) repaintBand();
      if (layers & (DATA | BAND | CURSOR)) repaintCursor();
    } catch (err) {
      console.error('Chart paint failed', err);
    }
  }

  function repaintData() {
    const model = currentModel();
    figure.hidden = !model.visible;
    geom = null;
    version++;
    if (!model.visible) return;
    theme ??= readTheme(probe, figure, layout.font);
    const shown = shownNames(model.ev);
    renderLegend(model, shown);
    const frame = chartFrame(model, shown, full ? range : null);
    const label = describeChart(model, frame);
    if (canvas.getAttribute('aria-label') !== label) canvas.setAttribute('aria-label', label);
    // A freshly shown chart has no size yet; the ResizeObserver asks for a paint.
    if (size.width < MIN_WIDTH || size.height < MIN_HEIGHT) return;
    geom = paintData([canvas, bandLayer, cursorLayer], size, model, frame, theme, layout, full);
    // Keyboard focus that came before this paint (the Explore dialog focuses a chart it has
    // just shown, or gives it focus back after a delete): the cursor appears now.
    if (focusEarly) {
      focusEarly = false;
      if (document.activeElement === plot) onFocus();
    }
  }

  function repaintBand() {
    const g = clearLayer(bandLayer, geom?.ratio ?? 1);
    if (!g || !geom) return;
    const win = validWindow(highlight, geom.model.n);
    if (win) drawHighlight(g, geom, win, theme);
  }

  function repaintCursor() {
    const g = clearLayer(cursorLayer, geom?.ratio ?? 1);
    updateTip();
    if (!g || !geom) return;
    if (press?.dragging) drawDragBand(g, geom, press.x0, press.x1, theme);
    if (full && inView(geom, selected)) drawSelected(g, geom, selected, theme);
    if (inView(geom, cursor)) drawCursor(g, geom, cursor, theme);
  }

  // ---- tooltip ----

  function updateTip() {
    let key = '';
    let x = 0;
    if (geom && press?.dragging) {
      const { from, to } = dragRange(at(press.x0), at(press.x1), geom.model.n);
      key = `drag ${from} ${to}`;
      x = press.x1;
      if (key !== tipKey) setChildren(tip, h('p', { class: 'chart-tip-head' }, `Solves ${from + 1}–${to + 1}`));
    } else if (geom && inView(geom, cursor)) {
      key = `${version} ${cursor}`;
      x = geom.xOf(cursor);
      if (key !== tipKey) setChildren(tip, tipNodes(tooltipContent(geom.model, geom.frame, cursor)));
    }
    tipKey = key;
    if (!key) {
      if (!tip.hidden) tip.hidden = true;
      return;
    }
    tip.hidden = false;
    // Beside the crosshair, flipped to its left near the right edge, always inside the plot.
    const width = tip.offsetWidth || 0;
    const height = tip.offsetHeight || 0;
    let left = x + TIP_OFFSET;
    if (left + width > geom.width) left = x - TIP_OFFSET - width;
    left = clamp(left, 0, Math.max(0, geom.width - width));
    const top = clamp(geom.box.top, 0, Math.max(0, geom.height - height));
    tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }

  function tipNodes({ title, rows }) {
    return [
      h('p', { class: 'chart-tip-head' }, title),
      rows.length > 0 &&
        h(
          'ul',
          { class: 'chart-tip-rows', role: 'list' },
          rows.map((row) =>
            h('li', null, keySwatch(row.key, theme.dark), h('b', null, row.text), h('span', { class: 'chart-tip-name' }, row.key)),
          ),
        ),
    ];
  }

  function announce(index) {
    if (geom) live.textContent = tooltipSentence(geom.model, geom.frame, index);
  }

  // ---- legend ----

  function renderLegend(model, shown) {
    const items = legendItems(model, shown);
    const key = `${items.map((item) => item.key).join(' ')}|${model.dnf > 0}|${theme.dark}`;
    if (key !== legendKey) {
      legendKey = key;
      // Rebuilding drops the focused toggle: give focus back to the new one.
      const active = document.activeElement;
      const focused = active && legend.contains(active) ? active.dataset?.series : undefined;
      toggles.clear();
      setChildren(
        legend,
        items.map((item) => {
          const button = h(
            'button',
            { type: 'button', class: 'chart-toggle', dataset: { series: item.key } },
            keySwatch(item.key, theme.dark),
            item.key,
          );
          toggles.set(item.key, button);
          return h('li', null, button);
        }),
        model.dnf > 0 && h('li', { class: 'chart-legend-dnf' }, h('span', { class: 'chart-key chart-key-dnf', 'aria-hidden': 'true' }), 'DNF'),
      );
      if (focused !== undefined) toggles.get(focused)?.focus({ preventScroll: true });
    }
    for (const item of items) {
      const button = toggles.get(item.key);
      const pressed = item.pressed ? 'true' : 'false';
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
    }
  }

  // Each toggle saves what this event's charts draw (settings 'chartSeries'); the 'change'
  // event repaints every chart.
  function onLegendClick(e) {
    const button = e.target?.closest?.('button[data-series]');
    const key = button?.dataset.series;
    if (key === undefined || toggles.get(key) !== button) return;
    const ev = currentModel().ev;
    const saved = ctx.settings.get('chartSeries');
    const shown = chartSeriesFor(ev, saved, ctx.settings.get('statColumns'));
    ctx.settings.set('chartSeries', { ...saved, [ev.id]: toggledSeries(ev, shown, key) });
  }

  // ---- selection and zoom ('full') ----

  function select(index) {
    if (index === selected) return;
    selected = index;
    request(CURSOR);
    onSelect(index);
  }

  /** Show `next` (indexes into the solves); every solve in view counts as no zoom. */
  function applyRange(next) {
    const n = currentModel().n;
    const value = next.from <= 0 && next.to >= n - 1 ? null : { from: next.from, to: next.to };
    const before = clampRange(range, n);
    const after = clampRange(value, n);
    range = value;
    if (before.from === after.from && before.to === after.to) return;
    request(DATA);
    onRangeChange(value && { ...value });
  }

  /** The fractional solve under x on what is drawn. */
  const at = (x) => positionAt(x, geom.box, geom.from, geom.to);

  // ---- pointer ----

  function pointerPosition(e) {
    const rect = plot.getBoundingClientRect?.();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  }

  function onPointerMove(e) {
    if (!geom) return;
    const { x, y } = pointerPosition(e);
    if (press && e.pointerId === press.id) {
      press.x1 = x;
      press.y1 = y;
      if (press.mouse && !press.dragging && Math.abs(x - press.x0) >= CLICK_SLOP) press.dragging = true;
      if (press.dragging) request(CURSOR);
    }
    // Fingers do not hover: a tap opens Explore ('compact') or selects ('full').
    if (e.pointerType === 'touch') return;
    const index = indexAt(x, geom.box, geom.from, geom.to);
    if (index === cursor && cursorBy === 'pointer') return;
    cursor = index;
    cursorBy = 'pointer';
    request(CURSOR);
  }

  function onPointerLeave() {
    if (cursorBy !== 'pointer') return;
    cursor = null;
    cursorBy = null;
    request(CURSOR);
  }

  function onPointerDown(e) {
    if (!geom || e.isPrimary === false) return;
    const mouse = e.pointerType === 'mouse';
    if (mouse && e.button !== 0) return;
    const { x, y } = pointerPosition(e);
    press = { id: e.pointerId, mouse, x0: x, y0: y, x1: x, y1: y, dragging: false };
    // Touch never drags: scrolling the dialog with a finger must keep working.
    if (mouse) capture(e.pointerId, true);
  }

  function onPointerUp(e) {
    if (!press || e.pointerId !== press.id) return;
    const done = press;
    press = null;
    if (!geom) return;
    const { x, y } = pointerPosition(e);
    if (done.dragging) {
      request(CURSOR);
      applyRange(dragRange(at(done.x0), at(x), geom.model.n));
      return;
    }
    if (Math.hypot(x - done.x0, y - done.y0) < CLICK_SLOP) select(indexAt(x, geom.box, geom.from, geom.to));
  }

  function onPointerCancel(e) {
    if (!press || e.pointerId !== press.id) return;
    const dragging = press.dragging;
    press = null;
    if (dragging) request(CURSOR);
  }

  function capture(pointerId, on) {
    try {
      if (on) plot.setPointerCapture?.(pointerId);
      else plot.releasePointerCapture?.(pointerId);
    } catch {
      // The pointer is already gone: nothing to hold or let go.
    }
  }

  function onClick(e) {
    if (!geom) return;
    ctx.actions.openExplore?.({ index: indexAt(pointerPosition(e).x, geom.box, geom.from, geom.to) });
  }

  function onWheel(e) {
    if (!geom) return;
    const n = geom.model.n;
    const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? geom.box.right - geom.box.left : 1;
    const current = clampRange(range, n);
    // A trackpad pinch arrives as Ctrl + wheel.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomCarry += (e.deltaY || 0) * unit * WHEEL_ZOOM;
      const anchor = positionAt(pointerPosition(e).x, geom.box, current.from, current.to);
      const next = zoomRange(current, Math.exp(zoomCarry), anchor, n);
      const count = current.to - current.from + 1;
      if (next.from !== current.from || next.to !== current.to) {
        zoomCarry = 0;
        applyRange(next);
      } else if ((zoomCarry < 0 && count <= MIN_SOLVES) || (zoomCarry > 0 && count >= n)) {
        zoomCarry = 0; // at a limit: turning back must act at once
      }
      return;
    }
    const sideways = Math.abs(e.deltaX || 0) > Math.abs(e.deltaY || 0);
    // A plain vertical wheel scrolls the page as usual.
    if (!sideways && !e.shiftKey) return;
    e.preventDefault();
    const delta = (sideways ? e.deltaX : e.deltaY) * unit;
    panCarry += (delta * (current.to - current.from)) / Math.max(1, geom.box.right - geom.box.left);
    const whole = Math.trunc(panCarry);
    if (!whole) return;
    panCarry -= whole;
    const next = panRange(current, whole, n);
    if (next.from === current.from) panCarry = 0;
    else applyRange(next);
  }

  // ---- keyboard ----

  function keyboardFocus() {
    try {
      return plot.matches(':focus-visible');
    } catch {
      return true; // a browser without :focus-visible
    }
  }

  function placeCursor(index) {
    cursor = index;
    cursorBy = 'key';
    request(CURSOR);
    announce(index);
  }

  function onFocus() {
    if (cursor !== null || !keyboardFocus()) return;
    // Nothing drawn yet (no size, or a tab that was hidden), or what is drawn is about to
    // change (a solve was just deleted): repaintData() comes back here.
    if (!geom || (dirty & DATA)) {
      focusEarly = true;
      return;
    }
    // Keyboard focus shows what hovering shows: the selected solve, or the latest in view.
    placeCursor(full ? selected ?? clampRange(range, geom.model.n).to : geom.model.n - 1);
  }

  function onBlur() {
    focusEarly = false;
    if (cursorBy !== 'key') return;
    cursor = null;
    cursorBy = null;
    request(CURSOR);
  }

  function onKeyDown(e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !geom) return;
    const n = geom.model.n;
    if (e.key === 'Escape') {
      if (full) onEscape(e);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      activate();
      return;
    }
    if (full && zoomKey(e.key)) {
      e.preventDefault();
      return;
    }
    // The sidebar chart does not zoom, but while its keyboard cursor shows, the Explore
    // chart's zoom keys stop here: '-' and '=' would change the newest solve's penalty (the
    // qqtimer keys in js/main.js). The cursor goes away with the next solve.
    if (!full && cursorBy === 'key' && ZOOM_KEYS.has(e.key)) {
      e.preventDefault();
      return;
    }
    const current = full ? selected ?? cursor : cursor;
    const last = full ? clampRange(range, n).to : n - 1;
    const step = e.shiftKey ? 10 : 1;
    let target;
    if (e.key === 'ArrowLeft') target = current === null ? last : current - step;
    else if (e.key === 'ArrowRight') target = current === null ? last : current + step;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = n - 1;
    else return;
    e.preventDefault();
    target = clamp(target, 0, n - 1);
    if (full) {
      applyRange(revealIndex(clampRange(range, n), target, n));
      select(target);
    }
    placeCursor(target);
  }

  function activate() {
    const n = geom.model.n;
    if (!full) {
      ctx.actions.openExplore?.({ index: cursor ?? n - 1 });
      return;
    }
    const index = selected ?? cursor;
    const solve = index === null ? undefined : geom.model.solves[index];
    if (!solve) return;
    select(index);
    ctx.actions.openSolve?.(solve.id);
  }

  function zoomKey(key) {
    const n = geom.model.n;
    const current = clampRange(range, n);
    const anchor = selected ?? cursor ?? (current.from + current.to) / 2;
    if (key === '+' || key === '=') applyRange(zoomRange(current, 1 / KEY_ZOOM, anchor, n));
    else if (key === '-' || key === '_') applyRange(zoomRange(current, KEY_ZOOM, anchor, n));
    else if (key === '0') applyRange({ from: 0, to: n - 1 });
    else return false;
    return true;
  }

  // Escape first undoes what the chart holds (a drag, then the selection); only then does it
  // reach the dialog, which closes.
  function onEscape(e) {
    if (press?.dragging) {
      capture(press.id, false);
      press = null;
      request(CURSOR);
    } else if (selected !== null) {
      select(null);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  // ---- data, theme, size ----

  // Another event or scope shows other solves: nothing pointed at, selected or zoomed stays.
  function resetView() {
    cursor = null;
    cursorBy = null;
    highlight = null;
    if (press?.mouse) capture(press.id, false);
    press = null;
    zoomCarry = 0;
    panCarry = 0;
    if (full) {
      range = null;
      selected = null;
    }
    request(DATA);
  }

  // Indexes may now point at other solves. The Explore dialog moves its zoom, selection and
  // highlight itself; the sidebar chart forgets its highlight (the table sends it again).
  function onData() {
    cursor = null;
    cursorBy = null;
    if (!full) highlight = null;
    request(DATA);
  }

  const observer =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver((entries) => {
          const box = entries[entries.length - 1].contentRect;
          if (box.width === size.width && box.height === size.height) return;
          size = { width: box.width, height: box.height };
          request(DATA);
        })
      : null;
  observer?.observe(plot);

  // Moving the window to a screen with another pixel density changes devicePixelRatio
  // without resizing anything.
  let dprQuery = null;
  const onDprChange = () => {
    watchDpr();
    request(DATA);
  };
  function watchDpr() {
    dprQuery?.removeEventListener('change', onDprChange);
    dprQuery = typeof matchMedia === 'function' ? matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`) : null;
    dprQuery?.addEventListener('change', onDprChange);
  }
  watchDpr();

  const listeners = [
    [plot, 'pointermove', onPointerMove],
    [plot, 'pointerleave', onPointerLeave],
    [plot, 'keydown', onKeyDown],
    [plot, 'focus', onFocus],
    [plot, 'blur', onBlur],
    [legend, 'click', onLegendClick],
  ];
  if (full) {
    listeners.push(
      [plot, 'pointerdown', onPointerDown],
      [plot, 'pointerup', onPointerUp],
      [plot, 'pointercancel', onPointerCancel],
      [plot, 'lostpointercapture', onPointerCancel],
      // Not passive: Ctrl + wheel must not zoom the page.
      [plot, 'wheel', onWheel, { passive: false }],
    );
  } else {
    listeners.push([plot, 'click', onClick]);
  }
  for (const [el, type, fn, opts] of listeners) el.addEventListener(type, fn, opts);

  const offs = [
    ctx.bus.on('event', resetView),
    ctx.bus.on('scope', resetView),
    ctx.bus.on('data', onData),
    ctx.settings.on('change', ({ key }) => {
      if (THEME_KEYS.includes(key)) theme = null;
      if (THEME_KEYS.includes(key) || CHART_KEYS.has(key)) request(DATA);
    }),
  ];
  if (!full) {
    offs.push(
      ctx.bus.on('highlight', (win) => {
        highlight = win && typeof win === 'object' ? { from: win.from, to: win.to } : null;
        request(BAND);
      }),
    );
  }
  request(DATA);

  return {
    /** Paint again, reading the theme colors anew. */
    redraw() {
      theme = null;
      legendKey = '';
      request(DATA);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (frameId) cancelFrame(frameId);
      frameId = 0;
      observer?.disconnect();
      dprQuery?.removeEventListener('change', onDprChange);
      dprQuery = null;
      offs.forEach((off) => off());
      for (const [el, type, fn, opts] of listeners) el.removeEventListener(type, fn, opts);
      if (press?.mouse) capture(press.id, false);
      press = null;
      toggles.clear();
      figure.remove();
    },
    setRange(next) {
      if (!full) return;
      range =
        next && Number.isFinite(next.from) && Number.isFinite(next.to)
          ? { from: Math.round(Math.min(next.from, next.to)), to: Math.round(Math.max(next.from, next.to)) }
          : null;
      zoomCarry = 0;
      panCarry = 0;
      request(DATA);
    },
    setSelected(index) {
      if (!full) return;
      const value = Number.isInteger(index) && index >= 0 ? index : null;
      if (value === selected) return;
      selected = value;
      request(CURSOR);
    },
    setHighlight(win) {
      highlight = win && typeof win === 'object' ? { from: win.from, to: win.to } : null;
      request(BAND);
    },
    focus() {
      plot.focus();
    },
  };
}
