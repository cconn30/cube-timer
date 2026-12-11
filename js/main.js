// App entry point: creates the services, the shared context (DESIGN.md section 9),
// mounts the UI, and wires everything together.

import { Emitter } from './util/bus.js';
import { $, h, isTextEntryTarget } from './util/dom.js';
import { getEvent, isEventId } from './events.js';
import { Settings, applyTheme, THEME_KEYS, loadSyncConfig, saveSyncConfig } from './settings.js';
import { openStore } from './store.js';
import { computeStats, personalBests } from './stats.js';
import { formatSolve, lacksTime } from './util/format.js';
import { Timer } from './timer.js';
import { ScrambleService } from './scramble.js';
import { SyncEngine } from './sync/sync.js';
import { GitHubClient } from './sync/github.js';
import { takePairHash, pairThisDevice } from './pairing.js';
import { toast } from './ui/toast.js';
import { confirmDialog, alertDialog, anyDialogOpen } from './ui/dialog.js';
import { mountHeader } from './ui/header.js';
import { mountTabbar } from './ui/tabbar.js';
import { mountScrambleView } from './ui/scramble-view.js';
import { mountTimerView } from './ui/timer-view.js';
import { mountStatsView } from './ui/stats-view.js';
import { mountLogView } from './ui/log-view.js';
import { openSolveDialog } from './ui/solve-dialog.js';
import { openAverageDialog } from './ui/average-dialog.js';
import { openExploreDialog } from './ui/explore-dialog.js';
import { openSettings } from './ui/settings-dialog.js';

const ACTIVE_TIMER_STATES = new Set(['inspecting', 'holding', 'ready', 'running']);

/** Why a penalty change is refused for a DNF typed without a result (lacksTime); the bar says the same. */
const noResultNote = (ev) =>
  `This DNF was entered without a ${ev?.kind === 'fmc' ? 'move count' : 'time'}, so it stays a DNF.`;

/** Web Lock held by the one tab or window that runs this copy of the app (the path tells copies apart). */
const TAB_LOCK = `cubetimer-tab:${new URL('./', location.href).pathname}`;

/** An update reloads the page once the app has been calm this long; checked this often. */
const RELOAD_SETTLE_MS = 500;
const RELOAD_CHECK_MS = 250;

/** 'single' -> 'single', 'ao5' -> 'Ao5', 'mo3' -> 'Mo3'. */
const statLabel = (key) => (key === 'single' ? 'single' : key[0].toUpperCase() + key.slice(1));

