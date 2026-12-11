// Breakdown of one average or mean (DESIGN.md 11.4): the value, the best and worst result
// and the spread of the window, the solves with the trimmed results in parentheses, each
// with its scramble, a Copy button for qqtimer/csTimer-style text, and "Show on chart"
// (the Explore view zoomed to the window). Opened through ctx.actions.openAverage(key,
// endIndex).
//
// The dialog follows the data while it is open (a penalty changed in a solve dialog opened
// from it, a sync merge): it recomputes the window that ends at the same solve, and closes
// when that solve is gone or the window no longer fits. An average of 1000 is 1000 list
// items: they are built once and patched, and one listener on the list serves them all.

import { h, setChildren } from '../util/dom.js';
import { openDialog } from './dialog.js';
import { toast } from './toast.js';
import { statKind, statSize } from '../events.js';
import { formatDate, formatSolve, formatValue } from '../util/format.js';
import { averageDetail, trimCount } from '../stats.js';
import { copyToClipboard } from './solve-dialog.js';

const FEEDBACK_MS = 1500;

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

/** A scramble on one line (copied text has one line per solve). */
const oneLine = (text) => (typeof text === 'string' ? text.replace(/\s*\n\s*/g, ' ').trim() : '');

/**
 * Dialog title for a statistic, e.g. "Average of 5: 12.01" or "Mean of 3: 25.33".
 * @param {string} key  'ao5', 'mo3', ...
 * @param {string} valueText  the formatted value
 * @returns {string}
 */
export function averageTitle(key, valueText) {
  return `${statKind(key) === 'mo' ? 'Mean' : 'Average'} of ${statSize(key)}: ${valueText}`;
}

/**
 * Clipboard text for an average, qqtimer/csTimer style: "<key>: <value>", a blank line,
 * then "<n>. <result>   <scramble>" per solve with trimmed results in parentheses:
 *   ao5: 12.01
 *
 *   1. 12.34   R U R' ...
 *   2. (10.10)   F2 D' ...
 * @param {{key: string, value: number|null, entries: {solve: object, trimmed: boolean}[]}} detail
 *   from averageDetail() in js/stats.js
 * @param {object} ev  event from js/events.js
 * @param {2|3} [decimals=2]
 * @returns {string}
 */
export function averageCopyText(detail, ev, decimals = 2) {
  const value = formatValue(detail.value, ev, { decimals, average: true });
  const lines = detail.entries.map((entry, i) => {
    const result = formatSolve(entry.solve, ev, decimals);
    const shown = entry.trimmed ? `(${result})` : result;
    const scramble = oneLine(entry.solve.sc);
    return scramble ? `${i + 1}. ${shown}   ${scramble}` : `${i + 1}. ${shown}`;
  });
  return [`${detail.key}: ${value}`, '', ...lines].join('\n');
}

/**
 * The note under an average's summary, e.g. "Results in parentheses are not counted (the 5
 * best and 5 worst)." for an average of 100. ('mo' means count every result: no note.)
 * @param {number} n  window size of an 'ao' statistic
 * @returns {string}
 */
export function trimNote(n) {
  const trim = trimCount(n);
  const which = trim === 1 ? 'the best and the worst' : `the ${trim} best and ${trim} worst`;
  return `Results in parentheses are not counted (${which}).`;
}

/**
 * The spread of an average's window: "Best 10.12 · worst 13.40 · σ 1.02", plus " · 1 DNF"
 * when there are DNFs. Best and worst are the best and worst single of the whole window, so
 * worst is DNF when any result is one. σ, the standard deviation of the counted results, is
 * left out when the average is a DNF or fewer than two results count.
 * @param {{best: number, worst: number, dnf: number, sd: number|null}} detail  from averageDetail()
 * @param {object} ev  event from js/events.js
 * @param {2|3} [decimals=2]
 * @returns {string}
 */
