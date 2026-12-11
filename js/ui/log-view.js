// Times list in #log-panel (DESIGN.md 11.4): newest first, the result plus two rolling
// statistics per row, personal-best markers (all-time, whatever the scope), and paging
// ("Show more").
//
// Rows are keyed by solve id and patched in place. A data change (a new solve, a sync
// merge, a penalty edit) only touches what changed, and keyboard focus survives it, including
// the focus a closing dialog hands back to the row that opened it.

import { h, setChildren } from '../util/dom.js';
import { icon } from './icons.js';
import { logColumns } from '../events.js';
import { formatSolve, formatValue } from '../util/format.js';
import { solveValue, isMbldDnf, mbldPoints, compareMbld } from '../stats.js';

const FIRST_PAGE = 100;
const PAGE = 200;
const POINTS = 'points';

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

/**
 * Flags the solves that set a new personal best within `solves`: a result strictly better
 * than every earlier one. The first result only establishes the record and is not flagged
 * (the same rule as personalBests() in js/stats.js). DNFs are never flagged; Multi-Blind
 * attempts are ranked with compareMbld().
 * @param {object[]} solves  live solves, oldest first
 * @param {object} ev  event from js/events.js
 * @param {2|3} [decimals=2]
 * @returns {Uint8Array} 1 at the index of every personal best, else 0
 */
export function personalBestFlags(solves, ev, decimals = 2) {
  return ev.kind === 'mbld' ? multiBlindBestFlags(solves) : valueBestFlags(solves, ev, decimals);
}

function valueBestFlags(solves, ev, decimals) {
  const flags = new Uint8Array(solves.length);
  let record = Infinity;
  for (let i = 0; i < solves.length; i++) {
    const value = solveValue(solves[i], ev, decimals);
    if (value >= record) continue;
    if (record !== Infinity) flags[i] = 1;
    record = value;
  }
  return flags;
}

function multiBlindBestFlags(solves) {
  const flags = new Uint8Array(solves.length);
  let record = null;
  solves.forEach((solve, i) => {
    if (isMbldDnf(solve)) return;
    if (record !== null && compareMbld(solve, record) >= 0) return;
    if (record !== null) flags[i] = 1;
    record = solve;
  });
  return flags;
}

/**
 * Runs `update` (which may move or replace elements inside `root`) and then puts keyboard
 * focus back on the element with the same `data-focus-key`, if focus was inside `root`
 * and got lost.
 * @param {HTMLElement} root
 * @param {() => void} update
 */
export function keepFocus(root, update) {
  const active = document.activeElement;
  const key = active instanceof HTMLElement && root.contains(active) ? active.dataset.focusKey : undefined;
  update();
  if (key === undefined || (active.isConnected && document.activeElement === active)) return;
  for (const el of root.querySelectorAll('[data-focus-key]')) {
    if (el.dataset.focusKey === key) {
      el.focus({ preventScroll: true });
      return;
    }
  }
}

function resultLabel(ev) {
  if (ev.kind === 'fmc') return 'moves';
  return ev.kind === 'mbld' ? 'result' : 'time';
}

function startHint(ev, inputMode) {
  if (ev.kind === 'fmc') return 'Type your move count and press Enter.';
  if (inputMode === 'typing') {
    return ev.kind === 'mbld' ? 'Type a result like 8/9 54:12 and press Enter.' : 'Type a time like 12.34 and press Enter.';
  }
  return 'Press space – or tap and hold the timer – to start.';
}

function scopeText(ctx) {
  return ctx.settings.get('scope') === 'all' ? 'All sessions' : `Session ${ctx.state.session ?? 1}`;
}

/**
 * Render the times list into #log-panel and keep it current. Re-renders on the bus events
 * 'event' and 'scope' (back to the first page, scrolled to the top) and 'data', and when
 * the 'decimals' or 'inputMode' setting changes. Clicking a row (or Enter on its button)
 * calls ctx.actions.openSolve(id); ArrowUp / ArrowDown move between rows.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {{ render: () => void, destroy: () => void }}
 */