async function main() {
  // A pairing link carries the sync token: out of the address bar before anything else runs.
  const pairingLinks = watchPairingLinks();

  // ---- one tab at a time ---------------------------------------------------------------
  // Two running copies would overwrite each other's times and settings, so both are read
  // only once this tab holds the lock.
  let leave = () => location.reload();
  const outdated = await claimTab(() => leave(), { pairingLink: pairingLinks.waiting });

  // ---- settings & theme ------------------------------------------------------
  const settings = new Settings();
  applyTheme(settings);
  settings.on('change', ({ key }) => {
    if (THEME_KEYS.includes(key)) applyTheme(settings);
  });

  // ---- data ------------------------------------------------------------------
  const store = await openStore();
  if (!store.persistent) {
    toast("This browser won't let the timer save data, so times will be lost when the page closes.", {
      kind: 'error',
      timeout: 0,
      // The toast closes itself when its button is pressed.
      action: { label: 'Dismiss', onClick: () => {} },
    });
  }

  const bus = new Emitter();
  const state = {
    eventId: settings.get('eventId'),
    session: 1,
    scramble: null,
    lastSolveId: null,
    tab: 'timer',
    saving: false, // a finished solve is being saved
    pairing: false, // a pairing link is being asked about; it lives only in memory until saved
  };
  await store.loadEvent(state.eventId);
  state.session = activeSessionFor(state.eventId);

  // ---- derived view data (memoized until something changes) ---------------------
  let cache = null;
  const invalidate = () => {
    cache = null;
  };
  function ensureCache() {
    if (cache) return cache;
    const all = store.solves(state.eventId);
    const solves = settings.get('scope') === 'all' ? all : all.filter((s) => s.s === state.session);
    cache = { all, solves, stats: null };
    return cache;
  }
  const view = {
    solves: () => ensureCache().solves,
    allSolves: () => ensureCache().all,
    stats() {
      const c = ensureCache();
      c.stats ??= computeStats(c.solves, getEvent(state.eventId), { decimals: settings.get('decimals') });
      return c.stats;
    },
    event: () => getEvent(state.eventId),
  };

  function activeSessionFor(eventId) {
    const chosen = settings.get('activeSessions')[eventId];
    return Number.isInteger(chosen) && chosen >= 1 ? chosen : store.latestSession(eventId);
  }

  function setActiveSession(eventId, n) {
    const map = settings.get('activeSessions');
    if (n == null) delete map[eventId];
    else map[eventId] = n;
    settings.set('activeSessions', map);
  }

  // ---- services -----------------------------------------------------------------
  const timer = new Timer();
  const scrambles = new ScrambleService();
  const timerBusy = () => ACTIVE_TIMER_STATES.has(timer.state);
  const sync = new SyncEngine({
    store,
    loadConfig: () => loadSyncConfig(),
    isBusy: timerBusy,
    createClient: (cfg) => new GitHubClient(cfg),
  });
  // Another tab took the timer over: stop syncing at once, then reload to show the notice.
  leave = () => {
    try {
      sync.stop();
    } finally {
      location.reload();
    }
  };

  // ---- scrambles ----------------------------------------------------------------
  let scrambleSeq = 0;
  async function requestScramble() {
    const seq = ++scrambleSeq;
    const eventId = state.eventId;
    state.scramble = null;
    bus.emit('scramble', { scramble: null });
    const scramble = await scrambles.next(eventId, { mbldCount: settings.get('mbldCount') });
    if (seq !== scrambleSeq || state.eventId !== eventId) return; // superseded
    state.scramble = scramble;
    bus.emit('scramble', { scramble });
  }

  // The scramble on screen when the current attempt began. One that arrives during the
  // solve was never seen, so it must not be saved with it.
  let attempt = null; // { scramble, stopped }
  // Counts attempts started and results added: an event switch still loading gives way to them.
  let activity = 0;

  // ---- actions --------------------------------------------------------------------
  function emitScope() {
    invalidate();
    bus.emit('scope', { scope: settings.get('scope'), session: state.session });
  }

  let eventSeq = 0;
  const actions = {
    async setEvent(eventId) {
      if (!isEventId(eventId) || timerBusy()) return;
      // Only the latest pick counts: going back to the event on screen drops one still loading.
      const seq = ++eventSeq;
      if (eventId === state.eventId) return;
      timer.reset();
      const before = activity;
      await store.loadEvent(eventId);
      // An attempt started or a result saved while the log loaded keeps the event (and the
      // scramble) it was made with, so the switch is dropped; the header shows the real event.
      if (seq !== eventSeq || activity !== before || timerBusy()) return;
      state.eventId = eventId;
      settings.set('eventId', eventId);
      state.session = activeSessionFor(eventId);
      state.lastSolveId = null;
      attempt = null;
      invalidate();
      bus.emit('event', { eventId });
      requestScramble();
    },

    setScope(scope) {
      if (scope !== 'session' && scope !== 'all') return;
      settings.set('scope', scope);
      emitScope();
    },

    selectSession(n) {
      if (!Number.isInteger(n) || n < 1) return;
      state.session = n;
      setActiveSession(state.eventId, n);
      settings.set('scope', 'session');
      emitScope();
    },

    newSession() {
      const next = Math.max(store.latestSession(state.eventId), state.session) + 1;
      state.lastSolveId = null;
      actions.selectSession(next);
      toast(`Started session ${next}`);
    },

    async deleteSession() {
      const eventId = state.eventId;
      const n = state.session;
      const ids = store
        .solves(eventId)
        .filter((s) => s.s === n)
        .map((s) => s.id);
      if (ids.length === 0) {
        toast('This session has no solves.');
        return false;
      }
      const ok = await confirmDialog({
        title: `Delete session ${n}?`,
        message: `This permanently deletes ${ids.length} ${getEvent(eventId).name} solve${ids.length === 1 ? '' : 's'} on every synced device.`,
        confirmLabel: 'Delete session',
        danger: true,
      });
      if (!ok) return false;
      await store.removeMany(ids);
      setActiveSession(eventId, null);
      state.session = activeSessionFor(eventId);
      state.lastSolveId = null;
      emitScope();
      toast(`Deleted session ${n}`);
      return true;
    },

    newScramble() {
      attempt = null; // a result typed from now on goes with the new scramble
      return requestScramble();
    },

    async addResult({ t, p, mb, m, c }) {
      const eventId = state.eventId;
      const ev = getEvent(eventId);
      // A timed result keeps the scramble shown when its attempt began; a typed one, the
      // scramble on screen now.
      const shown = attempt ? attempt.scramble : state.scramble;
      attempt = null;
      activity += 1;
      const sc = shown?.eventId === eventId ? shown.text : '';
      const before = store.solves(eventId).slice();
      // Until the new solve is saved, penalty and delete shortcuts would still act on the
      // previous solve, so they are paused (see installShortcuts).
      state.saving = true;
      try {
        const fields = { e: eventId, s: state.session, t, p, sc };
        if (mb) fields.mb = mb;
        if (m != null) fields.m = m;
        if (c) fields.c = c;
        const solve = await store.add(fields);
        state.lastSolveId = solve.id;
        const pbs = personalBests(before, store.solves(eventId), ev, { decimals: settings.get('decimals') });
        bus.emit('solve:added', { solve, pbs });
        if (pbs.length) {
          toast(`New personal best: ${pbs.map(statLabel).join(', ')}!`, { kind: 'pb', timeout: 4000 });
        }
      } catch (err) {
        console.error(err);
        toast(`Couldn't save that solve: ${err.message}`, { kind: 'error', timeout: 8000 });
      } finally {
        state.saving = false;
      }
      requestScramble();
    },

    setPenalty(id, p) {
      // A DNF typed without a time has nothing to fall back to: only DNF fits it.
      const solve = store.get(id);
      const ev = solve && getEvent(solve.e);
      if (p !== -1 && lacksTime(solve, ev)) {
        toast(noResultNote(ev), { timeout: 5000 });
        return Promise.resolve(solve);
      }
      return store.update(id, { p }).catch(reportError);
    },
    setComment: (id, c) => store.update(id, { c }).catch(reportError),
    async deleteSolve(id) {
      try {
        await store.remove(id);
        if (state.lastSolveId === id) state.lastSolveId = null;
      } catch (err) {
        reportError(err);
      }
    },

    openSolve: (id) => openSolveDialog(ctx, id),
    openAverage: (key, endIndex) => openAverageDialog(ctx, key, endIndex),
    // tab: 'progress' | 'distribution' | 'records'; index: a solve to select; window:
    // { from, to } to show and highlight. Indexes are into view.solves().
    openExplore({ tab = 'progress', index = null, window = null } = {}) {
      // Multi-Blind results rank by cubes solved before time, so charts of times would mislead.
      if (view.event().kind === 'mbld') {
        toast('Explore is not available for Multi-Blind.');
        return null;
      }
      return openExploreDialog(ctx, { tab, index, window });
    },
    openSettings: (tab) => openSettings(ctx, tab),

    setTab(tab) {
      if (!['timer', 'times', 'stats'].includes(tab) || tab === state.tab) return;
      state.tab = tab;
      $('#app').dataset.tab = tab;
      bus.emit('tab', { tab });
    },
  };

  function reportError(err) {
    console.error(err);
    toast(err?.message ?? String(err), { kind: 'error', timeout: 6000 });
  }

  const ctx = { settings, store, timer, scrambles, sync, bus, state, view, actions };
  // Handy for debugging from the browser console.
  globalThis.cubeTimer = ctx;

  // ---- data change plumbing ---------------------------------------------------------
  // The browser's database stopped working (iOS can drop the connection after the app
  // was in the background). Times can't be saved until the page reloads. The store's
  // message already says so.
  store.on('error', ({ message }) => {
    toast(message || 'Saving times stopped working. Reload the page to keep saving times.', {
      kind: 'error',
      timeout: 0,
      action: { label: 'Reload', onClick: () => whenTimerIdle(ctx, () => location.reload()) },
    });
  });
  store.on('change', ({ eventId }) => {
    if (eventId !== state.eventId) return;
    // Follow the newest session unless the user picked one on this device.
    state.session = activeSessionFor(eventId);
    if (state.lastSolveId && !store.get(state.lastSolveId)) state.lastSolveId = null;
    invalidate();
    bus.emit('data', { eventId });
  });
  settings.on('change', ({ key }) => {
    if (key === 'decimals') {
      invalidate();
      bus.emit('data', { eventId: state.eventId });
    }
  });
  timer.on('state', ({ state: now, prev }) => {
    if (prev === 'idle') {
      attempt = { scramble: state.scramble, stopped: false };
      activity += 1;
    } else if (now === 'idle' && attempt && !attempt.stopped) {
      attempt = null; // let go before it started: nothing to save
    }
    bus.emit('timer', { state: now, prev });
    if (!ACTIVE_TIMER_STATES.has(now)) sync.notifyIdle();
  });
  // A Multi-Blind result is added only once its dialog is answered, after the timer is idle.
  timer.on('stop', () => {
    if (attempt) attempt.stopped = true;
  });
  sync.on('status', (status) => bus.emit('sync', status));

  // ---- UI ---------------------------------------------------------------------------
  mountHeader(ctx);
  mountTabbar(ctx);
  mountScrambleView(ctx);
  mountTimerView(ctx);
  mountStatsView(ctx);
  mountLogView(ctx);
  installShortcuts(ctx);
  requestScramble();

  // ---- sync -------------------------------------------------------------------------
  // One pairing link at a time, asked about while the timer is idle; the rest of startup does
  // not wait for the answer. A newer link replaces one still waiting for the timer.
  let nextLink = null;
  pairingLinks.deliverTo((link) => {
    if (nextLink) {
      nextLink = link;
      return;
    }
    if (state.pairing) {
      // Another link is being asked about. This one has left the address bar too.
      toast('Finish the current pairing first, then open the new link again.', { timeout: 6000 });
      return;
    }
    nextLink = link;
    state.pairing = true;
    whenTimerIdle(ctx, () => {
      const current = nextLink;
      nextLink = null;
      handlePairing(ctx, current)
        .catch((err) => console.error(err))
        .finally(() => {
          state.pairing = false;
        });
    });
  });
  sync.start();

  // A new version took over while this tab waited for its turn, and only a pairing link kept
  // the old page: reload into the new version once that link has been asked about.
  if (outdated) reloadWhenCalm(ctx);
  else registerServiceWorker(ctx);
}

