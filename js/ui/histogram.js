// Distribution of the single results for the Explore dialog (js/ui/explore-dialog.js): a
// histogram of the results in the chosen range, with a table of the same bins.
//
// histogramModel() and the text helpers are pure (tests/explore.test.mjs). mountHistogram()
// draws the bars on a canvas the way the progress chart (js/ui/chart-view.js) draws its
// lines: theme colors through a probe element, a backing store that follows
// devicePixelRatio, a ResizeObserver, and at most one paint per animation frame.
//
// Bins are whole multiples of a round width, so the edges are round numbers. Far outliers
// (above the fence of valueRange() in js/ui/chart-view.js, the one the chart uses to cap
// its y axis) share one extra bin, drawn last, so a forgotten timer does not squash every
// other bar into the first few.

import { h, setChildren } from '../util/dom.js';
import { THEME_KEYS } from '../settings.js';
import { formatTime, formatValue, wcaAverage } from '../util/format.js';
import { CLICK_SLOP, niceStep, tickValues, toCanvasColor, valueRange } from './chart-view.js';

/** Bin widths for timed events, in ms: 0.1 s up to 10 minutes. */
export const TIME_BIN_STEPS = Object.freeze([
  100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000,
]);
/** Bin widths for Fewest Moves, in moves. */
export const FMC_BIN_STEPS = Object.freeze([1, 2, 5, 10]);
/** The most bins drawn; the bin width is the smallest step that stays within it. */
export const MAX_BINS = 40;

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function binCount(lo, hi, width) {
  return Math.floor(hi / width) - Math.floor(lo / width) + 1;
}

/**
 * Bin width for values from lo to hi: the smallest of `steps` that needs at most MAX_BINS
 * bins (12 to 40 for any real spread: neighbouring steps are at most 2.5 times apart).
 * Beyond the table, a multiple of its largest step.
 * @param {number} lo  smallest value
 * @param {number} hi  largest value
 * @param {readonly number[]} steps  ascending, e.g. TIME_BIN_STEPS
 * @returns {number}
 */
export function binWidthFor(lo, hi, steps) {
  for (const step of steps) if (binCount(lo, hi, step) <= MAX_BINS) return step;
  // floor(hi / w) - floor(lo / w) <= ceil((hi - lo) / w) <= MAX_BINS - 1 bins past the first.
  const largest = steps[steps.length - 1];
  return largest * Math.ceil((hi - lo) / (largest * (MAX_BINS - 1)));
}

/** Rounded like a mean of the event (js/stats.js): WCA precision, or hundredths of a move. */
function roundLikeAverage(value, ev, decimals) {
  return ev.kind === 'fmc' ? Math.round(value * 100) / 100 : wcaAverage(value, decimals);
}

/** Quantile p of sorted values, interpolating between neighbours (the common "type 7"). */
function quantile(sorted, p) {
  const at = (sorted.length - 1) * p;
  const below = Math.floor(at);
  const above = Math.ceil(at);
  return sorted[below] + (at - below) * (sorted[above] - sorted[below]);
}

/**
 * Histogram of single results.
 *   binWidth  the width of every bin (ms, or moves for Fewest Moves)
 *   bins      [{ lo, hi, count }] from the bin of the fastest result to the bin of the
 *             slowest one below the fence; lo inclusive, hi exclusive, multiples of
 *             binWidth; empty bins included
 *   overflow  { lo, count } for the results above the outlier fence of valueRange() (lo is
 *             the fence, the results are all > lo), or null when there are none
 *   total     how many results are counted (the bins and the overflow); DNFs are not
 *   dnf       how many values were left out: DNFs (anything not a finite number >= 0)
 *   median, q1, q3  of the counted results (quartiles interpolated between neighbours),
 *             rounded like an average: format them with `average: true`. null when
 *             nothing is counted.
 * @param {ArrayLike<number>} values  solveValue() numbers (js/stats.js); Infinity = DNF
 * @param {{kind: string}} ev  event from js/events.js ('time' or 'fmc')
 * @param {{decimals?: 2|3}} [opts]  the decimals the values were made with
 * @returns {{binWidth: number, bins: {lo: number, hi: number, count: number}[],
 *   overflow: {lo: number, count: number} | null, total: number, dnf: number,
 *   median: number|null, q1: number|null, q3: number|null}}
 */
