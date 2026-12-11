// Details of one solve (DESIGN.md 11.4): the result, penalty buttons, date, session, memo
// split, the scramble with a copy button, Multi-Blind cube counts, a comment, and Delete.
// Opened through ctx.actions.openSolve(id).
//
// Edits go through ctx.actions (penalty, comment, delete); the Multi-Blind cube counts,
// which have no action, go straight to ctx.store.update(). The dialog follows the solve
// while it is open: it re-renders on the bus event 'data' and closes when the solve
// disappears (deleted here, by a shortcut, or on another device).

import { h, setChildren } from '../util/dom.js';
import { openDialog, confirmDialog } from './dialog.js';
import { toast } from './toast.js';
import { icon } from './icons.js';
import { getEvent } from '../events.js';
import { formatDateTime, formatSolve, formatSolveLong, formatTime, lacksTime } from '../util/format.js';

const COMMENT_MAX = 1000;
const MAX_CUBES = 200;
const FEEDBACK_MS = 1500;

let lastId = 0;
const uniqueId = (prefix) => `${prefix}-${++lastId}`;

const setText = (el, text) => {
  if (el.textContent !== text) el.textContent = text;
};

/** Runs an edit; reports a failure with a toast. Resolves true when it succeeded. */
async function attempt(fn, failure) {
  try {
    await fn();
    return true;
  } catch (err) {
    console.error(err);
    toast(failure, { kind: 'error' });
    return false;
  }
}

/**
 * Copy text to the clipboard: the async Clipboard API where available, otherwise a
 * selected textarea and execCommand('copy'). The textarea goes into `container` because a
 * modal dialog makes the rest of the page inert (unselectable); pass the open dialog.
 * @param {string} text
 * @param {{container?: Element}} [opts]  defaults to the open dialog, else document.body
 * @returns {Promise<boolean>} true when the text was copied
 */
export async function copyToClipboard(text, { container } = {}) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Not allowed here (insecure context, permissions): try the legacy way.
    }
  }
  return copyWithTextarea(text, container ?? document.querySelector('dialog[open]') ?? document.body);
}

function copyWithTextarea(text, container) {
  const previous = document.activeElement;
  const area = h('textarea', { readonly: '', 'aria-hidden': 'true', tabindex: '-1' });
  // Off-screen but selectable; 12pt keeps iOS from zooming in.
  Object.assign(area.style, { position: 'fixed', top: '0', left: '-9999px', width: '1px', height: '1px', fontSize: '12pt' });
  area.value = text;
  container.append(area);
  area.focus({ preventScroll: true });
  area.select();
  area.setSelectionRange(0, text.length);
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  return copied;
}

/**
 * Lines for showing a scramble: Multi-Blind keeps one line per cube; a single-line
 * Megaminx scramble is split into its rows (each row ends with U or U'); anything else
 * keeps its own line breaks.
 * @param {object} ev  event from js/events.js
 * @param {string} text
 * @returns {string[]}
 */
