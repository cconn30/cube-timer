// The big timer (DESIGN.md 6.4): the display with its state colors, the inspection
// countdown, the live time, typed entry, the last-solve bar and the Multi-Blind result
// dialog. It also owns the full-screen #timer-overlay, the inspection alerts and the screen
// wake lock.
//
// - The display is always computed from timer timestamps, never by counting frames, and
//   requestAnimationFrame only runs while an inspection or a solve is underway.
// - Nodes inside #timer-panel are created once and updated in place: a touch keeps going to
//   the node it started on, so replacing that node mid-touch would lose the touchend that
//   starts the solve.
// - This view does not emit the app event 'timer' (js/main.js forwards timer 'state') and
//   does not announce personal bests (js/main.js does).

import { h, clear, setChildren, isTextEntryTarget } from '../util/dom.js';
import { formatTime, formatSolve, formatSolveLong, lacksTime, parseTimeInput } from '../util/format.js';
import { INSPECTION_DNF_MS, INSPECTION_PLUS2_MS } from '../timer.js';
import { bindTimerInput } from '../timer-input.js';
import { createAlerts } from '../audio.js';
import { createWakeLock } from '../wakelock.js';
import { anyDialogOpen, confirmDialog, openDialog } from './dialog.js';
import { icon } from './icons.js';

const STATES = Object.freeze(['idle', 'inspecting', 'holding', 'ready', 'running', 'stopped']);
/** The overlay catches every touch in these states, so a stop tap never lands on a button. */
const OVERLAY_STATES = new Set(['inspecting', 'holding', 'ready', 'running']);
/** Focus mode hides the rest of the app in these states (and while holding from inspection). */
const FOCUS_STATES = new Set(['inspecting', 'ready', 'running']);
/** Settings that feed timer.configure(). */
const TIMER_SETTINGS = new Set(['holdDelay', 'inspection', 'memoSplit']);
/** Nothing else pokes the wake lock during a long solve, so the frame loop does. */
const RUNNING_POKE_MS = 20000;

const PENALTIES = Object.freeze([
  { value: 0, label: 'OK' },
  { value: 2000, label: '+2' },
  { value: -1, label: 'DNF' },
]);

const PENALTY_NOTES = new Map([
  [2000, 'Inspection +2'],
  [-1, 'Inspection DNF'],
]);

const STATE_NOTES = Object.freeze({ inspecting: 'Inspection', holding: 'Hold…', ready: 'Ready' });

const ENTRY = Object.freeze({
  time: { label: 'Time', inputmode: 'decimal', placeholder: 'Type a time' },
  fmc: { label: 'Number of moves', inputmode: 'numeric', placeholder: 'Moves' },
  // "8/9 54:12" needs "/", ":" and a space, which numeric keypads do not have.
  mbld: { label: 'Cubes solved/attempted and time', inputmode: 'text', placeholder: '8/9 54:12' },
});

const HELP_TIMER =
  'Hold the space bar, or touch and hold the timer, then let go to start. Press any key or tap to stop. ' +
  'To cancel an inspection, press Escape or use the Cancel inspection button.';
const HELP_TYPING = 'Type each result in the box and press Enter.';

/** Why OK and +2 are off in the bar for a DNF typed without a result (lacksTime). */
const NO_RESULT_NOTES = Object.freeze({
  time: 'This DNF was entered without a time, so it stays a DNF.',
  fmc: 'This DNF was entered without a move count, so it stays a DNF.',
});

/** Value of the Multi-Blind dialog's Discard button. */
const DISCARD = 'discard';

/**
 * Render the timer into #timer-panel and add #timer-overlay to <body>.
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {{ destroy(): void }}
 */
export function mountTimerView(ctx) {
  const panel = document.getElementById('timer-panel');
  if (!panel) throw new Error('mountTimerView: #timer-panel is missing from the page');
  const view = new TimerView(ctx, panel);
  return { destroy: () => view.destroy() };
}

