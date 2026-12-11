// App header (DESIGN.md 11.3): event and session pickers, the "new session" button, the
// sync status indicator (DESIGN.md 10.4) and the settings button. Renders into #header.
//
// Each picker is a native <select> (the system picker is the best list UI on phones)
// laid invisibly over a styled face. The face follows the theme colors, shows a shorter
// label on narrow screens ("3x3" instead of "3x3x3 Cube") and truncates cleanly, which a
// bare <select> cannot do reliably in every browser.

import { h, setChildren } from '../util/dom.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { EVENTS, getEvent } from '../events.js';
import { APP_NAME } from '../config.js';

/** Indicator per SyncEngine status state. `label` is shown; `name` is read by screen readers. */
const SYNC_STATES = Object.freeze({
  off: { label: 'Sync off', name: 'Sync off', icon: 'cloud-off' },
  idle: { label: 'Synced', name: 'Synced', icon: 'cloud-check' },
  pending: { label: 'Waiting', name: 'Waiting to sync', icon: 'cloud-up' },
  syncing: { label: 'Syncing', name: 'Syncing', icon: 'sync', spin: true },
  offline: { label: 'Offline', name: 'Offline', icon: 'cloud-off' },
  error: { label: 'Sync error', name: 'Sync error', icon: 'alert' },
  auth: { label: 'Fix sync', name: 'Fix sync', icon: 'alert' },
});

// The only timer states in which switching event or session cannot disturb an attempt.
const SETTLED_TIMER_STATES = new Set(['idle', 'stopped']);

const ALL_SESSIONS = 'all';

/**
 * Render the header into #header and keep it current. Re-renders the pickers on the bus
 * events 'event', 'scope' and 'data', the sync indicator on 'sync', and disables the
 * event and session controls on 'timer' while an attempt is underway.
 *
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @returns {() => void} unmount: removes the bus listeners
 */
export function mountHeader(ctx) {
  const root = document.getElementById('header');
  if (!root) throw new Error('mountHeader: #header is missing from the page');

  const eventPicker = createEventPicker(ctx);
  const sessionPicker = createSessionPicker(ctx);
  const newSessionButton = iconButton('plus', 'New session', () => ctx.actions.newSession());
  const syncIndicator = createSyncIndicator(ctx);
  const settingsButton = iconButton('settings', 'Settings', () => ctx.actions.openSettings());

  setChildren(
    root,
    h('h1', { class: 'sr-only' }, APP_NAME),
    h('div', { class: 'hdr-group hdr-start' }, eventPicker.root, sessionPicker.root, newSessionButton),
    h('div', { class: 'hdr-group hdr-end' }, syncIndicator.root, settingsButton),
  );

  const setLocked = (locked) => {
    eventPicker.setDisabled(locked);
    sessionPicker.setDisabled(locked);
    newSessionButton.disabled = locked;
  };

  eventPicker.render();
  sessionPicker.render();
  syncIndicator.render(ctx.sync?.status);
  setLocked(isAttemptUnderway(ctx.timer?.state));

  const unsubscribers = [
    ctx.bus.on('event', () => {
      eventPicker.render();
      sessionPicker.render();
    }),
    ctx.bus.on('scope', () => sessionPicker.render()),
    ctx.bus.on('data', () => sessionPicker.render()),
    ctx.bus.on('sync', (status) => syncIndicator.render(status)),
    ctx.bus.on('timer', (change) => setLocked(isAttemptUnderway(change?.state))),
  ];
  return () => unsubscribers.forEach((off) => off());
}

function isAttemptUnderway(timerState) {
  return typeof timerState === 'string' && !SETTLED_TIMER_STATES.has(timerState);
}

function iconButton(name, label, onClick) {
  return h(
    'button',
    { type: 'button', class: `icon-btn hdr-${name}`, 'aria-label': label, title: label, onclick: onClick },
    icon(name),
  );
}