/**
 * Keyboard shortcuts (DESIGN.md 9.3). qqtimer keys act on the solve on screen (the newest in
 * the current scope): Backspace toggles DNF, "=" toggles +2, "-" clears the penalty, Delete
 * deletes it and Shift+Delete deletes the whole session. Also Alt+1/2/3 = OK/+2/DNF,
 * Alt+Z = delete, Alt+N = new scramble.
 */
function installShortcuts(ctx) {
  window.addEventListener('keydown', (e) => {
    // A key that stopped the timer was already handled (and preventDefault-ed) by the
    // timer input layer; never let that same press also change the solve.
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.repeat || e.isComposing) return;
    if (ctx.timer.state !== 'idle' || ctx.state.saving || anyDialogOpen() || isTextEntryTarget(e.target)) return;
    const action = shortcutFor(e);
    if (!action) return;
    e.preventDefault();
    runShortcut(ctx, action).catch((err) => console.error(err));
  });
}

function shortcutFor(e) {
  if (e.altKey) {
    return { Digit1: 'ok', Digit2: 'plus2', Digit3: 'dnf', KeyZ: 'delete', KeyN: 'scramble' }[e.code] ?? null;
  }
  switch (e.key) {
    case 'Backspace':
      return 'toggle-dnf';
    case '=':
    case '+':
      return 'toggle-plus2';
    case '-':
      return 'ok';
    case 'Delete':
      return e.shiftKey ? 'delete-session' : 'delete';
    default:
      return null;
  }
}