class TimerView {
  #ctx;
  #panel;
  #ui;
  #overlay;
  #cancelButton;
  #inInspection = false; // an inspection was underway at the last state change
  #alerts = createAlerts();
  #wakeLock = createWakeLock();
  #unbindInput = () => {};
  #offs = [];
  #frame = 0;
  #lastPoke = 0;
  #pendingSaves = 0;
  #askingCubes = false;
  #lastStop = null; // { t, p, m? } of the last stop, shown until it is saved
  #shownText = null;
  #shownEm = null;
  #destroyed = false;

  constructor(ctx, panel) {
    this.#ctx = ctx;
    this.#panel = panel;
    this.#ui = this.#build();
    panel.setAttribute('aria-label', 'Timer');
    panel.setAttribute('aria-describedby', this.#ui.help.id);
    setChildren(panel, this.#ui.stage, this.#ui.bar, this.#ui.help, this.#ui.live);

    document.getElementById('timer-overlay')?.remove();
    // The overlay turns every other tap into a timer press, and touch has no Escape key. A
    // real button (exempt in js/timer-input.js), so tapping it is never a press.
    this.#cancelButton = h(
      'button',
      {
        type: 'button',
        class: 'btn timer-cancel',
        'aria-label': 'Cancel inspection',
        hidden: true,
        dataset: { noTimer: '' },
        onclick: () => this.#ctx.timer.cancel(),
        ontouchstart: (e) => this.#onCancelTouch(e),
      },
      icon('x'),
      'Cancel',
    );
    // Not aria-hidden: it holds the Cancel button during an inspection.
    this.#overlay = h('div', { id: 'timer-overlay', class: 'timer-overlay', hidden: true }, this.#cancelButton);
    document.body.append(this.#overlay);

    this.#wakeLock.setEnabled(ctx.settings.get('wakeLock'));
    this.#unbindInput = bindTimerInput(ctx.timer, {
      area: panel,
      overlay: this.#overlay,
      isBlocked: (e) => this.#isBlocked(e),
      onGesture: () => this.#gesture(),
    });
    document.addEventListener('click', this.#onClick, { capture: true, passive: true });
    this.#subscribe();
    this.#configureTimer();
    this.#render();
    this.#syncLoop();
    this.#focusEntry();
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#unbindInput();
    for (const off of this.#offs.splice(0)) off();
    document.removeEventListener('click', this.#onClick, { capture: true });
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    this.#alerts.cancel();
    this.#wakeLock.setEnabled(false);
    this.#overlay.remove();
    document.documentElement.classList.remove('is-solving');
    for (const state of STATES) this.#panel.classList.remove(`is-${state}`);
    this.#panel.classList.remove('is-typing');
    this.#panel.removeAttribute('aria-label');
    this.#panel.removeAttribute('aria-describedby');
    clear(this.#panel);
  }

  // ---- building ---------------------------------------------------------------------------

  #build() {
    const display = h('div', { class: 'timer-display', role: 'timer', 'aria-atomic': 'true' });
    const note = h('p', { class: 'timer-note' });

    const entryLabel = h('label', { class: 'sr-only', for: 'timer-entry-input' });
    const input = h('input', {
      id: 'timer-entry-input',
      class: 'input timer-entry-input',
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
      enterkeyhint: 'done',
      'aria-describedby': 'timer-entry-error',
      oninput: () => this.#showEntryError(''),
    });
    const entryError = h('p', { id: 'timer-entry-error', class: 'timer-entry-error', 'aria-live': 'polite' });
    const entry = h(
      'form',
      {
        class: 'timer-entry',
        hidden: true,
        novalidate: true,
        dataset: { noTimer: '' },
        onsubmit: (e) => this.#submitTyped(e),
      },
      entryLabel,
      // A visible button: the iPhone decimal keypad has no return key.
      h('div', { class: 'timer-entry-row' }, input, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Add')),
      entryError,
    );
    const stage = h('div', { class: 'timer-stage' }, display, entry, note);

    const penaltyButtons = PENALTIES.map(({ value, label }) =>
      h(
        'button',
        { type: 'button', 'aria-pressed': 'false', dataset: { penalty: String(value) }, onclick: () => this.#setPenalty(value) },
        label,
      ),
    );
    const lastResult = h('span', { class: 'timer-last-result', hidden: true });
    const barNote = h('p', { id: 'timer-last-note', class: 'timer-last-note', hidden: true });
    const bar = h(
      'div',
      { class: 'timer-last', role: 'group', 'aria-label': 'Last solve', hidden: true, dataset: { noTimer: '' } },
      lastResult,
      h('div', { class: 'seg', role: 'group', 'aria-label': 'Penalty' }, penaltyButtons),
      h(
        'button',
        {
          type: 'button',
          class: 'icon-btn',
          'aria-label': 'Comment and details',
          title: 'Comment and details',
          onclick: () => this.#openLast(),
        },
        icon('comment'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'icon-btn timer-last-delete',
          'aria-label': 'Delete this solve',
          title: 'Delete this solve',
          onclick: () => this.#deleteLast(),
        },
        icon('trash'),
      ),
      barNote,
    );

    const help = h('p', { id: 'timer-help', class: 'sr-only' });
    const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true' });
    return {
      display,
      note,
      entry,
      entryLabel,
      input,
      entryError,
      stage,
      bar,
      lastResult,
      penaltyButtons,
      barNote,
      help,
      live,
    };
  }

  #subscribe() {
    const { timer, bus, settings } = this.#ctx;
    const render = () => this.#render();
    this.#offs.push(
      timer.on('state', (change) => this.#onState(change)),
      timer.on('stop', (result) => this.#onStop(result)),
      timer.on('memo', render),
      timer.on('inspection-warning', (warning) => this.#onWarning(warning)),
      bus.on('event', () => this.#onEventChange()),
      bus.on('scope', render),
      bus.on('data', render),
      bus.on('solve:added', render),
      settings.on('change', (change) => this.#onSettingChange(change)),
    );
  }

  // ---- events -------------------------------------------------------------------------------

  #onState({ state, prev }) {
    const wasInspecting = this.#inInspection;
    this.#inInspection = this.#inspectionActive();
    if (state === 'inspecting' && prev === 'idle') {
      this.#alerts.schedule(this.#ctx.settings.get('inspectionAlerts'));
      this.#announce('Inspection started');
    } else if (state === 'running' || state === 'idle') {
      this.#alerts.cancel();
    }
    // Only a cancel (Esc, the Cancel button, a lost hold) ends an inspection in idle. The
    // focused Cancel button disappears with it, so say what happened.
    if (state === 'idle' && wasInspecting) this.#announce('Inspection cancelled');
    if (state === 'ready') this.#announce('Ready');
    if (state === 'running') this.#announce('Started');
    if (state === 'idle') this.#configureTimer(); // settings for the next attempt
    if (OVERLAY_STATES.has(state)) this.#wakeLock.poke();
    this.#render();
    this.#syncLoop();
  }

  #onStop(result) {
    this.#lastStop = result;
    if (this.#ctx.view.event().kind === 'mbld') {
      this.#askCubes(result);
    } else {
      const fields = { t: result.t, p: result.p };
      if (result.m !== undefined) fields.m = result.m;
      this.#save(fields);
    }
    this.#announce(this.#resultText(result));
    this.#render();
  }

  #onWarning({ seconds }) {
    // Beeps and speech reach everyone; with alerts off, at least tell screen readers.
    if (this.#ctx.settings.get('inspectionAlerts') === 'off') this.#announce(`${seconds} seconds`);
  }

  #onEventChange() {
    const { timer } = this.#ctx;
    if (timer.state !== 'idle') timer.reset();
    this.#configureTimer();
    this.#lastStop = null;
    this.#ui.input.value = '';
    this.#showEntryError('');
    this.#render();
    this.#syncLoop();
    this.#focusEntry();
  }

  #onSettingChange({ key, value }) {
    if (key === 'wakeLock') this.#wakeLock.setEnabled(value);
    if (TIMER_SETTINGS.has(key)) this.#configureTimer();
    if (key === 'inputMode' && this.#typedEntry() && this.#ctx.timer.state !== 'idle') this.#ctx.timer.reset();
    this.#render();
    this.#syncLoop();
  }

  /** Runs synchronously inside keydown / touchend / mouse pointerdown / click. */
  #gesture() {
    if (this.#alertsWanted()) this.#alerts.unlock();
    this.#wakeLock.poke();
  }

  #onClick = () => this.#gesture();

  /**
   * With another finger already down (usually the one holding the timer), the browser sends no
   * click for a tap on Cancel, so the touch itself cancels. A lone tap clicks as usual.
   */
  #onCancelTouch(e) {
    if ((e.touches?.length ?? 0) < 2) return;
    e.preventDefault(); // no click or mouse events afterwards
    this.#ctx.timer.cancel();
  }

  #isBlocked(e) {
    // Keys on the focused Cancel button are its own: Space and Enter press it, so they never
    // start a solve. Escape still reaches the timer, which cancels too.
    const onCancelButton = e?.target === this.#cancelButton && !this.#cancelButton.hidden;
    if (onCancelButton && e.type === 'keydown' && e.key !== 'Escape') return true;
    return anyDialogOpen() || isTextEntryTarget(e?.target) || this.#typedEntry();
  }

  // ---- timer configuration ----------------------------------------------------------------

  #configureTimer() {
    const { settings, timer } = this.#ctx;
    const ev = this.#ctx.view.event();
    timer.configure({
      holdDelay: settings.get('holdDelay'),
      inspection: settings.get('inspection') && ev.inspection,
      memoSplit: settings.get('memoSplit') && ev.bld,
    });
  }

  /** Typed entry replaces the timer: the user's choice, and always for Fewest Moves. */
  #typedEntry() {
    return this.#ctx.settings.get('inputMode') === 'typing' || this.#ctx.view.event().kind === 'fmc';
  }

  #alertsWanted() {
    const { settings } = this.#ctx;
    return (
      settings.get('inspection') &&
      this.#ctx.view.event().inspection &&
      settings.get('inspectionAlerts') !== 'off' &&
      !this.#typedEntry()
    );
  }

