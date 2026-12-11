import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  Settings,
  DEFAULTS,
  PRESETS,
  TIMER_FONTS,
  THEME_KEYS,
  applyTheme,
  luminance,
  contrastRatio,
  statusBarStyle,
  loadSyncConfig,
  saveSyncConfig,
  clearSyncConfig,
} from '../js/settings.js';

const SETTINGS_KEY = 'cubetimer:settings';
const SYNC_KEY = 'cubetimer:sync';
const TOKEN = `github_pat_${'Ab12Cd34Ef'.repeat(8)}xy`;
const THEME_COLOR = 'meta[name="theme-color"]';
const STATUS_BAR = 'meta[name="apple-mobile-web-app-status-bar-style"]';
const BOOT_THEME = readFileSync(new URL('../js/boot-theme.js', import.meta.url), 'utf8');

/** In-memory stand-in for localStorage. */
class FakeStorage {
  constructor(entries = {}) {
    this.map = new Map(Object.entries(entries));
    this.writes = 0;
  }
  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  setItem(key, value) {
    this.writes++;
    this.map.set(key, String(value));
  }
  removeItem(key) {
    this.map.delete(key);
  }
}

function stored(storage) {
  return JSON.parse(storage.getItem(SETTINGS_KEY));
}

/** Run fn with globalThis.localStorage defined by `descriptor`, then restore it. */
function withGlobalStorage(descriptor, fn) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, ...descriptor });
  try {
    return fn();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
}

/** Run fn with globalThis.document set to `doc`, then restore it. */
function withDocument(doc, fn) {
  const hadDocument = Object.hasOwn(globalThis, 'document');
  const previous = globalThis.document;
  globalThis.document = doc;
  try {
    return fn();
  } finally {
    if (hadDocument) globalThis.document = previous;
    else delete globalThis.document;
  }
}

/** A <meta> stand-in: code sets `content` directly or through setAttribute(). */
function fakeMeta(name, content) {
  return {
    name,
    content,
    setAttribute(attr, value) {
      this[attr] = value;
    },
  };
}

/**
 * <html> and the <head> metas of index.html, recording what the theme code writes.
 * snapshot() returns everything either theme writer can change.
 */
function fakePage() {
  const props = new Map();
  const root = { style: { setProperty: (k, v) => props.set(k, v), colorScheme: '' }, dataset: {} };
  const metas = {
    [THEME_COLOR]: fakeMeta('theme-color', '#000000'),
    [STATUS_BAR]: fakeMeta('apple-mobile-web-app-status-bar-style', 'black-translucent'),
  };
  const document = { documentElement: root, querySelector: (selector) => metas[selector] ?? null };
  const snapshot = () => ({
    props: Object.fromEntries(props),
    colorScheme: root.style.colorScheme,
    theme: root.dataset.theme,
    themeColor: metas[THEME_COLOR].content,
    statusBar: metas[STATUS_BAR].content,
  });
  return { root, document, snapshot };
}

/** Run js/boot-theme.js (a classic script) against `localStorage`; returns the page snapshot. */
function runBootTheme(localStorage) {
  const page = fakePage();
  vm.runInNewContext(BOOT_THEME, { window: { localStorage }, document: page.document });
  return page.snapshot();
}

/** Run applyTheme() for `settings`; returns the page snapshot. */
function runApplyTheme(settings) {
  const page = fakePage();
  withDocument(page.document, () => applyTheme(settings, page.root));
  return page.snapshot();
}

