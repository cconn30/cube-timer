import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Timer, inspectionPenalty, STOP_LOCKOUT_MS } from '../js/timer.js';

// ---- fakes ------------------------------------------------------------------------------

/** Performance clock, wall clock and timers that only move when a test says so. */
function fakeTime({ perf = 1000, wall = 1_764_600_000_000 } = {}) {
  const clock = { perf, wall };
  let nextId = 1;
  let timers = [];
  const env = {
    now: () => clock.perf,
    wallNow: () => clock.wall,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: clock.perf + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((t) => t.id !== id);
    },
  };
  /** Move both clocks forward by `ms` (the wall clock by `extraWall` more), firing due timers in order. */
  function advance(ms, { extraWall = 0 } = {}) {
    const target = clock.perf + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      clock.wall += due.at - clock.perf;
      clock.perf = due.at;
      due.fn();
    }
    clock.wall += target - clock.perf + extraWall;
    clock.perf = target;
  }
  return { clock, env, advance, pendingTimers: () => timers.length };
}

const EVENT_TYPES = ['state', 'inspection-warning', 'start', 'memo', 'stop'];

function setup(config = {}) {
  const time = fakeTime();
  const timer = new Timer(time.env);
  timer.configure({ holdDelay: 0, inspection: false, memoSplit: false, ...config });
  const events = [];
  for (const type of EVENT_TYPES) timer.on(type, (detail) => events.push({ type, detail }));
  return { timer, events, ...time };
}

const of = (events, type) => events.filter((e) => e.type === type).map((e) => e.detail);
const states = (events) => of(events, 'state').map((d) => d.state);
const warnings = (events) => of(events, 'inspection-warning').map((d) => d.seconds);

/** idle -> ready -> running with hold delay 0; returns the start time. */
function startSolve(timer, clock) {
  timer.press(clock.perf);
  timer.release(clock.perf);
  assert.equal(timer.state, 'running');
  return clock.perf;
}

/** Start inspection (press + release) and return its start time. */
function startInspection(timer, clock) {
  timer.press(clock.perf);
  timer.release(clock.perf);
  assert.equal(timer.state, 'inspecting');
  return clock.perf;
}

// ---- basics -------------------------------------------------------------------------------

test('a new timer is idle', () => {
  const { timer } = setup();
  assert.equal(timer.state, 'idle');
  assert.equal(timer.holdingFrom, 'idle');
  assert.equal(timer.elapsed(), 0);
  assert.equal(timer.inspectionElapsed(), 0);
  assert.equal(timer.penalty, 0);
  assert.equal(timer.memo, null);
});

test('inspectionPenalty: strict WCA boundaries at 15 s and 17 s', () => {
  assert.equal(inspectionPenalty(0), 0);
  assert.equal(inspectionPenalty(14999), 0);
  assert.equal(inspectionPenalty(14999.999), 0);
  assert.equal(inspectionPenalty(15000), 2000);
  assert.equal(inspectionPenalty(16999), 2000);
  assert.equal(inspectionPenalty(16999.999), 2000);
  assert.equal(inspectionPenalty(17000), -1);
  assert.equal(inspectionPenalty(60000), -1);
});

test('hold delay 0: press -> ready, release -> running, press -> stopped, release -> idle', () => {
  const { timer, events, clock, advance } = setup({ holdDelay: 0 });
  timer.press(clock.perf);
  assert.equal(timer.state, 'ready');
  assert.equal(timer.holdingFrom, 'idle');
  advance(400);
  timer.release(1400.25);
  assert.equal(timer.state, 'running');
  advance(12345.5);
  assert.equal(timer.elapsed(13745.75), 12345.5);
  timer.press(13745.75);
  assert.equal(timer.state, 'stopped');
  assert.equal(timer.elapsed(), 12345.5);
  advance(90);
  timer.release(clock.perf);
  assert.equal(timer.state, 'idle');
  assert.equal(timer.elapsed(), 0);

  assert.deepEqual(
    events.map((e) => e.type),
    ['state', 'state', 'start', 'state', 'stop', 'state'],
  );
  assert.deepEqual(of(events, 'state'), [
    { state: 'ready', prev: 'idle' },
    { state: 'running', prev: 'ready' },
    { state: 'stopped', prev: 'running' },
    { state: 'idle', prev: 'stopped' },
  ]);
  assert.deepEqual(of(events, 'start'), [{ ts: 1400.25 }]);
  // t is Math.floor of the elapsed time; no memo field without a memo split.
  assert.deepEqual(of(events, 'stop'), [{ t: 12345, p: 0 }]);
});

