// Statistics panel (#stats-panel: table, summary line, progress chart) and the one-line
// quick stats under the timer (#quick-stats), DESIGN.md 11.4.
//
// Every value is a button: singles open the solve, averages and means open their
// breakdown. Buttons are pooled by a stable key, so a re-render keeps keyboard focus and a
// closing dialog can hand focus back to the button that opened it.

import { h, setChildren } from '../util/dom.js';
import { logColumns } from '../events.js';
import { formatSolve, formatValue } from '../util/format.js';
import { solveValue } from '../stats.js';
import { mountChart } from './chart-view.js';
import { keepFocus } from './log-view.js';

const dash = () => h('span', { class: 'stat-none' }, '–');

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

/** "3/5 (60%)" */
function successText({ solved, total }) {
  return `${solved}/${total} (${total > 0 ? Math.round((100 * solved) / total) : 0}%)`;
}

/** Multi-Blind points: integers as they are, means with two decimals. */
function pointsText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '–';
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/**
 * Buttons reused across renders by key. One delegated click listener (`onClick`) runs the
 * action registered by the latest render, so stale closures never fire.
 */
function createButtonPool(className) {
  const buttons = new Map();
  const actions = new Map();
  let used = new Set();
  return {
    begin() {
      used = new Set();
    },
    get(key, text, label, action) {
      let button = buttons.get(key);
      if (!button) {
        button = h('button', { type: 'button', class: className, dataset: { focusKey: key } });
        buttons.set(key, button);
      }
      if (button.textContent !== text) button.textContent = text;
      button.setAttribute('aria-label', label);
      actions.set(key, action);
      used.add(key);
      return button;
    },
    end() {
      for (const key of [...buttons.keys()]) {
        if (used.has(key)) continue;
        buttons.delete(key);
        actions.delete(key);
      }
    },
    onClick(event) {
      const button = event.target.closest?.('button[data-focus-key]');
      const key = button?.dataset.focusKey;
      if (key !== undefined && buttons.get(key) === button) actions.get(key)?.();
    },
  };
}

function snapshot(ctx) {
  return {
    ev: ctx.view.event(),
    solves: ctx.view.solves(),
    stats: ctx.view.stats(),
    decimals: ctx.settings.get('decimals'),
    scope: ctx.settings.get('scope'),
  };
}

// ---- statistics table ------------------------------------------------------------------------

const statRow = (label, current, best) =>
  h('tr', null, h('th', { scope: 'row' }, label), h('td', null, current ?? dash()), h('td', null, best ?? dash()));

const infoRow = (label, content, className) =>
  h(
    'tr',
    { class: className },
    h('th', { scope: 'row' }, label),
    h('td', null, typeof content === 'string' ? h('span', { class: 'stat-text' }, content) : content),
  );

function timedTable(ctx, view, pool) {
  const { ev, solves, stats, decimals } = view;
  const last = solves.length - 1;
  const single = (value) => formatValue(value, ev, { decimals });
  const average = (value) => formatValue(value, ev, { decimals, average: true });
  const cell = (key, name, text, action) => pool.get(key, text, `${name}: ${text}`, action);

  const latest = solves[last];
  const bestSolve = stats.best ? solves[stats.best.index] : undefined;
  const rows = [
    statRow(
      'single',
      cell('single:current', 'current single', single(solveValue(latest, ev, decimals)), () => ctx.actions.openSolve(latest.id)),
      bestSolve && cell('single:best', 'best single', single(stats.best.value), () => ctx.actions.openSolve(bestSolve.id)),
    ),
  ];
  for (const { key, current, best, bestIndex } of stats.rows ?? []) {
    rows.push(
      statRow(
        key,
        current == null ? null : cell(`${key}:current`, `current ${key}`, average(current), () => ctx.actions.openAverage(key, last)),
        best == null ? null : cell(`${key}:best`, `best ${key}`, average(best), () => ctx.actions.openAverage(key, bestIndex)),
      ),
    );
  }
  if (ev.bld && stats.success) rows.push(infoRow('success', successText(stats.success), 'stats-success'));

  return h(
    'table',
    { class: 'stats-table' },
    h('thead', null, h('tr', null, h('td'), h('th', { scope: 'col' }, 'current'), h('th', { scope: 'col' }, 'best'))),
    h('tbody', null, rows),
  );
}

/** "42 solves (3 DNF) · mean 12.34 · σ 1.02" */
function summaryLine({ ev, stats, decimals }) {
  const average = (value) => formatValue(value, ev, { decimals, average: true });
  const parts = [plural(stats.count, 'solve')];
  if (stats.dnf > 0) parts.push(` (${stats.dnf.toLocaleString()} DNF)`);
  if (stats.mean != null) parts.push(' · mean ', average(stats.mean));
  if (stats.sd != null) parts.push(' · ', h('abbr', { title: 'standard deviation' }, 'σ'), ' ', average(stats.sd));
  return h('p', { class: 'stats-summary' }, parts);
}

function multiBlindTable(ctx, view, pool) {
  const { ev, solves, stats, decimals } = view;
  const bestSolve = stats.best ? solves[stats.best.index] : undefined;
  const bestText = bestSolve ? formatSolve(bestSolve, ev, decimals) : '';
  const points = stats.points ?? {};
  const rows = [
    infoRow(
      'best',
      bestSolve ? pool.get('mbld:best', bestText, `best result: ${bestText}`, () => ctx.actions.openSolve(bestSolve.id)) : dash(),
    ),
    infoRow('points', `best ${pointsText(points.best)} · mean ${pointsText(points.mean)}`),
  ];
  if (stats.success) rows.push(infoRow('success', successText(stats.success), 'stats-success'));
  rows.push(infoRow('attempts', stats.count.toLocaleString()));
  return h('table', { class: 'stats-table stats-mbld' }, h('tbody', null, rows));
}