// Valid and invalid examples for every setting. The coverage test below fails when a key
// is added to DEFAULTS without being listed here.
const CASES = {
  eventId: { valid: ['333', '222', '333mbf', 'fto', 'clock'], invalid: ['', '3x3', 'magic', 333, null] },
  scope: { valid: ['session', 'all'], invalid: ['Session', 'every', '', null] },
  preset: { valid: ['black', 'white', 'paper', 'contrast', 'custom'], invalid: ['Black', 'neon', '', null, 1] },
  bg: { valid: ['#000000', '#ABCDEF', '#0a0b0c'], invalid: ['#000', 'black', '000000', '#00000g', '#0000000', '', null] },
  fg: { valid: ['#ffffff', '#123456'], invalid: ['#fff', 'white', 'rgb(0,0,0)', null] },
  accent: { valid: ['#4ea1ff'], invalid: ['#4ea1f', 42] },
  timerColor: { valid: ['', '#ff0000', '#00FF00'], invalid: ['red', '#f00', null, false] },
  readyColor: { valid: ['#30d158'], invalid: ['', 'green', null] },
  holdColor: { valid: ['#ff453a'], invalid: ['', '#ff453'] },
  inspectColor: { valid: ['#ffd60a'], invalid: ['', 'yellow'] },
  timerFont: { valid: Object.keys(TIMER_FONTS), invalid: ['comic', '', null, 'System'] },
  timerSize: { valid: [40, 100, 250, 175], invalid: [39, 251, 100.5, '100', null, NaN] },
  scrambleSize: { valid: [50, 100, 250], invalid: [49, 251, 99.9, '100'] },
  showScrambleImage: { valid: [true, false], invalid: ['true', 1, 0, null] },
  inspection: { valid: [true, false], invalid: ['yes', 1] },
  inspectionAlerts: { valid: ['off', 'beep', 'voice'], invalid: ['on', '', 'Voice', null] },
  holdDelay: { valid: [0, 300, 550, 1000, 2000], invalid: [-1, 2001, 300.5, '300', null] },
  liveTimer: { valid: ['full', 'seconds', 'hidden'], invalid: ['time', '', null] },
  decimals: { valid: [2, 3], invalid: [0, 1, 4, '2', 2.5, null] },
  inputMode: { valid: ['timer', 'typing'], invalid: ['typed', 'stackmat', ''] },
  memoSplit: { valid: [true, false], invalid: ['false', 0] },
  focusMode: { valid: [true, false], invalid: [null, 'on'] },
  wakeLock: { valid: [true, false], invalid: [1, undefined] },
  mbldCount: { valid: [2, 9, 200], invalid: [1, 0, 201, 2.5, '9'] },
  activeSessions: {
    valid: [{}, { 333: 1 }, { 333: 4, 222: 12, '333mbf': 1 }],
    invalid: [null, [], [1], 'x', 5, { 333: 0 }, { 333: -1 }, { 333: 1.5 }, { 333: '2' }, { nope: 1 }, { 333: null }],
  },
  statColumns: {
    valid: [
      {},
      { 333: ['ao5', 'ao12'] },
      { 333: ['ao100', 'ao5'], 666: ['ao1000', 'mo3'], '333fm': ['ao50', 'ao12'] },
      { '444bf': ['mo3', 'ao1000'] },
    ],
    invalid: [
      null,
      [],
      [['ao5', 'ao12']],
      'x',
      5,
      { 333: ['ao5'] },
      { 333: ['ao5', 'ao12', 'ao50'] },
      { 333: ['ao5', 'ao5'] },
      { 333: ['ao5', 'ao25'] },
      { 333: ['single', 'ao5'] },
      { 333: ['ao5', null] },
      { 333: 'ao5,ao12' },
      { 333: null },
      { 333: {} },
      { nope: ['ao5', 'ao12'] },
      { '333mbf': ['ao5', 'ao12'] }, // Multi-Blind tracks no stats
      { 333: ['ao5', 'ao12'], 222: ['ao5'] }, // one bad entry spoils the map
    ],
  },
  chartSeries: {
    valid: [
      {},
      { 333: [] },
      { 333: ['single', 'ao5', 'ao12'] },
      { 333: ['ao1000', 'single'], 666: ['ao100'], '333fm': [] },
      { '333mbf': ['single'] },
      { '333mbf': [] },
    ],
    invalid: [
      null,
      [],
      'single',
      5,
      { 333: ['single', 'single'] },
      { 333: ['ao5', 'ao25'] },
      { 333: ['dnf'] },
      { 333: [null] },
      { 333: 'single' },
      { 333: null },
      { 333: {} },
      { nope: [] },
      { '333mbf': ['ao5'] },
      { 333: [], 222: ['ao5', 'ao5'] },
    ],
  },
};

function quietly(t) {
  // Settings warns about every rejected value; keep the test output readable.
  t.mock.method(console, 'warn', () => {});
}