/**
 * The solve the shortcuts act on: the one the idle display shows, the newest in the current
 * event and scope (not a solve of another session that was added earlier on this page).
 */
function shortcutTarget(ctx) {
  return ctx.view.solves().at(-1) ?? null;
}

/** The penalty a shortcut gives `solve`, or null when it does not apply to this event. */
function shortcutPenalty(action, solve, ev) {
  const timeEvent = ev.kind === 'time';
  switch (action) {
    case 'ok':
      return 0;
    case 'dnf':
      return -1;
    case 'toggle-dnf':
      return solve.p === -1 ? 0 : -1;
    case 'plus2':
      return timeEvent ? 2000 : null;
    case 'toggle-plus2':
      return timeEvent ? (solve.p === 2000 ? 0 : 2000) : null;
    default:
      return null;
  }
}

async function runShortcut(ctx, action) {
  if (action === 'scramble') return ctx.actions.newScramble();
  if (action === 'delete-session') return ctx.actions.deleteSession();
  const solve = shortcutTarget(ctx);
  if (!solve) return undefined;
  const ev = ctx.view.event();
  if (action === 'delete') {
    const ok = await confirmDialog({
      title: 'Delete this solve?',
      message: `${formatSolve(solve, ev, ctx.settings.get('decimals'))} will be removed on every synced device.`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (ok) await ctx.actions.deleteSolve(solve.id);
    return undefined;
  }
  const p = shortcutPenalty(action, solve, ev);
  if (p === null) return undefined;
  if (p !== -1 && lacksTime(solve, ev)) {
    toast(noResultNote(ev), { timeout: 5000 });
    return undefined;
  }
  return ctx.actions.setPenalty(solve.id, p);
}

/**
 * Pairing links (DESIGN.md 10.3). The "#pair=" secret leaves the address bar the moment it
 * shows up: at startup, before anything else runs, and when a link is pasted into this tab
 * later (a same-page navigation: no reload, only 'hashchange'). It waits in memory until the
 * app is ready to ask about it, which may be after another tab let go of the timer.
 */
function watchPairingLinks() {
  let waiting = takePairHash(location, history);
  let deliver = null;
  window.addEventListener('hashchange', () => {
    const link = takePairHash(location, history);
    if (!link) return;
    if (deliver) deliver(link);
    else waiting = link; // the newest link wins
  });
  return {
    /** True while a link waits for the app to start. */
    waiting: () => waiting !== null,
    /** Hand the link that is waiting, then every later one, to `fn`. */
    deliverTo(fn) {
      deliver = fn;
      const link = waiting;
      waiting = null;
      if (link) fn(link);
    },
  };
}

/**
 * Ask about a pairing link from another device; js/pairing.js pairThisDevice has the steps.
 * Every question waits for an idle timer: GitHub may answer during an attempt, and the tap
 * meant to stop the timer would land on the dialog instead (and cancel it).
 */
function handlePairing(ctx, { cfg }) {
  const whenIdle = (open) => async (opts) => {
    await new Promise((resolve) => whenTimerIdle(ctx, resolve));
    return open(opts);
  };
  return pairThisDevice(cfg, {
    confirm: whenIdle(confirmDialog),
    alert: whenIdle(alertDialog),
    toast,
    testConnection: (c) => ctx.sync.testConnection(c),
    loadConfig: () => loadSyncConfig(),
    saveConfig: (c) => saveSyncConfig(c),
    reconfigure: () => ctx.sync.reconfigure(),
  });
}

/**
 * Resolve once this tab may run the app: one tab or window at a time, or two would overwrite
 * each other's times and settings. The tab holds a Web Lock for the life of the page.
 *
 * While another tab or window holds it, a notice replaces the app. Its "Use it here" button
 * takes the lock over (the other tab then reloads and shows the notice), and a visible tab
 * also waits its turn, so it starts by itself once the other one closes. A hidden tab waits
 * only once it is shown again: otherwise reloading the running tab (for an update, say) would
 * hand the app to a tab in the background.
 *
 * When the running tab installs a new version, a notice tab reloads, so the app never starts
 * with old code. A pairing link waiting here lives only in this page's memory, though: then
 * the page stays, and once the app starts here it reloads after asking about the link.
 *
 * Without Web Locks, or when the browser refuses the request, the app starts anyway.
 * @param {() => void} onLost  another tab took the lock over
 * @param {{pairingLink?: () => boolean}} [options]  pairingLink: true while a link waits here
 * @returns {Promise<boolean>}  true when a new version took over while this tab waited
 */
function claimTab(onLost, { pairingLink = () => false } = {}) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function') {
    console.warn("This browser has no Web Locks, so the timer can't keep to one tab at a time.");
    return Promise.resolve(false);
  }
  // A page that no worker controlled came from the network: the first worker to take it over
  // (on the first visit) serves the same version. registerServiceWorker ignores that too.
  const controlled = Boolean(navigator.serviceWorker?.controller);
  // A page restored from the back/forward cache may have lost the lock (and its data may be
  // stale): start afresh.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });
  return new Promise((resolve) => {
    let started = false;
    let stealing = false; // "Use it here" is taking the lock over
    let waiting = null; // AbortController of the queued request
    let current = null; // the request whose lock this tab holds
    let stale = false; // a new version took over while the notice was up
    let notice = null;

    function start() {
      if (started) return;
      started = true;
      stopWaiting();
      document.removeEventListener('visibilitychange', onVisibility);
      navigator.serviceWorker?.removeEventListener('controllerchange', onNewVersion);
      notice?.remove();
      resolve(stale);
    }

    function request(options, onUnavailable) {
      const self = {};
      let pending;
      try {
        pending = locks.request(TAB_LOCK, options, (lock) => {
          if (!lock) return onUnavailable();
          current = self;
          if (waiting && options.signal === waiting.signal) waiting = null;
          if (options.steal) stealing = false;
          start();
          return new Promise(() => {}); // kept until the page closes
        });
      } catch (err) {
        pending = Promise.reject(err);
      }
      pending.catch((err) => {
        if (err?.name !== 'AbortError') {
          console.warn("Couldn't check for other tabs of the timer", err);
          start();
        } else if (current === self && !stealing) {
          onLost();
        }
        // Otherwise a queued request this tab gave up, or a lock that this tab's own
        // takeover replaced (the queued request can be granted at the moment of the tap).
      });
    }

    function wait() {
      if (started || waiting || document.visibilityState === 'hidden') return;
      waiting = new AbortController();
      request({ signal: waiting.signal });
    }

    function stopWaiting() {
      waiting?.abort();
      waiting = null;
    }

    // Reload into a new version, unless that would lose a pairing link waiting here.
    const mustReload = () => stale && !pairingLink();

    function onVisibility() {
      if (document.visibilityState === 'hidden') stopWaiting();
      else if (mustReload()) location.reload();
      else wait();
    }

    // The running tab installed a new version: start with its code, not this page's.
    function onNewVersion() {
      if (!controlled) return;
      stale = true;
      if (mustReload() && document.visibilityState !== 'hidden') location.reload();
    }

    function useHere() {
      if (started) return;
      stealing = true;
      stopWaiting();
      request({ steal: true });
    }

    request({ ifAvailable: true }, () => {
      notice = showTabNotice(useHere, { pairingLink: pairingLink() });
      document.addEventListener('visibilitychange', onVisibility);
      navigator.serviceWorker?.addEventListener('controllerchange', onNewVersion);
      wait();
    });
  });
}

