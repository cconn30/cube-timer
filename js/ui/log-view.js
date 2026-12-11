// Times list in #log-panel (DESIGN.md 11.4): the result plus the two averages the user
// picked in the column headers (columnsFor() in js/events.js) per row, personal-best markers
// (all-time, whatever the scope), a sort order, and paging ("Show more").
//
// Rows are keyed by solve id and patched in place. A data change (a new solve, a sync
// merge, a penalty edit) only touches what changed, and keyboard focus survives it, including
// the focus a closing dialog hands back to the row (or average) that opened it.

import { h, setChildren } from '../util/dom.js';
import { icon } from './icons.js';
import { columnsFor, statSize } from '../events.js';
import { formatSolve, formatValue } from '../util/format.js';
import { solveValue, isMbldDnf, mbldPoints, compareMbld } from '../stats.js';

const FIRST_PAGE = 100;
const PAGE = 200;
const POINTS = 'points';
const STAT_SORT = 'stat:'; // sort by a rolling statistic: 'stat:ao5'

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

const compareValues = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The order the times list shows `solves` in, as indexes into `solves`:
 *   'newest' (also for anything unknown) and 'oldest';
 *   'fastest': the best single first, DNFs last;
 *   'stat:<key>' (e.g. 'stat:ao5'): the best value of that rolling statistic first, DNF
 *     averages after the others, and solves without a value (too early in the list) last;
 *   'best' (Multi-Blind): the best result first by compareMbld(), DNFs last.
 * Equal results keep the newest first.
 * @param {object[]} solves  live solves, oldest first (ctx.view.solves())
 * @param {object} ev  event from js/events.js
 * @param {string} sort
 * @param {{decimals?: 2|3, rolling?: Object<string, (number|null)[]>}} [opts]  the decimals
 *   the singles are shown with, and computeStats().rolling for 'stat:' orders
 * @returns {number[]}
 */
export function sortOrder(solves, ev, sort, { decimals = 2, rolling = {} } = {}) {
  const n = solves.length;
  // Newest first; Array.prototype.sort is stable, so equal results keep this order.
  const order = Array.from({ length: n }, (_, p) => n - 1 - p);
  if (sort === 'oldest') return order.reverse();
  if (sort === 'fastest' && ev.kind !== 'mbld') {
    const values = solves.map((solve) => solveValue(solve, ev, decimals));
    return order.sort((a, b) => compareValues(values[a], values[b]));
  }
  if (sort === 'best' && ev.kind === 'mbld') return order.sort((a, b) => compareMbld(solves[a], solves[b]));
  if (sort.startsWith(STAT_SORT)) {
    const series = rolling?.[sort.slice(STAT_SORT.length)];
    if (!series) return order;
    // null (no value yet) after everything else; DNF (Infinity) after every time.
    return order.sort((a, b) => (series[a] == null) - (series[b] == null) || compareValues(series[a], series[b]));
  }
  return order;
}

/** The sort choices for an event, [value, label] in menu order; `columns` from columnsFor(). */
function sortChoices(ev, columns) {
  const chronological = [
    ['newest', 'Newest first'],
    ['oldest', 'Oldest first'],
  ];
  if (ev.kind === 'mbld') return [...chronological, ['best', 'Best first']];
  return [...chronological, ['fastest', 'Fastest first'], ...columns.map((key) => [`${STAT_SORT}${key}`, `Best ${key} first`])];
}