test('a fresh Settings object holds the documented defaults', () => {
  const s = new Settings(new FakeStorage());
  assert.deepEqual(s.all(), structuredClone(DEFAULTS));
  assert.equal(s.get('preset'), 'black');
  assert.equal(s.get('bg'), '#000000');
  assert.equal(s.get('fg'), '#ffffff');
  assert.equal(s.get('timerColor'), '');
  assert.equal(s.get('showScrambleImage'), true);
  assert.equal(s.get('eventId'), '333');
  assert.equal(s.get('decimals'), 2);
  assert.equal(s.get('holdDelay'), 300);
  assert.deepEqual(s.get('activeSessions'), {});
  assert.deepEqual(s.get('statColumns'), {});
  assert.deepEqual(s.get('chartSeries'), {});
});

test('every default value passes its own validator', () => {
  for (const [key, value] of Object.entries(DEFAULTS)) {
    assert.ok(Settings.isValid(key, value), `default for ${key} should be valid`);
  }
  assert.equal(Settings.isValid('noSuchKey', 1), false);
  assert.equal(Settings.isValid('__proto__', {}), false);
});

test('the validation table covers every setting', () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(DEFAULTS).sort());
});

test('every key accepts its valid values and ignores invalid ones', (t) => {
  quietly(t);
  for (const [key, { valid, invalid }] of Object.entries(CASES)) {
    const s = new Settings(new FakeStorage());
    for (const value of valid) {
      assert.ok(Settings.isValid(key, value), `${key}=${JSON.stringify(value)} should be valid`);
      s.set(key, value);
      assert.deepEqual(s.get(key), value, `${key} should store ${JSON.stringify(value)}`);
    }
    const before = s.get(key);
    for (const value of invalid) {
      assert.equal(Settings.isValid(key, value), false, `${key}=${JSON.stringify(value)} should be invalid`);
      assert.equal(s.set(key, value), false, `${key}=${JSON.stringify(value)} should be ignored`);
      assert.deepEqual(s.get(key), before);
    }
  }
});

test('get() returns copies and rejects unknown keys', () => {
  const s = new Settings(new FakeStorage());
  s.set('activeSessions', { 333: 2 });
  const copy = s.get('activeSessions');
  copy[333] = 99;
  copy[222] = 5;
  assert.deepEqual(s.get('activeSessions'), { 333: 2 });
  const snapshot = s.all();
  snapshot.activeSessions[333] = 7;
  snapshot.bg = '#ff0000';
  assert.deepEqual(s.get('activeSessions'), { 333: 2 });
  assert.equal(s.get('bg'), '#000000');
  assert.throws(() => s.get('nope'), /Unknown setting/);
});

test('values persist through storage and survive a reload', () => {
  const storage = new FakeStorage();
  const s1 = new Settings(storage);
  assert.equal(s1.patch({ bg: '#123456', decimals: 3, activeSessions: { 333: 4 }, showScrambleImage: false }), true);
  assert.equal(storage.writes, 1, 'patch saves once for several keys');
  assert.equal(stored(storage).bg, '#123456');

  const s2 = new Settings(storage);
  assert.equal(s2.get('bg'), '#123456');
  assert.equal(s2.get('decimals'), 3);
  assert.equal(s2.get('showScrambleImage'), false);
  assert.deepEqual(s2.get('activeSessions'), { 333: 4 });
  assert.equal(s2.get('fg'), DEFAULTS.fg);
});

test('invalid, unknown or corrupt stored data falls back to defaults', () => {
  const partlyBad = new FakeStorage({
    [SETTINGS_KEY]: JSON.stringify({ bg: 'red', decimals: 3, unknown: 1, timerSize: 1000, activeSessions: { 333: 0 } }),
  });
  const s = new Settings(partlyBad);
  assert.equal(s.get('bg'), DEFAULTS.bg);
  assert.equal(s.get('decimals'), 3);
  assert.equal(s.get('timerSize'), DEFAULTS.timerSize);
  assert.deepEqual(s.get('activeSessions'), {});
  assert.equal(Object.hasOwn(s.all(), 'unknown'), false);

  for (const text of ['{not json', 'null', '"text"', '[1,2]', '42']) {
    const fresh = new Settings(new FakeStorage({ [SETTINGS_KEY]: text }));
    assert.deepEqual(fresh.all(), structuredClone(DEFAULTS), `stored ${text}`);
  }
});

test('a custom storage key keeps separate settings', () => {
  const storage = new FakeStorage();
  new Settings(storage, 'other').set('decimals', 3);
  assert.equal(new Settings(storage, 'other').get('decimals'), 3);
  assert.equal(new Settings(storage).get('decimals'), 2);
});

