import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Timer } from '../js/timer.js';
import { bindTimerInput } from '../js/timer-input.js';

// ---- fakes ------------------------------------------------------------------------------

const captureOf = (options) => (typeof options === 'boolean' ? options : Boolean(options?.capture));

/** EventTarget that remembers its live listeners (with their options). */
class FakeTarget extends EventTarget {
  listeners = [];

  addEventListener(type, fn, options) {
    super.addEventListener(type, fn, options);
    this.listeners.push({ type, fn, options, capture: captureOf(options) });
  }

  removeEventListener(type, fn, options) {
    super.removeEventListener(type, fn, options);
    const capture = captureOf(options);
    const i = this.listeners.findIndex((l) => l.type === type && l.fn === fn && l.capture === capture);
    if (i >= 0) this.listeners.splice(i, 1);
  }

  listenersOf(type) {
    return this.listeners.filter((l) => l.type === type);
  }
}

/** Just enough of an Element: a tag, a parent and matches() for simple selector lists. */
class FakeElement extends FakeTarget {
  constructor(tag, { parent = null, attributes = {} } = {}) {
    super();
    this.tagName = tag.toUpperCase();
    this.parentElement = parent;
    this.attributes = attributes;
  }

  matches(selectors) {
    return selectors.split(',').some((raw) => {
      const selector = raw.trim();
      if (selector.startsWith('[')) return Object.hasOwn(this.attributes, selector.slice(1, -1));
      return selector.toUpperCase() === this.tagName;
    });
  }
}

const KEYS = { Space: ' ', Escape: 'Escape', KeyA: 'a', Enter: 'Enter', ShiftLeft: 'Shift', MetaLeft: 'Meta' };

/** A cancelable event with extra read-only fields (target and timeStamp shadow the getters). */
function makeEvent(type, props) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [name, value] of Object.entries(props)) {
    Object.defineProperty(event, name, { value, configurable: true, enumerable: true });
  }
  return event;
}

function setup({ timerConfig = {} } = {}) {
  const clock = { now: 5000 };
  const win = new FakeTarget();
  win.performance = { now: () => clock.now };
  const doc = new FakeTarget();
  doc.visibilityState = 'visible';
  const area = new FakeElement('section');
  const overlay = new FakeElement('div');

  const timer = new Timer({
    now: () => clock.now,
    wallNow: () => 1_764_600_000_000 + clock.now,
    setTimeout: () => 0, // hold-delay and warning timers never fire here
    clearTimeout: () => {},
  });
  timer.configure({ holdDelay: 0, inspection: false, memoSplit: false, ...timerConfig });

  const log = [];
  for (const name of ['press', 'release', 'cancel']) {
    const original = timer[name].bind(timer);
    timer[name] = (...args) => {
      log.push([name, ...args]);
      return original(...args);
    };
  }
  const flags = { blocked: false };
  const blockedWith = [];
  const unbind = bindTimerInput(timer, {
    area,
    overlay,
    isBlocked: (e) => {
      blockedWith.push(e);
      return flags.blocked;
    },
    onGesture: () => log.push(['gesture']),
    win,
    doc,
  });

  /** Dispatch a key event on the window; `at` is its timeStamp (default: now). */
  function key(type, code, { at = clock.now, ...extra } = {}) {
    const event = makeEvent(type, {
      code,
      key: KEYS[code] ?? code,
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      timeStamp: at,
      ...extra,
    });
    win.dispatchEvent(event);
    return event;
  }

  /** Dispatch a touch event: `changed` fingers, `down` = every finger still on the screen afterwards. */
  function touch(el, type, { changed = [1], down, target = el, at = clock.now } = {}) {
    const fingers = down ?? (type === 'touchstart' ? changed : []);
    const event = makeEvent(type, {
      changedTouches: changed.map((identifier) => ({ identifier })),
      touches: fingers.map((identifier) => ({ identifier })),
      target,
      timeStamp: at,
    });
    el.dispatchEvent(event);
    return event;
  }

  function pointer(el, type, { pointerType = 'mouse', button = 0, target = el, at = clock.now, ...extra } = {}) {
    const event = makeEvent(type, {
      pointerType,
      button,
      target,
      timeStamp: at,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      ...extra,
    });
    el.dispatchEvent(event);
    return event;
  }

  function contextmenu(el, target = el) {
    const event = makeEvent('contextmenu', { target });
    el.dispatchEvent(event);
    return event;
  }

  /** Space down + up: idle -> ready -> running (hold delay 0). */
  function startWithSpace() {
    key('keydown', 'Space');
    key('keyup', 'Space');
    assert.equal(timer.state, 'running');
    log.length = 0;
  }

  return { clock, win, doc, area, overlay, timer, log, flags, blockedWith, unbind, key, touch, pointer, contextmenu, startWithSpace };
}

