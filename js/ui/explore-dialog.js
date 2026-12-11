// Explore dialog: a large view of the current event's times in three tabs.
//   Progress      the zoomable progress chart (js/ui/chart-view.js, variant 'full') and a
//                 card with the solve picked on it
//   Distribution  a histogram of the single results (js/ui/histogram.js)
//   Records       every new best single or average, newest first
// Opened through ctx.actions.openExplore(opts) (js/main.js). There is only ever one:
// opening it again reuses the open dialog (switches the tab, shows the window or solve).
//
// Progress and Distribution share one range of solves: all of them, the last 1,000 / 100 /
// 50 (a preset keeps following new solves), or a zoom made on the chart (clamped when
// solves disappear). Every index is an index into ctx.view.solves(), oldest first, and
// ranges { from, to } include both ends, as everywhere else.
//
// The dialog follows the data while it is open: 'data' keeps the tab, the range and the
// selected solve (by id, while it exists); 'event' and 'scope' start over with every solve
// and nothing selected. Closing it destroys the chart, the histogram and every listener.
// The helpers above the dialog itself are pure and tested in tests/explore.test.mjs.

import { h, setChildren } from '../util/dom.js';
import { openDialog } from './dialog.js';
import { toast } from './toast.js';
import { icon } from './icons.js';
import { mountChart } from './chart-view.js';
import { lineNodes, mountHistogram } from './histogram.js';
import { statSize } from '../events.js';
import { recordsOf, solveValue, summaryOf } from '../stats.js';
import { formatDate, formatSolve, formatTime, formatValue } from '../util/format.js';

const NOT_FOR_MBLD = 'Explore is not available for Multi-Blind.';

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

// ---- ranges ------------------------------------------------------------------------------------

/** The range presets, in the order shown. size null means every solve. */
export const RANGE_PRESETS = Object.freeze([
  Object.freeze({ id: 'all', size: null, label: 'All' }),
  Object.freeze({ id: 'last1000', size: 1000, label: 'Last 1,000' }),
  Object.freeze({ id: 'last100', size: 100, label: 'Last 100' }),
  Object.freeze({ id: 'last50', size: 50, label: 'Last 50' }),
]);

/** The range that shows every solve. */
export const ALL = Object.freeze({ kind: 'preset', id: 'all' });

/**
 * The presets offered for n solves: All, then each "Last k" with k < n (a preset as large
 * as the whole list would only repeat All).
 * @param {number} n  number of solves
 * @returns {{id: string, size: number|null, label: string}[]}
 */
export function rangePresets(n) {
  return RANGE_PRESETS.filter((preset) => preset.size === null || preset.size < n);
}

const isIndex = (i, n) => Number.isInteger(i) && i >= 0 && i < n;

/**
 * A zoom limited to n solves: both ends pulled inside 0 .. n - 1. null (every solve) when
 * it then covers all of them, keeps fewer than 2, or is not a range of whole numbers.
 * @param {{from: number, to: number} | null} range
 * @param {number} n
 * @returns {{from: number, to: number} | null}
 */
export function clampRange(range, n) {
  if (!range || !Number.isInteger(range.from) || !Number.isInteger(range.to) || !(n >= 2)) return null;
  const from = Math.max(0, Math.min(range.from, n - 1));
  const to = Math.max(0, Math.min(range.to, n - 1));
  if (to - from < 1 || (from === 0 && to === n - 1)) return null;
  return { from, to };
}

/**
 * The solves a range state shows out of n, or null for all of them. A preset "Last k" is
 * always the newest k, so it follows new solves; a zoom ({ kind: 'zoom', from, to }) is
 * clamped to the solves there are (clampRange).
 * @param {{kind: 'preset', id: string} | {kind: 'zoom', from: number, to: number}} state
 * @param {number} n
 * @returns {{from: number, to: number} | null}
 */
export function resolveRange(state, n) {
  if (state?.kind === 'zoom') return clampRange(state, n);
  const size = RANGE_PRESETS.find((preset) => preset.id === state?.id)?.size;
  return size && size < n ? { from: n - size, to: n - 1 } : null;
}

/**
 * The range that shows a window of solves (the solves of an average) with some of what
 * came before and after it: the window padded by max(5, a quarter of its size) solves on
 * each side, clamped to the n solves. null when that is every solve.
 * @param {{from: number, to: number}} window
 * @param {number} n
 * @returns {{from: number, to: number} | null}
 */