test('broken storage never breaks the settings object', (t) => {
  quietly(t);
  const throwing = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota exceeded');
    },
    removeItem() {},
  };
  const s = new Settings(throwing);
  assert.deepEqual(s.all(), structuredClone(DEFAULTS));
  assert.equal(s.set('decimals', 3), true);
  assert.equal(s.get('decimals'), 3, 'the change still applies in memory');
});

test('presets: names, valid and readable colors', () => {
  assert.ok(Object.keys(PRESETS).length >= 2);
  assert.ok(Object.hasOwn(PRESETS, 'black'), 'black is the default preset');
  for (const [id, p] of Object.entries(PRESETS)) {
    assert.equal(typeof p.name, 'string', id);
    assert.ok(p.name.length > 0, id);
    for (const key of ['bg', 'fg', 'accent']) assert.ok(Settings.isValid(key, p[key]), `${id}.${key}`);
    assert.ok(contrastRatio(p.fg, p.bg) >= 4.5, `${id}: text must be readable (WCAG AA)`);
    assert.ok(contrastRatio(p.accent, p.bg) >= 3, `${id}: accent must stand out from the background`);
    for (const key of ['ready', 'hold', 'inspect']) {
      assert.ok(Settings.isValid('readyColor', p[key]), `${id}.${key}`);
      // The state colors only paint the big timer digits: WCAG AA for large text is 3:1.
      assert.ok(contrastRatio(p[key], p.bg) >= 3, `${id}: ${key} color must be readable on the background`);
    }
  }
  assert.equal(DEFAULTS.bg, PRESETS[DEFAULTS.preset].bg);
  assert.equal(DEFAULTS.fg, PRESETS[DEFAULTS.preset].fg);
  assert.equal(DEFAULTS.accent, PRESETS[DEFAULTS.preset].accent);
});

test('applyPreset sets the preset id, its base colors and its state colors in one change', () => {
  const storage = new FakeStorage();
  const s = new Settings(storage);
  const events = [];
  s.on('change', (e) => events.push(e.key));
  assert.equal(s.applyPreset('white'), true);
  assert.equal(s.get('preset'), 'white');
  assert.equal(s.get('bg'), PRESETS.white.bg);
  assert.equal(s.get('fg'), PRESETS.white.fg);
  assert.equal(s.get('accent'), PRESETS.white.accent);
  assert.equal(s.get('readyColor'), PRESETS.white.ready);
  assert.equal(s.get('holdColor'), PRESETS.white.hold);
  assert.equal(s.get('inspectColor'), PRESETS.white.inspect);
  assert.equal(s.get('timerColor'), '', 'the timer follows the preset text color');
  // timerColor was already '' (same as text), so it is not among the changes.
  assert.deepEqual(events.sort(), ['accent', 'bg', 'fg', 'holdColor', 'inspectColor', 'preset', 'readyColor']);
  assert.equal(storage.writes, 1);

  assert.equal(s.applyPreset('white'), false, 'nothing changes the second time');
  assert.equal(s.applyPreset('neon'), false);
  assert.equal(s.applyPreset('custom'), false, "'custom' is a state, not a preset");
  assert.equal(s.applyPreset('toString'), false, 'inherited object keys are not presets');
  assert.equal(s.get('preset'), 'white');
});

test('applyPreset puts a custom timer color back to "same as text"', () => {
  const storage = new FakeStorage();
  const s = new Settings(storage);
  // Unticking "Same as text" on the default Black theme stores the white text color.
  s.set('timerColor', PRESETS.black.fg);
  const events = [];
  s.on('change', (e) => events.push(e));

  for (const id of ['white', 'paper']) {
    assert.equal(s.applyPreset(id), true, id);
    assert.equal(s.get('timerColor'), '', `${id}: the digits use the preset text color`);
    assert.ok(contrastRatio(PRESETS[id].fg, PRESETS[id].bg) >= 4.5, `${id}: so they stay readable`);
  }
  assert.deepEqual(
    events.filter((e) => e.key === 'timerColor').map((e) => [e.prev, e.value]),
    [[PRESETS.black.fg, '']],
    'one change, saved with the rest of the preset',
  );
  assert.equal(stored(storage).timerColor, '');
});

