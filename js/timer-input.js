// Keyboard, touch and mouse input for the timer (DESIGN.md 6.2).
//
// The rules below follow browser engine behavior:
// - Fingers use Touch Events, not pointer events: a finger pointerdown is not a user
//   gesture, and iOS can drop a pointer without pointerup / pointercancel.
// - Touch listeners are non-passive and live only on the timer area and the full-screen
//   overlay (browsers force listeners on window / document / body to be passive).
// - touchstart AND touchend of a timer touch are preventDefault-ed: no scrolling or zoom,
//   and no ghost mouse events or click afterwards.
// - onGesture() (audio unlock, wake lock) runs synchronously inside keydown, touchend and
//   mouse pointerdown: those are user gestures, while touchstart (on iOS) and keyup are not.
// - Times come from event.timeStamp (when the event was created), so the delay before a
//   handler runs is never added to a solve.
//
// Nothing here touches browser globals at import time; `win` and `doc` are injectable so
// tests can drive the bindings with EventTarget fakes in Node.

/** Keys that never stop a running timer on their own. */
const MODIFIER_KEYS = new Set([
  'Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Hyper', 'Meta', 'NumLock',
  'OS', 'ScrollLock', 'Shift', 'Super', 'Symbol', 'SymbolLock',
]);

/** Touches and clicks inside these start nothing unless the timer is running. */
const EXEMPT_SELECTOR = 'button, a, input, select, textarea, label, [data-no-timer]';

/** An event timestamp older than this is not trusted (DESIGN.md 6.2). */
const MAX_EVENT_AGE_MS = 1000;

/**
 * Connect a Timer to the keyboard (on `win`), touches and the mouse (on `area` and
 * `overlay`).
 *
 * @param {import('./timer.js').Timer} timer
 * @param {object} options
 * @param {EventTarget} options.area        element that accepts touch / mouse holds (#timer-panel)
 * @param {EventTarget|null} [options.overlay]  full-screen overlay shown during an attempt
 * @param {(e: Event) => boolean} [options.isBlocked]  true while input belongs elsewhere
 *        (dialog open, typing in a field, typed entry); never consulted while running
 * @param {() => void} [options.onGesture]  called synchronously inside keydown, touchend and
 *        mouse pointerdown, before the timer sees the event
 * @param {Window} [options.win]   defaults to the global window
 * @param {Document} [options.doc] defaults to the global document
 * @returns {() => void} unbind: removes every listener
 */