test('hold delay > 0: ready only after holdDelay ms of holding', () => {
  const { timer, events, clock, advance } = setup({ holdDelay: 300 });
  timer.press(clock.perf);
  assert.equal(timer.state, 'holding');
  advance(299);
  assert.equal(timer.state, 'holding');
  advance(1);
  assert.equal(timer.state, 'ready');
  advance(5000);
  assert.equal(timer.state, 'ready', 'ready waits for the release');
  timer.release(clock.perf);
  assert.equal(timer.state, 'running');
  assert.deepEqual(states(events), ['holding', 'ready', 'running']);
});

test('the hold delay counts from the event time, not from when the handler ran', () => {
  const { timer, clock, advance } = setup({ holdDelay: 300 });
  timer.press(clock.perf - 120); // the key went down 120 ms before this call
  advance(179);
  assert.equal(timer.state, 'holding');
  advance(1);
  assert.equal(timer.state, 'ready');
});

test('releasing before ready goes back to idle and clears the hold timer', () => {
  const { timer, events, clock, advance, pendingTimers } = setup({ holdDelay: 550 });
  timer.press(clock.perf);
  advance(200);
  timer.release(clock.perf);
  assert.equal(timer.state, 'idle');
  assert.equal(pendingTimers(), 0);
  advance(1000);
  assert.equal(timer.state, 'idle');
  assert.deepEqual(states(events), ['holding', 'idle']);
  assert.equal(of(events, 'start').length, 0);
});

test('extra presses while holding or ready are ignored', () => {
  const { timer, events, clock, advance } = setup({ holdDelay: 300 });
  timer.press(clock.perf);
  timer.press(clock.perf);
  advance(300);
  timer.press(clock.perf);
  assert.equal(timer.state, 'ready');
  assert.deepEqual(states(events), ['holding', 'ready']);
});

// ---- inspection ---------------------------------------------------------------------------

test('inspection: the press waits for its release, which starts inspection', () => {
  const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 300 });
  timer.press(clock.perf);
  assert.equal(timer.state, 'idle');
  assert.equal(events.length, 0, 'nothing happens on the press');
  advance(100);
  timer.release(clock.perf);
  assert.equal(timer.state, 'inspecting');
  advance(3000);
  assert.equal(timer.inspectionElapsed(), 3000);
  assert.equal(timer.elapsed(), 0);
});

test('a hold during inspection keeps inspection running; letting go early returns to inspecting', () => {
  const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 300 });
  const start = startInspection(timer, clock);
  advance(3000);
  timer.press(clock.perf);
  assert.equal(timer.state, 'holding');
  assert.equal(timer.holdingFrom, 'inspecting');
  advance(100);
  timer.release(clock.perf);
  assert.equal(timer.state, 'inspecting');
  assert.equal(timer.inspectionElapsed(), clock.perf - start);
  timer.press(clock.perf);
  advance(300);
  assert.equal(timer.state, 'ready');
  assert.equal(timer.holdingFrom, 'inspecting');
  assert.equal(timer.inspectionElapsed(), 3400);
  timer.release(clock.perf);
  assert.equal(timer.state, 'running');
  assert.equal(timer.penalty, 0);
  assert.equal(timer.inspectionElapsed(), 0, 'inspection is over once the solve starts');
  assert.deepEqual(states(events), ['inspecting', 'holding', 'inspecting', 'holding', 'ready', 'running']);
});

for (const [ms, p] of [
  [14999, 0],
  [15000, 2000],
  [16999, 2000],
  [17000, -1],
]) {
  test(`a solve started after ${ms} ms of inspection gets p = ${p}`, () => {
    const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 300 });
    const start = startInspection(timer, clock);
    advance(ms - 400);
    timer.press(clock.perf);
    advance(400);
    assert.equal(timer.state, 'ready');
    timer.release(start + ms);
    assert.equal(timer.state, 'running');
    assert.equal(timer.penalty, p);
    assert.deepEqual(of(events, 'start'), [{ ts: start + ms }]);
    advance(9000);
    timer.press(clock.perf);
    assert.deepEqual(of(events, 'stop'), [{ t: 9000, p }]);
  });
}