export function histogramModel(values, ev, { decimals = 2 } = {}) {
  const steps = ev.kind === 'fmc' ? FMC_BIN_STEPS : TIME_BIN_STEPS;
  const finite = [];
  let dnf = 0;
  for (const v of Array.from(values)) {
    if (typeof v === 'number' && v >= 0 && v < Infinity) finite.push(v);
    else dnf++;
  }
  const total = finite.length;
  if (total === 0) return { binWidth: steps[0], bins: [], overflow: null, total, dnf, median: null, q1: null, q3: null };
  finite.sort((a, b) => a - b);
  // The fence is at least the upper quartile, so the fastest result is always below it.
  const fence = valueRange(finite).hi;
  let end = total;
  while (finite[end - 1] > fence) end--;
  const width = binWidthFor(finite[0], finite[end - 1], steps);
  const first = Math.floor(finite[0] / width);
  const last = Math.floor(finite[end - 1] / width);
  const bins = [];
  for (let k = first; k <= last; k++) bins.push({ lo: k * width, hi: (k + 1) * width, count: 0 });
  for (let i = 0; i < end; i++) bins[Math.floor(finite[i] / width) - first].count++;
  const round = (v) => roundLikeAverage(v, ev, decimals);
  return {
    binWidth: width,
    bins,
    overflow: end < total ? { lo: fence, count: total - end } : null,
    total,
    dnf,
    median: round(quantile(finite, 0.5)),
    q1: round(quantile(finite, 0.25)),
    q3: round(quantile(finite, 0.75)),
  };
}

// ---- text -------------------------------------------------------------------------------------

/** The smallest difference between two results: 10 ms (1 ms with 3 decimals), or 1 move. */
function unitOf(ev, decimals) {
  return ev.kind === 'fmc' || decimals === 3 ? 1 : 10;
}

/** Largest multiple of `unit` that is <= value. */
const floorTo = (value, unit) => Math.floor(value / unit) * unit;

/** "14.00–14.49 s", "1:02.00–1:02.49" (no unit once it is minutes), "28 moves", "28–29 moves". */
function spanText(lo, top, ev, decimals) {
  if (ev.kind === 'fmc') return lo === top ? plural(lo, 'move') : `${lo}–${top} moves`;
  const text = `${formatTime(lo, decimals)}–${formatTime(top, decimals)}`;
  return top < 60000 ? `${text} s` : text;
}

/** "> 1:02.13" or "> 25.40 s" or "> 45 moves": the overflow bin. */
function overflowText(model, ev, decimals) {
  const lo = floorTo(model.overflow.lo, unitOf(ev, decimals));
  if (ev.kind === 'fmc') return `> ${plural(lo, 'move')}`;
  return `> ${formatTime(lo, decimals)}${lo < 60000 ? ' s' : ''}`;
}

/**
 * What bin `i` covers, as the user reads results: "14.00–14.49 s" (the last result that
 * fits is one hundredth below the next bin), "28 moves", and for i === bins.length the
 * overflow bin, "> 1:02.13". The last bin before an overflow ends at the fence.
 * @param {ReturnType<typeof histogramModel>} model
 * @param {number} i  0 .. bins.length (the overflow, when there is one)
 * @param {{kind: string}} ev
 * @param {2|3} [decimals=2]
 * @returns {string}
 */
export function binLabel(model, i, ev, decimals = 2) {
  if (i === model.bins.length && model.overflow) return overflowText(model, ev, decimals);
  const bin = model.bins[i];
  if (!bin) return '';
  const unit = unitOf(ev, decimals);
  let top = bin.hi - unit;
  if (model.overflow && i === model.bins.length - 1) top = Math.min(top, floorTo(model.overflow.lo, unit));
  return spanText(bin.lo, top, ev, decimals);
}