  /** An inspection is underway (also during a hold that started from it). */
  #inspectionActive() {
    const { state, holdingFrom } = this.#ctx.timer;
    return state === 'inspecting' || ((state === 'holding' || state === 'ready') && holdingFrom === 'inspecting');
  }

  #awaitingSave() {
    return this.#pendingSaves > 0 || this.#askingCubes;
  }

  // ---- rendering ------------------------------------------------------------------------------

  #render() {
    if (this.#destroyed) return;
    const state = this.#ctx.timer.state;
    const ev = this.#ctx.view.event();
    const typed = this.#typedEntry();
    for (const name of STATES) this.#panel.classList.toggle(`is-${name}`, name === state);
    this.#panel.classList.toggle('is-typing', typed);
    this.#overlay.hidden = !OVERLAY_STATES.has(state);
    // For the whole inspection, also during a hold from it: the other hand can still tap it.
    this.#cancelButton.hidden = !this.#inspectionActive();
    document.documentElement.classList.toggle('is-solving', this.#focusMode(state));

    const { display, note, entry, help } = this.#ui;
    display.hidden = typed;
    note.hidden = typed;
    entry.hidden = !typed;
    help.textContent = typed ? HELP_TYPING : HELP_TIMER;
    if (typed) {
      this.#renderEntry(ev);
    } else {
      this.#drawDisplay();
      note.textContent = this.#noteText(state, ev);
    }
    this.#renderBar(ev, typed);
  }

  #focusMode(state) {
    if (!this.#ctx.settings.get('focusMode')) return false;
    return FOCUS_STATES.has(state) || (state === 'holding' && this.#ctx.timer.holdingFrom === 'inspecting');
  }

  /** Update the big digits; cheap enough for every animation frame. */
  #drawDisplay() {
    const text = this.#displayText();
    if (text === this.#shownText) return;
    this.#shownText = text;
    const { display } = this.#ui;
    display.textContent = text;
    const em = textWidthEm(text).toFixed(2);
    if (em !== this.#shownEm) {
      this.#shownEm = em;
      display.style.setProperty('--timer-em', em);
    }
  }

  #displayText() {
    const { timer, settings } = this.#ctx;
    const decimals = settings.get('decimals');
    if (this.#inspectionActive()) return countdownText(timer.inspectionElapsed());
    switch (timer.state) {
      case 'holding':
      case 'ready':
        return formatTime(0, settings.get('liveTimer') === 'seconds' ? 0 : decimals);
      case 'running':
        return this.#liveText(timer.elapsed(), decimals);
      case 'stopped':
        return this.#resultText({ t: Math.floor(timer.elapsed()), p: timer.penalty });
      default:
        return this.#idleText();
    }
  }

  #liveText(ms, decimals) {
    switch (this.#ctx.settings.get('liveTimer')) {
      case 'seconds':
        return formatTime(ms, 0);
      case 'hidden':
        return 'solving';
      default:
        return formatTime(ms, decimals);
    }
  }

  /** Idle: the attempt that is still being saved, else the last result in scope, else 0.00. */
  #idleText() {
    if (this.#awaitingSave() && this.#lastStop) return this.#resultText(this.#lastStop);
    const last = this.#ctx.view.solves().at(-1);
    return last ? this.#resultText(last) : formatTime(0, this.#ctx.settings.get('decimals'));
  }

  #resultText(solve) {
    const ev = this.#ctx.view.event();
    const decimals = this.#ctx.settings.get('decimals');
    // A Multi-Blind attempt has no cube count until its dialog is answered.
    if (ev.kind === 'mbld' && !solve.mb) return formatTime(solve.t, decimals);
    return formatSolve(solve, ev, decimals);
  }

  #noteText(state, ev) {
    const { timer } = this.#ctx;
    if (Object.hasOwn(STATE_NOTES, state)) return STATE_NOTES[state];
    if (state === 'running') return joinParts([PENALTY_NOTES.get(timer.penalty), this.#memoText(timer.memo)]);
    if (state === 'stopped') {
      const solve = { t: Math.floor(timer.elapsed()), p: timer.penalty };
      if (timer.memo !== null) solve.m = timer.memo;
      return this.#detailText(solve, ev);
    }
    if (this.#awaitingSave() && this.#lastStop) return this.#detailText(this.#lastStop, ev);
    const last = this.#ctx.view.solves().at(-1);
    return last ? this.#detailText(last, ev) : '';
  }

  /** Small print under a result: the penalty breakdown, Multi-Blind points, memo split. */
  #detailText(solve, ev) {
    const decimals = this.#ctx.settings.get('decimals');
    const parts = [];
    if (ev.kind === 'mbld') {
      if (solve.mb) parts.push(formatSolveLong(solve, ev, decimals));
    } else if (ev.kind === 'time' && solve.p !== 0 && solve.t > 0) {
      parts.push(formatSolveLong(solve, ev, decimals)); // "14.34 (12.34 + 2)", "DNF(12.34)"
    }
    parts.push(this.#memoText(solve.m));
    return joinParts(parts);
  }

  #memoText(ms) {
    return Number.isFinite(ms) ? `memo ${formatTime(ms, this.#ctx.settings.get('decimals'))}` : '';
  }

  #renderEntry(ev) {
    const spec = ENTRY[ev.kind] ?? ENTRY.time;
    const { input, entryLabel } = this.#ui;
    // Only touch the attributes on a change, so an open phone keyboard does not flicker.
    if (input.getAttribute('inputmode') !== spec.inputmode) input.setAttribute('inputmode', spec.inputmode);
    if (input.placeholder !== spec.placeholder) input.placeholder = spec.placeholder;
    entryLabel.textContent = spec.label;
  }

  #renderBar(ev, typed) {
    const { bar, lastResult, penaltyButtons, barNote } = this.#ui;
    // Concealed but still taking its space during an attempt and while a new result is being
    // saved, so the digits never jump. It shows again (or not) once the timer is idle.
    const concealed = this.#barConcealed();
    bar.classList.toggle('is-concealed', concealed);
    if (concealed) return;
    const solve = this.#lastSolve();
    bar.hidden = !solve;
    if (!solve) return;
    lastResult.hidden = !typed;
    lastResult.textContent = typed ? `Last: ${this.#resultText(solve)}` : '';
    // A DNF entered without a result can only stay a DNF: OK and +2 are off, and a note says why.
    const noResult = lacksTime(solve, ev);
    for (const button of penaltyButtons) {
      const value = Number(button.dataset.penalty);
      button.hidden = value === 2000 && ev.kind !== 'time'; // Fewest Moves, Multi-Blind: OK / DNF
      button.setAttribute('aria-pressed', String(penaltyPressed(value, solve.p)));
      // Penalties can add up (two +2s): show the actual amount, as the solve dialog does.
      if (value === 2000) setText(button, solve.p > 2000 ? `+${solve.p / 1000}` : '+2');
      const refused = noResult && value !== -1;
      button.disabled = refused;
      if (refused) button.setAttribute('aria-describedby', barNote.id);
      else button.removeAttribute('aria-describedby');
    }
    barNote.hidden = !noResult;
    setText(barNote, noResult ? (NO_RESULT_NOTES[ev.kind] ?? NO_RESULT_NOTES.time) : '');
  }

  #announce(text) {
    if (!text) return;
    const { live } = this.#ui;
    // Identical text would not be read again: vary it invisibly.
    live.textContent = live.textContent === text ? `${text} ` : text;
  }

  // ---- animation frames -------------------------------------------------------------------

  #syncLoop() {
    const wanted = !this.#destroyed && (this.#ctx.timer.state === 'running' || this.#inspectionActive());
    if (wanted && !this.#frame) {
      this.#frame = requestAnimationFrame(this.#tick);
    } else if (!wanted && this.#frame) {
      cancelAnimationFrame(this.#frame);
      this.#frame = 0;
    }
  }

  #tick = (now) => {
    this.#frame = 0;
    if (this.#destroyed) return;
    this.#drawDisplay();
    if (this.#ctx.timer.state === 'running' && now - this.#lastPoke >= RUNNING_POKE_MS) {
      this.#lastPoke = now;
      this.#wakeLock.poke();
    }
    this.#syncLoop();
  };

  // ---- results --------------------------------------------------------------------------------

  #save(fields) {
    this.#pendingSaves += 1;
    run(() => this.#ctx.actions.addResult(fields)).finally(() => {
      this.#pendingSaves -= 1;
      this.#render();
    });
  }

  #submitTyped(e) {
    e.preventDefault();
    const { input } = this.#ui;
    const parsed = parseTimeInput(input.value, this.#ctx.view.event());
    if (parsed.error) {
      this.#showEntryError(parsed.error);
      return;
    }
    this.#showEntryError('');
    input.value = '';
    const fields = { t: parsed.t, p: parsed.p };
    if (parsed.mb) fields.mb = parsed.mb;
    // As for a timed result: until the save is done, the bar would act on the previous solve.
    this.#save(fields);
    this.#render();
  }

  #showEntryError(message) {
    const { input, entryError } = this.#ui;
    entryError.textContent = message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  /**
   * Put the cursor in the typed-entry box, but only with a mouse (a phone keyboard would cover
   * the screen), and never away from another control: a keyboard user stepping through the
   * event picker stays in it.
   */
  #focusEntry() {
    if (!this.#typedEntry() || anyDialogOpen() || focusIsOnControl()) return;
    if (!globalThis.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
    this.#ui.input.focus({ preventScroll: true });
  }

  /** During an attempt, and until its result is saved, the bar would act on the previous solve. */
  #barConcealed() {
    return this.#ctx.timer.state !== 'idle' || this.#awaitingSave();
  }

  /**
   * The solve the bar acts on: the one on screen (the newest in the current scope), while it is
   * the one last added on this page. None while the bar is concealed.
   */
  #lastSolve() {
    if (this.#barConcealed()) return null;
    const id = this.#ctx.state.lastSolveId;
    const shown = this.#ctx.view.solves().at(-1);
    return id && shown?.id === id ? shown : null;
  }

  #setPenalty(value) {
    const solve = this.#lastSolve();
    // A pressed button is the current penalty: pressing it again changes nothing (+4 stays +4).
    if (!solve || penaltyPressed(value, solve.p)) return;
    if (value !== -1 && lacksTime(solve, this.#ctx.view.event())) return; // the button is off
    run(() => this.#ctx.actions.setPenalty(solve.id, value));
  }

  #openLast() {
    const solve = this.#lastSolve();
    if (solve) run(() => this.#ctx.actions.openSolve(solve.id));
  }

  #deleteLast() {
    const solve = this.#lastSolve();
    if (!solve) return;
    const result = formatSolveLong(solve, this.#ctx.view.event(), this.#ctx.settings.get('decimals'));
    confirmDialog({
      title: 'Delete this solve?',
      message: `${result} will be deleted here and on every synced device.`,
      confirmLabel: 'Delete',
      danger: true,
    }).then((ok) => {
      if (ok) run(() => this.#ctx.actions.deleteSolve(solve.id));
    });
  }

  // ---- Multi-Blind ------------------------------------------------------------------------------

  /** Ask "Cubes solved: [x] of [N]" for a stopped Multi-Blind attempt. */
  #askCubes(result, draft = null) {
    this.#askingCubes = true;
    const { settings, state } = this.#ctx;
    const scramble = state.scramble;
    const scrambled = scramble?.eventId === state.eventId && Array.isArray(scramble.parts) ? scramble.parts.length : 0;
    const solvedInput = cubeInput('timer-mbld-solved', draft?.solved ?? '', true);
    const attemptedInput = cubeInput(
      'timer-mbld-attempted',
      draft?.attempted ?? String(scrambled >= 2 ? scrambled : settings.get('mbldCount')),
      false,
    );
    const error = h('p', { class: 'timer-mbld-error', 'aria-live': 'polite' });
    let dialog = null;

    const submit = () => {
      const read = readCubes(solvedInput.value, attemptedInput.value);
      error.textContent = read.error ?? '';
      markInvalid(solvedInput, read.field === 'solved');
      markInvalid(attemptedInput, read.field === 'attempted');
      if (!read.error) dialog.close(read);
    };
    // Enter submits from either box (a form with two fields and no submit button would not).
    const onKeyDown = (e) => {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      submit();
    };
    solvedInput.addEventListener('keydown', onKeyDown);
    attemptedInput.addEventListener('keydown', onKeyDown);

    const body = h(
      'form',
      {
        class: 'timer-mbld',
        novalidate: true,
        onsubmit: (e) => {
          e.preventDefault();
          submit();
        },
      },
      h('p', { class: 'timer-mbld-time' }, 'Time ', h('strong', null, formatTime(result.t, settings.get('decimals')))),
      h(
        'div',
        { class: 'timer-mbld-row' },
        h('div', { class: 'field' }, h('label', { for: solvedInput.id }, 'Cubes solved'), solvedInput),
        h('span', { class: 'timer-mbld-of', 'aria-hidden': 'true' }, 'of'),
        h('div', { class: 'field' }, h('label', { for: attemptedInput.id }, 'Cubes attempted'), attemptedInput),
      ),
      error,
    );
    dialog = openDialog({
      title: 'Multi-Blind result',
      body,
      className: 'timer-mbld-dialog',
      actions: [
        { label: 'Discard', kind: 'ghost', value: DISCARD },
        { label: 'Save', kind: 'primary', onClick: submit },
      ],
      onClose: (value) =>
        this.#cubesAnswered(result, value, { solved: solvedInput.value, attempted: attemptedInput.value }),
    });
  }

  #cubesAnswered(result, value, draft) {
    if (this.#destroyed) return;
    if (value && typeof value === 'object') {
      const fields = { t: result.t, p: 0, mb: [value.solved, value.attempted] };
      if (result.m !== undefined) fields.m = result.m;
      this.#save(fields);
      this.#askingCubes = false;
      return;
    }
    if (value === DISCARD) {
      this.#discardAttempt();
      return;
    }
    // Closed with Esc, the X or a tap outside: easy to do by accident after a long attempt.
    confirmDialog({
      title: 'Discard this attempt?',
      message: `The Multi-Blind time ${formatTime(result.t, this.#ctx.settings.get('decimals'))} will not be saved.`,
      confirmLabel: 'Discard',
      cancelLabel: 'Keep',
      danger: true,
    }).then((discard) => {
      if (this.#destroyed) return;
      if (discard) this.#discardAttempt();
      else this.#askCubes(result, draft);
    });
  }

  #discardAttempt() {
    this.#askingCubes = false;
    this.#render();
  }
}

// ---- helpers --------------------------------------------------------------------------------------

/** "15" … "1" while inspection may still start cleanly, then "+2", then "DNF". */
function countdownText(ms) {
  if (ms >= INSPECTION_DNF_MS) return 'DNF';
  if (ms >= INSPECTION_PLUS2_MS) return '+2';
  return String(Math.ceil((INSPECTION_PLUS2_MS - ms) / 1000));
}

/**
 * Approximate width of `text` in em for the timer font (tabular digits), so CSS can shrink
 * long results to fit the panel: font-size = min(size, 94cqi / --timer-em).
 */
function textWidthEm(text) {
  let em = 0;
  for (const ch of text) {
    if (ch >= '0' && ch <= '9') em += 0.6;
    else if (ch === '.' || ch === ':' || ch === ',' || ch === ' ') em += 0.3;
    else if (ch === '/' || ch === '(' || ch === ')') em += 0.38;
    else if (ch >= 'a' && ch <= 'z') em += 0.56;
    else em += 0.72;
  }
  return Math.max(em, 1);
}

function joinParts(parts) {
  return parts.filter(Boolean).join(' · ');
}

/** A penalty button is pressed for penalty `p`; +2 also stands for +2s that add up (+4). */
function penaltyPressed(value, p) {
  return value > 0 ? p > 0 : p === value;
}

/** Only write text that changed (the bar re-renders on every data change). */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

/** Some element other than the page itself has the keyboard focus. */
function focusIsOnControl() {
  const active = document.activeElement;
  return Boolean(active) && active !== document.body && active !== document.documentElement;
}

/** Run an app action; errors are logged (the actions report failures to the user). */
function run(action) {
  let pending;
  try {
    pending = action();
  } catch (err) {
    pending = Promise.reject(err);
  }
  return Promise.resolve(pending).catch((err) => console.error('[timer view]', err));
}

function cubeInput(id, value, autofocus) {
  return h('input', {
    id,
    class: 'input timer-mbld-input',
    type: 'number',
    inputmode: 'numeric',
    min: '0',
    max: '200',
    step: '1',
    required: true,
    autofocus,
    value: String(value),
  });
}

function markInvalid(input, invalid) {
  if (invalid) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

/** Validate the Multi-Blind dialog: { solved, attempted } or { error, field }. */
function readCubes(solvedText, attemptedText) {
  const solved = wholeNumber(solvedText);
  if (solved === null) return { error: 'Type how many cubes you solved.', field: 'solved' };
  const attempted = wholeNumber(attemptedText);
  if (attempted === null || attempted < 2 || attempted > 200) {
    return { error: 'Cubes attempted must be a whole number from 2 to 200.', field: 'attempted' };
  }
  if (solved > attempted) return { error: 'Solved cubes cannot be more than attempted cubes.', field: 'solved' };
  return { solved, attempted };
}

function wholeNumber(text) {
  const value = String(text).trim();
  return /^\d{1,3}$/.test(value) ? Number(value) : null;
}