export function scrambleLines(ev, text) {
  if (typeof text !== 'string') return [];
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (ev.id === 'minx' && lines.length === 1) return lines[0].replace(/(^|\s)(U'?)\s+(?=\S)/g, '$1$2\n').split('\n');
  return lines;
}

function solveNumber(ctx, solve) {
  if (ctx.view.event().id !== solve.e) return 0;
  const solves = ctx.view.solves();
  for (let i = solves.length - 1; i >= 0; i--) if (solves[i].id === solve.id) return i + 1;
  return 0;
}

/** "Solve #12 · 3x3x3 Cube" (the number is the solve's position in the times list). */
function solveTitle(ctx, solve, ev) {
  const n = solveNumber(ctx, solve);
  return n > 0 ? `Solve #${n} · ${ev.name}` : `Solve · ${ev.name}`;
}

// ---- parts of the dialog ---------------------------------------------------------------------

function penaltyControl(ev, onPick) {
  const options =
    ev.kind === 'time'
      ? [
          { label: 'OK', p: 0 },
          { label: '+2', p: 2000 },
          { label: 'DNF', p: -1 },
        ]
      : [
          { label: 'OK', p: 0 },
          { label: 'DNF', p: -1 },
        ];
  let current = null;
  let dnfOnly = false;
  const pressed = (option, p) => (option.p > 0 ? p > 0 : p === option.p);
  const buttons = options.map((option) =>
    h(
      'button',
      {
        type: 'button',
        'aria-pressed': 'false',
        onclick: () => {
          if (pressed(option, current) || (dnfOnly && option.p !== -1)) return;
          onPick(option.p);
        },
      },
      option.label,
    ),
  );
  const group = h('div', { class: 'seg solve-penalty', role: 'group', 'aria-label': 'Penalty' }, buttons);
  const noteId = uniqueId('solve-penalty-note');
  const what = ev.kind === 'fmc' ? 'move count' : 'time';
  const note = h('p', { class: 'solve-penalty-note', id: noteId, hidden: true }, `No ${what} was recorded, so this solve can only be a DNF.`);
  return {
    el: h('div', { class: 'solve-penalty-wrap' }, group, note),
    update(solve) {
      current = solve.p;
      // A DNF typed without a time has nothing to fall back to: OK or +2 would turn it
      // into a 0.00 single (see lacksTime() in js/util/format.js).
      dnfOnly = lacksTime(solve, ev);
      options.forEach((option, i) => {
        buttons[i].setAttribute('aria-pressed', String(pressed(option, current)));
        buttons[i].disabled = dnfOnly && option.p !== -1;
        // Penalties can add up (two +2s): show the actual amount.
        if (option.p > 0) setText(buttons[i], current > 2000 ? `+${current / 1000}` : '+2');
      });
      note.hidden = !dnfOnly;
      // Only while the note shows: a hidden element named here would still be read out.
      if (dnfOnly) group.setAttribute('aria-describedby', noteId);
      else group.removeAttribute('aria-describedby');
    },
  };
}

function metaItems(solve, ev, decimals) {
  const items = [
    ['Date', formatDateTime(solve.d)],
    ['Session', String(solve.s)],
  ];
  if (typeof solve.m === 'number' && ev.kind !== 'fmc') {
    items.push(['Memo', formatTime(solve.m, decimals)]);
    if (solve.t > solve.m) items.push(['Execution', formatTime(solve.t - solve.m, decimals)]);
  }
  return items.flatMap(([term, value]) => [h('dt', null, term), h('dd', null, value)]);
}

function scrambleBlock(ev, getContainer) {
  const headingId = uniqueId('solve-scramble');
  const text = h('div', { class: 'solve-scramble-text', role: 'group', 'aria-labelledby': headingId });
  const status = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  const button = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy scramble', title: 'Copy scramble' }, icon('copy'));
  let shown = null;
  let resetTimer = 0;

  button.addEventListener('click', async () => {
    if (!shown) return;
    const copied = await copyToClipboard(shown, { container: getContainer() });
    if (!copied) {
      toast('Could not copy. Select the scramble and copy it yourself.', { kind: 'error' });
      return;
    }
    // Toasts sit below an open dialog's backdrop, so confirm on the button as well.
    toast('Copied', { kind: 'success' });
    setChildren(button, icon('check'));
    status.textContent = 'Scramble copied.';
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      setChildren(button, icon('copy'));
      status.textContent = '';
    }, FEEDBACK_MS);
  });

  return {
    el: h(
      'div',
      { class: 'solve-scramble' },
      h('div', { class: 'solve-scramble-head' }, h('h3', { class: 'solve-label', id: headingId }, 'Scramble'), button),
      text,
      status,
    ),
    update(solve) {
      const scramble = typeof solve.sc === 'string' ? solve.sc : '';
      if (scramble === shown) return;
      shown = scramble;
      const lines = scrambleLines(ev, scramble);
      button.disabled = lines.length === 0;
      if (lines.length === 0) setChildren(text, h('span', { class: 'muted' }, 'No scramble was saved with this solve.'));
      else if (ev.kind === 'mbld' && lines.length > 1) setChildren(text, h('ol', { class: 'solve-scramble-list' }, lines.map((line) => h('li', null, line))));
      else setChildren(text, lines.map((line) => h('span', { class: 'solve-scramble-line' }, line)));
    },
  };
}