/**
 * Share of `count` in `total` for the tooltip and the table: "9.9%", "12%", "<0.1%".
 * A part that is not the whole never shows as 100%.
 * @param {number} count
 * @param {number} total
 * @returns {string}
 */
export function percentText(count, total) {
  if (!(count > 0 && total > 0)) return '0%';
  const percent = (100 * count) / total;
  if (percent < 0.05) return '<0.1%';
  const shown = Number(percent.toFixed(1));
  return `${count < total && shown === 100 ? 99.9 : shown}%`;
}

/** "123 solves (9.9%)" */
export function countText(count, total) {
  return `${plural(count, 'solve')} (${percentText(count, total)})`;
}

/**
 * The line above the histogram, as parts { label, value, valueFirst? } (the value is shown
 * in bold): "Median 14.01 · middle half 13.40–15.90 · 7 DNF not shown". The middle half
 * (lower to upper quartile) is left out when it is a single value, the DNF part when there
 * are none. Empty when no result is counted (only the DNF part is left).
 * @param {ReturnType<typeof histogramModel>} model
 * @param {{kind: string}} ev
 * @param {2|3} [decimals=2]
 * @returns {{label: string, value: string, valueFirst?: boolean}[]}
 */
export function distributionLine(model, ev, decimals = 2) {
  const average = (v) => formatValue(v, ev, { decimals, average: true });
  const parts = [];
  if (model.total > 0) {
    parts.push({ label: 'Median', value: average(model.median) });
    if (model.q1 !== model.q3) parts.push({ label: 'middle half', value: `${average(model.q1)}–${average(model.q3)}` });
  }
  if (model.dnf > 0) parts.push({ value: model.dnf.toLocaleString(), label: 'DNF not shown', valueFirst: true });
  return parts;
}

/** The parts of a line as plain text, joined with " · ". */
export function lineText(parts) {
  return parts.map((p) => (p.valueFirst ? `${p.value} ${p.label}` : `${p.label} ${p.value}`)).join(' · ');
}

/**
 * Text alternative for the histogram (the canvas's aria-label): how many results, the
 * fullest bin, the overflow bin and the DNFs left out.
 * @param {ReturnType<typeof histogramModel>} model
 * @param {{kind: string}} ev
 * @param {2|3} [decimals=2]
 * @returns {string}
 */
export function describeHistogram(model, ev, decimals = 2) {
  if (model.total === 0) {
    if (model.dnf === 0) return 'Distribution chart: no solves.';
    return model.dnf === 1 ? 'Distribution chart: the one solve is a DNF.' : `Distribution chart: all ${plural(model.dnf, 'solve')} are DNF.`;
  }
  let fullest = 0;
  model.bins.forEach((bin, i) => {
    if (bin.count > model.bins[fullest].count) fullest = i;
  });
  const parts = [
    `Distribution chart of ${plural(model.total, 'solve')}`,
    `the most in ${binLabel(model, fullest, ev, decimals)}: ${countText(model.bins[fullest].count, model.total)}`,
  ];
  if (model.overflow) {
    parts.push(`${plural(model.overflow.count, 'much slower solve')} grouped as ${overflowText(model, ev, decimals)}`);
  }
  if (model.dnf > 0) parts.push(`${model.dnf.toLocaleString()} DNF not shown`);
  return `${parts.join(', ')}.`;
}

/**
 * Nodes for a line of parts (see distributionLine()): values in <strong>, parts joined
 * with a muted " · ". A part with a `title` shows its label as an <abbr> (σ).
 * @param {{label: string, value: string, valueFirst?: boolean, title?: string}[]} parts
 * @returns {Node[]}
 */
export function lineNodes(parts) {
  return parts.flatMap((part, i) => {
    const label = part.title ? h('abbr', { title: part.title }, part.label) : part.label;
    const value = h('strong', null, part.value);
    return [
      i > 0 && h('span', { class: 'ex-sep', 'aria-hidden': 'true' }, ' · '),
      h('span', { class: 'ex-part' }, part.valueFirst ? [value, ' ', label] : [label, ' ', value]),
    ];
  });
}

// ---- drawing ------------------------------------------------------------------------------------