test('reset restores defaults for the given keys, or for everything', () => {
  const s = new Settings(new FakeStorage());
  s.patch({ bg: '#111111', fg: '#eeeeee', decimals: 3, preset: 'custom', activeSessions: { 333: 3 } });
  const events = [];
  s.on('change', (e) => events.push(e));

  assert.equal(s.reset(['bg', 'preset']), true);
  assert.equal(s.get('bg'), DEFAULTS.bg);
  assert.equal(s.get('preset'), DEFAULTS.preset);
  assert.equal(s.get('fg'), '#eeeeee', 'keys not listed are kept');
  assert.deepEqual(
    events.map((e) => [e.key, e.prev]),
    [
      ['bg', '#111111'],
      ['preset', 'custom'],
    ],
  );

  assert.equal(s.reset(), true);
  assert.deepEqual(s.all(), structuredClone(DEFAULTS));
  assert.equal(s.reset(), false, 'already at the defaults');
  assert.equal(s.reset(['bg']), false);
});

test("'change' fires once per changed key, after saving, with copies", (t) => {
  quietly(t);
  const storage = new FakeStorage();
  const s = new Settings(storage);
  const events = [];
  s.on('change', (e) => {
    events.push(e);
    assert.deepEqual(stored(storage)[e.key], e.value, 'saved before listeners run');
  });

  s.patch({ bg: '#222222', decimals: 2, timerSize: 120 }); // decimals is unchanged
  assert.deepEqual(events, [
    { key: 'bg', value: '#222222', prev: '#000000' },
    { key: 'timerSize', value: 120, prev: 100 },
  ]);

  events.length = 0;
  assert.equal(s.set('bg', '#222222'), false);
  assert.equal(s.set('timerSize', 9000), false);
  assert.deepEqual(events, [], 'no event for no-ops or invalid values');

  s.set('activeSessions', { 333: 2 });
  events[0].value[333] = 50;
  assert.deepEqual(s.get('activeSessions'), { 333: 2 }, 'event payloads are copies');

  const off = s.on('change', () => assert.fail('unsubscribed listener ran'));
  off();
  s.set('scope', 'all');
  assert.equal(events.at(-1).key, 'scope');
});

test('activeSessions keeps one session number per event', (t) => {
  quietly(t);
  const s = new Settings(new FakeStorage());
  assert.equal(s.set('activeSessions', { 333: 2, 222: 7 }), true);
  const map = s.get('activeSessions');
  delete map[222];
  map['333oh'] = 1;
  assert.equal(s.set('activeSessions', map), true);
  assert.deepEqual(s.get('activeSessions'), { 333: 2, '333oh': 1 });
  assert.equal(s.set('activeSessions', { 333: 2, magic: 1 }), false);
  assert.deepEqual(s.get('activeSessions'), { 333: 2, '333oh': 1 });
});

test('statColumns and chartSeries keep one choice per event, written as a whole map', (t) => {
  quietly(t);
  const storage = new FakeStorage();
  const s = new Settings(storage);
  const events = [];
  s.on('change', (e) => events.push(e));

  // How the views write them: the whole map, with this event's entry replaced.
  assert.equal(s.set('statColumns', { ...s.get('statColumns'), 333: ['ao5', 'ao100'] }), true);
  assert.equal(s.set('statColumns', { ...s.get('statColumns'), 666: ['mo3', 'ao1000'] }), true);
  assert.deepEqual(s.get('statColumns'), { 333: ['ao5', 'ao100'], 666: ['mo3', 'ao1000'] });
  assert.deepEqual(
    events.map((e) => [e.key, e.prev, e.value]),
    [
      ['statColumns', {}, { 333: ['ao5', 'ao100'] }],
      ['statColumns', { 333: ['ao5', 'ao100'] }, { 333: ['ao5', 'ao100'], 666: ['mo3', 'ao1000'] }],
    ],
  );

  // Swapping the two columns is a change; writing the same choice again is not.
  events.length = 0;
  assert.equal(s.set('statColumns', { ...s.get('statColumns'), 333: ['ao100', 'ao5'] }), true);
  assert.equal(s.set('statColumns', { ...s.get('statColumns'), 333: ['ao100', 'ao5'] }), false);
  assert.deepEqual(events.map((e) => e.value[333]), [['ao100', 'ao5']]);

  // An invalid choice is ignored and the map stays as it was.
  assert.equal(s.set('statColumns', { ...s.get('statColumns'), 333: ['ao100', 'ao100'] }), false);
  assert.deepEqual(s.get('statColumns')[333], ['ao100', 'ao5']);

  // Hiding every line of the chart is a choice of its own.
  assert.equal(s.set('chartSeries', { ...s.get('chartSeries'), 333: [] }), true);
  assert.equal(s.set('chartSeries', { ...s.get('chartSeries'), '333oh': ['ao12', 'single'] }), true);
  assert.deepEqual(s.get('chartSeries'), { 333: [], '333oh': ['ao12', 'single'] });

  // Both come back after a reload, and get() hands out copies.
  const reloaded = new Settings(storage);
  assert.deepEqual(reloaded.get('statColumns'), { 333: ['ao100', 'ao5'], 666: ['mo3', 'ao1000'] });
  assert.deepEqual(reloaded.get('chartSeries'), { 333: [], '333oh': ['ao12', 'single'] });
  reloaded.get('statColumns')[333].push('ao12');
  reloaded.get('chartSeries')[333].push('single');
  assert.deepEqual(reloaded.get('statColumns')[333], ['ao100', 'ao5']);
  assert.deepEqual(reloaded.get('chartSeries')[333], []);
});