test('without inspection the penalty is always 0', () => {
  const { timer, events, clock, advance } = setup({ inspection: false });
  advance(20000);
  startSolve(timer, clock);
  advance(1000);
  timer.press(clock.perf);
  assert.deepEqual(of(events, 'stop'), [{ t: 1000, p: 0 }]);
});

test('inspection warnings fire once each, at exactly 8 s and 12 s', () => {
  const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 300 });
  startInspection(timer, clock);
  advance(7999);
  assert.deepEqual(warnings(events), []);
  advance(1);
  assert.deepEqual(warnings(events), [8]);
  // A hold that is let go early neither repeats nor skips a warning.
  timer.press(clock.perf);
  advance(100);
  timer.release(clock.perf);
  advance(3899);
  assert.deepEqual(warnings(events), [8]);
  advance(1);
  assert.deepEqual(warnings(events), [8, 12]);
  advance(30000);
  assert.deepEqual(warnings(events), [8, 12]);
});

test('warning times count from the inspection-start event, not the handler', () => {
  const { timer, events, clock, advance } = setup({ inspection: true });
  timer.press(clock.perf);
  timer.release(clock.perf - 50); // the release happened 50 ms before this call
  advance(7949);
  assert.deepEqual(warnings(events), []);
  advance(1);
  assert.deepEqual(warnings(events), [8]);
});

test('warnings are cleared when the solve starts', () => {
  const { timer, events, clock, advance, pendingTimers } = setup({ inspection: true, holdDelay: 0 });
  startInspection(timer, clock);
  advance(5000);
  timer.press(clock.perf);
  timer.release(clock.perf);
  assert.equal(timer.state, 'running');
  assert.equal(pendingTimers(), 0);
  advance(20000);
  assert.deepEqual(warnings(events), []);
});

test('warnings are cleared on cancel and on reset', () => {
  for (const stop of ['cancel', 'reset']) {
    const { timer, events, clock, advance, pendingTimers } = setup({ inspection: true });
    startInspection(timer, clock);
    advance(9000);
    timer[stop]();
    assert.equal(timer.state, 'idle');
    assert.equal(pendingTimers(), 0);
    advance(10000);
    assert.deepEqual(warnings(events), [8], `${stop}() keeps only the warning already given`);
    assert.equal(timer.inspectionElapsed(), 0);
  }
});

test('each inspection gets its own warnings', () => {
  const { timer, events, clock, advance } = setup({ inspection: true });
  startInspection(timer, clock);
  advance(12000);
  timer.cancel();
  startInspection(timer, clock);
  advance(12000);
  assert.deepEqual(warnings(events), [8, 12, 8, 12]);
});

test('after 17 s of inspection the timer stays inspecting; a start is a DNF', () => {
  const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 0 });
  startInspection(timer, clock);
  advance(25000);
  assert.equal(timer.state, 'inspecting');
  assert.equal(timer.inspectionElapsed(), 25000);
  timer.press(clock.perf);
  timer.release(clock.perf);
  assert.equal(timer.state, 'running');
  assert.equal(timer.penalty, -1);
  advance(7000);
  timer.press(clock.perf);
  assert.deepEqual(of(events, 'stop'), [{ t: 7000, p: -1 }]);
});

test('after 17 s of inspection the user may still cancel', () => {
  const { timer, events, clock, advance } = setup({ inspection: true });
  startInspection(timer, clock);
  advance(18000);
  timer.cancel();
  assert.equal(timer.state, 'idle');
  assert.equal(of(events, 'stop').length, 0);
});

// ---- memo split ---------------------------------------------------------------------------

test('memo split: the first press records the memo and keeps running; the second stops', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: true });
  const start = startSolve(timer, clock);
  advance(65230.75);
  timer.press(clock.perf);
  assert.equal(timer.state, 'running');
  assert.deepEqual(of(events, 'memo'), [{ ms: 65230 }]);
  assert.equal(timer.memo, 65230);
  advance(50);
  timer.release(clock.perf); // the memo press's release changes nothing
  assert.equal(timer.state, 'running');
  advance(10000.5);
  timer.press(clock.perf);
  assert.equal(timer.state, 'stopped');
  assert.deepEqual(of(events, 'stop'), [{ t: Math.floor(clock.perf - start), p: 0, m: 65230 }]);
  assert.deepEqual(of(events, 'memo').length, 1);
});