/** The page shown instead of the app while another tab or window runs it. */
function showTabNotice(onUseHere, { pairingLink = false } = {}) {
  const app = document.getElementById('app');
  if (app) app.hidden = true;
  const button = h(
    'button',
    { type: 'button', class: 'btn btn-primary', 'aria-describedby': 'tab-notice-text' },
    'Use it here',
  );
  button.addEventListener('click', () => {
    button.disabled = true;
    onUseHere();
  });
  const notice = h(
    'section',
    // The same calm full-page look as the no-JavaScript message.
    { class: 'noscript tab-notice', 'aria-labelledby': 'tab-notice-title' },
    h(
      'div',
      { style: { display: 'grid', gap: '16px', justifyItems: 'center', maxWidth: '32rem' } },
      h('h1', { id: 'tab-notice-title' }, 'Cube Timer is open in another tab or window.'),
      h(
        'p',
        { id: 'tab-notice-text' },
        'It runs in one place at a time, so your times and settings never overwrite each other. ' +
          'Close the other one and it starts here by itself.',
      ),
      // A scanned pairing link often lands here, in a new tab: say that it isn't lost.
      pairingLink && h('p', null, 'The pairing link you opened asks to connect as soon as the timer runs here.'),
      button,
    ),
  );
  document.body.prepend(notice);
  button.focus({ preventScroll: true });
  return {
    remove() {
      notice.remove();
      if (app) app.hidden = false;
    },
  };
}