test('a stored statColumns or chartSeries that is not valid falls back to {}, like other settings', () => {
  const bad = new Settings(
    new FakeStorage({
      [SETTINGS_KEY]: JSON.stringify({
        decimals: 3,
        statColumns: { 333: ['ao5', 'ao12'], 222: ['ao5', 'ao5'] },
        chartSeries: { 333: ['single'], 222: ['ao7'] },
      }),
    }),
  );
  assert.deepEqual(bad.get('statColumns'), {});
  assert.deepEqual(bad.get('chartSeries'), {});
  assert.equal(bad.get('decimals'), 3, 'the valid settings next to them are kept');

  const good = new Settings(
    new FakeStorage({
      [SETTINGS_KEY]: JSON.stringify({ statColumns: { 333: ['ao12', 'ao1000'] }, chartSeries: { 333: ['ao12'] } }),
    }),
  );
  assert.deepEqual(good.get('statColumns'), { 333: ['ao12', 'ao1000'] });
  assert.deepEqual(good.get('chartSeries'), { 333: ['ao12'] });
});

test('sync config is stored apart from settings and never leaks into them', () => {
  const storage = new FakeStorage();
  assert.equal(loadSyncConfig(storage), null);

  saveSyncConfig({ repo: 'octocat/cube-times', token: TOKEN, extra: 'dropped' }, storage);
  assert.deepEqual(loadSyncConfig(storage), { repo: 'octocat/cube-times', token: TOKEN });
  assert.deepEqual(JSON.parse(storage.getItem(SYNC_KEY)), { repo: 'octocat/cube-times', token: TOKEN });

  const s = new Settings(storage);
  s.set('decimals', 3);
  assert.ok(!storage.getItem(SETTINGS_KEY).includes(TOKEN), 'settings never contain the token');
  assert.ok(!JSON.stringify(s.all()).includes(TOKEN));

  clearSyncConfig(storage);
  assert.equal(storage.getItem(SYNC_KEY), null);
  assert.equal(loadSyncConfig(storage), null);
  assert.equal(new Settings(storage).get('decimals'), 3, 'clearing sync keeps settings');
});

test('loadSyncConfig rejects incomplete or corrupt data', () => {
  const bad = [
    '{broken',
    'null',
    '[]',
    JSON.stringify({ repo: 'a/b' }),
    JSON.stringify({ token: TOKEN }),
    JSON.stringify({ repo: '', token: TOKEN }),
    JSON.stringify({ repo: 'a/b', token: '' }),
    JSON.stringify({ repo: 5, token: TOKEN }),
  ];
  for (const text of bad) {
    assert.equal(loadSyncConfig(new FakeStorage({ [SYNC_KEY]: text })), null, text);
  }
  const throwing = {
    getItem() {
      throw new Error('blocked');
    },
  };
  assert.equal(loadSyncConfig(throwing), null);
});

test('saving or clearing the sync connection throws when the write fails', () => {
  const quotaError = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  const full = {
    getItem: () => null,
    setItem() {
      throw quotaError;
    },
    removeItem() {
      throw new Error('blocked');
    },
  };
  assert.throws(() => saveSyncConfig({ repo: 'octocat/cube-times', token: TOKEN }, full), quotaError);
  assert.throws(() => clearSyncConfig(full), /blocked/);
  assert.equal(loadSyncConfig(full), null, 'nothing was saved');
});