test('without memo split the first press stops and there is no memo', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: false });
  startSolve(timer, clock);
  advance(30000);
  timer.press(clock.perf);
  assert.equal(timer.state, 'stopped');
  assert.deepEqual(of(events, 'memo'), []);
  assert.deepEqual(of(events, 'stop'), [{ t: 30000, p: 0 }]);
  assert.equal(timer.memo, null);
});

test('each solve can record a new memo', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: true });
  for (const memo of [1000, 2000]) {
    startSolve(timer, clock);
    advance(memo);
    timer.press(clock.perf);
    advance(500);
    timer.press(clock.perf);
    timer.release(clock.perf);
    advance(STOP_LOCKOUT_MS);
  }
  assert.deepEqual(of(events, 'stop'), [
    { t: 1500, p: 0, m: 1000 },
    { t: 2500, p: 0, m: 2000 },
  ]);
});

// ---- after a stop -------------------------------------------------------------------------

test('stopped ignores presses until a release, which returns to idle', () => {
  const { timer, events, clock, advance } = setup();
  startSolve(timer, clock);
  advance(1000);
  timer.press(clock.perf);
  const before = events.length;
  timer.press(clock.perf + 5);
  timer.cancel();
  assert.equal(timer.state, 'stopped');
  assert.equal(events.length, before);
  timer.release(clock.perf + 10);
  assert.equal(timer.state, 'idle');
});

test('presses within 300 ms of a stop are ignored, even after the release', () => {
  const { timer, events, clock, advance } = setup({ holdDelay: 0 });
  startSolve(timer, clock);
  advance(5000);
  const stopAt = clock.perf;
  timer.press(stopAt);
  timer.release(stopAt + 50);
  assert.equal(timer.state, 'idle');
  const before = events.length;
  timer.press(stopAt + STOP_LOCKOUT_MS - 1);
  assert.equal(timer.state, 'idle');
  timer.release(stopAt + STOP_LOCKOUT_MS - 1);
  assert.equal(timer.state, 'idle');
  assert.equal(events.length, before, 'the locked-out press and its release do nothing');
  timer.press(stopAt + STOP_LOCKOUT_MS);
  assert.equal(timer.state, 'ready');
});

test('the lockout also stops a press from starting inspection', () => {
  const { timer, clock, advance } = setup({ holdDelay: 0 });
  startSolve(timer, clock);
  advance(5000);
  timer.press(clock.perf);
  timer.release(clock.perf);
  timer.configure({ inspection: true });
  timer.press(clock.perf + 100);
  timer.release(clock.perf + 150);
  assert.equal(timer.state, 'idle');
  timer.press(clock.perf + 400);
  timer.release(clock.perf + 450);
  assert.equal(timer.state, 'inspecting');
});

// ---- cancel and reset ---------------------------------------------------------------------

test('cancel() from inspecting, holding and ready returns to idle', () => {
  const inspecting = setup({ inspection: true });
  startInspection(inspecting.timer, inspecting.clock);
  inspecting.timer.cancel();
  assert.equal(inspecting.timer.state, 'idle');

  const holding = setup({ holdDelay: 300 });
  holding.timer.press(holding.clock.perf);
  holding.timer.cancel();
  assert.equal(holding.timer.state, 'idle');
  assert.equal(holding.pendingTimers(), 0);
  holding.advance(1000);
  assert.equal(holding.timer.state, 'idle', 'the hold timer was cleared');

  const ready = setup({ holdDelay: 0 });
  ready.timer.press(ready.clock.perf);
  ready.timer.cancel();
  assert.equal(ready.timer.state, 'idle');
  ready.timer.release(ready.clock.perf);
  assert.equal(ready.timer.state, 'idle', 'the release after a cancel starts nothing');

  const fromInspection = setup({ inspection: true, holdDelay: 0 });
  startInspection(fromInspection.timer, fromInspection.clock);
  fromInspection.timer.press(fromInspection.clock.perf);
  assert.equal(fromInspection.timer.state, 'ready');
  fromInspection.timer.cancel();
  assert.equal(fromInspection.timer.state, 'idle');
  assert.equal(fromInspection.timer.holdingFrom, 'idle');
  assert.equal(fromInspection.timer.inspectionElapsed(), 0);
});