const names = (log) => log.map((entry) => entry[0]);

// ---- keyboard -----------------------------------------------------------------------------

test('Space: keydown presses and keyup releases, both preventDefault-ed, with event times', () => {
  const { timer, log, key, clock } = setup();
  const down = key('keydown', 'Space', { at: clock.now - 4 });
  assert.equal(down.defaultPrevented, true);
  assert.equal(timer.state, 'ready');
  clock.now += 200;
  const up = key('keyup', 'Space', { at: clock.now - 2 });
  assert.equal(up.defaultPrevented, true);
  assert.equal(timer.state, 'running');
  assert.deepEqual(log, [['gesture'], ['press', 4996], ['release', 5198]]);
});

test('onGesture runs inside keydown before the timer sees it, and never in keyup', () => {
  const { log, key } = setup();
  key('keydown', 'Space');
  assert.deepEqual(names(log), ['gesture', 'press']);
  key('keyup', 'Space');
  assert.deepEqual(names(log), ['gesture', 'press', 'release']);
});

test('auto-repeat is ignored (own held-key set, not only e.repeat) and stays preventDefault-ed', () => {
  const { log, key } = setup();
  key('keydown', 'Space');
  const repeats = [
    key('keydown', 'Space', { repeat: true }),
    key('keydown', 'Space', { repeat: true }),
    key('keydown', 'Space', { repeat: false }), // a browser that does not flag its repeats
  ];
  assert.ok(repeats.every((e) => e.defaultPrevented));
  assert.deepEqual(names(log), ['gesture', 'press']);
  key('keyup', 'Space');
  key('keydown', 'Space');
  assert.deepEqual(names(log), ['gesture', 'press', 'release', 'gesture', 'press']);
});

test('a repeating key that was not seen going down never presses', () => {
  const { log, key, timer } = setup();
  const event = key('keydown', 'Space', { repeat: true });
  assert.equal(event.defaultPrevented, false);
  assert.equal(timer.state, 'idle');
  assert.deepEqual(log, []);
});

test('Space with Ctrl, Meta or Alt is not a timer press; Shift+Space is', () => {
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    const { log, key, timer } = setup();
    const event = key('keydown', 'Space', { [modifier]: true });
    assert.equal(event.defaultPrevented, false, modifier);
    assert.equal(timer.state, 'idle', modifier);
    assert.deepEqual(names(log), ['gesture'], modifier);
  }
  const { key, timer } = setup();
  key('keydown', 'Space', { shiftKey: true });
  assert.equal(timer.state, 'ready');
});

test('IME composition is ignored', () => {
  const { log, key, timer } = setup();
  key('keydown', 'Space', { isComposing: true });
  key('keydown', 'Space', { keyCode: 229 });
  assert.equal(timer.state, 'idle');
  assert.deepEqual(log, []);
});

test('other keys do nothing while idle and are left to the page', () => {
  const { log, key, timer } = setup();
  const event = key('keydown', 'KeyA');
  key('keyup', 'KeyA');
  assert.equal(event.defaultPrevented, false);
  assert.equal(timer.state, 'idle');
  assert.deepEqual(names(log), ['gesture']);
});

test('while running, any non-modifier key stops the timer; its keyup does not re-arm', () => {
  const { log, key, timer, startWithSpace, clock } = setup();
  startWithSpace();
  const shift = key('keydown', 'ShiftLeft');
  assert.equal(shift.defaultPrevented, false, 'a bare modifier does not stop');
  assert.equal(timer.state, 'running');
  clock.now += 1000;
  const down = key('keydown', 'KeyA');
  assert.equal(down.defaultPrevented, true);
  assert.equal(timer.state, 'stopped');
  clock.now += 80;
  const up = key('keyup', 'KeyA');
  assert.equal(up.defaultPrevented, true);
  assert.equal(timer.state, 'idle');
  assert.deepEqual(names(log), ['gesture', 'gesture', 'press', 'release']);
  // A quick Space right after is locked out by the timer; a later one starts a new attempt.
  clock.now += 100;
  key('keydown', 'Space');
  assert.equal(timer.state, 'idle');
  key('keyup', 'Space');
  clock.now += 300;
  key('keydown', 'Space');
  assert.equal(timer.state, 'ready');
});