export function spreadText(detail, ev, decimals = 2) {
  const single = (value) => formatValue(value, ev, { decimals });
  let text = `Best ${single(detail.best)} · worst ${single(detail.worst)}`;
  if (detail.sd != null) text += ` · σ ${formatValue(detail.sd, ev, { decimals, average: true })}`;
  if (detail.dnf > 0) text += ` · ${detail.dnf.toLocaleString()} DNF`;
  return text;
}

/** spreadText() into `el`, with σ explained on hover like in the statistics panel. */
function showSpread(el, text) {
  if (el.textContent === text) return;
  const [before, after] = text.split('σ');
  if (after === undefined) setChildren(el, text);
  else setChildren(el, before, h('abbr', { title: 'standard deviation' }, 'σ'), after);
}

/** "Solves 38–42 · Dec 1, 2026" (or a date range when the window spans several days). */
function windowSummary(detail) {
  const first = detail.entries[0];
  const last = detail.entries[detail.entries.length - 1];
  const from = formatDate(first.solve.d);
  const to = formatDate(last.solve.d);
  return `Solves ${first.index + 1}–${last.index + 1} · ${from === to ? from : `${from} – ${to}`}`;
}

function lastIndexOfId(solves, id) {
  for (let i = solves.length - 1; i >= 0; i--) if (solves[i].id === id) return i;
  return -1;
}

/** True while the user has text selected inside `el` (dragging over a scramble). */
function selectingIn(el) {
  const selection = document.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && el.contains(selection.anchorNode));
}

/**
 * Open the breakdown of statistic `key` for the window ending at `endIndex`.
 * 'single' opens that solve's dialog instead.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {string} key  an ev.stats key ('ao5', 'mo3', ...) or 'single'
 * @param {number} endIndex  index into ctx.view.solves() of the window's last solve
 * @returns {{ el: HTMLDialogElement, body: HTMLElement, close: (value?: any) => void } | null}
 *   null when the window does not exist (or for 'single')
 */