const FONT_PX = 12;
const PAD_TOP = 14; // room above the tallest bar
const AXIS_BOTTOM = 24; // room for the range labels
const PAD_RIGHT = 8;
const MAX_BAR = 24; // widest bar, CSS pixels
const BAR_GAP = 2; // space between neighbouring bars, at least
const RADIUS = 4; // rounded tops; the bars stay square at the baseline
const MIN_BAR = 2; // a bin with results never disappears
const MIN_WIDTH = 120;
const MIN_HEIGHT = 80;
// Grid labels every few bins: steps in bins.
const LABEL_EVERY = [1, 2, 5, 10, 20, 50, 100];

/** Bars of a model in drawing order: the bins, then the overflow bin (one empty slot later). */
function itemsOf(model) {
  const items = model.bins.map((bin, i) => ({ count: bin.count, slot: i }));
  if (model.overflow) items.push({ count: model.overflow.count, slot: model.bins.length + 1 });
  return items;
}

/** A bin edge on the axis: "14.50", whole seconds as "14" or "1:02", moves as "28". */
function edgeText(value, ev, labelStep) {
  if (ev.kind === 'fmc') return String(value);
  const text = formatTime(value, 2);
  return labelStep % 1000 === 0 ? text.replace(/\.00$/, '') : text;
}

/** Theme colors resolved through a probe element (color-mix() included) and the UI font. */
function readTheme(probe, host) {
  const color = (css) => {
    probe.style.color = css;
    return toCanvasColor(getComputedStyle(probe).color);
  };
  return {
    accent: color('var(--accent)'),
    // Toward the text color: lighter on dark themes, deeper on light ones.
    lifted: color('color-mix(in srgb, var(--accent) 68%, var(--fg))'),
    band: color('var(--panel-2)'),
    muted: color('var(--muted)'),
    border: color('var(--border)'),
    font: `${FONT_PX}px ${getComputedStyle(host).fontFamily || 'system-ui, sans-serif'}`,
  };
}

function barPath(g, x, y, w, height, r) {
  const radius = Math.min(r, w / 2, height);
  g.moveTo(x, y + height);
  g.lineTo(x, y + radius);
  g.arcTo(x, y, x + radius, y, radius);
  g.lineTo(x + w - radius, y);
  g.arcTo(x + w, y, x + w, y + radius, radius);
  g.lineTo(x + w, y + height);
  g.closePath();
}

/** Places `label` centered at cx within the canvas unless it overlaps a placed one. */
function placeLabel(g, placed, label, cx, width) {
  const half = g.measureText(label).width / 2;
  const x = Math.min(Math.max(cx, half), width - half);
  const left = x - half - 4;
  const right = x + half + 4;
  if (placed.some((p) => left < p.right && right > p.left)) return false;
  placed.push({ left, right, x, label });
  return true;
}

/**
 * Mount the histogram into `container`: a line with the median and the middle half, a
 * "Table" toggle, and the bars (or the table). Feed it with update(); it repaints on its
 * own after resizes, theme changes and device pixel ratio changes.
 *
 * Pointer hover, a tap, or the arrow keys while the plot has focus show a tooltip for a
 * bar ("14.00–14.49 s", then "123 solves (9.9%)") and lift that bar. Escape hides it and
 * calls `onEscape` (that key press must not also close the dialog).
 * @param {object} ctx  the app context (DESIGN.md 9.1); only ctx.settings is used
 * @param {HTMLElement} container  emptied and filled
 * @param {{onEscape?: () => void}} [options]
 * @returns {{ update(input: {values: ArrayLike<number>, ev: object, decimals: 2|3}): void,
 *   redraw(): void, focus(): void, destroy(): void }}
 */