test('while running, keys stop the timer even when input is otherwise blocked', () => {
  const { flags, key, timer, startWithSpace } = setup();
  startWithSpace();
  flags.blocked = true;
  const event = key('keydown', 'Enter');
  assert.equal(event.defaultPrevented, true);
  assert.equal(timer.state, 'stopped');
  key('keyup', 'Enter');
  assert.equal(timer.state, 'idle');
});

test('Escape cancels an inspection, a hold or ready', () => {
  const { key, timer, log } = setup({ timerConfig: { inspection: true } });
  key('keydown', 'Space');
  key('keyup', 'Space');
  assert.equal(timer.state, 'inspecting');
  key('keydown', 'Space');
  assert.equal(timer.state, 'ready');
  key('keydown', 'Escape');
  assert.equal(timer.state, 'idle');
  key('keyup', 'Escape');
  key('keyup', 'Space'); // the held Space goes up: no new inspection
  assert.equal(timer.state, 'idle');
  assert.ok(names(log).includes('cancel'));

  const inspecting = setup({ timerConfig: { inspection: true } });
  inspecting.key('keydown', 'Space');
  inspecting.key('keyup', 'Space');
  inspecting.key('keydown', 'Escape');
  assert.equal(inspecting.timer.state, 'idle');
});

test('typing targets, dialogs and typed entry (isBlocked) are ignored while not running', () => {
  const { flags, key, timer, log, blockedWith, touch, pointer, area } = setup();
  flags.blocked = true;
  const down = key('keydown', 'Space');
  const up = key('keyup', 'Space');
  assert.equal(down.defaultPrevented, false, 'the space goes into the text field');
  assert.equal(up.defaultPrevented, false);
  const start = touch(area, 'touchstart');
  const end = touch(area, 'touchend');
  assert.equal(start.defaultPrevented, false);
  assert.equal(end.defaultPrevented, false);
  pointer(area, 'pointerdown');
  assert.equal(timer.state, 'idle');
  assert.deepEqual(names(log), ['gesture']);
  assert.equal(blockedWith[0], down, 'isBlocked receives the event');
});

test('window blur cancels a hold, releases a stop, and forgets held keys', () => {
  const { win, key, timer, log, startWithSpace, clock } = setup();
  key('keydown', 'Space');
  assert.equal(timer.state, 'ready');
  win.dispatchEvent(makeEvent('blur', {}));
  assert.equal(timer.state, 'idle');
  const up = key('keyup', 'Space');
  assert.equal(up.defaultPrevented, false, 'the forgotten key no longer releases');
  assert.equal(timer.state, 'idle');
  key('keydown', 'Space'); // not mistaken for an auto-repeat
  assert.equal(timer.state, 'ready');
  key('keyup', 'Space');

  log.length = 0;
  key('keydown', 'KeyA');
  assert.equal(timer.state, 'stopped');
  win.dispatchEvent(makeEvent('blur', {}));
  assert.equal(timer.state, 'idle');
  assert.deepEqual(names(log), ['gesture', 'press', 'release']);

  clock.now += 300; // past the post-stop lockout
  startWithSpace();
  win.dispatchEvent(makeEvent('blur', {}));
  assert.equal(timer.state, 'running', 'a running solve keeps running');
});

test('blur also drops a pending inspection press', () => {
  const { win, key, timer } = setup({ timerConfig: { inspection: true } });
  key('keydown', 'Space');
  win.dispatchEvent(makeEvent('blur', {}));
  key('keyup', 'Space');
  assert.equal(timer.state, 'idle');
});

test('an element blur captured on the window is not a window blur', () => {
  const { win, key, timer } = setup();
  key('keydown', 'Space');
  win.dispatchEvent(makeEvent('blur', { target: new FakeElement('input') }));
  assert.equal(timer.state, 'ready');
});

