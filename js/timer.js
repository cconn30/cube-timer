// Timer state machine (DESIGN.md 6.1). Pure: no DOM. The clocks and the timer functions
// are injected, so tests drive every rule with fake time.
//
//   idle --press--> holding --holdDelay--> ready --release--> running --press--> stopped --release--> idle
//
// With WCA inspection, the first press and release start inspection instead, and the hold
// that starts the solve begins from 'inspecting':
//
//   idle --press, release--> inspecting --press--> holding --holdDelay--> ready --release--> running
//
// Timestamps passed to press() and release() are event times on the same clock as now()
// (performance.now() in the browser), so the delay before a handler runs is not timed.

import { Emitter } from './util/bus.js';

/** Inspection length after which the start costs +2 (WCA A4d1: must start strictly before 15 s). */
export const INSPECTION_PLUS2_MS = 15000;
/** Inspection length from which the attempt is a DNF (WCA A4d2). */
export const INSPECTION_DNF_MS = 17000;
/** Seconds of inspection at which judges call a warning (WCA A3a1). */
export const INSPECTION_WARNINGS = Object.freeze([8, 12]);
/** Presses this soon after a stop are ignored (qqtimer / csTimer use a similar lockout). */
export const STOP_LOCKOUT_MS = 300;
/** Wall clock ahead of the performance clock by more than this means the device slept. */
export const SLEEP_THRESHOLD_MS = 1000;

const DEFAULT_CONFIG = Object.freeze({ holdDelay: 300, inspection: false, memoSplit: false });

/**
 * Penalty for a solve started after `ms` of inspection: 0, 2000 (+2) or -1 (DNF).
 * Boundaries are strict: 15000 ms exactly is +2 and 17000 ms exactly is DNF.
 * @param {number} ms
 * @returns {0|2000|-1}
 */
export function inspectionPenalty(ms) {
  if (ms < INSPECTION_PLUS2_MS) return 0;
  return ms < INSPECTION_DNF_MS ? 2000 : -1;
}

/**
 * The timer core.
 *
 * Events (a change of state is always announced first):
 *   'state'              { state, prev }  on every change, never twice for the same state
 *   'inspection-warning' { seconds }      8 and 12, once each per inspection (from timers)
 *   'start'              { ts }           the solve started (ts = the release time)
 *   'memo'               { ms }           blindfolded memo split recorded (whole ms)
 *   'stop'               { t, p, m? }     t = elapsed whole ms, p = 0 | 2000 | -1, m = memo split
 */
export class Timer extends Emitter {
  #now;
  #wallNow;
  #setTimeout;
  #clearTimeout;

  #next = { ...DEFAULT_CONFIG }; // what configure() set: used by the next attempt
  #cfg = { ...DEFAULT_CONFIG }; // what the current attempt uses

  #state = 'idle';
  #holdingFrom = 'idle';
  #armed = false; // idle press seen with inspection on: its release starts inspection
  #holdTimer = null;
  #warningTimers = [];
  #inspectionStart = null; // set only while an inspection is underway
  #startTs = 0;
  #startWall = 0;
  #penalty = 0;
  #memo = null;
  #final = 0; // elapsed ms at the stop
  #stopTs = null; // for the post-stop lockout

  /**
   * @param {object} [deps]
   * @param {() => number} [deps.now]      monotonic clock in ms (event timestamps use it too)
   * @param {() => number} [deps.wallNow]  wall clock in ms (detects device sleep, 6.2)
   * @param {(fn: Function, ms: number) => any} [deps.setTimeout]
   * @param {(id: any) => void} [deps.clearTimeout]
   */
  constructor({
    now = () => performance.now(),
    wallNow = () => Date.now(),
    setTimeout = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout = (id) => globalThis.clearTimeout(id),
  } = {}) {
    super();
    // Plain calls, so an injected unbound window.setTimeout never sees this object as `this`.
    this.#now = () => now();
    this.#wallNow = () => wallNow();
    this.#setTimeout = (fn, ms) => setTimeout(fn, ms);
    this.#clearTimeout = (id) => clearTimeout(id);
  }

  /**
   * Settings for the NEXT attempt; an attempt in progress keeps the values it started with.
   * Keys that are left out keep their previous value.
   * @param {{holdDelay?: number, inspection?: boolean, memoSplit?: boolean}} [options]
   */
  configure({ holdDelay, inspection, memoSplit } = {}) {
    if (holdDelay !== undefined) this.#next.holdDelay = Number.isFinite(holdDelay) && holdDelay > 0 ? holdDelay : 0;
    if (inspection !== undefined) this.#next.inspection = Boolean(inspection);
    if (memoSplit !== undefined) this.#next.memoSplit = Boolean(memoSplit);
  }

  /** 'idle' | 'inspecting' | 'holding' | 'ready' | 'running' | 'stopped' */
  get state() {
    return this.#state;
  }

  /** Which state the current hold started from: 'idle' or 'inspecting'. */
  get holdingFrom() {
    return this.#holdingFrom;
  }

  /** Penalty fixed when the current (or last) solve started: 0, 2000 or -1. */
  get penalty() {
    return this.#penalty;
  }

  /** Memo split of the current (or last) solve in whole ms, or null. */
  get memo() {
    return this.#memo;
  }

