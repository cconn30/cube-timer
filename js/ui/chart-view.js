// Progress chart under the statistics table (DESIGN.md 11.4): singles as dots, the two
// rolling statistics of the times list as lines, DNFs as marks along the top edge.
// Plain canvas, no dependencies. Colors come from the theme tokens, the backing store
// follows devicePixelRatio, and drawing happens at most once per animation frame.

import { h, setChildren } from '../util/dom.js';
import { logColumns } from '../events.js';
import { THEME_KEYS } from '../settings.js';
import { formatTime, formatValue } from '../util/format.js';
import { solveValue } from '../stats.js';

/** Above this many solves the chart draws a subset that keeps every bucket's extremes. */
export const MAX_POINTS = 1500;

// Grid steps: times in ms (whole seconds and minutes once the range is wide) and counts
// (solve numbers, Fewest Moves move counts).
const TIME_STEPS = [
  10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000,
  1800000, 3600000,
];
const COUNT_STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000];

const FONT_PX = 11;
const MARK_BAND = 14; // strip above the plot for DNF and off-scale marks
const AXIS_BOTTOM = 18; // room for the solve numbers
const PAD_RIGHT = 6;
const MIN_WIDTH = 60;
const MIN_HEIGHT = 40;
// More grid lines than any screen has room for: tickValues() gives up beyond this.
const MAX_TICKS = 1000;
// The y axis spans at least this fraction of the values' size. Far from zero a fixed
// minimum span (1 s) is lost in floating point (1e18 + 500 === 1e18), and the axis would
// collapse to a single value.
const MIN_RELATIVE_SPAN = 1e-6;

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

/**
 * Range of the finite values for the y axis. `hi` caps far outliers (above
 * Q3 + 3 x max(IQR, 10% of Q3), with at least 8 values) so one forgotten timer does not
 * flatten every other point; values above `hi` are drawn as marks on the top edge.
 * @param {ArrayLike<number|null>} values
 * @returns {{min: number, max: number, hi: number} | null} null without a finite value
 */
export function valueRange(values) {
  const finite = [];
  for (const v of values) if (typeof v === 'number' && Number.isFinite(v)) finite.push(v);
  if (finite.length === 0) return null;
  finite.sort((a, b) => a - b);
  const n = finite.length;
  const min = finite[0];
  const max = finite[n - 1];
  let hi = max;
  if (n >= 8) {
    const q1 = finite[Math.floor((n - 1) / 4)];
    const q3 = finite[Math.ceil(((n - 1) * 3) / 4)];
    const fence = q3 + 3 * Math.max(q3 - q1, q3 * 0.1);
    if (max > fence) hi = fence;
  }
  return { min, max, hi };
}

/**
 * Indices to draw for a series longer than `maxPoints`, or null to draw every point.
 * The series is cut into buckets; each keeps its lowest and highest finite value and its
 * first gap (null or DNF), in index order, so spikes, records and breaks in a line survive.
 * @param {ArrayLike<number|null>} values
 * @param {number} [maxPoints]
 * @returns {number[] | null}
 */
export function decimate(values, maxPoints = MAX_POINTS) {
  const n = values.length;
  if (n <= maxPoints) return null;
  const buckets = Math.max(1, Math.floor(maxPoints / 3));
  const picks = [];
  for (let b = 0; b < buckets; b++) {
    const end = Math.floor(((b + 1) * n) / buckets);
    let low = -1;
    let high = -1;
    let gap = -1;
    for (let i = Math.floor((b * n) / buckets); i < end; i++) {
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
 * Everything the chart draws: the single values, the rolling series of logColumns(ev)
 * (taken from stats.rolling), the value range, and decimated indices for long histories.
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
      : logColumns(ev)
          .map((key) => ({ key, values: stats?.rolling?.[key] }))
          .filter((s) => Array.isArray(s.values) && s.values.length === n)
          .map((s) => ({ ...s, picks: decimate(s.values) }));
  const range = valueRange(singles);
  return {
    ev,
    decimals,
    n,
    singles,
    dnf,
    range,
    series,
    picks: decimate(singles),
    visible: ev.kind !== 'mbld' && n >= 2 && range !== null,
  };
}

function firstFinite(values) {
  for (const v of values) if (v != null && Number.isFinite(v)) return v;
  return undefined;
}

function lastFinite(values) {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] != null && Number.isFinite(values[i])) return values[i];
  return undefined;
}

/**
 * Text alternative for the chart (its aria-label): size, best and worst single, DNFs,
 * and how each rolling statistic moved from its first value to its latest.
 * @param {ReturnType<typeof chartModel>} model
 * @returns {string}
 */