export function windowRange(window, n) {
  const pad = Math.max(5, Math.ceil((window.to - window.from + 1) / 4));
  return clampRange({ from: window.from - pad, to: window.to + pad }, n);
}

/** True for a window { from, to } of solves that exist among n. */
export function isWindow(window, n) {
  return Boolean(window) && isIndex(window.from, n) && isIndex(window.to, n) && window.from <= window.to;
}

/** "Solves 201–450": a range in solve numbers (1-based, as in the times list). */
export function rangeLabel(range) {
  return `Solves ${range.from + 1}–${range.to + 1}`;
}

function lastIndexOfId(solves, id) {
  for (let i = solves.length - 1; i >= 0; i--) if (solves[i].id === id) return i;
  return -1;
}

/**
 * A highlighted window follows its solves: `mark` remembers the id of its last solve and
 * its size, so a solve deleted before it shifts it and new solves after it change nothing.
 * null when that solve is gone or the window no longer fits.
 * @param {{endId: string, size: number} | null} mark
 * @param {readonly object[]} solves  ctx.view.solves()
 * @returns {{from: number, to: number} | null}
 */
export function followWindow(mark, solves) {
  if (!mark) return null;
  const to = lastIndexOfId(solves, mark.endId);
  const from = to - mark.size + 1;
  return to === -1 || from < 0 ? null : { from, to };
}

// ---- text --------------------------------------------------------------------------------------

/**
 * The summary line of a range, as parts for lineNodes() (js/ui/histogram.js): "250 solves ·
 * 7 DNF · best 9.87 · mean 14.20 · median 14.01 · σ 1.80", the values in bold. The DNF part
 * only when there are DNFs; best, mean, median and σ only when they exist.
 * @param {ReturnType<typeof summaryOf>} summary  summaryOf() of the range (js/stats.js)
 * @param {{kind: string}} ev  event from js/events.js
 * @param {2|3} [decimals=2]
 * @returns {{label: string, value: string, valueFirst?: boolean, title?: string}[]}
 */
export function summaryItems(summary, ev, decimals = 2) {
  const single = (v) => formatValue(v, ev, { decimals });
  const average = (v) => formatValue(v, ev, { decimals, average: true });
  const parts = [{ value: summary.count.toLocaleString(), label: summary.count === 1 ? 'solve' : 'solves', valueFirst: true }];
  if (summary.dnf > 0) parts.push({ value: summary.dnf.toLocaleString(), label: 'DNF', valueFirst: true });
  if (summary.best !== null) parts.push({ label: 'best', value: single(summary.best) });
  if (summary.mean !== null) parts.push({ label: 'mean', value: average(summary.mean) });
  if (summary.median !== null) parts.push({ label: 'median', value: average(summary.median) });
  if (summary.sd !== null) parts.push({ label: 'σ', value: average(summary.sd), title: 'Standard deviation' });
  return parts;
}

/**
 * The buttons of the selected solve's card: its result ('single'), then every tracked
 * statistic that has a value at that solve (the window ending there), e.g.
 * [{ key: 'single', text: '14.36' }, { key: 'ao5', text: '14.67' }, ...].
 * @param {readonly object[]} solves  ctx.view.solves()
 * @param {number} index
 * @param {object} ev  event from js/events.js
 * @param {{rolling?: Object<string, (number|null)[]>}} stats  ctx.view.stats()
 * @param {2|3} [decimals=2]
 * @returns {{key: string, text: string}[]}
 */
export function detailItems(solves, index, ev, stats, decimals = 2) {
  const solve = solves[index];
  if (!solve) return [];
  const items = [{ key: 'single', text: formatSolve(solve, ev, decimals) }];
  for (const key of ev.stats) {
    const value = stats?.rolling?.[key]?.[index];
    if (value != null) items.push({ key, text: formatValue(value, ev, { decimals, average: true }) });
  }
  return items;
}

const hasFinite = (values) => Array.isArray(values) && values.some((v) => Number.isFinite(v));

/**
 * What the Records tab offers: 'single', then each tracked statistic with at least one
 * value that is not DNF (otherwise it has no record).
 * @param {{stats: readonly string[]}} ev
 * @param {{rolling?: Object<string, (number|null)[]>}} stats  ctx.view.stats()
 * @returns {string[]}
 */
