// User settings: defaults, validation, persistence (localStorage), and theming.
//
// Settings are per device. The sync token is NOT stored here; see loadSyncConfig().
// This module must stay importable in Node (tests): it only touches `document`
// inside applyTheme(), and only touches storage through the injected object.

import { Emitter } from './util/bus.js';
import { isEventId, getEvent, isStatColumns, isChartSeries, DEFAULT_EVENT_ID } from './events.js';

const SETTINGS_KEY = 'cubetimer:settings';
const SYNC_KEY = 'cubetimer:sync';

// Timer state colors (ready / holding / inspection) that stay readable on each kind of
// background: bright ones for dark themes, deeper ones for light themes. They only color
// the big timer digits, so they meet WCAG AA for large text (3:1) on every preset.
const DARK_STATES = { ready: '#30d158', hold: '#ff453a', inspect: '#ffd60a' };
const LIGHT_STATES = { ready: '#137333', hold: '#c5221f', inspect: '#8a5a00' };

/**
 * Color presets. `black` is the default: white text on a black background.
 * Each preset sets the base colors (bg, fg, accent) and the timer state colors.
 */
export const PRESETS = Object.freeze({
  black: { name: 'Black', bg: '#000000', fg: '#ffffff', accent: '#4ea1ff', ...DARK_STATES },
  white: { name: 'White', bg: '#ffffff', fg: '#111111', accent: '#0a66ff', ...LIGHT_STATES },
  midnight: { name: 'Midnight', bg: '#0b1020', fg: '#e6ebff', accent: '#7aa2ff', ...DARK_STATES },
  slate: { name: 'Slate', bg: '#1d2126', fg: '#e8e6e3', accent: '#56b6c2', ...DARK_STATES },
  solarized: { name: 'Solarized', bg: '#002b36', fg: '#eee8d5', accent: '#b58900', ...DARK_STATES },
  forest: { name: 'Forest', bg: '#0f1a14', fg: '#e3f1e7', accent: '#3ddc84', ...DARK_STATES },
  rose: { name: 'Rose', bg: '#1a0f14', fg: '#ffe4ec', accent: '#ff6b9a', ...DARK_STATES },
  paper: { name: 'Paper', bg: '#f4efe6', fg: '#2b2622', accent: '#9a4520', ...LIGHT_STATES },
  contrast: { name: 'High contrast', bg: '#000000', fg: '#ffff00', accent: '#00ffff', ...DARK_STATES },
});