test('the page becoming hidden cancels a hold; becoming visible does nothing', () => {
  const { doc, key, timer } = setup();
  key('keydown', 'Space');
  doc.visibilityState = 'visible';
  doc.dispatchEvent(makeEvent('visibilitychange', {}));
  assert.equal(timer.state, 'ready');
  doc.visibilityState = 'hidden';
  doc.dispatchEvent(makeEvent('visibilitychange', {}));
  assert.equal(timer.state, 'idle');
});

test('macOS: keys released while Cmd was down are forgotten when Cmd goes up', () => {
  const { key, timer, startWithSpace, clock } = setup();
  startWithSpace();
  key('keydown', 'MetaLeft');
  key('keydown', 'KeyA', { metaKey: true });
  assert.equal(timer.state, 'stopped');
  // macOS sends no keyup for A; only Cmd's keyup arrives.
  key('keyup', 'MetaLeft');
  assert.equal(timer.state, 'idle');
  // A is not stuck as "held" (which would look like an auto-repeat): it stops the next solve.
  clock.now += 300;
  startWithSpace();
  const again = key('keydown', 'KeyA');
  assert.equal(again.defaultPrevented, true);
  assert.equal(timer.state, 'stopped');
});

test('a stale key forgotten at Cmd keyup can stop a later solve', () => {
  const { key, timer, clock } = setup();
  key('keydown', 'MetaLeft');
  key('keydown', 'KeyA', { metaKey: true }); // idle: nothing; no keyup will come for A
  key('keyup', 'MetaLeft');
  clock.now += 1000;
  key('keydown', 'Space');
  key('keyup', 'Space');
  assert.equal(timer.state, 'running');
  key('keydown', 'KeyA');
  assert.equal(timer.state, 'stopped');
});

// ---- touch --------------------------------------------------------------------------------

test('touch: touchstart presses, touchend releases; both preventDefault-ed', () => {
  const { area, touch, timer, log, clock } = setup();
  const start = touch(area, 'touchstart', { at: clock.now - 3 });
  assert.equal(start.defaultPrevented, true);
  assert.equal(timer.state, 'ready');
  clock.now += 400;
  const end = touch(area, 'touchend', { at: clock.now - 1 });
  assert.equal(end.defaultPrevented, true);
  assert.equal(timer.state, 'running');
  assert.deepEqual(log, [['press', 4997], ['gesture'], ['release', 5399]]);
});

test('onGesture runs in touchend (a user gesture on iOS), not in touchstart', () => {
  const { area, touch, log } = setup();
  touch(area, 'touchstart');
  assert.deepEqual(names(log), ['press']);
  touch(area, 'touchend');
  assert.deepEqual(names(log), ['press', 'gesture', 'release']);
});

test('two fingers: one press, and the release waits for the last finger', () => {
  const { area, touch, timer, log } = setup();
  touch(area, 'touchstart', { changed: [1], down: [1] });
  const second = touch(area, 'touchstart', { changed: [2], down: [1, 2] });
  assert.equal(second.defaultPrevented, true);
  const firstUp = touch(area, 'touchend', { changed: [1], down: [2] });
  assert.equal(firstUp.defaultPrevented, true);
  assert.equal(timer.state, 'ready');
  touch(area, 'touchend', { changed: [2], down: [] });
  assert.equal(timer.state, 'running');
  assert.deepEqual(names(log), ['press', 'gesture', 'gesture', 'release']);
});

test('a second hand right after a memo split does not also stop the timer', () => {
  const { area, overlay, touch, timer, startWithSpace } = setup({ timerConfig: { memoSplit: true } });
  startWithSpace();
  touch(overlay, 'touchstart', { changed: [7], down: [7] });
  touch(overlay, 'touchstart', { changed: [8], down: [7, 8] });
  assert.equal(timer.state, 'running');
  assert.equal(timer.memo !== null, true);
  touch(overlay, 'touchend', { changed: [7, 8], down: [] });
  assert.equal(timer.state, 'running');
  touch(area, 'touchstart', { changed: [9], down: [9] });
  assert.equal(timer.state, 'stopped');
});