export function bindTimerInput(
  timer,
  {
    area,
    overlay = null,
    isBlocked = () => false,
    onGesture = () => {},
    win = globalThis.window,
    doc = globalThis.document,
  } = {},
) {
  if (!area) throw new TypeError('bindTimerInput: an area element is required');
  const perf = win?.performance ?? globalThis.performance;
  const bindings = [];

  const held = new Set(); // key ids currently down (auto-repeat filter)
  const owned = new Set(); // keys whose keydown went to the timer: their keyup releases it
  const touches = new Set(); // identifiers of fingers holding the timer
  let mouseDown = false;

  /** Event creation time on the performance clock, guarded against bogus values. */
  function stamp(e) {
    const n = perf.now();
    const t = e.timeStamp;
    return t > 0 && t <= n + 1 && n - t < MAX_EVENT_AGE_MS ? t : n;
  }

  function gesture() {
    try {
      onGesture();
    } catch (err) {
      console.error('[timer input] gesture handler failed', err);
    }
  }

  function blocked(e) {
    try {
      return Boolean(isBlocked(e));
    } catch (err) {
      console.error('[timer input] isBlocked failed', err);
      return true;
    }
  }

  /** The hold is gone (focus lost, touch cancelled): never start a solve from it. */
  function abandon(ts) {
    switch (timer.state) {
      case 'running':
      case 'inspecting':
        return;
      case 'stopped':
        timer.release(ts);
        return;
      default:
        // holding / ready -> idle; idle: drops a pending inspection press
        timer.cancel();
    }
  }

  // ---- keyboard ---------------------------------------------------------------------------

  function onKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return; // IME composition
    const key = keyId(e);
    if (e.repeat || held.has(key)) {
      // Auto-repeat: never a new press (e.repeat alone is not reliable everywhere).
      held.add(key);
      if (owned.has(key)) e.preventDefault();
      return;
    }
    held.add(key);
    gesture();
    if (timer.state === 'running') {
      if (MODIFIER_KEYS.has(e.key)) return;
      // Any key stops the timer; its keyup then only finishes the stop.
      e.preventDefault();
      owned.add(key);
      timer.press(stamp(e));
      return;
    }
    if (blocked(e)) return;
    if (e.key === 'Escape') {
      timer.cancel();
      return;
    }
    if (isSpace(e) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault(); // no page scroll, no activation of a focused button
      owned.add(key);
      timer.press(stamp(e));
    }
  }

  function onKeyUp(e) {
    const key = keyId(e);
    held.delete(key);
    if (owned.delete(key)) {
      e.preventDefault();
      timer.release(stamp(e));
    }
    if (e.key === 'Meta') forgetKeysPressedWithMeta(e);
  }

  // macOS sends no keyup for keys released while Cmd is down: forget them when Cmd goes up,
  // so a stale entry cannot make a later press of that key look like an auto-repeat.
  function forgetKeysPressedWithMeta(e) {
    for (const key of held) if (!owned.has(key)) held.delete(key);
    if (owned.size > 0 && timer.state === 'stopped') {
      for (const key of owned) held.delete(key);
      owned.clear();
      timer.release(stamp(e));
    }
  }

  // ---- touch --------------------------------------------------------------------------------

  function onTouchStart(e) {
    if (timer.state !== 'running' && (isExempt(e.target, e.currentTarget) || blocked(e))) return;
    e.preventDefault();
    forgetLiftedTouches(e);
    // Only the first finger presses: a second hand landing a moment later is the same
    // press (it must not stop a solve right after a memo split).
    const first = touches.size === 0;
    for (const t of listOf(e.changedTouches)) touches.add(t.identifier);
    if (first) timer.press(stamp(e));
  }

  function onTouchEnd(e) {
    const ended = timerTouches(e);
    if (ended.length === 0) return; // e.g. a tap on a button in the panel: let it click
    e.preventDefault();
    gesture();
    for (const t of ended) touches.delete(t.identifier);
    forgetLiftedTouches(e);
    if (touches.size === 0) timer.release(stamp(e)); // the last finger is up
  }

  function onTouchCancel(e) {
    const ended = timerTouches(e);
    if (ended.length === 0) return;
    for (const t of ended) touches.delete(t.identifier);
    forgetLiftedTouches(e);
    if (touches.size === 0) abandon(stamp(e));
  }

  function timerTouches(e) {
    return listOf(e.changedTouches).filter((t) => touches.has(t.identifier));
  }

  // e.touches lists every finger still on the screen: anything we track that is not in it
  // ended without us seeing it, so it must not keep the timer held.
  function forgetLiftedTouches(e) {
    if (!e.touches) return;
    const down = new Set(listOf(e.touches).map((t) => t.identifier));
    for (const id of touches) if (!down.has(id)) touches.delete(id);
  }

  function onContextMenu(e) {
    // Android shows a menu on long press; text fields and buttons keep theirs.
    if (timer.state !== 'running' && isExempt(e.target, e.currentTarget)) return;
    e.preventDefault();
  }

  // ---- mouse --------------------------------------------------------------------------------

  function onPointerDown(e) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    if (timer.state !== 'running') {
      if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl+click is a context menu on macOS
      if (isExempt(e.target, e.currentTarget) || blocked(e)) return;
    }
    gesture();
    mouseDown = true;
    timer.press(stamp(e));
  }

  // Listened for on the window: the overlay appears or disappears under the pointer during
  // a press, so the button may come up over any element.
  function onPointerUp(e) {
    if (e.pointerType !== 'mouse' || !mouseDown || e.button !== 0) return;
    mouseDown = false;
    timer.release(stamp(e));
  }

  function onPointerCancel(e) {
    if (e.pointerType !== 'mouse' || !mouseDown) return;
    mouseDown = false;
    abandon(stamp(e));
  }

  // ---- focus and visibility -------------------------------------------------------------------

  function onBlur(e) {
    if (e.target !== win) return; // only the window itself losing focus
    loseFocus();
  }

  function onVisibilityChange() {
    if (doc.visibilityState === 'hidden') loseFocus();
  }

  function loseFocus() {
    held.clear();
    owned.clear();
    touches.clear();
    mouseDown = false;
    abandon(perf.now());
  }

  // ---- wiring -------------------------------------------------------------------------------------

  function listen(target, type, fn, options) {
    if (!target) return;
    target.addEventListener(type, fn, options);
    bindings.push(() => target.removeEventListener(type, fn, options));
  }

  const touchOptions = { passive: false };
  for (const el of [area, overlay]) {
    if (!el) continue;
    listen(el, 'touchstart', onTouchStart, touchOptions);
    listen(el, 'touchend', onTouchEnd, touchOptions);
    listen(el, 'touchcancel', onTouchCancel, touchOptions);
    listen(el, 'contextmenu', onContextMenu);
    listen(el, 'pointerdown', onPointerDown);
  }
  listen(win, 'keydown', onKeyDown, { capture: true });
  listen(win, 'keyup', onKeyUp, { capture: true });
  listen(win, 'pointerup', onPointerUp, { capture: true });
  listen(win, 'pointercancel', onPointerCancel, { capture: true });
  listen(win, 'blur', onBlur);
  listen(doc, 'visibilitychange', onVisibilityChange);

  return function unbind() {
    for (const remove of bindings.splice(0)) remove();
    held.clear();
    owned.clear();
    touches.clear();
    mouseDown = false;
  };
}

/** Stable id of a physical key: e.code, or e.key where code is empty (virtual keyboards). */
function keyId(e) {
  return e.code || e.key || 'Unidentified';
}

function isSpace(e) {
  return e.code === 'Space' || e.key === ' ';
}

function listOf(touchList) {
  return Array.from(touchList ?? []);
}

/** True if `target` is inside a control (or [data-no-timer]) within `boundary`. */
function isExempt(target, boundary) {
  for (let el = target; el && el !== boundary; el = el.parentElement) {
    if (typeof el.matches === 'function' && el.matches(EXEMPT_SELECTOR)) return true;
  }
  return false;
}