export function recordKeys(ev, stats) {
  return ['single', ...ev.stats.filter((key) => hasFinite(stats?.rolling?.[key]))];
}

/**
 * The Records list for 'single' or a statistic, newest first: each value better than every
 * earlier one (recordsOf() in js/stats.js), as
 *   { index, from, value, text: '14.36', change: '−0.21' (how much better than the record
 *     before it; 'first' for the first one), covers: 'Solve #1130' or 'Solves 1031–1130',
 *     date: the date of its last solve }
 * where index is the record's last solve and from its first.
 * @param {readonly object[]} solves  ctx.view.solves()
 * @param {object} ev  event from js/events.js
 * @param {string} key  'single' or an ev.stats key
 * @param {ArrayLike<number|null>} values  the single values, or ctx.view.stats().rolling[key]
 * @param {2|3} [decimals=2]
 * @returns {{index: number, from: number, value: number, text: string, change: string,
 *   covers: string, date: string}[]}
 */
export function recordRows(solves, ev, key, values, decimals = 2) {
  const average = key !== 'single';
  const size = average ? statSize(key) : 1;
  const format = (v) => formatValue(v, ev, { decimals, average });
  // The gain is a plain duration, not a result: both values already have WCA precision,
  // and the WCA rules of formatValue() would cut it again (a single of 10 minutes or more
  // drops its hundredths, so 20:00.00 -> 9:59.50 would read −10:00.00).
  const gain = (v) => (ev.kind === 'time' ? formatTime(v, decimals) : format(v));
  return recordsOf(values)
    .reverse()
    .map(({ index, value, previous }) => {
      const from = index - size + 1;
      return {
        index,
        from,
        value,
        text: format(value),
        change: previous === null ? 'first' : `−${gain(previous - value)}`,
        covers: size === 1 ? `Solve #${index + 1}` : `Solves ${from + 1}–${index + 1}`,
        date: formatDate(solves[index]?.d),
      };
    });
}

/**
 * The line above the Records list: "14 records · first 18.20 on Jun 3, 2026".
 * @param {ReturnType<typeof recordRows>} rows  newest first
 * @returns {string}
 */
export function recordsHeadline(rows) {
  if (rows.length === 0) return 'No records yet.';
  const first = rows[rows.length - 1];
  return `${plural(rows.length, 'record')} · first ${first.text} on ${first.date}`;
}

/** What a screen reader says for a Records row (the visible row is terse). */
function recordLabel(key, row) {
  const change = row.change === 'first' ? 'the first record' : `${row.change.slice(1)} better`;
  const covers = row.from === row.index ? `solve ${row.index + 1}` : `solves ${row.from + 1} to ${row.index + 1}`;
  return `${key} ${row.text}, ${change}, ${covers}, ${row.date}`;
}

// ---- the dialog -----------------------------------------------------------------------------

const TABS = Object.freeze([
  { id: 'progress', label: 'Progress' },
  { id: 'distribution', label: 'Distribution' },
  { id: 'records', label: 'Records' },
]);

let open = null; // { handle, cleanup } of the Explore dialog on screen
let lastId = 0;

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

const sameRange = (a, b) => a === b || (a != null && b != null && a.from === b.from && a.to === b.to);

/** Replaces the children of `el` only when they differ: moving a focused one drops focus. */
function syncChildren(el, nodes) {
  const kids = el.children;
  if (nodes.length !== kids.length || nodes.some((node, i) => kids[i] !== node)) el.replaceChildren(...nodes);
}

/** The open dialog on top (js/ui/dialog.js appends each dialog to <body> as it opens it). */
function topDialog() {
  return [...document.querySelectorAll('dialog')].filter((el) => el.open).at(-1) ?? null;
}

/**
 * Open the Explore dialog, or reuse the one already open: switch to `tab`, then show
 * `window` (padded, highlighted, its last solve selected) or select solve `index`.
 * Multi-Blind has no Explore view: a toast says so and nothing opens.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {{tab?: 'progress' | 'distribution' | 'records', index?: number | null,
 *          window?: {from: number, to: number} | null}} [opts]  indexes into ctx.view.solves()
 * @returns {{ el: HTMLDialogElement, body: HTMLElement, close: () => void,
 *             show: (opts?: object) => void } | null}  the same handle while it stays open
 */