export function mountHistogram(ctx, container, { onEscape } = {}) {
  const line = h('p', { class: 'hist-line' });
  const tableButton = h('button', { type: 'button', class: 'btn btn-sm btn-ghost hist-table-btn', 'aria-pressed': 'false' }, 'Table');
  const canvas = h('canvas', { class: 'hist-canvas', role: 'img', 'aria-label': 'Distribution chart' });
  const tipRange = h('span', { class: 'hist-tip-range' });
  const tipCount = h('strong', { class: 'hist-tip-count' });
  const tip = h('div', { class: 'hist-tip', hidden: true, 'aria-hidden': 'true' }, tipRange, tipCount);
  const plot = h(
    'div',
    {
      class: 'hist-plot',
      tabindex: '0',
      role: 'group',
      'aria-label': 'Distribution chart. Use the left and right arrow keys to read each bar.',
    },
    canvas,
    tip,
  );
  const table = h('table', { class: 'hist-table' });
  const tableWrap = h('div', { class: 'hist-table-wrap', hidden: true }, table);
  const empty = h('p', { class: 'hist-empty', hidden: true });
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite' });
  const probe = h('span', { class: 'hist-probe', 'aria-hidden': 'true' });
  const root = h('div', { class: 'hist' }, h('div', { class: 'hist-head' }, line, tableButton), plot, tableWrap, empty, live, probe);
  setChildren(container, root);

  let input = null;
  let model = null;
  let items = [];
  let showTable = false;
  let tableDirty = true;
  let active = null; // index into items, or null
  let byKeyboard = false;
  let touch = null; // a finger on the plot { id, x, y }, until it lifts
  let layout = null; // geometry of the last paint, for hit tests and the tooltip
  let theme = null;
  let size = { width: 0, height: 0 };
  let frame = 0;
  let destroyed = false;

  function update(next) {
    if (
      input &&
      model &&
      next.values === input.values &&
      next.ev === input.ev &&
      next.decimals === input.decimals
    ) return;
    input = next;
    model = histogramModel(next.values, next.ev, { decimals: next.decimals });
    items = itemsOf(model);
    // Other bins: an index would now point at a different range, and so would the last
    // announcement.
    active = null;
    tip.hidden = true;
    live.textContent = '';
    tableDirty = true;
    setChildren(line, lineNodes(distributionLine(model, next.ev, next.decimals)));
    canvas.setAttribute('aria-label', describeHistogram(model, next.ev, next.decimals));
    const none = model.total === 0;
    line.hidden = none;
    empty.hidden = !none;
    empty.textContent = model.dnf > 0 ? 'Every solve in this range is a DNF.' : 'No solves in this range.';
    tableButton.hidden = none;
    showView();
    schedule();
  }

  function showView() {
    const none = !model || model.total === 0;
    plot.hidden = none || showTable;
    tableWrap.hidden = none || !showTable;
    tableButton.setAttribute('aria-pressed', String(showTable));
    if (showTable && tableDirty && model) renderTable();
  }

  function renderTable() {
    tableDirty = false;
    const { ev, decimals } = input;
    const rows = items.map((item, i) =>
      h(
        'tr',
        null,
        h('th', { scope: 'row' }, binLabel(model, i, ev, decimals)),
        h('td', null, item.count.toLocaleString()),
        h('td', null, percentText(item.count, model.total)),
      ),
    );
    setChildren(
      table,
      h('caption', { class: 'sr-only' }, 'Solves in each range of results'),
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Range'), h('th', { scope: 'col' }, 'Solves'), h('th', { scope: 'col' }, '%'))),
      h('tbody', null, rows),
    );
  }

  tableButton.addEventListener('click', () => {
    showTable = !showTable;
    setActive(null);
    showView();
    schedule();
  });

  // ---- paint ----

  function paint() {
    layout = null;
    const { width, height } = size;
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.font = theme.font;

    const maxCount = Math.max(1, ...items.map((item) => item.count));
    const top = PAD_TOP;
    const bottom = height - AXIS_BOTTOM;
    const step = niceStep(maxCount, Math.max(1, Math.floor((bottom - top) / 36)));
    const yMax = Math.max(step, Math.ceil(maxCount / step) * step);
    const ticks = tickValues(0, yMax, step);
    const tickLabels = ticks.map((v) => v.toLocaleString());
    const labelWidth = Math.max(0, ...tickLabels.map((label) => g.measureText(label).width));
    const box = { left: Math.ceil(labelWidth) + 10, right: width - PAD_RIGHT, top, bottom };
    if (box.right - box.left < 40 || box.bottom - box.top < 30) return;
    const slots = model.bins.length + (model.overflow ? 2 : 0);
    const slot = (box.right - box.left) / slots;
    const barWidth = Math.max(1, Math.min(MAX_BAR, slot - BAR_GAP));
    const yOf = (v) => box.bottom - (v / yMax) * (box.bottom - box.top);

    // Grid: solid hairlines, counts on the left.
    g.lineWidth = 1;
    g.strokeStyle = theme.border;
    g.beginPath();
    for (const v of ticks) {
      const y = Math.round(yOf(v)) + 0.5;
      g.moveTo(box.left, y);
      g.lineTo(box.right, y);
    }
    g.stroke();
    g.fillStyle = theme.muted;
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    ticks.forEach((v, i) => g.fillText(tickLabels[i], box.left - 6, yOf(v)));

    const bars = items.map((item) => {
      const cx = box.left + (item.slot + 0.5) * slot;
      const x = Math.round(cx - barWidth / 2);
      const barHeight = item.count > 0 ? Math.max(MIN_BAR, box.bottom - yOf(item.count)) : 0;
      return { x, w: barWidth, top: box.bottom - barHeight, height: barHeight, cx, slotLeft: box.left + item.slot * slot };
    });
    if (active !== null) {
      g.fillStyle = theme.band;
      const { slotLeft } = bars[active];
      g.fillRect(slotLeft, box.top, slot, box.bottom - box.top);
    }
    g.fillStyle = theme.accent;
    g.beginPath();
    bars.forEach((bar, i) => {
      if (bar.height > 0 && i !== active) barPath(g, bar.x, bar.top, bar.w, bar.height, RADIUS);
    });
    g.fill();
    if (active !== null && bars[active].height > 0) {
      const bar = bars[active];
      g.fillStyle = theme.lifted;
      g.beginPath();
      barPath(g, bar.x, bar.top, bar.w, bar.height, RADIUS);
      g.fill();
    }
    drawEdges(g, box, slot, width, bars);
    layout = { box, slot, bars };
    placeTip();
  }

  // Bin edges under the bars, every few bins so the labels never touch; the overflow bin
  // gets its own label ("> 1:02.13") under its bar.
  function drawEdges(g, box, slot, width, bars) {
    const { ev, decimals } = input;
    const placed = [];
    g.fillStyle = theme.muted;
    g.textAlign = 'center';
    g.textBaseline = 'top';
    const y = box.bottom + 6;
    if (model.overflow) placeLabel(g, placed, binLabel(model, model.bins.length, ev, decimals), bars[bars.length - 1].cx, width);
    const firstEdge = Math.round(model.bins[0].lo / model.binWidth);
    const edges = model.bins.length + 1;
    const widest = Math.max(
      ...Array.from({ length: edges }, (_, j) => g.measureText(edgeText((firstEdge + j) * model.binWidth, ev, model.binWidth)).width),
    );
    const every = LABEL_EVERY.find((k) => k * slot >= widest + 12) ?? LABEL_EVERY[LABEL_EVERY.length - 1];
    for (let j = 0; j < edges; j++) {
      if ((firstEdge + j) % every !== 0) continue;
      placeLabel(g, placed, edgeText((firstEdge + j) * model.binWidth, ev, every * model.binWidth), box.left + j * slot, width);
    }
    for (const p of placed) g.fillText(p.label, p.x, y);
  }

  function run() {
    frame = 0;
    if (destroyed || !model || plot.hidden) return;
    // A freshly shown plot has no size yet; the ResizeObserver schedules the paint.
    if (size.width < MIN_WIDTH || size.height < MIN_HEIGHT) return;
    theme ??= readTheme(probe, root);
    paint();
  }

  function schedule() {
    if (!frame && !destroyed) frame = requestAnimationFrame(run);
  }

  // ---- tooltip and keyboard ----

  function placeTip() {
    if (active === null || !layout || !model) {
      tip.hidden = true;
      return;
    }
    const { ev, decimals } = input;
    tipRange.textContent = binLabel(model, active, ev, decimals);
    tipCount.textContent = countText(items[active].count, model.total);
    tip.hidden = false;
    const bar = layout.bars[active];
    const tipWidth = tip.offsetWidth;
    const tipHeight = tip.offsetHeight;
    let left = bar.cx - tipWidth / 2;
    let top = bar.top - tipHeight - 8;
    if (top < 0) {
      // A tall bar: beside it instead, on whichever side has room.
      top = layout.box.top;
      left = bar.x + bar.w + 8 + tipWidth <= size.width ? bar.x + bar.w + 8 : bar.x - 8 - tipWidth;
    }
    tip.style.left = `${Math.round(Math.min(Math.max(left, 0), Math.max(0, size.width - tipWidth)))}px`;
    tip.style.top = `${Math.round(Math.max(0, top))}px`;
  }

  function setActive(index) {
    const next = index === null || index < 0 || index >= items.length ? null : index;
    if (next === active) return;
    active = next;
    if (active === null) tip.hidden = true;
    schedule();
  }

  function itemAt(clientX) {
    if (!layout) return null;
    const x = clientX - canvas.getBoundingClientRect().left;
    const s = Math.floor((x - layout.box.left) / layout.slot);
    const index = items.findIndex((item) => item.slot === s);
    return index === -1 ? null : index;
  }

  function announce() {
    if (active === null || !model) return;
    live.textContent = `${binLabel(model, active, input.ev, input.decimals)}: ${countText(items[active].count, model.total)}`;
  }

  plot.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    byKeyboard = false;
    setActive(itemAt(e.clientX));
  });
  plot.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'touch' && !byKeyboard) setActive(null);
  });
  // A tap shows the bar's tooltip (touch has no hover); tapping it again hides it. Only a
  // tap counts, as on the progress chart: a finger that moves is scrolling the dialog.
  plot.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') touch = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  plot.addEventListener('pointerup', (e) => {
    if (!touch || e.pointerId !== touch.id) return;
    const moved = Math.hypot(e.clientX - touch.x, e.clientY - touch.y);
    touch = null;
    if (moved >= CLICK_SLOP) return;
    const index = itemAt(e.clientX);
    byKeyboard = false;
    setActive(index === active ? null : index);
  });
  // The browser sends this when it starts scrolling with the finger.
  plot.addEventListener('pointercancel', (e) => {
    if (touch && e.pointerId === touch.id) touch = null;
  });
  plot.addEventListener('focus', () => {
    let visible = true;
    try {
      visible = plot.matches(':focus-visible');
    } catch {
      // An old browser without :focus-visible: treat focus as keyboard focus.
    }
    if (!visible || active !== null || items.length === 0) return;
    byKeyboard = true;
    // Start at the fullest bin: the first thing worth reading.
    let fullest = 0;
    items.forEach((item, i) => {
      if (item.count > items[fullest].count) fullest = i;
    });
    setActive(fullest);
    announce();
  });
  plot.addEventListener('blur', () => {
    byKeyboard = false;
    setActive(null);
  });
  plot.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey || items.length === 0) return;
    const last = items.length - 1;
    let next;
    switch (e.key) {
      case 'ArrowRight':
        next = active === null ? 0 : Math.min(last, active + 1);
        break;
      case 'ArrowLeft':
        next = active === null ? last : Math.max(0, active - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = last;
        break;
      case 'Escape':
        if (active === null) return; // left to the dialog, which closes
        e.preventDefault();
        e.stopPropagation();
        onEscape?.();
        setActive(null);
        return;
      default:
        return;
    }
    e.preventDefault();
    byKeyboard = true;
    setActive(next);
    announce();
  });

  // ---- resize, pixel ratio, theme ----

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

  const offSettings = ctx.settings.on('change', ({ key }) => {
    if (!THEME_KEYS.includes(key)) return;
    theme = null;
    schedule();
  });

  return {
    update,
    redraw: schedule,
    focus() {
      if (!plot.hidden) plot.focus();
    },
    destroy() {
      destroyed = true;
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      dprQuery?.removeEventListener('change', onDprChange);
      offSettings();
      root.remove();
    },
  };
}