/**
 * Offline support (DESIGN.md 12). A new version is installed in the background; it takes
 * over only after the user taps "Update", and the page reloads only at a calm moment.
 */
function registerServiceWorker(ctx) {
  if (!('serviceWorker' in navigator)) return;
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  if (location.protocol !== 'https:' && !local) return;
  const sw = navigator.serviceWorker;
  const hadController = Boolean(sw.controller);
  let offered = false;
  const offer = (reg) => {
    if (!reg.waiting || !hadController || offered) return;
    offered = true;
    toast('A new version of the timer is ready.', {
      timeout: 0,
      action: {
        label: 'Update',
        // The worker waiting at the time of the tap: a newer release may have replaced the first.
        onClick: () => {
          if (reg.waiting) reg.waiting.postMessage('SKIP_WAITING');
          else offered = false; // nothing waits any more: offer the next version that installs
        },
      },
    });
  };
  sw.register('./sw.js', { scope: './' })
    .then((reg) => {
      const watch = (worker) => {
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'installed') offer(reg);
        });
      };
      offer(reg);
      // A worker already installing when register() resolved fired 'updatefound' before
      // anyone listened.
      watch(reg.installing);
      reg.addEventListener('updatefound', () => watch(reg.installing));
    })
    .catch((err) => console.warn('Service worker not registered', err));
  let reloading = false;
  sw.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    reloadWhenCalm(ctx);
  });
}