export function describeChart(model) {
  const { ev, decimals, n, range, dnf, series } = model;
  const solves = `${n.toLocaleString()} ${n === 1 ? 'solve' : 'solves'}`;
  if (!range) return `Progress chart of ${solves}, none completed.`;
  const single = (v) => formatValue(v, ev, { decimals });
  const average = (v) => formatValue(v, ev, { decimals, average: true });
  const parts = [`Progress chart of ${solves}`, `best single ${single(range.min)}`, `worst ${single(range.max)}`];
  if (dnf) parts.push(`${dnf.toLocaleString()} DNF`);
  for (const { key, values } of series) {
    const first = firstFinite(values);
    const last = lastFinite(values);
    if (first === undefined) continue;
    parts.push(
      first === last
        ? `${key} steady at ${average(last)}`
        : `${key} ${last < first ? 'improved' : 'rose'} from ${average(first)} to ${average(last)}`,
    );
  }
  return `${parts.join(', ')}.`;
}

// ---- drawing ------------------------------------------------------------------------------

/** Theme colors resolved through a probe element (color-mix() included) and the UI font. */
function readTheme(probe, host) {
  const color = (token) => {
    probe.style.color = `var(${token})`;
    return toCanvasColor(getComputedStyle(probe).color);
  };
  return {
    accent: color('--accent'),
    fg: color('--fg'),
    muted: color('--muted'),
    border: color('--border'),
    font: `${FONT_PX}px ${getComputedStyle(host).fontFamily || 'system-ui, sans-serif'}`,
  };
}