/** What "Show more" says about the rows not shown yet. */
function restText(sort, count) {
  const n = count.toLocaleString();
  if (sort === 'newest') return `${n} older`;
  if (sort === 'oldest') return `${n} newer`;
  return `${n} not shown`;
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

/**
 * A menu shown as its current choice and a chevron (`face`), with the native <select> laid
 * invisibly over it, like the header's pickers (js/ui/header.js): the system list on phones,
 * the panel's own text size on screen, and 16px in the select itself, so iOS does not zoom
 * the page in when the menu takes focus. The caller keeps `face` showing the choice.
 * @param {string} className  the select's class
 * @param {string} label  the select's accessible name
 * @returns {{ root: HTMLElement, face: HTMLElement, select: HTMLSelectElement }}
 */
function createMenu(className, label) {
  const face = h('span', { class: 'log-menu-face', 'aria-hidden': 'true' });
  const select = h('select', { class: className, 'aria-label': label });
  return { root: h('span', { class: 'log-menu' }, face, select), face, select };
}

/**
 * After a mouse or touch choice in `select`, hands the keyboard back to the page, as the
 * header's pickers do (js/ui/header.js): the next Space starts the timer and Backspace
 * acts on the last solve, with no menu left focused. Keyboard users keep their focus.
 * @param {HTMLSelectElement} select
 * @returns {() => void} call it in the select's 'change' listener
 */
function releaseAfterPointer(select) {
  let pointerUsed = false;
  select.addEventListener('pointerdown', () => {
    pointerUsed = true;
  });
  select.addEventListener('keydown', () => {
    pointerUsed = false;
  });
  return () => {
    if (pointerUsed) select.blur();
    pointerUsed = false;
  };
}

const sameRange = (a, b) => a === b || (a != null && b != null && a.from === b.from && a.to === b.to);

/**
 * Sends the bus event 'highlight' (DESIGN.md 9.2) for what a mouse (or pen) points at, or
 * what has keyboard focus, inside `root`, so the chart can mark those solves; null once
 * neither is on something with solves. The pointer wins over focus. Touch is left out: a tap
 * opens a dialog right away. So is the focus a click leaves on a button (it does not match
 * :focus-visible): the button keeps it, and gets it back when the dialog it opened closes,
 * and its solves would stay marked long after the user moved on.
 *
 * Call refresh() after every render. Browsers send no pointerout or focusout for an element
 * that a render removed, so refresh() drops it then; and the chart forgets its highlight on
 * the bus events 'data', 'event' and 'scope', so refresh(true) sends the current one again.
 * @param {{emit: (type: string, detail: any) => void}} bus  ctx.bus
 * @param {HTMLElement} root  listens here (delegated: no listener per row or button)
 * @param {(target: Element) => Element | null} targetOf  the element an event target
 *   belongs to (a row, a value button), or null
 * @param {(el: Element) => {from: number, to: number} | null} rangeOf  that element's
 *   solves: indexes into ctx.view.solves(), both included
 * @returns {{ refresh: (resend?: boolean) => void, destroy: () => void }}
 */
export function trackHighlight(bus, root, targetOf, rangeOf) {
  let pointed = null;
  let focused = null;
  let shown = null;
  const inside = (node) => Boolean(node) && root.contains(node);
  const live = (el) => (el && el.isConnected && inside(el) ? el : null);
  const byMouse = (e) => e.pointerType === 'mouse' || e.pointerType === 'pen';
  const find = (target) => (target && typeof target.closest === 'function' ? targetOf(target) : null);
  const byKeyboard = (el) => {
    try {
      return el.matches(':focus-visible');
    } catch {
      return true; // a browser without :focus-visible
    }
  };

  function refresh(resend = false) {
    const el = live(pointed) ?? live(focused);
    const range = el ? rangeOf(el) : null;
    if (sameRange(range, shown) && !(resend && range)) return;
    shown = range && { from: range.from, to: range.to };
    bus.emit('highlight', range && { from: range.from, to: range.to });
  }

  const listeners = {
    pointerover(e) {
      if (!byMouse(e)) return;
      pointed = find(e.target);
      refresh();
    },
    pointerout(e) {
      // Moving within `root`, the pointerover that follows says where to.
      if (!byMouse(e) || inside(e.relatedTarget)) return;
      pointed = null;
      refresh();
    },
    focusin(e) {
      focused = find(e.target);
      if (focused && !byKeyboard(e.target)) focused = null;
      refresh();
    },
    focusout(e) {
      if (inside(e.relatedTarget)) return;
      focused = null;
      refresh();
    },
  };
  for (const [type, fn] of Object.entries(listeners)) root.addEventListener(type, fn);

  return {
    refresh,
    destroy() {
      for (const [type, fn] of Object.entries(listeners)) root.removeEventListener(type, fn);
      pointed = null;
      focused = null;
      refresh();
    },
  };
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
 * 'event' and 'scope' (back to the first page, newest first, scrolled to the top) and 'data',
 * and when the 'decimals', 'inputMode' or 'statColumns' setting changes.
 *
 * The two average columns are ctx.settings 'statColumns' for the event (columnsFor()); their
 * headers are menus that change them (picking the other column's average swaps the two).
 * Multi-Blind shows its points instead. The "Sort times" menu is not saved. After a choice
 * made with the mouse or a finger, a menu gives the keyboard back to the page, like the
 * header's pickers.
 *
 * Clicking a row (or Enter on its button) calls ctx.actions.openSolve(id); an average in it
 * calls ctx.actions.openAverage(key, index) with the solve's index in ctx.view.solves().
 * ArrowUp / ArrowDown move to the same column of the next row (or its result), ArrowLeft /
 * ArrowRight between the buttons of a row. Pointing at a row or focusing it from the keyboard
 * sends the bus event 'highlight' with that solve; an average, with its solves.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {{ render: () => void, destroy: () => void }}
 */
export function mountLogView(ctx) {
  const panel = document.getElementById('log-panel');
  if (!panel) throw new Error('mountLogView: #log-panel is missing from the page');

  const titleId = 'log-panel-title';
  const count = h('span', { class: 'log-count' });
  const scope = h('span', { class: 'log-scope' });
  const sortMenu = createMenu('log-sort', 'Sort times');
  const numberHead = h(
    'th',
    { scope: 'col', class: 'log-n' },
    h('span', { 'aria-hidden': 'true' }, '#'),
    h('span', { class: 'sr-only' }, 'Number'),
  );
  const resultHead = h('th', { scope: 'col', class: 'log-result' });
  const columnMenus = ['First average column', 'Second average column'].map((label) => createMenu('log-col-select', label));
  const statHeads = columnMenus.map((menu) => h('th', { scope: 'col', class: 'log-stat' }, menu.root));
  const pointsHead = h('th', { scope: 'col', class: 'log-stat' }, POINTS);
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
    h('header', { class: 'log-head' }, h('h2', { class: 'panel-title', id: titleId }, 'Times ', count), scope, sortMenu.root),
    scroller,
    empty,
  );

  const commentIcon = icon('comment', { size: 12, className: 'log-note' });
  const rows = new Map(); // solve id -> row parts
  let layout = '';
  let columns = [];
  let multiBlindHead = null; // which header row is shown: Multi-Blind's (points) or the averages'
  let menuStats = ''; // the statistics the column menus list
  let sortMenuKey = ''; // the choices the sort menu lists
  let sort = 'newest';
  let limit = FIRST_PAGE;
  let numberDigits = 0;
  let pbMemo = null;
  let orderMemo = null;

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

  // Sorting thousands of solves is quick, but only needed when the data or the order changed
  // (computeStats() runs again after every data change, so the stats object is a version stamp).
  function orderOf(view) {
    const m = orderMemo;
    if (!m || m.solves !== view.solves || m.stats !== view.stats || m.sort !== sort || m.decimals !== view.decimals) {
      const order = sortOrder(view.solves, view.ev, sort, { decimals: view.decimals, rolling: view.stats.rolling });
      orderMemo = { solves: view.solves, stats: view.stats, sort, decimals: view.decimals, order };
    }
    return orderMemo.order;
  }

  // The # column is as wide as the largest number shown (see .log-n in css/panels.css).
  // At least 3 digits, so it only grows at 1,000 and 10,000 solves.
  function sizeNumberColumn(total) {
    const digits = Math.max(3, String(total).length);
    if (digits === numberDigits) return;
    numberDigits = digits;
    table.style.setProperty('--log-n-digits', String(digits));
  }

  // The header cells and menus stay the same elements: replacing a menu would take keyboard
  // focus away from it right after the user picked something in it.
  function applyLayout(ev, keys) {
    const multiBlind = ev.kind === 'mbld';
    if (multiBlind !== multiBlindHead) {
      multiBlindHead = multiBlind;
      setChildren(headRow, numberHead, resultHead, multiBlind ? pointsHead : statHeads);
    }
    setText(resultHead, resultLabel(ev));
    if (!multiBlind) fillColumnMenus(ev, keys);
    const next = `${ev.id}|${keys.join(',')}`;
    if (next === layout) return;
    // Sorting by an average that is no longer a column: sort by the one that took its place.
    if (layout.startsWith(`${ev.id}|`)) followColumns(columns, keys);
    layout = next;
    columns = keys;
    rows.clear();
    tbody.replaceChildren();
  }

  function fillColumnMenus(ev, keys) {
    const stats = ev.stats.join(',');
    if (stats !== menuStats) {
      menuStats = stats;
      for (const menu of columnMenus) setChildren(menu.select, ev.stats.map((key) => h('option', { value: key }, key)));
    }
    columnMenus.forEach((menu, i) => {
      if (menu.select.value !== keys[i]) menu.select.value = keys[i];
      setText(menu.face, keys[i]);
    });
  }

  function followColumns(before, after) {
    if (!sort.startsWith(STAT_SORT)) return;
    const key = sort.slice(STAT_SORT.length);
    if (after.includes(key)) return;
    const at = before.indexOf(key);
    sort = at === -1 ? 'newest' : `${STAT_SORT}${after[at]}`;
  }

  function fillSortMenu(ev, keys) {
    const choices = sortChoices(ev, keys);
    if (!choices.some(([value]) => value === sort)) sort = 'newest';
    const key = choices.map((choice) => choice.join('=')).join('|');
    if (key !== sortMenuKey) {
      sortMenuKey = key;
      setChildren(sortMenu.select, choices.map(([value, label]) => h('option', { value }, label)));
    }
    if (sortMenu.select.value !== sort) sortMenu.select.value = sort;
    const label = choices.find(([value]) => value === sort)[1];
    setText(sortMenu.face, label);
    table.setAttribute('aria-label', `Times, ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
  }

  function createRow(id) {
    const num = h('th', { scope: 'row', class: 'log-n' });
    const text = h('span', { class: 'log-time' });
    const pbNote = h('span', { class: 'sr-only', hidden: true }, ', personal best');
    const button = h('button', { type: 'button', class: 'log-open', dataset: { focusKey: id } }, text, pbNote);
    const cells = columns.map(() => h('td', { class: 'log-stat' }));
    const tr = h('tr', { dataset: { id } }, num, h('td', { class: 'log-result' }, button), cells);
    return { id, tr, num, button, text, pbNote, cells, statButtons: [], note: null, index: -1 };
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

  /** The average in column `column` of row `row` (solve index i): a button, or nothing. */
  function fillStat(row, column, view, series, i) {
    const cell = row.cells[column];
    const key = columns[column];
    if (key === POINTS) {
      const solve = view.solves[i];
      setText(cell, isMbldDnf(solve) ? '' : String(mbldPoints(solve)));
      return;
    }
    const value = series[column]?.[i];
    if (value == null) {
      if (cell.firstChild) cell.replaceChildren();
      return;
    }
    let button = row.statButtons[column];
    if (!button) {
      const dataset = { focusKey: `${row.id}:${column}`, column: String(column) };
      button = row.statButtons[column] = h('button', { type: 'button', class: 'log-stat-btn', dataset });
    }
    const text = formatValue(value, view.ev, { decimals: view.decimals, average: true });
    setText(button, text);
    const label = `${key} of solves ${(i - statSize(key) + 2).toLocaleString()}–${(i + 1).toLocaleString()}: ${text}`;
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
    if (button.parentNode !== cell) cell.replaceChildren(button);
  }

  function fillRow(row, i, view, series, pbIds) {
    const solve = view.solves[i];
    row.index = i;
    setText(row.num, String(i + 1));
    setText(row.text, formatSolve(solve, view.ev, view.decimals));
    const pb = pbIds.has(solve.id);
    row.tr.classList.toggle('is-pb', pb);
    row.pbNote.hidden = !pb;
    setComment(row, solve.c ?? '');
    row.cells.forEach((cell, column) => fillStat(row, column, view, series, i));
  }

  function syncRows(view, order, shown) {
    const { solves } = view;
    const wanted = new Set();
    for (let p = 0; p < shown; p++) wanted.add(solves[order[p]].id);
    // Drop rows that leave the list first, so the remaining ones seldom need to move.
    for (const [id, row] of rows) {
      if (wanted.has(id)) continue;
      row.tr.remove();
      rows.delete(id);
    }
    const series = columns.map((key) => view.stats.rolling?.[key] ?? null);
    const pbIds = personalBestIds(view);
    const present = tbody.children;
    for (let p = 0; p < shown; p++) {
      const i = order[p];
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
    if (remaining > 0) setText(more, `Show more (${restText(sort, remaining)})`);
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
    if (reset) {
      limit = FIRST_PAGE;
      sort = 'newest';
    }
    const keys = view.ev.kind === 'mbld' ? [POINTS] : columnsFor(view.ev, ctx.settings.get('statColumns'));
    const total = view.solves.length;
    const shown = Math.min(limit, total);
    setText(count, `(${total.toLocaleString()})`);
    setText(scope, scopeText(ctx));
    sizeNumberColumn(total);
    keepFocus(panel, () => {
      applyLayout(view.ev, keys);
      fillSortMenu(view.ev, keys);
      syncRows(view, orderOf(view), shown);
    });
    updateMore(total - shown);
    updateEmpty(view.ev, total === 0);
    if (reset) scroller.scrollTop = 0;
    highlight.refresh(true);
  }

  more.addEventListener('click', () => {
    const firstNew = limit;
    limit += PAGE;
    render();
    // The button disappears once everything is shown: continue from the first new row.
    if (more.hidden) tbody.children[firstNew]?.querySelector('button')?.focus();
  });

  // Picking the average the other column shows swaps the two columns.
  columnMenus.forEach(({ select }, position) => {
    const release = releaseAfterPointer(select);
    select.addEventListener('change', () => {
      release();
      const ev = ctx.view.event();
      const chosen = ctx.settings.get('statColumns');
      const next = columnsFor(ev, chosen);
      const key = select.value;
      if (!ev.stats.includes(key) || next[position] === key) return;
      if (next[1 - position] === key) next[1 - position] = next[position];
      next[position] = key;
      // Nothing changed (or the value was refused): show the columns as they are.
      if (!ctx.settings.set('statColumns', { ...chosen, [ev.id]: next })) render();
    });
  });

  const releaseSortMenu = releaseAfterPointer(sortMenu.select);
  sortMenu.select.addEventListener('change', () => {
    releaseSortMenu();
    if (sortMenu.select.value === sort) return;
    sort = sortMenu.select.value;
    limit = FIRST_PAGE;
    render();
    scroller.scrollTop = 0;
  });

  tbody.addEventListener('click', (e) => {
    const tr = e.target.closest?.('tr[data-id]');
    if (!tr || !tbody.contains(tr)) return;
    const stat = e.target.closest('.log-stat-btn');
    const row = rows.get(tr.dataset.id);
    if (stat && row) {
      const key = columns[Number(stat.dataset.column)];
      if (key && key !== POINTS) ctx.actions.openAverage(key, row.index);
      return;
    }
    ctx.actions.openSolve(tr.dataset.id);
  });

  // A row's buttons, left to right: the result, then the averages it has.
  const rowButtons = (tr) => [...tr.querySelectorAll('button')];
  // Column of a button: 0 for the result, 1 and 2 for the averages.
  const columnOf = (button) => (button.classList.contains('log-stat-btn') ? Number(button.dataset.column) + 1 : 0);

  tbody.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const button = e.target.closest?.('button');
    const tr = button?.closest('tr[data-id]');
    if (!tr) return;
    let next = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const other = e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling;
      const buttons = other ? rowButtons(other) : [];
      const column = columnOf(button);
      next = buttons.find((b) => columnOf(b) === column) ?? buttons[0];
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const buttons = rowButtons(tr);
      next = buttons[buttons.indexOf(button) + (e.key === 'ArrowRight' ? 1 : -1)];
    }
    if (!next) return;
    e.preventDefault();
    next.focus();
  });

  const highlight = trackHighlight(
    ctx.bus,
    tbody,
    (target) => target.closest('.log-stat-btn') ?? target.closest('tr[data-id]'),
    (el) => {
      const tr = el.closest('tr[data-id]');
      const row = tr && rows.get(tr.dataset.id);
      if (!row || row.tr !== tr || row.index < 0) return null;
      if (el === tr) return { from: row.index, to: row.index };
      const key = columns[Number(el.dataset.column)];
      if (!key || key === POINTS) return null;
      return { from: row.index - statSize(key) + 1, to: row.index };
    },
  );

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
      if (key === 'decimals' || key === 'inputMode' || key === 'statColumns') schedule(false);
    }),
  ];

  render(true);

  return {
    render: () => render(false),
    destroy() {
      destroyed = true;
      offs.forEach((off) => off());
      highlight.destroy();
    },
  };
}