/**
 * Reload for an update at a calm moment only, so nothing in progress is lost: the timer is
 * idle, no solve is being saved, no pairing link is being asked about (it lives only in
 * memory until its connection is saved, and GitHub may take a while to check it), and no
 * dialog is open or still closing. A Multi-Blind result waits in its dialog until it is
 * answered, and a closing dialog may still be saving what it held. The calm must last a
 * moment (activity restarts the wait), so a change saved as a dialog closed, such as a
 * comment, is written before the page goes.
 */
function reloadWhenCalm(ctx) {
  let since = performance.now();
  const stir = () => {
    since = performance.now();
  };
  ctx.bus.on('timer', stir);
  ctx.bus.on('solve:added', stir);
  // 'close' does not bubble, but a capturing listener on the document still sees it. Any input
  // counts too: a tap or key may have just started saving a change, such as a penalty.
  for (const type of ['close', 'pointerdown', 'keydown']) document.addEventListener(type, stir, true);
  const poll = setInterval(() => {
    if (!isCalm(ctx)) {
      stir();
    } else if (performance.now() - since >= RELOAD_SETTLE_MS) {
      clearInterval(poll);
      location.reload();
    }
  }, RELOAD_CHECK_MS);
}

function isCalm(ctx) {
  return (
    ctx.timer.state === 'idle' &&
    !ctx.state.saving &&
    !ctx.state.pairing &&
    !anyDialogOpen() &&
    // A dialog stays in the page after it closes until its answer is handled (dialog.js).
    !document.querySelector('dialog')
  );
}

/** Run fn now if the timer is idle, otherwise as soon as it next becomes idle. */
function whenTimerIdle(ctx, fn) {
  if (ctx.timer.state === 'idle') {
    fn();
    return;
  }
  const off = ctx.timer.on('state', ({ state }) => {
    if (state !== 'idle') return;
    off();
    fn();
  });
}

main().catch((err) => {
  console.error(err);
  const msg = document.createElement('p');
  msg.className = 'fatal';
  msg.textContent = `Something went wrong while starting the timer: ${err?.message ?? err}. Try reloading the page.`;
  document.body.prepend(msg);
});