function forEachIndex(picks, n, fn) {
  if (picks) for (const i of picks) fn(i);
  else for (let i = 0; i < n; i++) fn(i);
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
 * @param {{range: {min: number, hi: number}, ev: object}} model  from chartModel()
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

function drawSolveNumbers(g, box, n, xOf, width, theme) {
  const step = niceStep(Math.max(1, n - 1), Math.max(1, Math.floor((box.right - box.left) / 56)));
  let ticks = tickValues(1, n, step);
  if (ticks.length === 0) ticks = [1, n];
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

function drawTopMarks(g, dnfs, above, theme) {
  const cy = MARK_BAND / 2;
  g.strokeStyle = theme.muted;
  g.lineWidth = 1.5;
  g.lineCap = 'round';
  g.beginPath();
  for (const px of dnfs) {
    g.moveTo(px - 3, cy - 3);
    g.lineTo(px + 3, cy + 3);
    g.moveTo(px + 3, cy - 3);
    g.lineTo(px - 3, cy + 3);
  }
  g.stroke();
  g.fillStyle = theme.muted;
  g.beginPath();
  for (const px of above) {
    g.moveTo(px, cy - 3.5);
    g.lineTo(px + 3.5, cy + 2.5);
    g.lineTo(px - 3.5, cy + 2.5);
    g.closePath();
  }
  g.fill();
}

function drawSingles(g, model, xOf, yOf, yMax, theme) {
  const radius = model.n > 600 ? 1.25 : model.n > 150 ? 1.75 : 2.5;
  const dnfs = [];
  const above = [];
  g.fillStyle = theme.muted;
  g.beginPath();
  forEachIndex(model.picks, model.n, (i) => {
    const v = model.singles[i];
    const px = xOf(i);
    if (v === Infinity) dnfs.push(px);
    else if (v > yMax) above.push(px);
    else {
      const py = yOf(v);
      g.moveTo(px + radius, py);
      g.arc(px, py, radius, 0, Math.PI * 2);
    }
  });
  g.fill();
  drawTopMarks(g, dnfs, above, theme);
}

function drawSeries(g, box, model, xOf, yOf, theme) {
  g.save();
  g.beginPath();
  g.rect(box.left, box.top, box.right - box.left, box.bottom - box.top);
  g.clip();
  g.lineJoin = 'round';
  g.lineCap = 'round';
  // The second series first, so the main one (accent) ends up on top.
  for (let k = model.series.length - 1; k >= 0; k--) {
    const { values, picks } = model.series[k];
    g.strokeStyle = k === 0 ? theme.accent : theme.fg;
    g.lineWidth = k === 0 ? 2 : 1.25;
    g.setLineDash(k === 0 ? [] : [4, 3]);
    g.beginPath();
    let pen = false;
    forEachIndex(picks, model.n, (i) => {
      const v = values[i];
      if (v == null || !Number.isFinite(v)) {
        pen = false;
        return;
      }
      if (pen) g.lineTo(xOf(i), yOf(v));
      else g.moveTo(xOf(i), yOf(v));
      pen = true;
    });
    g.stroke();
  }
  g.restore();
}

function paint(canvas, size, model, theme) {
  const ratio = window.devicePixelRatio || 1;
  const { width, height } = size;
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const g = canvas.getContext('2d');
  if (!g) return;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  g.font = theme.font;

  const top = MARK_BAND;
  const bottom = height - AXIS_BOTTOM;
  const axis = yAxis(model, bottom - top);
  const labelWidth = Math.max(0, ...axis.labels.map((label) => g.measureText(label).width));
  const box = { left: Math.ceil(labelWidth) + 8, right: width - PAD_RIGHT, top, bottom };
  if (box.right - box.left < 40 || box.bottom - box.top < 24) return;
  const span = model.n - 1;
  const xOf = (i) => (span === 0 ? (box.left + box.right) / 2 : box.left + (i * (box.right - box.left)) / span);
  const yOf = (v) => box.bottom - ((v - axis.lo) / (axis.hi - axis.lo)) * (box.bottom - box.top);

  drawGrid(g, box, axis, yOf, theme);
  drawSolveNumbers(g, box, model.n, xOf, width, theme);
  drawSingles(g, model, xOf, yOf, axis.hi, theme);
  drawSeries(g, box, model, xOf, yOf, theme);
}

const legendItem = (kind, label) => h('li', null, h('span', { class: `chart-key chart-key-${kind}` }), label);

/**
 * Mount the progress chart into `container` and keep it current: redraws on the bus
 * events 'event', 'scope' and 'data', on theme and 'decimals' setting changes, on resize
 * (ResizeObserver) and when the device pixel ratio changes. It hides itself for
 * Multi-Blind and until there are two solves with at least one completed.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {HTMLElement} container  emptied and filled with the chart
 * @returns {{ redraw: () => void, destroy: () => void }}
 */
export function mountChart(ctx, container) {
  const canvas = h('canvas', { class: 'chart-canvas', role: 'img', 'aria-label': 'Progress chart' });
  const plot = h('div', { class: 'chart-plot' }, canvas);
  const legend = h('ul', { class: 'chart-legend', role: 'list', 'aria-hidden': 'true' });
  const probe = h('span', { class: 'chart-probe', 'aria-hidden': 'true' });
  const figure = h('figure', { class: 'chart', hidden: true }, plot, legend, probe);
  setChildren(container, figure);

  let memo = null;
  let theme = null;
  let size = { width: 0, height: 0 };
  let legendKey = '';
  let frame = 0;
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

  function renderLegend(model) {
    const key = `${model.series.map((s) => s.key).join(',')}|${model.dnf > 0}`;
    if (key === legendKey) return;
    legendKey = key;
    setChildren(
      legend,
      legendItem('single', 'single'),
      model.series.map((s, k) => legendItem(k === 0 ? 'main' : 'second', s.key)),
      model.dnf > 0 && legendItem('dnf', 'DNF'),
    );
  }

  function run() {
    frame = 0;
    if (destroyed) return;
    const model = currentModel();
    figure.hidden = !model.visible;
    if (!model.visible) return;
    renderLegend(model);
    const label = describeChart(model);
    if (canvas.getAttribute('aria-label') !== label) canvas.setAttribute('aria-label', label);
    // A freshly shown chart has no size yet; the ResizeObserver schedules the paint.
    if (size.width < MIN_WIDTH || size.height < MIN_HEIGHT) return;
    theme ??= readTheme(probe, figure);
    paint(canvas, size, model, theme);
  }

  function schedule() {
    if (!frame && !destroyed) frame = requestAnimationFrame(run);
  }

  const observer = new ResizeObserver((entries) => {
    const box = entries[entries.length - 1].contentRect;
    if (box.width === size.width && box.height === size.height) return;
    size = { width: box.width, height: box.height };
    schedule();
  });
  observer.observe(plot);

  // Moving the window to a screen with another pixel density changes devicePixelRatio
  // without resizing anything.
  let dprQuery = null;
  const onDprChange = () => {
    watchDpr();
    schedule();
  };
  function watchDpr() {
    dprQuery?.removeEventListener('change', onDprChange);
    dprQuery = typeof matchMedia === 'function' ? matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : null;
    dprQuery?.addEventListener('change', onDprChange);
  }
  watchDpr();

  const offs = [
    ctx.bus.on('event', schedule),
    ctx.bus.on('scope', schedule),
    ctx.bus.on('data', schedule),
    ctx.settings.on('change', ({ key }) => {
      const themed = THEME_KEYS.includes(key);
      if (themed) theme = null;
      if (themed || key === 'decimals') schedule();
    }),
  ];
  schedule();

  return {
    redraw: schedule,
    destroy() {
      destroyed = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      dprQuery?.removeEventListener('change', onDprChange);
      offs.forEach((off) => off());
      figure.remove();
    },
  };
}