function panelContent(ctx, view, pool) {
  if (view.solves.length === 0) {
    return h('p', { class: 'stats-empty' }, view.scope === 'all' ? 'No solves yet.' : 'No solves in this session yet.');
  }
  if (view.ev.kind === 'mbld') return multiBlindTable(ctx, view, pool);
  return [timedTable(ctx, view, pool), summaryLine(view)];
}

function mountPanel(ctx, panel) {
  const titleId = 'stats-panel-title';
  const body = h('div', { class: 'stats-body' });
  const chartHost = h('div', { class: 'stats-chart' });
  const pool = createButtonPool('stat-btn');

  panel.classList.add('stats-view');
  panel.setAttribute('aria-labelledby', titleId);
  setChildren(panel, h('h2', { class: 'panel-title', id: titleId }, 'Statistics'), body, chartHost);
  body.addEventListener('click', pool.onClick);
  const chart = mountChart(ctx, chartHost);

  return {
    render(view) {
      keepFocus(body, () => {
        pool.begin();
        setChildren(body, panelContent(ctx, view, pool));
        pool.end();
      });
    },
    destroy() {
      body.removeEventListener('click', pool.onClick);
      chart.destroy();
    },
  };
}

// ---- quick stats ---------------------------------------------------------------------------

function quickItem(key, content) {
  return h('span', { class: 'qs-item' }, h('span', { class: 'qs-key' }, key), ' ', content);
}

function quickAverage(ctx, view, pool, key) {
  const row = view.stats.rows?.find((r) => r.key === key);
  const value = row?.current ?? null;
  const text = formatValue(value, view.ev, { decimals: view.decimals, average: true });
  const last = view.solves.length - 1;
  return quickItem(
    key,
    value == null
      ? h('span', { class: 'qs-value' }, text)
      : pool.get(`quick:${key}`, text, `current ${key}: ${text}`, () => ctx.actions.openAverage(key, last)),
  );
}

function quickMultiBlind(ctx, view, pool) {
  const { ev, solves, stats, decimals } = view;
  const bestSolve = stats.best ? solves[stats.best.index] : undefined;
  const bestText = bestSolve ? formatSolve(bestSolve, ev, decimals) : '–';
  return [
    quickItem(
      'best',
      bestSolve
        ? pool.get('quick:best', bestText, `best result: ${bestText}`, () => ctx.actions.openSolve(bestSolve.id))
        : h('span', { class: 'qs-value' }, bestText),
    ),
    h('span', { class: 'qs-item' }, h('span', { class: 'qs-value' }, stats.count.toLocaleString()), ' ', h('span', { class: 'qs-key' }, stats.count === 1 ? 'attempt' : 'attempts')),
  ];
}

function quickLine(ctx, view, pool) {
  const items =
    view.ev.kind === 'mbld' ? quickMultiBlind(ctx, view, pool) : logColumns(view.ev).map((key) => quickAverage(ctx, view, pool, key));
  // The spaces only matter for copied text: the flex line lays the items out with a gap.
  const children = [];
  items.forEach((item, i) => {
    if (i > 0) children.push(' ', h('span', { class: 'qs-sep', 'aria-hidden': 'true' }, '·'), ' ');
    children.push(item);
  });
  return h('p', { class: 'qs-line' }, children);
}

function mountQuick(ctx, quick) {
  const pool = createButtonPool('qs-btn');
  quick.classList.add('quick-stats');
  // Taps here must never reach the timer's tap-and-hold handling.
  quick.setAttribute('data-no-timer', '');
  quick.addEventListener('click', pool.onClick);
  return {
    render(view) {
      keepFocus(quick, () => {
        pool.begin();
        setChildren(quick, quickLine(ctx, view, pool));
        pool.end();
      });
    },
    destroy() {
      quick.removeEventListener('click', pool.onClick);
    },
  };
}

/**
 * Render the statistics panel into #stats-panel and the quick stats into #quick-stats
 * (each when present on the page) and keep them current. Re-renders on the bus events
 * 'event', 'scope' and 'data' and when the 'decimals' setting changes; the chart inside
 * the panel (js/ui/chart-view.js) follows the same events on its own.
 * Single cells call ctx.actions.openSolve(id); average and mean cells call
 * ctx.actions.openAverage(key, endIndex) with endIndex an index into ctx.view.solves().
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {{ render: () => void, destroy: () => void }}
 */
export function mountStatsView(ctx) {
  const panelEl = document.getElementById('stats-panel');
  const quickEl = document.getElementById('quick-stats');
  if (!panelEl && !quickEl) throw new Error('mountStatsView: #stats-panel and #quick-stats are missing from the page');
  const parts = [panelEl && mountPanel(ctx, panelEl), quickEl && mountQuick(ctx, quickEl)].filter(Boolean);

  function render() {
    const view = snapshot(ctx);
    for (const part of parts) part.render(view);
  }

  // Several changes often arrive together (event + scope + data): render once for all.
  let queued = false;
  let destroyed = false;
  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (destroyed) return;
      try {
        render();
      } catch (err) {
        console.error('Statistics render failed', err);
      }
    });
  }

  const offs = [
    ctx.bus.on('event', schedule),
    ctx.bus.on('scope', schedule),
    ctx.bus.on('data', schedule),
    ctx.settings.on('change', ({ key }) => {
      if (key === 'decimals') schedule();
    }),
  ];

  render();

  return {
    render,
    destroy() {
      destroyed = true;
      offs.forEach((off) => off());
      for (const part of parts) part.destroy();
    },
  };
}
