// Keep the screen on while the timer is in use (DESIGN.md 6.3), with the Screen Wake Lock
// API: Chrome 84+, Firefox 126+, Safari 16.4+ (in iOS Home Screen apps it only really
// works from iOS 18.4).
//
// Safari rejects the FIRST request unless it is made during a user gesture, so the lock is
// requested from poke(), which the app calls inside keydown / touchend / mouse pointerdown /
// click handlers. Every browser drops the lock while the page is hidden; after the first
// grant, the lock is requested again when the page becomes visible. Without a poke for
// `idleMs` the lock is released to save battery. Failures are silent, and there is
// deliberately no NoSleep-style video fallback.

/**
 * Create the wake lock controller. It starts disabled; call setEnabled(true) to allow it.
 *
 * @param {object} [options]
 * @param {number} [options.idleMs=300000]  release the lock after this long without a poke
 * @param {object} [options.navigator]      seams for tests (default: the globals)
 * @param {object} [options.document]
 * @param {(fn: Function, ms: number) => any} [options.setTimeout]
 * @param {(id: any) => void} [options.clearTimeout]
 * @returns {{ setEnabled(on: boolean): void, poke(): void, release(): void }}
 */
export function createWakeLock({
  idleMs = 300000,
  navigator: nav = globalThis.navigator,
  document: doc = globalThis.document,
  setTimeout: setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
} = {}) {
  const api = nav?.wakeLock;
  const supported = typeof api?.request === 'function';
  let enabled = false;
  let active = false; // poked within the last idleMs
  let sentinel = null; // the WakeLockSentinel we hold
  let requesting = false;
  let idleTimer = null;
  let listening = false;

  function isVisible() {
    return !doc || doc.visibilityState === undefined || doc.visibilityState === 'visible';
  }

  function isHeld() {
    return sentinel !== null && sentinel.released !== true;
  }

  function request() {
    if (!supported || !enabled || !active || requesting || isHeld() || !isVisible()) return;
    let pending;
    try {
      pending = api.request('screen');
    } catch {
      return;
    }
    requesting = true;
    Promise.resolve(pending).then(
      (lock) => {
        requesting = false;
        if (!lock) return;
        if (!enabled || !active || isHeld()) {
          drop(lock); // turned off (or idle) while the request was pending
          return;
        }
        sentinel = lock;
        try {
          lock.addEventListener?.('release', () => {
            if (sentinel === lock) sentinel = null;
          });
        } catch {
          // isHeld() also checks `released`.
        }
      },
      () => {
        requesting = false; // no gesture, page hidden, battery saver, policy: stay silent
      },
    );
  }

  function drop(lock) {
    try {
      lock.release()?.catch?.(() => {});
    } catch {
      // Already released.
    }
  }

  function onVisibilityChange() {
    if (isVisible()) request();
  }

  function listen(on) {
    if (on === listening || typeof doc?.addEventListener !== 'function') return;
    listening = on;
    if (on) doc.addEventListener('visibilitychange', onVisibilityChange);
    else doc.removeEventListener('visibilitychange', onVisibilityChange);
  }

  function stopIdleTimer() {
    if (idleTimer === null) return;
    try {
      clearTimer(idleTimer);
    } catch {
      // Nothing to clear.
    }
    idleTimer = null;
  }

  function goIdle() {
    active = false;
    stopIdleTimer();
    listen(false);
    const lock = sentinel;
    sentinel = null;
    if (lock) drop(lock);
  }

  return {
    /** Allow (true) or forbid (false) the lock; false releases it right away. */
    setEnabled(on) {
      enabled = Boolean(on);
      if (!enabled) goIdle();
    },

    /** The user did something: keep the screen on for idleMs more. Call inside a gesture. */
    poke() {
      if (!supported || !enabled) return;
      active = true;
      stopIdleTimer();
      try {
        idleTimer = setTimer(goIdle, idleMs);
      } catch {
        idleTimer = null;
      }
      listen(true);
      request();
    },

    /** Release the lock now; the next poke() takes it again. */
    release: goIdle,
  };
}