test('saving or clearing the sync connection throws when there is no browser storage', () => {
  // No storage at all (or the browser turned it off).
  withGlobalStorage({ value: null }, () => {
    assert.throws(() => saveSyncConfig({ repo: 'octocat/cube-times', token: TOKEN }), /storage is not available/);
    assert.throws(() => clearSyncConfig(), /storage is not available/);
    assert.equal(loadSyncConfig(), null);
  });

  // Site data blocked: merely reading localStorage throws a SecurityError.
  const securityError = new DOMException('The operation is insecure.', 'SecurityError');
  const blocked = {
    get() {
      throw securityError;
    },
  };
  withGlobalStorage(blocked, () => {
    assert.throws(() => saveSyncConfig({ repo: 'octocat/cube-times', token: TOKEN }), securityError);
    assert.throws(() => clearSyncConfig(), securityError);
    assert.equal(loadSyncConfig(), null, 'loading stays tolerant');
    const s = new Settings();
    assert.deepEqual(s.all(), structuredClone(DEFAULTS), 'settings still work, in memory');
    assert.equal(s.set('decimals', 3), true);
  });

  // Without an explicit storage, the browser's localStorage is used.
  const storage = new FakeStorage();
  withGlobalStorage({ value: storage }, () => {
    saveSyncConfig({ repo: 'octocat/cube-times', token: TOKEN });
    assert.deepEqual(loadSyncConfig(), { repo: 'octocat/cube-times', token: TOKEN });
    clearSyncConfig();
    assert.equal(storage.getItem(SYNC_KEY), null);
  });
});

test('luminance and contrastRatio follow WCAG 2', () => {
  assert.equal(luminance('#000000'), 0);
  assert.equal(luminance('#ffffff'), 1);
  assert.equal(luminance('#FFFFFF'), 1);
  assert.ok(Math.abs(luminance('#808080') - 0.2158605) < 1e-6);
  assert.ok(Math.abs(luminance('#ff0000') - 0.2126) < 1e-9);
  assert.ok(Math.abs(luminance('#00ff00') - 0.7152) < 1e-9);
  assert.ok(Math.abs(luminance('#0000ff') - 0.0722) < 1e-9);

  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#000000'), 21);
  assert.equal(contrastRatio('#4ea1ff', '#4ea1ff'), 1);
  assert.equal(contrastRatio('#123456', '#abcdef'), contrastRatio('#abcdef', '#123456'));
  // #777777 on white is the classic "just below AA" example (4.48:1).
  assert.ok(Math.abs(contrastRatio('#777777', '#ffffff') - 4.478) < 0.001);
  assert.ok(contrastRatio('#767676', '#ffffff') >= 4.5);
});

test('THEME_KEYS lists exactly the settings applyTheme() reads', () => {
  for (const key of THEME_KEYS) assert.ok(Object.hasOwn(DEFAULTS, key), key);
  assert.ok(!THEME_KEYS.includes('preset'));
  assert.ok(!THEME_KEYS.includes('showScrambleImage'));
  for (const key of ['bg', 'fg', 'accent', 'timerColor', 'readyColor', 'holdColor', 'inspectColor', 'timerFont', 'timerSize', 'scrambleSize']) {
    assert.ok(THEME_KEYS.includes(key), key);
  }
});