test('cancel() is a no-op while running', () => {
  const { timer, events, clock, advance } = setup();
  startSolve(timer, clock);
  advance(1000);
  timer.cancel();
  assert.equal(timer.state, 'running');
  assert.deepEqual(states(events), ['ready', 'running']);
});

test('cancel() in idle drops a pending inspection press', () => {
  const { timer, events, clock } = setup({ inspection: true });
  timer.press(clock.perf);
  timer.cancel();
  timer.release(clock.perf);
  assert.equal(timer.state, 'idle');
  assert.equal(events.length, 0);
});

test('reset() forces idle from any state, without a result', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: true });
  startSolve(timer, clock);
  advance(4000);
  timer.press(clock.perf); // memo
  timer.reset();
  assert.equal(timer.state, 'idle');
  assert.equal(timer.elapsed(), 0);
  assert.equal(timer.memo, null);
  assert.equal(of(events, 'stop').length, 0);

  const before = events.length;
  timer.reset();
  assert.equal(events.length, before, 'reset() while idle emits nothing');
});

test('reset() after a stop clears the lockout', () => {
  const { timer, clock, advance } = setup({ holdDelay: 0 });
  startSolve(timer, clock);
  advance(1000);
  timer.press(clock.perf);
  timer.reset();
  timer.press(clock.perf + 10);
  assert.equal(timer.state, 'ready');
});

// ---- events and configuration -------------------------------------------------------------

test('state events never repeat a state and always chain from the previous one', () => {
  const { timer, events, clock, advance } = setup({ inspection: true, holdDelay: 300, memoSplit: true });
  timer.cancel(); // idle
  timer.reset(); // idle
  timer.release(clock.perf); // nothing held
  startInspection(timer, clock);
  timer.release(clock.perf); // nothing held
  timer.press(clock.perf);
  timer.press(clock.perf); // second finger
  advance(300);
  timer.press(clock.perf); // still ready
  timer.release(clock.perf);
  timer.release(clock.perf); // running: nothing held
  advance(1000);
  timer.press(clock.perf); // memo
  timer.press(clock.perf); // stop
  timer.press(clock.perf); // ignored
  timer.cancel(); // ignored
  timer.release(clock.perf);
  timer.release(clock.perf); // idle: nothing
  timer.reset();

  const changes = of(events, 'state');
  assert.ok(changes.length > 0);
  let current = 'idle';
  for (const { state, prev } of changes) {
    assert.notEqual(state, prev);
    assert.equal(prev, current);
    current = state;
  }
  assert.deepEqual(
    changes.map((c) => c.state),
    ['inspecting', 'holding', 'ready', 'running', 'stopped', 'idle'],
  );
});

test('configure() applies to the next attempt, not the one in progress', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: false });
  startSolve(timer, clock);
  timer.configure({ memoSplit: true, holdDelay: 300 });
  advance(1000);
  timer.press(clock.perf);
  assert.equal(timer.state, 'stopped', 'this attempt has no memo split');
  timer.release(clock.perf);
  advance(STOP_LOCKOUT_MS);

  timer.press(clock.perf);
  assert.equal(timer.state, 'holding', 'the next attempt uses the new hold delay');
  advance(300);
  timer.release(clock.perf);
  advance(1000);
  timer.press(clock.perf);
  assert.equal(timer.state, 'running', 'and the new memo split');
  assert.equal(of(events, 'memo').length, 1);
});

test('configure() during inspection does not change the running inspection', () => {
  const { timer, clock, advance } = setup({ inspection: true, holdDelay: 0 });
  startInspection(timer, clock);
  timer.configure({ inspection: false });
  advance(16000);
  timer.press(clock.perf);
  timer.release(clock.perf);
  assert.equal(timer.penalty, 2000);
});