/** Font choices for the big timer digits (system fonts only, so they work offline). */
export const TIMER_FONTS = Object.freeze({
  system: { label: 'System', stack: 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif' },
  mono: { label: 'Monospace', stack: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace' },
  rounded: { label: 'Rounded', stack: 'ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif' },
  serif: { label: 'Serif', stack: 'ui-serif, "New York", Georgia, "Times New Roman", serif' },
  condensed: { label: 'Condensed', stack: '"Avenir Next Condensed", "Roboto Condensed", "Arial Narrow", system-ui, sans-serif' },
});

export const DEFAULTS = Object.freeze({
  // which event is selected
  eventId: DEFAULT_EVENT_ID,
  // log/stats scope: the selected session, or every solve of the event
  scope: 'session',

  // appearance
  preset: 'black',
  bg: PRESETS.black.bg,
  fg: PRESETS.black.fg,
  accent: PRESETS.black.accent,
  timerColor: '', // '' means "same as the text color"
  readyColor: PRESETS.black.ready,
  holdColor: PRESETS.black.hold,
  inspectColor: PRESETS.black.inspect,
  timerFont: 'system',
  timerSize: 100, // percent of the default timer size
  scrambleSize: 100, // percent of the default scramble text size
  showScrambleImage: true,

  // timer behaviour
  inspection: false, // WCA 15 s inspection (only for events where it applies)
  inspectionAlerts: 'voice', // 'off' | 'beep' | 'voice' (8 s and 12 s warnings)
  holdDelay: 300, // ms the key/touch must be held before the timer is ready
  liveTimer: 'full', // while running show: 'full' time | whole 'seconds' | 'hidden'
  decimals: 2, // 2 (hundredths, WCA) or 3 (milliseconds)
  inputMode: 'timer', // 'timer' or 'typing' (type each time in)
  memoSplit: false, // blindfolded events: first tap ends memo, second stops
  focusMode: true, // hide everything except the timer while solving
  wakeLock: true, // keep the screen on while the app is open

  // remembered per device
  mbldCount: 2, // number of cubes for the next Multi-Blind attempt
  activeSessions: {}, // eventId -> session number selected on this device (may be a new, still-empty session)
  // eventId -> the two stats shown in the times list, under the timer and drawn on the
  // chart, e.g. { 333: ['ao5', 'ao100'] }; without an entry, logColumns() (see columnsFor())
  statColumns: {},
  // eventId -> what the charts draw: names from ['single', ...ev.stats], [] for nothing;
  // without an entry, the singles and the two stats above (see chartSeriesFor())
  chartSeries: {},
});

const isColor = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const oneOf = (...values) => (v) => values.includes(v);
const intIn = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const bool = (v) => typeof v === 'boolean';
// A plain object (as JSON gives) from event ids to values that each pass valid(event, value).
const perEvent = (valid) => (v) =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.entries(v).every(([id, value]) => isEventId(id) && valid(getEvent(id), value));

const VALIDATORS = {
  eventId: isEventId,
  scope: oneOf('session', 'all'),
  preset: (v) => v === 'custom' || Object.hasOwn(PRESETS, v),
  bg: isColor,
  fg: isColor,
  accent: isColor,
  timerColor: (v) => v === '' || isColor(v),
  readyColor: isColor,
  holdColor: isColor,
  inspectColor: isColor,
  timerFont: (v) => Object.hasOwn(TIMER_FONTS, v),
  timerSize: intIn(40, 250),
  scrambleSize: intIn(50, 250),
  showScrambleImage: bool,
  inspection: bool,
  inspectionAlerts: oneOf('off', 'beep', 'voice'),
  holdDelay: intIn(0, 2000),
  liveTimer: oneOf('full', 'seconds', 'hidden'),
  decimals: oneOf(2, 3),
  inputMode: oneOf('timer', 'typing'),
  memoSplit: bool,
  focusMode: bool,
  wakeLock: bool,
  mbldCount: intIn(2, 200),
  activeSessions: perEvent((ev, n) => Number.isInteger(n) && n >= 1),
  // Two different keys of that event's stats (so never for Multi-Blind).
  statColumns: perEvent(isStatColumns),
  // Names from ['single', ...stats] of that event, no duplicates; may be empty.
  chartSeries: perEvent(isChartSeries),
};

function clone(value) {
  return value !== null && typeof value === 'object' ? structuredClone(value) : value;
}

/** Deep equality for setting values (JSON-like data; key order does not matter). */
function sameValue(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
}

function safeStorage(storage) {
  try {
    return storage ?? globalThis.localStorage ?? null;
  } catch {
    return null; // e.g. storage blocked by the browser
  }
}

/**
 * Like safeStorage(), but throws instead of returning null, so a write that cannot
 * happen is never reported as done. Reading `localStorage` throws a SecurityError when
 * the browser blocks site data.
 */
function writableStorage(storage) {
  const s = storage ?? globalThis.localStorage;
  if (!s) throw new Error('Browser storage is not available');
  return s;
}

/**
 * Settings store. Events:
 *   'change' { key, value, prev }  once per changed key
 */
export class Settings extends Emitter {
  #values;
  #storage;
  #key;

  constructor(storage, key = SETTINGS_KEY) {
    super();
    this.#storage = safeStorage(storage);
    this.#key = key;
    this.#values = { ...structuredClone(DEFAULTS) };
    let saved = null;
    try {
      saved = JSON.parse(this.#storage?.getItem(key) ?? 'null');
    } catch {
      saved = null;
    }
    if (saved && typeof saved === 'object') {
      for (const [k, v] of Object.entries(saved)) {
        if (Object.hasOwn(VALIDATORS, k) && VALIDATORS[k](v)) this.#values[k] = v;
      }
    }
  }

  /** Current value of `key` (objects are returned as copies). */
  get(key) {
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`Unknown setting: ${key}`);
    return clone(this.#values[key]);
  }

  /** Snapshot of every setting. */
  all() {
    return structuredClone(this.#values);
  }

  /** True if `value` is acceptable for `key`. */
  static isValid(key, value) {
    return Object.hasOwn(VALIDATORS, key) && VALIDATORS[key](value);
  }

  /** Set one value. Invalid values are ignored (returns false). */
  set(key, value) {
    return this.patch({ [key]: value });
  }

  /** Set several values at once; saves once and emits 'change' per changed key. */
  patch(partial) {
    const changes = [];
    for (const [key, value] of Object.entries(partial)) {
      if (!Settings.isValid(key, value)) {
        console.warn(`Ignoring invalid setting ${key}=`, value);
        continue;
      }
      const prev = this.#values[key];
      if (sameValue(prev, value)) continue;
      this.#values[key] = clone(value);
      changes.push({ key, value: clone(value), prev: clone(prev) });
    }
    if (changes.length === 0) return false;
    this.#save();
    for (const change of changes) this.emit('change', change);
    return true;
  }

  /** Restore defaults for `keys` (all keys when omitted). */
  reset(keys = Object.keys(DEFAULTS)) {
    const partial = {};
    for (const key of keys) partial[key] = structuredClone(DEFAULTS[key]);
    return this.patch(partial);
  }

  /**
   * Apply a color preset (base colors and timer state colors) and remember its id. The
   * timer color goes back to "same as text": a custom one picked for another background
   * could be invisible on this one.
   */
  applyPreset(id) {
    const p = Object.hasOwn(PRESETS, id) ? PRESETS[id] : null;
    if (!p) return false;
    return this.patch({
      preset: id,
      bg: p.bg,
      fg: p.fg,
      accent: p.accent,
      timerColor: '',
      readyColor: p.ready,
      holdColor: p.hold,
      inspectColor: p.inspect,
    });
  }

  #save() {
    try {
      this.#storage?.setItem(this.#key, JSON.stringify(this.#values));
    } catch (err) {
      console.warn('Could not save settings', err);
    }
  }
}

/** Relative luminance (0 = black, 1 = white) of a #rrggbb color. */
export function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const channel = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio between two #rrggbb colors (1..21). */
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** True for backgrounds that get the dark color scheme (light text). */
function isDarkBackground(bg) {
  return luminance(bg) < 0.4;
}

/**
 * The iOS Home Screen status bar style for a background. 'black-translucent' draws the
 * page under the status bar with light text, which only reads on a dark background;
 * 'default' gives dark text and starts the page below the bar.
 */
export function statusBarStyle(bg) {
  return isDarkBackground(bg) ? 'black-translucent' : 'default';
}

/**
 * Push the current settings into CSS custom properties on <html> (see css/base.css)
 * and update the browser theme color and the iOS status bar style. Call once at startup
 * and whenever an appearance setting changes. iOS reads the status bar style when the
 * Home Screen app starts, so a change there shows on the next launch.
 */
export function applyTheme(settings, root = document.documentElement) {
  const get = (k) => settings.get(k);
  const style = root.style;
  style.setProperty('--bg', get('bg'));
  style.setProperty('--fg', get('fg'));
  style.setProperty('--accent', get('accent'));
  style.setProperty('--timer-fg', get('timerColor') || get('fg'));
  style.setProperty('--ready', get('readyColor'));
  style.setProperty('--holding', get('holdColor'));
  style.setProperty('--inspect', get('inspectColor'));
  style.setProperty('--font-timer', TIMER_FONTS[get('timerFont')].stack);
  style.setProperty('--timer-scale', String(get('timerSize') / 100));
  style.setProperty('--scramble-scale', String(get('scrambleSize') / 100));
  const dark = isDarkBackground(get('bg'));
  style.colorScheme = dark ? 'dark' : 'light';
  root.dataset.theme = dark ? 'dark' : 'light';
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = get('bg');
  // Only pages that declare themselves a Home Screen app (index.html) have this one.
  const statusBar = document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
  if (statusBar) statusBar.content = statusBarStyle(get('bg'));
}

/** Settings keys that affect applyTheme(). */
export const THEME_KEYS = Object.freeze([
  'bg', 'fg', 'accent', 'timerColor', 'readyColor', 'holdColor', 'inspectColor',
  'timerFont', 'timerSize', 'scrambleSize',
]);

// ---- Sync configuration (kept apart from settings so exports never include the token) ----

/**
 * The saved sync connection, or null when there is none or storage cannot be read.
 * @returns {{repo: string, token: string} | null}
 */
export function loadSyncConfig(storage) {
  const s = safeStorage(storage);
  try {
    const cfg = JSON.parse(s?.getItem(SYNC_KEY) ?? 'null');
    if (cfg && typeof cfg.repo === 'string' && typeof cfg.token === 'string' && cfg.repo && cfg.token) {
      return { repo: cfg.repo, token: cfg.token };
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Save the sync connection on this device.
 * @throws {Error} when browser storage is unavailable or the write fails (e.g. a
 *   SecurityError or QuotaExceededError); callers then tell the user sync stays off.
 */
export function saveSyncConfig(cfg, storage) {
  writableStorage(storage).setItem(SYNC_KEY, JSON.stringify({ repo: cfg.repo, token: cfg.token }));
}

/**
 * Forget the sync connection on this device.
 * @throws {Error} when browser storage is unavailable or the removal fails, so the token
 *   may still be saved; callers must not report the device as disconnected.
 */
export function clearSyncConfig(storage) {
  writableStorage(storage).removeItem(SYNC_KEY);
}