function readCount(input) {
  const value = input.value.trim();
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

function cubeFields(ctx, id) {
  const solvedId = uniqueId('solve-cubes-solved');
  const attemptedId = uniqueId('solve-cubes-attempted');
  const errorId = uniqueId('solve-cubes-error');
  const input = (inputId, min) =>
    h('input', {
      id: inputId,
      class: 'input',
      type: 'number',
      inputmode: 'numeric',
      min: String(min),
      max: String(MAX_CUBES),
      step: '1',
      'aria-describedby': errorId,
    });
  const solved = input(solvedId, 0);
  const attempted = input(attemptedId, 2);
  const error = h('p', { class: 'solve-cubes-error', id: errorId, hidden: true });
  // Fields showing counts the store may not have yet: typed by the user, or part of a save
  // still being written. A re-render must not undo them (the error only names one field,
  // but the other may hold a change too).
  const edited = new Set();
  // Saves are written one at a time, and each compares with the store only once the one
  // before it is in: a quick change back would otherwise look like no change at all.
  let saving = Promise.resolve();
  let pending = 0; // saves not written yet

  function validate(s, a) {
    if (!Number.isInteger(a) || a < 2 || a > MAX_CUBES) return { field: attempted, message: `Attempted must be a whole number from 2 to ${MAX_CUBES}.` };
    if (!Number.isInteger(s) || s > a) return { field: solved, message: 'Solved must be a whole number from 0 up to the number attempted.' };
    return null;
  }

  // A field showing the stored count holds no change. Judged only once every save is
  // written: until then the store is behind.
  function forgetIfSaved(field) {
    const stored = ctx.store.get(id)?.mb?.[field === solved ? 0 : 1];
    if (pending === 0 && readCount(field) === stored) edited.delete(field);
  }

  async function write(s, a) {
    const solve = ctx.store.get(id);
    if (!solve || (solve.mb?.[0] === s && solve.mb?.[1] === a)) return;
    await attempt(() => ctx.store.update(id, { mb: [s, a] }), 'Could not save the cube counts.');
  }

  function save() {
    const s = readCount(solved);
    const a = readCount(attempted);
    const problem = validate(s, a);
    solved.setAttribute('aria-invalid', String(problem?.field === solved));
    attempted.setAttribute('aria-invalid', String(problem?.field === attempted));
    error.hidden = !problem;
    error.textContent = problem?.message ?? '';
    if (problem) return;
    // Both counts are on their way to the store: a re-render must not put older ones back.
    edited.add(solved);
    edited.add(attempted);
    pending += 1;
    // write() reports a failed save itself; the catch only keeps a bug from stopping the rest.
    saving = saving
      .then(() => write(s, a))
      .catch((err) => console.error(err))
      .finally(() => {
        pending -= 1;
        forgetIfSaved(solved);
        forgetIfSaved(attempted);
      });
  }

  // Shows the stored count, except in a field the user is in, that holds a change, or that
  // has an error.
  function show(field, count) {
    forgetIfSaved(field);
    if (document.activeElement === field || edited.has(field) || field.getAttribute('aria-invalid') === 'true') return;
    field.value = String(count);
  }

  function update(solve) {
    const [s, a] = Array.isArray(solve.mb) ? solve.mb : ['', ''];
    show(solved, s);
    show(attempted, a);
  }

  for (const field of [solved, attempted]) {
    // Typed back to the stored count, a field holds no change (and no 'change' follows).
    field.addEventListener('input', () => {
      edited.add(field);
      forgetIfSaved(field);
    });
    field.addEventListener('change', save);
    // The store may have changed while the user was in the field.
    field.addEventListener('blur', () => {
      const solve = ctx.store.get(id);
      if (solve) update(solve);
    });
  }

  return {
    el: h(
      'fieldset',
      { class: 'solve-cubes' },
      h('legend', { class: 'solve-label' }, 'Cubes'),
      h(
        'div',
        { class: 'solve-cubes-fields' },
        h('div', { class: 'field' }, h('label', { for: solvedId }, 'Solved'), solved),
        h('div', { class: 'field' }, h('label', { for: attemptedId }, 'Attempted'), attempted),
      ),
      error,
    ),
    update,
  };
}

function commentField(ctx, id) {
  const fieldId = uniqueId('solve-comment');
  const area = h('textarea', { id: fieldId, class: 'input', rows: 3, maxlength: String(COMMENT_MAX), placeholder: 'Add a comment' });
  let dirty = false; // typed but not saved yet
  let saving = false;

  function showSaved() {
    const solve = ctx.store.get(id);
    if (solve && !dirty && !saving) area.value = solve.c ?? '';
  }

  async function save() {
    if (!dirty) return;
    dirty = false;
    const value = area.value.trim();
    const solve = ctx.store.get(id);
    if (!solve || (solve.c ?? '') === value) return;
    saving = true;
    await attempt(() => ctx.actions.setComment(id, value), 'Could not save the comment.');
    saving = false;
    showSaved();
  }

  area.addEventListener('input', () => {
    dirty = true;
  });
  area.addEventListener('change', save);

  return {
    el: h('div', { class: 'field solve-comment' }, h('label', { for: fieldId }, 'Comment'), area),
    save,
    discard() {
      dirty = false;
    },
    update: showSaved,
  };
}

function createSolveView(ctx, id, ev) {
  const decimals = () => ctx.settings.get('decimals');
  let container = null;

  const big = h('p', { class: 'solve-big' });
  const detail = h('p', { class: 'solve-detail' });
  const penalty = penaltyControl(ev, (p) => attempt(() => ctx.actions.setPenalty(id, p), 'Could not change the penalty.'));
  const meta = h('dl', { class: 'solve-meta' });
  const cubes = ev.kind === 'mbld' ? cubeFields(ctx, id) : null;
  const scramble = scrambleBlock(ev, () => container ?? document.body);
  const comment = commentField(ctx, id);

  const root = h(
    'div',
    { class: 'solve-view' },
    h('div', { class: 'solve-result', 'aria-live': 'polite', 'aria-atomic': 'true' }, big, detail),
    penalty.el,
    meta,
    cubes?.el,
    scramble.el,
    comment.el,
  );

  return {
    root,
    setContainer(el) {
      container = el;
    },
    update(solve) {
      const places = decimals();
      const short = formatSolve(solve, ev, places);
      const long = formatSolveLong(solve, ev, places);
      setText(big, short);
      setText(detail, long);
      detail.hidden = long === short;
      penalty.update(solve);
      setChildren(meta, metaItems(solve, ev, places));
      cubes?.update(solve);
      scramble.update(solve);
      comment.update();
    },
    saveComment: () => comment.save(),
    async confirmDelete(close) {
      const solve = ctx.store.get(id);
      if (!solve) {
        close();
        return;
      }
      const ok = await confirmDialog({
        title: 'Delete this solve?',
        message: `${formatSolve(solve, ev, decimals())} from ${formatDateTime(solve.d)} will be removed on every synced device.`,
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      comment.discard();
      if (await attempt(() => ctx.actions.deleteSolve(id), 'Could not delete the solve.')) close();
    },
  };
}

/**
 * Open the dialog for one solve. Penalty buttons (OK / +2 / DNF; Fewest Moves and
 * Multi-Blind: OK / DNF) call ctx.actions.setPenalty, with only DNF available for a DNF
 * entered without a time (lacksTime() in js/util/format.js); the comment is saved through
 * ctx.actions.setComment when it changes and when the dialog closes; Delete asks for
 * confirmation, then calls ctx.actions.deleteSolve. Multi-Blind cube counts are saved with
 * ctx.store.update(id, { mb }).
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {string} id  solve id
 * @returns {{ el: HTMLDialogElement, body: HTMLElement, close: (value?: any) => void } | null}
 *   null when the solve does not exist
 */
export function openSolveDialog(ctx, id) {
  const solve = ctx.store.get(id);
  if (!solve) {
    toast('That solve no longer exists.', { kind: 'error' });
    return null;
  }
  const ev = getEvent(solve.e);
  const view = createSolveView(ctx, id, ev);
  // Filled before the dialog opens so the live region does not announce the first render.
  view.update(solve);

  let unsubscribe = () => {};
  const dialog = openDialog({
    title: solveTitle(ctx, solve, ev),
    body: view.root,
    className: 'solve-dlg',
    actions: [
      { label: 'Delete', kind: 'danger', onClick: (close) => view.confirmDelete(close) },
      { label: 'Close', kind: 'primary' },
    ],
    onClose: () => {
      unsubscribe();
      view.saveComment();
    },
  });
  view.setContainer(dialog.el);
  const title = dialog.el.querySelector('.dlg-title');

  let queued = false;
  unsubscribe = ctx.bus.on('data', () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!dialog.el.isConnected) return;
      const next = ctx.store.get(id);
      if (!next) {
        dialog.close();
        return;
      }
      view.update(next);
      if (title) setText(title, solveTitle(ctx, next, ev));
    });
  });
  return dialog;
}