export function openExploreDialog(ctx, opts = {}) {
  if (ctx.view.event().kind === 'mbld') {
    toast(NOT_FOR_MBLD);
    return null;
  }
  // One that is closing (its 'close' event still to come) cannot be reused.
  if (open && !open.handle.el.open) open.cleanup();
  open ??= createExplore(ctx);
  open.handle.show(opts ?? {});
  return open.handle;
}

function createExplore(ctx) {
  const uid = `ex-${++lastId}`;
  const state = {
    tab: 'progress',
    range: ALL, // { kind: 'preset', id } or { kind: 'zoom', from, to }
    selectedId: null, // the solve picked on the chart
    highlight: null, // { endId, size }: a window shown with "Show on chart"
    recordKey: 'single',
  };
  const dirty = { distribution: true, records: true };
  const offs = [];
  let memo = null;
  let pending = null; // 'data' | 'reset' while a refresh waits for the end of a bus event
  let escapeUsed = false;
  let escapeTimer = 0;
  let disposed = false;
  let chart = null;
  let histogram = null;
  // What the chart was last told (or reported), so it only hears about changes.
  const pushed = { range: undefined, selected: undefined, highlight: undefined };

  // ---- tabs and scope ----

  const tabList = h('div', { class: 'ex-tabs', role: 'tablist', 'aria-label': 'Explore views' });
  const tabs = new Map();
  const panels = new Map();
  for (const def of TABS) {
    const tab = h(
      'button',
      {
        type: 'button',
        role: 'tab',
        id: `${uid}-tab-${def.id}`,
        class: 'ex-tab',
        'aria-controls': `${uid}-panel-${def.id}`,
        'aria-selected': 'false',
        tabindex: '-1',
      },
      def.label,
    );
    tab.addEventListener('click', () => selectTab(def.id));
    tabList.append(tab);
    tabs.set(def.id, tab);
    panels.set(
      def.id,
      h('div', { role: 'tabpanel', id: `${uid}-panel-${def.id}`, class: `ex-panel ex-panel-${def.id}`, 'aria-labelledby': tab.id, hidden: true }),
    );
  }
  tabList.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const index = TABS.findIndex((def) => def.id === state.tab);
    const last = TABS.length - 1;
    const moves = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last };
    if (!Object.hasOwn(moves, e.key)) return;
    e.preventDefault();
    selectTab(TABS[moves[e.key]].id, { focus: true });
  });

  const sessionButton = h('button', { type: 'button', 'aria-pressed': 'false' });
  const allButton = h('button', { type: 'button', 'aria-pressed': 'false' }, 'All sessions');
  // Picking the scope on screen again would only start the view over.
  const pickScope = (scope) => {
    if (ctx.settings.get('scope') !== scope) ctx.actions.setScope(scope);
  };
  sessionButton.addEventListener('click', () => pickScope('session'));
  allButton.addEventListener('click', () => pickScope('all'));
  const scopeSeg = h('div', { class: 'seg ex-scope', role: 'group', 'aria-label': 'Solves to explore' }, sessionButton, allButton);

  // ---- range row and summary (shared by Progress and Distribution) ----

  const presetButtons = new Map();
  for (const preset of RANGE_PRESETS) {
    const button = h('button', { type: 'button', 'aria-pressed': 'false' }, preset.label);
    button.addEventListener('click', () => pickRange({ kind: 'preset', id: preset.id }));
    presetButtons.set(preset.id, button);
  }
  const presetSeg = h('div', { class: 'seg ex-presets', role: 'group', 'aria-label': 'Solves to include' }, [...presetButtons.values()]);
  const zoomLabel = h('span', { class: 'ex-zoom-label' });
  const resetButton = h('button', { type: 'button', class: 'btn btn-sm btn-ghost' }, 'Reset zoom');
  resetButton.addEventListener('click', () => {
    pickRange(ALL);
    // The button is gone now: keep focus nearby.
    if (!presetSeg.hidden) presetButtons.get('all').focus();
    else if (state.tab === 'progress') focusChart();
    else histogram.focus();
  });
  const zoomBox = h('div', { class: 'ex-zoom' }, zoomLabel, resetButton);
  const rangeRow = h('div', { class: 'ex-range' }, presetSeg, zoomBox);
  const summary = h('p', { class: 'ex-summary' });
  const scoped = h('div', { class: 'ex-scoped' }, rangeRow, summary);

  // ---- Progress: the chart and the selected solve ----

  const chartHost = h('div', { class: 'ex-chart' });
  const cardTitle = h('h3', { class: 'ex-card-title', id: `${uid}-card` });
  const cardClose = h('button', { type: 'button', class: 'icon-btn ex-card-close', 'aria-label': 'Close the solve details' }, icon('x', { size: 18 }));
  const cardList = h('ul', { class: 'ex-card-list', role: 'list' });
  const card = h(
    'section',
    { class: 'ex-card', 'aria-labelledby': cardTitle.id, hidden: true },
    h('div', { class: 'ex-card-head' }, cardTitle, cardClose),
    cardList,
  );
  const cardHint = h('p', { class: 'ex-card-hint' }, 'Click or tap a point on the chart to see that solve here.');
  const progressBody = h('div', { class: 'ex-progress' }, chartHost, h('div', { class: 'ex-side' }, card, cardHint));
  const progressEmpty = h('p', { class: 'ex-empty', hidden: true });
  panels.get('progress').append(progressBody, progressEmpty);

  const cardButtons = new Map(); // stat key -> { li, valueEl }
  function cardItem(key, text) {
    let item = cardButtons.get(key);
    if (!item) {
      const valueEl = h('span', { class: 'ex-card-value' });
      const button = h('button', { type: 'button', class: 'ex-card-btn', dataset: { key } }, h('span', { class: 'ex-card-key' }, key), valueEl);
      item = { li: h('li', null, button), valueEl };
      cardButtons.set(key, item);
    }
    setText(item.valueEl, text);
    return item.li;
  }
  cardList.addEventListener('click', (e) => {
    const button = e.target.closest?.('button[data-key]');
    if (!button || !cardList.contains(button)) return;
    const solves = ctx.view.solves();
    const index = lastIndexOfId(solves, state.selectedId);
    if (index === -1) return;
    if (button.dataset.key === 'single') ctx.actions.openSolve(solves[index].id);
    else ctx.actions.openAverage(button.dataset.key, index);
    watchDialogOnTop();
  });
  cardClose.addEventListener('click', () => {
    // The chart first, so the focus that leaves the hidden card finds no selection there.
    chart.setSelected(null);
    select(null);
    focusChart();
  });

  // ---- Distribution ----

  const histHost = h('div', { class: 'ex-hist' });
  panels.get('distribution').append(histHost);

  // ---- Records ----

  const chips = h('div', { class: 'ex-chips', role: 'radiogroup', 'aria-label': 'Records of' });
  const recordsHead = h('p', { class: 'ex-records-head' });
  const recordsList = h('ul', { class: 'ex-records-list', role: 'list' });
  panels.get('records').append(chips, recordsHead, recordsList);

  const chipButtons = new Map(); // key -> button
  function chip(key) {
    let button = chipButtons.get(key);
    if (!button) {
      button = h('button', { type: 'button', role: 'radio', class: 'ex-chip', 'aria-checked': 'false', tabindex: '-1', dataset: { key } }, key);
      chipButtons.set(key, button);
    }
    const checked = key === state.recordKey;
    button.setAttribute('aria-checked', String(checked));
    button.tabIndex = checked ? 0 : -1;
    return button;
  }
  chips.addEventListener('click', (e) => {
    const button = e.target.closest?.('button[data-key]');
    if (button && chips.contains(button)) pickRecords(button.dataset.key);
  });
  // A radio group: the arrow keys move the choice (and focus) along the chips.
  chips.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const keys = [...chips.children].map((button) => button.dataset.key);
    const i = keys.indexOf(state.recordKey);
    const moves = {
      ArrowRight: (i + 1) % keys.length,
      ArrowDown: (i + 1) % keys.length,
      ArrowLeft: (i - 1 + keys.length) % keys.length,
      ArrowUp: (i - 1 + keys.length) % keys.length,
      Home: 0,
      End: keys.length - 1,
    };
    if (!Object.hasOwn(moves, e.key) || keys.length === 0) return;
    e.preventDefault();
    pickRecords(keys[moves[e.key]]);
    chipButtons.get(state.recordKey)?.focus();
  });

  const recordItems = new Map(); // `${key}:${index}` -> list item parts
  function recordItem(key, row) {
    const id = `${key}:${row.index}`;
    let item = recordItems.get(id);
    if (!item) {
      const value = h('span', { class: 'ex-record-value' });
      const change = h('span', { class: 'ex-record-change' });
      const covers = h('span', { class: 'ex-record-covers' });
      const date = h('span', { class: 'ex-record-date' });
      const button = h('button', { type: 'button', class: 'ex-record', dataset: { key, index: String(row.index) } }, value, change, covers, date);
      item = { li: h('li', null, button), button, value, change, covers, date };
      recordItems.set(id, item);
    }
    setText(item.value, row.text);
    setText(item.change, row.change);
    setText(item.covers, row.covers);
    setText(item.date, row.date);
    item.button.setAttribute('aria-label', recordLabel(key, row));
    return item.li;
  }
  recordsList.addEventListener('click', (e) => {
    const button = e.target.closest?.('button[data-index]');
    if (!button || !recordsList.contains(button)) return;
    const index = Number(button.dataset.index);
    const solve = ctx.view.solves()[index];
    if (!solve) return;
    if (button.dataset.key === 'single') ctx.actions.openSolve(solve.id);
    else ctx.actions.openAverage(button.dataset.key, index);
    watchDialogOnTop();
  });

  // ---- open ----

  // Subscribed before the chart mounts, so a refresh is already waiting when the chart
  // reacts to the same event (see onSelect / onRangeChange).
  offs.push(
    ctx.bus.on('data', () => refreshSoon('data')),
    ctx.bus.on('event', () => refreshSoon('reset')),
    ctx.bus.on('scope', () => refreshSoon('reset')),
  );

  const view = h('div', { class: 'ex-view' }, h('div', { class: 'ex-bar' }, tabList, scopeSeg), [...panels.values()]);
  const dialog = openDialog({
    title: titleFor(ctx.view.event()),
    body: view,
    size: 'full',
    className: 'explore-dlg',
    onClose: cleanup,
  });
  const titleEl = dialog.el.querySelector('.dlg-title');
  // A chart that cleared its selection on Escape has used that key press. It also cancels
  // the key's default action, which keeps the dialog open; this covers a browser that
  // still sends 'cancel'.
  dialog.el.addEventListener('cancel', (e) => {
    if (escapeUsed) e.preventDefault();
  });

  chart = mountChart(ctx, chartHost, { variant: 'full', onSelect, onRangeChange });
  histogram = mountHistogram(ctx, histHost, { onEscape: markEscapeUsed });

  const handle = { el: dialog.el, body: dialog.body, close: () => dialog.close(), show };
  const self = { handle, cleanup };

  // ---- state ----

  function titleFor(ev) {
    return `Explore · ${ev.name}`;
  }

  function snapshot() {
    const ev = ctx.view.event();
    const solves = ctx.view.solves();
    const decimals = ctx.settings.get('decimals');
    // ctx.view.solves() is a new array after every change, so it stamps the data version.
    if (!memo || memo.solves !== solves || memo.ev !== ev || memo.decimals !== decimals) {
      memo = { solves, ev, decimals, singles: Float64Array.from(solves, (s) => solveValue(s, ev, decimals)), ranged: null };
    }
    return { ev, solves, decimals, n: solves.length, stats: ctx.view.stats(), singles: memo.singles };
  }

  /** The single values of a range; the same array while the range stays (the histogram memoizes on it). */
  function rangeValues(snap, range) {
    if (!range) return snap.singles;
    const key = `${range.from}-${range.to}`;
    if (memo.ranged?.key !== key) memo.ranged = { key, values: snap.singles.subarray(range.from, range.to + 1) };
    return memo.ranged.values;
  }

  function drawable(snap) {
    return snap.n >= 2 && snap.singles.some((v) => v !== Infinity);
  }

  function show({ tab = 'progress', index = null, window = null } = {}) {
    if (disposed) return;
    const { solves, n } = snapshot();
    let toChart = false;
    if (isWindow(window, n)) {
      const range = windowRange(window, n);
      state.range = range ? { kind: 'zoom', ...range } : ALL;
      state.highlight = { endId: solves[window.to].id, size: window.to - window.from + 1 };
      state.selectedId = solves[window.to].id;
      toChart = true;
    } else if (isIndex(index, n)) {
      state.selectedId = solves[index].id;
      state.highlight = null;
      const range = resolveRange(state.range, n);
      if (range && (index < range.from || index > range.to)) state.range = ALL;
      toChart = true;
    }
    selectTab(tab, { render: false });
    render({ force: true });
    if (toChart && state.tab === 'progress' && !progressBody.hidden) focusChart();
    else tabs.get(state.tab).focus();
  }

  // A chart mounted a moment ago shows itself at its first paint, in the next frame.
  function focusChart() {
    chart.focus();
    if (chartHost.contains(document.activeElement)) return;
    requestAnimationFrame(() => {
      if (!disposed && !progressBody.hidden) chart.focus();
    });
  }

  // Somewhere for focus to go when what had it disappears: the chart, or the open tab.
  function keepFocus() {
    if (state.tab === 'progress' && !progressBody.hidden) focusChart();
    else tabs.get(state.tab).focus();
  }

  // A solve or an average opened from here gives focus back, as it closes, to the button that
  // opened it. If that button went away meanwhile (deleting the selected solve hides the
  // card), focus would drop out of the dialog: keep it inside.
  function watchDialogOnTop() {
    const top = topDialog();
    if (top && top !== dialog.el) top.addEventListener('close', onDialogOnTopClosed, { once: true });
  }

  function onDialogOnTopClosed() {
    // js/ui/dialog.js has removed that dialog by now (its listener came first).
    if (disposed) return;
    if (topDialog() !== dialog.el) watchDialogOnTop(); // another one is still above this one
    else if (!dialog.el.contains(document.activeElement)) keepFocus();
  }

  function selectTab(id, { focus = false, render: andRender = true } = {}) {
    state.tab = TABS.some((def) => def.id === id) ? id : 'progress';
    for (const [tabId, tab] of tabs) {
      const selected = tabId === state.tab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels.get(tabId).hidden = !selected;
    }
    // The range row and the summary sit at the top of the tab they apply to.
    if (state.tab !== 'records') panels.get(state.tab).prepend(scoped);
    if (focus) tabs.get(state.tab).focus();
    if (andRender) {
      const snap = snapshot();
      renderTab(snap, resolveRange(state.range, snap.n));
    }
  }

  function pickRange(range) {
    state.range = range;
    render();
  }

  function pickRecords(key) {
    if (key === state.recordKey) return;
    state.recordKey = key;
    renderRecords(snapshot());
  }

  function select(index) {
    const snap = snapshot();
    const solve = isIndex(index, snap.n) ? snap.solves[index] : null;
    state.selectedId = solve ? solve.id : null;
    pushed.selected = solve ? index : null;
    renderCard(snap, solve ? index : -1);
  }

  // The chart picked a solve (a click, the arrow keys) or dropped it (Escape).
  function onSelect(index) {
    if (pending !== null || disposed) return; // the chart reacting to a data change: refresh() decides
    if (index === null) markEscapeUsed();
    select(index);
  }

  // The chart zoomed (a drag, Ctrl + wheel, + / -) or went back to every solve.
  function onRangeChange(range) {
    if (pending !== null || disposed) return;
    const clamped = range ? clampRange(range, ctx.view.solves().length) : null;
    state.range = clamped ? { kind: 'zoom', ...clamped } : ALL;
    pushed.range = clamped;
    render();
  }

  function markEscapeUsed() {
    escapeUsed = true;
    clearTimeout(escapeTimer);
    escapeTimer = setTimeout(() => {
      escapeUsed = false;
    }, 0);
  }

  // Bus events: refresh once the event has reached everyone (the chart included), so
  // whatever the chart did about it, the dialog's state is what it ends up showing.
  function refreshSoon(kind) {
    if (pending === null) queueMicrotask(refresh);
    if (pending !== 'reset') pending = kind;
  }

  function refresh() {
    const kind = pending;
    pending = null;
    if (disposed) return;
    if (ctx.view.event().kind === 'mbld') {
      toast(NOT_FOR_MBLD);
      dialog.close();
      return;
    }
    if (kind === 'reset') {
      state.range = ALL;
      state.selectedId = null;
      state.highlight = null;
    }
    render({ force: true });
  }

  function pushToChart(range, selected, highlight, force) {
    if (force || !sameRange(pushed.range, range)) chart.setRange(range);
    if (force || pushed.selected !== selected) chart.setSelected(selected);
    if (force || !sameRange(pushed.highlight, highlight)) chart.setHighlight(highlight);
    Object.assign(pushed, { range, selected, highlight });
  }

  // ---- render ----

  function render({ force = false } = {}) {
    if (disposed) return;
    const snap = snapshot();
    const { solves, n } = snap;
    if (state.range.kind === 'preset' && !rangePresets(n).some((preset) => preset.id === state.range.id)) state.range = ALL;
    const range = resolveRange(state.range, n);
    if (!range) state.range = ALL;
    let selected = state.selectedId === null ? -1 : lastIndexOfId(solves, state.selectedId);
    if (selected !== -1 && range && (selected < range.from || selected > range.to)) selected = -1;
    if (selected === -1) state.selectedId = null;
    const highlight = followWindow(state.highlight, solves);
    if (!highlight) state.highlight = null;
    pushToChart(range, selected === -1 ? null : selected, highlight, force);

    setText(titleEl, titleFor(snap.ev));
    renderScope();
    renderRange(n, range);
    renderSummary(snap, range);
    const canDraw = drawable(snap);
    progressBody.hidden = !canDraw;
    progressEmpty.hidden = canDraw;
    setText(
      progressEmpty,
      snap.n < 2 ? 'Do at least 2 solves to see your progress here.' : 'Every solve here is a DNF, so there is nothing to draw yet.',
    );
    renderCard(snap, selected);
    dirty.distribution = true;
    dirty.records = true;
    renderTab(snap, range);
  }

  function renderTab(snap, range) {
    if (state.tab === 'distribution' && dirty.distribution) {
      dirty.distribution = false;
      histogram.update({ values: rangeValues(snap, range), ev: snap.ev, decimals: snap.decimals });
    } else if (state.tab === 'records' && dirty.records) {
      renderRecords(snap);
    }
  }

  function renderScope() {
    const all = ctx.settings.get('scope') === 'all';
    setText(sessionButton, `Session ${ctx.state.session ?? 1}`);
    sessionButton.setAttribute('aria-pressed', String(!all));
    allButton.setAttribute('aria-pressed', String(all));
  }

  function renderRange(n, range) {
    const offered = rangePresets(n);
    for (const preset of RANGE_PRESETS) {
      const button = presetButtons.get(preset.id);
      button.hidden = !offered.includes(preset);
      button.setAttribute('aria-pressed', String(state.range.kind === 'preset' && state.range.id === preset.id));
    }
    // "All" alone is no choice.
    presetSeg.hidden = offered.length < 2;
    zoomBox.hidden = state.range.kind !== 'zoom';
    if (range) setText(zoomLabel, rangeLabel(range));
    rangeRow.hidden = presetSeg.hidden && zoomBox.hidden;
  }

  function renderSummary(snap, range) {
    summary.hidden = snap.n === 0;
    if (snap.n === 0) return;
    const values = rangeValues(snap, range);
    setChildren(summary, lineNodes(summaryItems(summaryOf(values, snap.ev, { decimals: snap.decimals }), snap.ev, snap.decimals)));
  }

  function renderCard(snap, selected) {
    const solve = selected >= 0 ? snap.solves[selected] : null;
    // A button of the card that has focus would lose it as the card hides.
    const refocus = !solve && !card.hidden && card.contains(document.activeElement);
    card.hidden = !solve;
    cardHint.hidden = Boolean(solve);
    if (refocus) keepFocus();
    if (!solve) return;
    setText(cardTitle, `Solve #${selected + 1} · ${formatDate(solve.d)}`);
    const items = detailItems(snap.solves, selected, snap.ev, snap.stats, snap.decimals);
    syncChildren(
      cardList,
      items.map(({ key, text }) => cardItem(key, text)),
    );
  }

  function renderRecords(snap) {
    dirty.records = false;
    const keys = recordKeys(snap.ev, snap.stats);
    if (!keys.includes(state.recordKey)) state.recordKey = 'single';
    syncChildren(
      chips,
      keys.map((key) => chip(key)),
    );
    const key = state.recordKey;
    const values = key === 'single' ? snap.singles : (snap.stats?.rolling?.[key] ?? []);
    const rows = recordRows(snap.solves, snap.ev, key, values, snap.decimals);
    setText(recordsHead, recordsHeadline(rows));
    const used = new Set(rows.map((row) => `${key}:${row.index}`));
    for (const id of [...recordItems.keys()]) if (!used.has(id)) recordItems.delete(id);
    syncChildren(
      recordsList,
      rows.map((row) => recordItem(key, row)),
    );
    recordsList.hidden = rows.length === 0;
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    clearTimeout(escapeTimer);
    offs.forEach((off) => off());
    chart?.destroy();
    histogram?.destroy();
    if (open === self) open = null;
  }

  return self;
}