test('a finger resting outside the timer does not keep it held', () => {
  const { area, touch, timer } = setup();
  touch(area, 'touchstart', { changed: [1], down: [5, 1] }); // finger 5 rests on the scramble
  assert.equal(timer.state, 'ready');
  touch(area, 'touchend', { changed: [1], down: [5] });
  assert.equal(timer.state, 'running');
});

test('a finger that ended unseen is forgotten', () => {
  const { area, touch, timer } = setup();
  touch(area, 'touchstart', { changed: [1], down: [1] });
  // Finger 1's touchend never reached us; finger 2 starts with only itself on the screen.
  touch(area, 'touchstart', { changed: [2], down: [2] });
  touch(area, 'touchend', { changed: [2], down: [] });
  assert.equal(timer.state, 'running');
});

test('touches on buttons and [data-no-timer] are ignored unless the timer is running', () => {
  const { area, touch, timer, log, startWithSpace } = setup();
  const bar = new FakeElement('div', { parent: area, attributes: { 'data-no-timer': '' } });
  const label = new FakeElement('span', { parent: bar });
  const button = new FakeElement('button', { parent: area });
  for (const target of [button, label]) {
    const start = touch(area, 'touchstart', { target });
    const end = touch(area, 'touchend', { target });
    assert.equal(start.defaultPrevented, false, 'no preventDefault: the tap may click');
    assert.equal(end.defaultPrevented, false, 'touchend must not cancel the click');
  }
  assert.equal(timer.state, 'idle');
  assert.deepEqual(log, []);

  startWithSpace();
  const stop = touch(area, 'touchstart', { target: button });
  assert.equal(stop.defaultPrevented, true);
  assert.equal(timer.state, 'stopped');
  touch(area, 'touchend', { target: button });
  assert.equal(timer.state, 'idle');
});

test('the overlay: a touch anywhere stops a running timer', () => {
  const { area, overlay, touch, timer } = setup();
  touch(area, 'touchstart', { changed: [1] });
  touch(area, 'touchend', { changed: [1] });
  assert.equal(timer.state, 'running');
  const start = touch(overlay, 'touchstart', { changed: [2] });
  assert.equal(start.defaultPrevented, true);
  assert.equal(timer.state, 'stopped');
  const end = touch(overlay, 'touchend', { changed: [2] });
  assert.equal(end.defaultPrevented, true);
  assert.equal(timer.state, 'idle');
});

test('touchcancel cancels a hold, finishes a stop, and leaves a running solve alone', () => {
  const hold = setup();
  hold.touch(hold.area, 'touchstart');
  assert.equal(hold.timer.state, 'ready');
  hold.touch(hold.area, 'touchcancel');
  assert.equal(hold.timer.state, 'idle');
  hold.touch(hold.area, 'touchend');
  assert.equal(hold.timer.state, 'idle', 'nothing starts afterwards');

  const stop = setup();
  stop.startWithSpace();
  stop.touch(stop.overlay, 'touchstart');
  assert.equal(stop.timer.state, 'stopped');
  stop.touch(stop.overlay, 'touchcancel');
  assert.equal(stop.timer.state, 'idle');

  const memo = setup({ timerConfig: { memoSplit: true } });
  memo.startWithSpace();
  memo.touch(memo.overlay, 'touchstart'); // memo split
  memo.touch(memo.overlay, 'touchcancel');
  assert.equal(memo.timer.state, 'running');
  assert.equal(names(memo.log).includes('cancel'), false);
});

test('contextmenu is prevented on the area and the overlay, but not on controls', () => {
  const { area, overlay, contextmenu, startWithSpace } = setup();
  assert.equal(contextmenu(area).defaultPrevented, true);
  assert.equal(contextmenu(overlay).defaultPrevented, true);
  const input = new FakeElement('input', { parent: area });
  assert.equal(contextmenu(area, input).defaultPrevented, false);
  startWithSpace();
  assert.equal(contextmenu(area, input).defaultPrevented, true);
});