test('configure() keeps keys that are left out and treats bad hold delays as 0', () => {
  const { timer, clock } = setup({ holdDelay: 300, inspection: false });
  timer.configure({ memoSplit: true });
  timer.press(clock.perf);
  assert.equal(timer.state, 'holding', 'holdDelay was kept');
  timer.cancel();
  timer.configure({ holdDelay: -50 });
  timer.press(clock.perf);
  assert.equal(timer.state, 'ready');
  timer.cancel();
  timer.configure({ holdDelay: Number.NaN });
  timer.press(clock.perf);
  assert.equal(timer.state, 'ready');
});

test('press() and release() without a timestamp use now()', () => {
  const { timer, events, clock, advance } = setup();
  timer.press();
  timer.release();
  assert.deepEqual(of(events, 'start'), [{ ts: clock.perf }]);
  advance(2500);
  timer.press();
  assert.deepEqual(of(events, 'stop'), [{ t: 2500, p: 0 }]);
});

// ---- device sleep -------------------------------------------------------------------------

test('device sleep: the wall-clock time is used when it is ahead by more than 1 s', () => {
  const { timer, events, clock, advance } = setup();
  startSolve(timer, clock);
  advance(5000, { extraWall: 60000 }); // the phone slept for a minute: performance.now() paused
  assert.equal(timer.elapsed(), 65000, 'the live display catches up too');
  timer.press(clock.perf);
  assert.deepEqual(of(events, 'stop'), [{ t: 65000, p: 0 }]);
});

test('device sleep threshold: exactly 1000 ms ahead keeps the performance time, 1001 ms does not', () => {
  const exact = setup();
  startSolve(exact.timer, exact.clock);
  exact.advance(5000, { extraWall: 1000 });
  exact.timer.press(exact.clock.perf);
  assert.deepEqual(of(exact.events, 'stop'), [{ t: 5000, p: 0 }]);

  const over = setup();
  startSolve(over.timer, over.clock);
  over.advance(5000, { extraWall: 1001 });
  over.timer.press(over.clock.perf);
  assert.deepEqual(of(over.events, 'stop'), [{ t: 6001, p: 0 }]);
});

test('a wall clock that falls behind (clock adjusted backwards) is ignored', () => {
  const { timer, events, clock, advance } = setup();
  startSolve(timer, clock);
  advance(5000, { extraWall: -3000 });
  timer.press(clock.perf);
  assert.deepEqual(of(events, 'stop'), [{ t: 5000, p: 0 }]);
});

test('the sleep rule compares the same instants when events are a little old', () => {
  const { timer, events, clock, advance } = setup();
  advance(10);
  timer.press(clock.perf - 10);
  timer.release(clock.perf - 10); // the release event is 10 ms old
  advance(4000);
  timer.press(clock.perf - 30); // and the stop event 30 ms old
  assert.deepEqual(of(events, 'stop'), [{ t: 3980, p: 0 }]);
});

test('the memo split follows the sleep rule too', () => {
  const { timer, events, clock, advance } = setup({ memoSplit: true });
  startSolve(timer, clock);
  advance(2000, { extraWall: 30000 });
  timer.press(clock.perf);
  assert.deepEqual(of(events, 'memo'), [{ ms: 32000 }]);
});

// ---- defaults ------------------------------------------------------------------------------

test('works with the default clocks and timers', () => {
  const timer = new Timer();
  timer.configure({ holdDelay: 0 });
  const stops = [];
  timer.on('stop', (result) => stops.push(result));
  timer.press();
  timer.release();
  assert.equal(timer.state, 'running');
  timer.press();
  timer.release();
  assert.equal(timer.state, 'idle');
  assert.equal(stops.length, 1);
  assert.ok(Number.isInteger(stops[0].t) && stops[0].t >= 0);
});

test('injected timer functions are called without a receiver', () => {
  const receivers = [];
  function setTimeoutLike(fn, ms) {
    receivers.push(this);
    return globalThis.setTimeout(fn, ms);
  }
  function clearTimeoutLike(id) {
    receivers.push(this);
    globalThis.clearTimeout(id);
  }
  const timer = new Timer({ setTimeout: setTimeoutLike, clearTimeout: clearTimeoutLike });
  timer.configure({ holdDelay: 1000 });
  timer.press();
  timer.cancel();
  assert.deepEqual(receivers, [undefined, undefined]);
});