/** Run an action that may return a promise or throw; always returns a promise. */
function callAction(fn) {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

function reportFailure(what, err) {
  console.error(err);
  toast(`${what}: ${err?.message ?? err}`, { kind: 'error', timeout: 6000 });
}

// ---- pickers ------------------------------------------------------------------------

/**
 * A native <select> laid over a styled face (see the top of this file). `label` is the
 * select's accessible name; the face is hidden from assistive technology.
 */
function createPicker(label, className) {
  const longText = h('span', { class: 'hdr-pick-long' });
  const shortText = h('span', { class: 'hdr-pick-short' });
  const select = h('select', { 'aria-label': label });
  const root = h(
    'div',
    { class: `hdr-pick ${className}` },
    h(
      'span',
      { class: 'hdr-pick-face', 'aria-hidden': 'true' },
      h('span', { class: 'hdr-pick-text' }, longText, shortText),
      icon('chevron-down', { size: 16, className: 'hdr-pick-chev' }),
    ),
    select,
  );

  // After a mouse or touch choice, hand the keyboard back to the page so the next Space
  // starts the timer instead of reopening this select. Keyboard users keep their focus.
  let pointerUsed = false;
  select.addEventListener('pointerdown', () => {
    pointerUsed = true;
  });
  select.addEventListener('keydown', () => {
    pointerUsed = false;
  });

  return {
    root,
    select,
    setFace(long, short = long) {
      longText.textContent = long;
      shortText.textContent = short;
    },
    setDisabled(disabled) {
      select.disabled = disabled;
      root.classList.toggle('is-disabled', disabled);
    },
    releaseFocus() {
      if (pointerUsed) select.blur();
      pointerUsed = false;
    },
  };
}

function createEventPicker(ctx) {
  const picker = createPicker('Event', 'hdr-event');
  for (const ev of EVENTS) picker.select.append(h('option', { value: ev.id }, ev.name));

  const show = (ev) => {
    picker.select.value = ev.id;
    picker.setFace(ev.name, ev.short);
  };
  const render = () => show(getEvent(ctx.state.eventId));

  // Loading a long log takes a moment, so the face shows the choice right away; once the
  // action settles it shows the real state again (it may have been refused, e.g. while
  // the timer runs). Only the latest choice may do that, so quick changes never flicker.
  let latestChoice = 0;
  picker.select.addEventListener('change', () => {
    const ev = getEvent(picker.select.value);
    const choice = ++latestChoice;
    show(ev);
    picker.releaseFocus();
    callAction(() => ctx.actions.setEvent(ev.id))
      .catch((err) => reportFailure(`Couldn't open ${ev.name}`, err))
      .finally(() => {
        if (choice === latestChoice) render();
      });
  });

  return { root: picker.root, render, setDisabled: picker.setDisabled };
}

function createSessionPicker(ctx) {
  const picker = createPicker('Session', 'hdr-session');
  let optionsKey = null;

  const render = () => {
    const sessions = listSessions(ctx);
    // Rebuild the options only when they change: replacing them under an open picker
    // (a sync can land at any moment) would close it.
    const key = sessions.map(({ n, count }) => `${n}:${count}`).join(',');
    if (key !== optionsKey) {
      optionsKey = key;
      setChildren(
        picker.select,
        sessions.map((session) => h('option', { value: String(session.n) }, sessionLabel(session))),
        h('option', { value: ALL_SESSIONS }, 'All sessions'),
      );
    }
    if (ctx.settings.get('scope') === 'all') {
      picker.select.value = ALL_SESSIONS;
      picker.setFace('All sessions');
      return;
    }
    const n = ctx.state.session;
    const active = sessions.find((session) => session.n === n);
    picker.select.value = String(n);
    picker.setFace(active ? sessionLabel(active) : `Session ${n}`, `Session ${n}`);
  };

  picker.select.addEventListener('change', () => {
    const value = picker.select.value;
    picker.releaseFocus();
    callAction(() => (value === ALL_SESSIONS ? ctx.actions.setScope('all') : ctx.actions.selectSession(Number(value))))
      .catch((err) => reportFailure("Couldn't switch sessions", err))
      // The actions re-render through the 'scope' event; this also puts the selection
      // back when an action was refused or failed.
      .finally(render);
  });

  return { root: picker.root, render, setDisabled: picker.setDisabled };
}

/**
 * Sessions of the current event with their solve counts, ascending. Includes the active
 * session even while it is new and still empty.
 */
function listSessions(ctx) {
  const counts = new Map();
  for (const solve of ctx.view.allSolves()) counts.set(solve.s, (counts.get(solve.s) ?? 0) + 1);
  const numbers = new Set(ctx.store.sessionNumbers(ctx.state.eventId));
  const active = ctx.state.session;
  if (Number.isInteger(active) && active >= 1) numbers.add(active);
  return [...numbers].sort((a, b) => a - b).map((n) => ({ n, count: counts.get(n) ?? 0 }));
}

function sessionLabel({ n, count }) {
  return `Session ${n} (${count > 0 ? count.toLocaleString() : 'new'})`;
}

// ---- sync indicator -----------------------------------------------------------------

function createSyncIndicator(ctx) {
  const label = h('span', { class: 'hdr-sync-label' });
  let glyph = icon(SYNC_STATES.off.icon);
  const button = h(
    'button',
    { type: 'button', class: 'icon-btn hdr-sync', onclick: () => ctx.actions.openSettings('sync') },
    glyph,
    label,
  );
  let shownState = null;

  const render = (status) => {
    const state = Object.hasOwn(SYNC_STATES, status?.state) ? status.state : 'off';
    const info = SYNC_STATES[state];
    if (state !== shownState) {
      shownState = state;
      const next = icon(info.icon, { className: info.spin ? 'spin' : '' });
      glyph.replaceWith(next);
      glyph = next;
      label.textContent = info.label;
      button.dataset.state = state;
      button.setAttribute('aria-label', info.name);
    }
    button.title = syncDetails(info.label, status);
  };

  return { root: button, render };
}

/** Tooltip text: the label plus the engine's message or the last sync time. */
function syncDetails(label, status) {
  if (status?.message) return `${label}: ${status.message}`;
  if (Number.isFinite(status?.lastSyncAt)) return `${label}, last synced ${formatWhen(status.lastSyncAt)}`;
  return label;
}

function formatWhen(ms) {
  const date = new Date(ms);
  const today = date.toDateString() === new Date().toDateString();
  return today
    ? date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