test('touch listeners are non-passive and only on the area and the overlay', () => {
  const { area, overlay, win, doc } = setup();
  for (const el of [area, overlay]) {
    for (const type of ['touchstart', 'touchend', 'touchcancel']) {
      const [listener] = el.listenersOf(type);
      assert.ok(listener, `${type} listener`);
      assert.equal(listener.options?.passive, false, `${type} must be non-passive`);
    }
  }
  for (const target of [win, doc]) {
    assert.equal(target.listeners.filter((l) => l.type.startsWith('touch')).length, 0);
  }
  assert.equal(win.listenersOf('keydown')[0].capture, true, 'keyboard on window, capture phase');
  assert.equal(win.listenersOf('keyup')[0].capture, true);
});

// ---- mouse --------------------------------------------------------------------------------

test('mouse: pointerdown presses (a gesture), pointerup anywhere releases', () => {
  const { area, overlay, win, pointer, timer, log, clock } = setup();
  pointer(area, 'pointerdown', { at: clock.now - 2 });
  assert.equal(timer.state, 'ready');
  clock.now += 300;
  // The overlay is now under the pointer; the button comes up over it.
  pointer(win, 'pointerup', { target: overlay, at: clock.now - 1 });
  assert.equal(timer.state, 'running');
  assert.deepEqual(log, [['gesture'], ['press', 4998], ['release', 5299]]);
  clock.now += 2000;
  pointer(overlay, 'pointerdown');
  assert.equal(timer.state, 'stopped');
  pointer(win, 'pointerup', { target: new FakeElement('button') });
  assert.equal(timer.state, 'idle');
});

test('mouse: only the primary button of a real mouse counts', () => {
  const { area, win, pointer, timer, log } = setup();
  pointer(area, 'pointerdown', { pointerType: 'touch' });
  pointer(area, 'pointerdown', { pointerType: 'pen' });
  pointer(area, 'pointerdown', { button: 2 });
  pointer(area, 'pointerdown', { ctrlKey: true }); // Ctrl+click: context menu on macOS
  assert.equal(timer.state, 'idle');
  pointer(win, 'pointerup');
  assert.deepEqual(log, []);
});

test('mouse: a click on a control in the panel does not start the timer', () => {
  const { area, win, pointer, timer, log } = setup();
  const button = new FakeElement('button', { parent: area });
  pointer(area, 'pointerdown', { target: button });
  pointer(win, 'pointerup', { target: button });
  assert.equal(timer.state, 'idle');
  assert.deepEqual(log, []);
});

test('mouse: pointercancel cancels a hold', () => {
  const { area, win, pointer, timer } = setup();
  pointer(area, 'pointerdown');
  assert.equal(timer.state, 'ready');
  pointer(win, 'pointercancel');
  assert.equal(timer.state, 'idle');
  pointer(win, 'pointerup');
  assert.equal(timer.state, 'idle');
});

// ---- timestamps ---------------------------------------------------------------------------

test('event timestamps are used only when plausible (the DESIGN.md 6.2 guard)', () => {
  const cases = [
    [4990, 4990], // a few ms old: the event time
    [4001.5, 4001.5], // 998.5 ms old: still trusted
    [4000, 5000], // 1000 ms old: too old, use now
    [5001, 5001], // up to 1 ms in the future is allowed
    [5002, 5000], // further in the future: use now
    [0, 5000], // no timestamp
    [-5, 5000],
  ];
  for (const [at, expected] of cases) {
    const { key, log } = setup();
    key('keydown', 'Space', { at });
    assert.deepEqual(log[1], ['press', expected], `timeStamp ${at}`);
  }
});

// ---- unbind -------------------------------------------------------------------------------

test('unbind() removes every listener', () => {
  const { area, overlay, win, doc, unbind, key, touch, pointer, contextmenu, log, timer } = setup();
  assert.ok(area.listeners.length > 0 && win.listeners.length > 0 && doc.listeners.length > 0);
  unbind();
  for (const target of [area, overlay, win, doc]) assert.deepEqual(target.listeners, []);
  key('keydown', 'Space');
  touch(area, 'touchstart');
  touch(overlay, 'touchend');
  pointer(area, 'pointerdown');
  assert.equal(contextmenu(area).defaultPrevented, false);
  win.dispatchEvent(makeEvent('blur', {}));
  assert.deepEqual(log, []);
  assert.equal(timer.state, 'idle');
  unbind(); // twice is harmless
});

test('an area is required', () => {
  assert.throws(() => bindTimerInput(new Timer(), { win: new FakeTarget(), doc: new FakeTarget() }), TypeError);
});