  /**
   * Key, touch or mouse down.
   * @param {number} [ts] event time on the now() clock (defaults to now())
   */
  press(ts) {
    const at = this.#stamp(ts);
    switch (this.#state) {
      case 'idle':
        if (this.#lockedOut(at)) return;
        this.#cfg = { ...this.#next };
        this.#armed = this.#cfg.inspection; // with inspection, the release starts it
        if (!this.#armed) this.#beginHold('idle', at);
        return;
      case 'inspecting':
        this.#beginHold('inspecting', at);
        return;
      case 'running':
        if (this.#cfg.memoSplit && this.#memo === null) this.#recordMemo(at);
        else this.#stop(at);
        return;
      default:
      // holding / ready: another key or finger. stopped: waits for its release (rule 6).
    }
  }

  /**
   * Key, touch or mouse up.
   * @param {number} [ts] event time on the now() clock (defaults to now())
   */
  release(ts) {
    const at = this.#stamp(ts);
    switch (this.#state) {
      case 'idle':
        if (this.#armed) {
          this.#armed = false;
          this.#startInspection(at);
        }
        return;
      case 'holding':
        // Let go before ready: back to where the hold started (inspection keeps running).
        this.#clearHold();
        if (this.#holdingFrom === 'idle') this.#transition('idle');
        else this.#transition('inspecting');
        return;
      case 'ready':
        this.#start(at);
        return;
      case 'stopped':
        this.#transition('idle');
        return;
      default:
      // inspecting / running: nothing is held.
    }
  }

  /** Esc: abandon an inspection or a hold (no result). No effect while running or stopped. */
  cancel() {
    switch (this.#state) {
      case 'idle':
        this.#armed = false; // a pending inspection press
        return;
      case 'inspecting':
      case 'holding':
      case 'ready':
        this.#clearHold();
        this.#clearInspection();
        this.#armed = false;
        this.#transition('idle');
        return;
      default:
      // running: any key stops the timer instead. stopped: waits for its release.
    }
  }

  /** Force idle from any state (e.g. the event changed); no result, no lockout. */
  reset() {
    this.#clearHold();
    this.#clearInspection();
    this.#armed = false;
    this.#penalty = 0;
    this.#memo = null;
    this.#final = 0;
    this.#stopTs = null;
    this.#transition('idle');
  }

  /**
   * Milliseconds since the solve started (running), the final elapsed time (stopped),
   * otherwise 0. Applies the device-sleep rule, so the display is right after a wake.
   * @param {number} [ts] time on the now() clock
   */
  elapsed(ts = this.#now()) {
    if (this.#state === 'running') return this.#elapsedAt(ts);
    if (this.#state === 'stopped') return this.#final;
    return 0;
  }

  /**
   * Milliseconds since inspection started, while an inspection is underway (also during a
   * hold that started from it); otherwise 0.
   * @param {number} [ts] time on the now() clock
   */
  inspectionElapsed(ts = this.#now()) {
    return this.#inspectionStart === null ? 0 : Math.max(0, ts - this.#inspectionStart);
  }

  // ---- transitions ---------------------------------------------------------------------

  #beginHold(from, at) {
    this.#holdingFrom = from;
    const delay = this.#cfg.holdDelay;
    if (delay <= 0) {
      this.#transition('ready');
      return;
    }
    // Count from the event time, not from when this handler happened to run.
    const remaining = Math.max(0, delay - Math.max(0, this.#now() - at));
    this.#holdTimer = this.#setTimeout(() => {
      this.#holdTimer = null;
      if (this.#state === 'holding') this.#transition('ready');
    }, remaining);
    this.#transition('holding');
  }

  #startInspection(at) {
    this.#inspectionStart = at;
    const lag = Math.max(0, this.#now() - at);
    this.#warningTimers = INSPECTION_WARNINGS.map((seconds) =>
      this.#setTimeout(() => {
        if (this.#inspectionStart === at) this.emit('inspection-warning', { seconds });
      }, Math.max(0, seconds * 1000 - lag)),
    );
    this.#transition('inspecting');
  }

  #start(at) {
    this.#penalty = this.#holdingFrom === 'inspecting' ? inspectionPenalty(at - this.#inspectionStart) : 0;
    this.#clearInspection();
    this.#startTs = at;
    // Wall-clock time of the same instant: the event may be a few ms old already.
    this.#startWall = this.#wallNow() - Math.max(0, this.#now() - at);
    this.#memo = null;
    this.#final = 0;
    this.#transition('running');
    this.emit('start', { ts: at });
  }

  #recordMemo(at) {
    this.#memo = Math.floor(this.#elapsedAt(at));
    this.emit('memo', { ms: this.#memo });
  }

  #stop(at) {
    this.#final = this.#elapsedAt(at);
    this.#stopTs = at;
    const result = { t: Math.floor(this.#final), p: this.#penalty };
    if (this.#memo !== null) result.m = this.#memo;
    this.#transition('stopped');
    this.emit('stop', result);
  }

  #transition(next) {
    const prev = this.#state;
    if (next === prev) return;
    this.#state = next;
    if (next === 'idle') this.#holdingFrom = 'idle';
    this.emit('state', { state: next, prev });
  }

  // ---- helpers -------------------------------------------------------------------------

  /**
   * Elapsed ms of the running solve at `at`. performance.now() pauses while a phone sleeps
   * (except on Windows), so when the wall clock has moved on by more than the threshold,
   * the wall-clock elapsed time is the true one.
   */
  #elapsedAt(at) {
    const perf = Math.max(0, at - this.#startTs);
    const wall = this.#wallNow() - Math.max(0, this.#now() - at) - this.#startWall;
    return wall - perf > SLEEP_THRESHOLD_MS ? wall : perf;
  }

  #lockedOut(at) {
    return this.#stopTs !== null && at - this.#stopTs < STOP_LOCKOUT_MS;
  }

  #stamp(ts) {
    return Number.isFinite(ts) ? ts : this.#now();
  }

  #clearHold() {
    if (this.#holdTimer !== null) this.#clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
  }

  #clearInspection() {
    for (const id of this.#warningTimers) this.#clearTimeout(id);
    this.#warningTimers = [];
    this.#inspectionStart = null;
  }
}