test('applyTheme writes the CSS variables, color scheme, theme color and status bar style', () => {
  const props = new Map();
  const root = { style: { setProperty: (k, v) => props.set(k, v), colorScheme: '' }, dataset: {} };
  const appended = [];
  let meta = null;
  let statusBar = null;
  const fakeDocument = {
    querySelector: (selector) => (selector === THEME_COLOR ? meta : selector === STATUS_BAR ? statusBar : null),
    createElement: (tag) => ({ tagName: tag.toUpperCase(), name: '', content: '' }),
    head: {
      append: (el) => {
        appended.push(el);
        meta = el;
      },
    },
  };
  withDocument(fakeDocument, () => {
    const s = new Settings(new FakeStorage());
    s.patch({ timerSize: 120, scrambleSize: 80, timerFont: 'mono' });
    applyTheme(s, root);
    assert.equal(props.get('--bg'), '#000000');
    assert.equal(props.get('--fg'), '#ffffff');
    assert.equal(props.get('--accent'), PRESETS.black.accent);
    assert.equal(props.get('--timer-fg'), '#ffffff', "timerColor '' follows the text color");
    assert.equal(props.get('--ready'), DEFAULTS.readyColor);
    assert.equal(props.get('--holding'), DEFAULTS.holdColor);
    assert.equal(props.get('--inspect'), DEFAULTS.inspectColor);
    assert.equal(props.get('--font-timer'), TIMER_FONTS.mono.stack);
    assert.equal(props.get('--timer-scale'), '1.2');
    assert.equal(props.get('--scramble-scale'), '0.8');
    assert.equal(root.style.colorScheme, 'dark');
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(appended.length, 1, 'creates the theme-color meta when missing, and nothing else');
    assert.equal(meta.name, 'theme-color');
    assert.equal(meta.content, '#000000');

    // index.html declares a Home Screen app, so it has the status bar meta.
    statusBar = fakeMeta('apple-mobile-web-app-status-bar-style', 'black-translucent');
    s.applyPreset('paper');
    s.set('timerColor', '#aa0000');
    applyTheme(s, root);
    assert.equal(props.get('--timer-fg'), '#aa0000');
    assert.equal(root.style.colorScheme, 'light');
    assert.equal(root.dataset.theme, 'light');
    assert.equal(meta.content, PRESETS.paper.bg);
    assert.equal(statusBar.content, 'default', 'dark status bar text on a light page');
    assert.equal(appended.length, 1, 'reuses the existing meta element');

    s.applyPreset('midnight');
    applyTheme(s, root);
    assert.equal(statusBar.content, 'black-translucent', 'a dark page goes under the status bar again');
  });
});

test('statusBarStyle: light status bar text only over a dark background', () => {
  assert.equal(statusBarStyle(PRESETS.white.bg), 'default');
  assert.equal(statusBarStyle(PRESETS.paper.bg), 'default');
  // Same threshold as data-theme (luminance 0.4).
  assert.equal(statusBarStyle('#aaaaaa'), 'default');
  assert.equal(statusBarStyle('#a9a9a9'), 'black-translucent');
  for (const [id, p] of Object.entries(PRESETS)) {
    if (statusBarStyle(p.bg) !== 'black-translucent') continue;
    // iOS draws white status bar text straight on the page background.
    assert.ok(contrastRatio('#ffffff', p.bg) >= 4.5, `${id}: status bar text must be readable`);
  }
});

test('boot-theme.js puts the same theme on the page as applyTheme()', () => {
  const cases = Object.keys(PRESETS).map((id) => [id, (s) => s.applyPreset(id)]);
  cases.push(['custom light colors', (s) => s.patch({ preset: 'custom', bg: '#fafafa', fg: '#202020', timerColor: '#aa0000' })]);
  for (const [name, change] of cases) {
    const storage = new FakeStorage();
    const s = new Settings(storage);
    change(s);
    // Also saves every value, even when the preset is the default one.
    s.patch({ timerFont: 'serif', timerSize: 130, scrambleSize: 90 });
    const booted = runBootTheme(storage);
    assert.deepEqual(booted, runApplyTheme(s), name);
    assert.equal(booted.statusBar, statusBarStyle(s.get('bg')), name);
  }
  assert.equal(runBootTheme(new FakeStorage()).statusBar, 'black-translucent', 'nothing saved: index.html as is');
});

test('boot-theme.js leaves the defaults alone when storage is blocked or holds junk', () => {
  const untouched = fakePage().snapshot();
  const blocked = {
    getItem() {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  };
  assert.deepEqual(runBootTheme(blocked), untouched);
  for (const text of ['{not json', '[1,2]', '"text"', JSON.stringify({ bg: 'white', fg: 5 })]) {
    assert.deepEqual(runBootTheme(new FakeStorage({ [SETTINGS_KEY]: text })), untouched, text);
  }
});

test('patch ignores values that are equal apart from key order', () => {
  const s = new Settings(new FakeStorage());
  s.patch({ activeSessions: { 333: 2, 222: 1 } });
  const events = [];
  s.on('change', (e) => events.push(e.key));
  assert.equal(s.patch({ activeSessions: { 222: 1, 333: 2 } }), false);
  assert.deepEqual(events, []);
  assert.equal(s.patch({ activeSessions: { 222: 1, 333: 3 } }), true);
  assert.deepEqual(events, ['activeSessions']);
});
