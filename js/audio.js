// Inspection alerts (DESIGN.md 6.3): beeps or spoken warnings at 8 and 12 seconds.
//
// Browsers only play sound after a user gesture, so unlock() must be called synchronously
// inside a keydown, touchend or click handler (never touchstart, never after an await). It
// creates or resumes the AudioContext and, once, speaks an empty utterance, because iOS
// drops speechSynthesis.speak() until one has been spoken during a gesture.
//
// On iPhone, Web Audio follows the silent switch. navigator.audioSession is deliberately
// left alone: changing it would stop the user's music.
//
// Everything is feature-detected and wrapped: where audio is unsupported or blocked, the
// functions do nothing and never throw.

const BEEP_HZ = 880;
const BEEP_SECONDS = 0.15;
const BEEP_GAP_SECONDS = 0.1;
const BEEP_PEAK = 0.4;
const BEEP_RAMP_SECONDS = 0.01;

/** Beep times in seconds after inspection starts: one at 8 s, two at 12 s. */
const BEEPS = Object.freeze([8, 12, 12 + BEEP_SECONDS + BEEP_GAP_SECONDS]);

/** Spoken warnings; like csTimer, speech starts 100 ms early to make up for its latency. */
const VOICE_LEAD_MS = 100;
const VOICE_LINES = Object.freeze([
  { atMs: 8000, text: 'Eight seconds' },
  { atMs: 12000, text: 'Twelve seconds' },
]);

/**
 * Create the inspection alert player.
 *
 * @param {object} [options]
 * @param {object} [options.env] global object to take AudioContext, speechSynthesis,
 *        SpeechSynthesisUtterance, setTimeout and clearTimeout from (a seam for tests)
 * @returns {{ unlock(): void, schedule(mode: 'off'|'beep'|'voice'): void, cancel(): void }}
 */
export function createAlerts({ env = globalThis } = {}) {
  let context = null; // AudioContext, created lazily
  let primedSpeech = false;
  let output = null; // GainNode carrying the beeps of the current inspection
  let sources = [];
  let timers = [];
  let spoke = false; // a warning was spoken since the last cancel()

  function audioConstructor() {
    return env.AudioContext ?? env.webkitAudioContext ?? null;
  }

  function canSpeak() {
    return typeof env.speechSynthesis?.speak === 'function' && typeof env.SpeechSynthesisUtterance === 'function';
  }

  /** Create the AudioContext if needed and ask it to run ('suspended' / 'interrupted'). */
  function wakeContext() {
    if (!context || context.state === 'closed') {
      const Ctor = audioConstructor();
      if (!Ctor) return null;
      try {
        context = new Ctor();
      } catch {
        context = null; // e.g. too many contexts, or audio blocked by the browser
        return null;
      }
    }
    if (context.state !== 'running') {
      try {
        context.resume?.()?.catch?.(() => {});
      } catch {
        // Not allowed right now; the next gesture tries again.
      }
    }
    return context;
  }

  /**
   * Allow sound. Call synchronously inside a keydown / touchend / click handler.
   */
  function unlock() {
    wakeContext();
    if (primedSpeech || !canSpeak()) return;
    primedSpeech = true;
    try {
      env.speechSynthesis.speak(new env.SpeechSynthesisUtterance(''));
    } catch {
      // Speech is optional.
    }
  }

  /**
   * Plan the warnings of an inspection that starts now. Replaces any pending warnings.
   * @param {'off'|'beep'|'voice'} mode  'voice' falls back to beeps without speechSynthesis
   */
  function schedule(mode) {
    cancel();
    if (mode === 'voice' && canSpeak()) scheduleVoice();
    else if (mode === 'voice' || mode === 'beep') scheduleBeeps();
  }

  /** Stop pending warnings (the solve started or the inspection was cancelled). */
  function cancel() {
    for (const id of timers) clearTimer(id);
    timers = [];
    for (const source of sources) {
      try {
        source.stop();
      } catch {
        // Already stopped (older WebKit throws on a second stop()).
      }
    }
    sources = [];
    if (output) {
      try {
        output.disconnect();
      } catch {
        // Already disconnected.
      }
      output = null;
    }
    if (spoke) {
      spoke = false;
      try {
        if (env.speechSynthesis.speaking || env.speechSynthesis.pending) env.speechSynthesis.cancel();
      } catch {
        // Speech is optional.
      }
    }
  }

  function scheduleBeeps() {
    const ctx = wakeContext();
    if (!ctx) return;
    try {
      output = ctx.createGain();
      output.connect(ctx.destination);
      const start = ctx.currentTime;
      for (const offset of BEEPS) sources.push(beep(ctx, output, start + offset));
    } catch {
      cancel();
    }
  }

  /** One short sine beep at `at` (AudioContext time) with soft edges, so it never clicks. */
  function beep(ctx, destination, at) {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = BEEP_HZ;
    gain.gain.value = 0;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(BEEP_PEAK, at + BEEP_RAMP_SECONDS);
    gain.gain.setValueAtTime(BEEP_PEAK, at + BEEP_SECONDS - BEEP_RAMP_SECONDS);
    gain.gain.linearRampToValueAtTime(0, at + BEEP_SECONDS);
    oscillator.connect(gain);
    gain.connect(destination);
    oscillator.start(at);
    oscillator.stop(at + BEEP_SECONDS);
    return oscillator;
  }

  function scheduleVoice() {
    for (const { atMs, text } of VOICE_LINES) {
      const id = setTimer(() => speak(text), Math.max(0, atMs - VOICE_LEAD_MS));
      if (id !== undefined) timers.push(id);
    }
  }

  function speak(text) {
    try {
      const utterance = new env.SpeechSynthesisUtterance(text);
      utterance.lang = 'en-US';
      spoke = true;
      env.speechSynthesis.speak(utterance);
    } catch {
      // Speech is optional.
    }
  }

  function setTimer(fn, ms) {
    try {
      return env.setTimeout(fn, ms);
    } catch {
      return undefined;
    }
  }

  function clearTimer(id) {
    try {
      env.clearTimeout(id);
    } catch {
      // Nothing to clear.
    }
  }

  return { unlock, schedule, cancel };
}