export function mountLogView(ctx) {
  const panel = document.getElementById('log-panel');
  if (!panel) throw new Error('mountLogView: #log-panel is missing from the page');

  const titleId = 'log-panel-title';
  const count = h('span', { class: 'log-count' });
  const scope = h('span', { class: 'log-scope' });
  const headRow = h('tr');
  const tbody = h('tbody');
  const table = h('table', { class: 'log-table', 'aria-label': 'Times, newest first' }, h('thead', null, headRow), tbody);
  const more = h('button', { type: 'button', class: 'btn btn-ghost btn-sm log-more' });
  const scroller = h('div', { class: 'log-scroll' }, table, more);
  const emptyTitle = h('strong', { class: 'log-empty-title' });
  const emptyHint = h('span', null);
  const empty = h('div', { class: 'log-empty', hidden: true }, emptyTitle, ' ', emptyHint);

  panel.classList.add('log-view');
  panel.setAttribute('aria-labelledby', titleId);
  setChildren(
    panel,
    h('header', { class: 'log-head' }, h('h2', { class: 'panel-title', id: titleId }, 'Times ', count), scope),
    scroller,
    empty,
  );

  const commentIcon = icon('comment', { size: 12, className: 'log-note' });
  const rows = new Map(); // solve id -> row parts
  let layout = '';
  let columns = [];
  let limit = FIRST_PAGE;
  let numberDigits = 0;
  let pbMemo = null;

  // Ids of the solves that set an all-time record when they were done. Judged over every
  // session, like the "New personal best" toast, so a session best is not marked as a
  // personal best. The store hands out a new solve list after every change, so the list
  // itself is the version stamp.
  function personalBestIds(view) {
    if (!pbMemo || pbMemo.all !== view.all || pbMemo.ev !== view.ev || pbMemo.decimals !== view.decimals) {
      const flags = personalBestFlags(view.all, view.ev, view.decimals);
      const ids = new Set();
      flags.forEach((flag, i) => {
        if (flag === 1) ids.add(view.all[i].id);
      });
      pbMemo = { all: view.all, ev: view.ev, decimals: view.decimals, ids };
    }
    return pbMemo.ids;
  }

  // The # column is as wide as the largest number shown (see .log-n in css/panels.css).
  // At least 3 digits, so it only grows at 1,000 and 10,000 solves.
  function sizeNumberColumn(total) {
    const digits = Math.max(3, String(total).length);
    if (digits === numberDigits) return;
    numberDigits = digits;
    table.style.setProperty('--log-n-digits', String(digits));
  }

  function applyLayout(ev) {
    const keys = ev.kind === 'mbld' ? [POINTS] : logColumns(ev);
    const next = `${ev.id}|${keys.join(',')}`;
    if (next === layout) return;
    layout = next;
    columns = keys;
    rows.clear();
    tbody.replaceChildren();
    setChildren(
      headRow,
      h('th', { scope: 'col', class: 'log-n' }, h('span', { 'aria-hidden': 'true' }, '#'), h('span', { class: 'sr-only' }, 'Number')),
      h('th', { scope: 'col', class: 'log-result' }, resultLabel(ev)),
      keys.map((key) => h('th', { scope: 'col', class: 'log-stat' }, key)),
    );
  }

  function createRow(id) {
    const num = h('th', { scope: 'row', class: 'log-n' });
    const text = h('span', { class: 'log-time' });
    const pbNote = h('span', { class: 'sr-only', hidden: true }, ', personal best');
    const button = h('button', { type: 'button', class: 'log-open', dataset: { focusKey: id } }, text, pbNote);
    const cells = columns.map(() => h('td', { class: 'log-stat' }));
    const tr = h('tr', { dataset: { id } }, num, h('td', { class: 'log-result' }, button), cells);
    return { tr, num, button, text, pbNote, cells, note: null };
  }

  function setComment(row, comment) {
    if (comment && !row.note) row.note = row.button.appendChild(commentIcon.cloneNode(true));
    else if (!comment && row.note) {
      row.note.remove();
      row.note = null;
    }
    // The comment doubles as the button's description (tooltip, screen readers).
    if (comment) row.button.title = comment;
    else row.button.removeAttribute('title');
  }

  function statText(view, series, column, i) {
    if (columns[column] === POINTS) {
      const solve = view.solves[i];
      return isMbldDnf(solve) ? '' : String(mbldPoints(solve));
    }
    const value = series[column]?.[i];
    return value == null ? '' : formatValue(value, view.ev, { decimals: view.decimals, average: true });
  }

  function fillRow(row, i, view, series, pbIds) {
    const solve = view.solves[i];
    setText(row.num, String(i + 1));
    setText(row.text, formatSolve(solve, view.ev, view.decimals));
    const pb = pbIds.has(solve.id);
    row.tr.classList.toggle('is-pb', pb);
    row.pbNote.hidden = !pb;
    setComment(row, solve.c ?? '');
    row.cells.forEach((cell, column) => setText(cell, statText(view, series, column, i)));
  }

  function syncRows(view, shown) {
    const { solves } = view;
    const last = solves.length - 1;
    const wanted = new Set();
    for (let p = 0; p < shown; p++) wanted.add(solves[last - p].id);
    // Drop rows that leave the list first, so the remaining ones never need to move.
    for (const [id, row] of rows) {
      if (wanted.has(id)) continue;
      row.tr.remove();
      rows.delete(id);
    }
    const series = columns.map((key) => view.stats.rolling?.[key] ?? null);
    const pbIds = personalBestIds(view);
    const present = tbody.children;
    for (let p = 0; p < shown; p++) {
      const i = last - p;
      const id = solves[i].id;
      let row = rows.get(id);
      if (!row) {
        row = createRow(id);
        rows.set(id, row);
      }
      fillRow(row, i, view, series, pbIds);
      if (present[p] !== row.tr) tbody.insertBefore(row.tr, present[p] ?? null);
    }
  }

  function updateMore(remaining) {
    more.hidden = remaining <= 0;
    if (remaining > 0) setText(more, `Show more (${remaining.toLocaleString()} older)`);
  }

  function updateEmpty(ev, isEmpty) {
    scroller.hidden = isEmpty;
    empty.hidden = !isEmpty;
    if (!isEmpty) return;
    setText(emptyTitle, ctx.settings.get('scope') === 'all' ? 'No times yet.' : 'No times in this session yet.');
    setText(emptyHint, startHint(ev, ctx.settings.get('inputMode')));
  }

  function render(reset = false) {
    const view = {
      ev: ctx.view.event(),
      solves: ctx.view.solves(),
      all: ctx.view.allSolves(),
      stats: ctx.view.stats(),
      decimals: ctx.settings.get('decimals'),
    };
    if (reset) limit = FIRST_PAGE;
    const total = view.solves.length;
    const shown = Math.min(limit, total);
    setText(count, `(${total.toLocaleString()})`);
    setText(scope, scopeText(ctx));
    applyLayout(view.ev);
    sizeNumberColumn(total);
    keepFocus(panel, () => syncRows(view, shown));
    updateMore(total - shown);
    updateEmpty(view.ev, total === 0);
    if (reset) scroller.scrollTop = 0;
  }

  more.addEventListener('click', () => {
    const firstNew = limit;
    limit += PAGE;
    render();
    // The button disappears once everything is shown: continue from the first new row.
    if (more.hidden) tbody.children[firstNew]?.querySelector('button')?.focus();
  });

  tbody.addEventListener('click', (e) => {
    const tr = e.target.closest?.('tr[data-id]');
    if (tr && tbody.contains(tr)) ctx.actions.openSolve(tr.dataset.id);
  });

  tbody.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const tr = e.target.closest?.('tr');
    const next = e.key === 'ArrowDown' ? tr?.nextElementSibling : tr?.previousElementSibling;
    const button = next?.querySelector('button');
    if (!button) return;
    e.preventDefault();
    button.focus();
  });

  // Several changes often arrive together (event + scope + data): render once for all.
  let queued = false;
  let pendingReset = false;
  let destroyed = false;
  function schedule(reset) {
    pendingReset ||= reset;
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (destroyed) return;
      const resetNow = pendingReset;
      pendingReset = false;
      try {
        render(resetNow);
      } catch (err) {
        console.error('Times list render failed', err);
      }
    });
  }

  const offs = [
    ctx.bus.on('event', () => schedule(true)),
    ctx.bus.on('scope', () => schedule(true)),
    ctx.bus.on('data', () => schedule(false)),
    ctx.settings.on('change', ({ key }) => {
      if (key === 'decimals' || key === 'inputMode') schedule(false);
    }),
  ];

  render(true);

  return {
    render: () => render(false),
    destroy() {
      destroyed = true;
      offs.forEach((off) => off());
    },
  };
}