export function openAverageDialog(ctx, key, endIndex) {
  const solves = ctx.view.solves();
  if (key === 'single') {
    const solve = solves[endIndex];
    if (solve) ctx.actions.openSolve(solve.id);
    return null;
  }
  const ev = ctx.view.event();
  let detail = averageDetail(solves, ev, key, endIndex, { decimals: ctx.settings.get('decimals') });
  if (!detail) {
    toast('There are not enough solves for that statistic.', { kind: 'error' });
    return null;
  }
  const endId = solves[endIndex].id;
  const valueText = () => formatValue(detail.value, ev, { decimals: ctx.settings.get('decimals'), average: true });

  const summary = h('p', { class: 'avg-summary' });
  const spread = h('p', { class: 'avg-spread' });
  const list = h('ol', { class: 'avg-list', role: 'list' });
  const status = h('p', { class: 'sr-only', 'aria-live': 'polite' });
  const items = new Map(); // solve id -> list item parts

  function itemFor(entry) {
    const id = entry.solve.id;
    let item = items.get(id);
    if (!item) {
      const position = h('span', { class: 'avg-pos', 'aria-hidden': 'true' });
      const result = h('button', { type: 'button', class: 'avg-result' });
      const scramble = h('span', { class: 'avg-scramble' });
      item = { li: h('li', { class: 'avg-item', dataset: { id } }, position, result, scramble), position, result, scramble };
      items.set(id, item);
    }
    return item;
  }

  function fillItem(item, entry, position, decimals) {
    const text = formatSolve(entry.solve, ev, decimals);
    item.li.classList.toggle('is-trimmed', entry.trimmed);
    setText(item.position, `${position}.`);
    setText(item.result, entry.trimmed ? `(${text})` : text);
    item.result.setAttribute('aria-label', `Solve ${entry.index + 1}: ${text}${entry.trimmed ? ' (not counted)' : ''}`);
    const scramble = typeof entry.solve.sc === 'string' ? entry.solve.sc.trim() : '';
    setText(item.scramble, scramble || 'No scramble saved');
    item.scramble.classList.toggle('is-missing', !scramble);
  }

  function renderList() {
    const decimals = ctx.settings.get('decimals');
    const keep = new Set(detail.entries.map((entry) => entry.solve.id));
    for (const id of [...items.keys()]) if (!keep.has(id)) items.delete(id);
    const lis = detail.entries.map((entry, i) => {
      const item = itemFor(entry);
      fillItem(item, entry, i + 1, decimals);
      return item.li;
    });
    // Reorder only when needed: moving a focused item would drop keyboard focus.
    const kids = list.children;
    if (lis.length !== kids.length || lis.some((li, i) => kids[i] !== li)) list.replaceChildren(...lis);
    setText(summary, windowSummary(detail));
    showSpread(spread, spreadText(detail, ev, decimals));
  }

  list.addEventListener('click', (event) => {
    const li = event.target.closest?.('li[data-id]');
    if (!li || !list.contains(li)) return;
    if (!event.target.closest('button') && selectingIn(li)) return;
    ctx.actions.openSolve(li.dataset.id);
  });

  // The Explore view, zoomed in around this window and marking it. This dialog closes first,
  // so only one is open; when Explore closes, focus goes back to what opened this one.
  function showOnChart(close) {
    const range = { from: detail.entries[0].index, to: detail.entries[detail.entries.length - 1].index };
    close();
    ctx.actions.openExplore({ window: range });
  }

  renderList();
  let offs = [];
  const dialog = openDialog({
    title: averageTitle(key, valueText()),
    body: h(
      'div',
      { class: 'avg-view' },
      h('div', { class: 'avg-head' }, summary, spread),
      statKind(key) === 'ao' && h('p', { class: 'avg-note' }, trimNote(statSize(key))),
      list,
      status,
    ),
    className: 'avg-dlg',
    size: 'wide',
    actions: [
      // Multi-Blind has no averages, and no chart either.
      ev.kind !== 'mbld' && { label: 'Show on chart', onClick: showOnChart },
      { label: 'Copy', onClick: () => copy() },
      { label: 'Close', kind: 'primary' },
    ].filter(Boolean),
    onClose: () => offs.forEach((off) => off()),
  });
  const title = dialog.el.querySelector('.dlg-title');
  const footer = dialog.el.querySelector('.dlg-actions');
  const copyButton = footer ? [...footer.children].find((button) => button.textContent === 'Copy') : null;
  let resetTimer = 0;

  async function copy() {
    const text = averageCopyText(detail, ev, ctx.settings.get('decimals'));
    if (!(await copyToClipboard(text, { container: dialog.el }))) {
      toast('Could not copy to the clipboard.', { kind: 'error' });
      return;
    }
    // Toasts sit below an open dialog's backdrop, so confirm on the button as well.
    toast('Copied', { kind: 'success' });
    status.textContent = 'Copied to the clipboard.';
    if (copyButton) copyButton.textContent = 'Copied';
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      if (copyButton) copyButton.textContent = 'Copy';
      status.textContent = '';
    }, FEEDBACK_MS);
  }

  function refresh() {
    if (!dialog.el.isConnected) return;
    const current = ctx.view.solves();
    const end = lastIndexOfId(current, endId);
    const next = end === -1 ? null : averageDetail(current, ev, key, end, { decimals: ctx.settings.get('decimals') });
    if (!next) {
      dialog.close();
      return;
    }
    detail = next;
    renderList();
    if (title) setText(title, averageTitle(key, valueText()));
  }

  let queued = false;
  offs = [
    ctx.bus.on('data', () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        refresh();
      });
    }),
    // Another event or scope changes what the indexes mean.
    ctx.bus.on('event', () => dialog.close()),
    ctx.bus.on('scope', () => dialog.close()),
  ];
  return dialog;
}
