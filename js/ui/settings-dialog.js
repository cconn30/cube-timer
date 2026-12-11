// Settings dialog (DESIGN.md 11.5, sync setup 10.3): Appearance, Timer, Sync, Data, About.
//
// Every control writes straight to ctx.settings, which saves the value and re-themes the
// page, so changes apply while the dialog is open. A tab's panel is built the first time
// the tab is shown and then follows outside changes (settings, sync status, solve data)
// until the dialog closes, when every subscription and timer is released.
//
// All text, including repository names, file names and messages from GitHub, is added as
// text nodes through h(). The sync token is never shown: it only ends up inside the
// pairing QR code and link, after the user opens "Add another device".

import { h, clear, setChildren } from '../util/dom.js';
import { openDialog, confirmDialog, alertDialog } from './dialog.js';
import { toast } from './toast.js';
import { icon } from './icons.js';
import { EVENTS } from '../events.js';
import { PRESETS, TIMER_FONTS, contrastRatio, loadSyncConfig, saveSyncConfig, clearSyncConfig } from '../settings.js';
import { APP_NAME, APP_VERSION, DEFAULT_DATA_REPO, SOURCE_REPO_URL } from '../config.js';
import { buildPairLink, isValidRepo, isPlausibleToken } from '../pairing.js';
import { buildCsv, buildExportJson, exportFileName, parseImportJson } from '../data-io.js';
import { requestPersistentStorage } from '../store.js';

const TABS = Object.freeze([
  { id: 'appearance', label: 'Appearance', build: buildAppearanceTab },
  { id: 'timer', label: 'Timer', build: buildTimerTab },
  { id: 'sync', label: 'Sync', build: buildSyncTab },
  { id: 'data', label: 'Data', build: buildDataTab },
  { id: 'about', label: 'About', build: buildAboutTab },
]);

let openController = null;
let idCounter = 0;

/**
 * Open the settings dialog on a tab. When it is already open, switch to that tab instead.
 * @param {object} ctx app context (DESIGN.md 9.1)
 * @param {'appearance'|'timer'|'sync'|'data'|'about'} [tab]
 * @returns {{ select: (tab: string) => void, close: () => void }}
 */
export function openSettings(ctx, tab = 'appearance') {
  if (openController) {
    openController.select(tab);
    return openController;
  }
  const scope = createScope();
  const env = { ctx, scope, dialog: null };
  const tabs = createTabs(env);
  // 'full' is the wide sheet with a fixed height (no jumping between tabs) that fills the
  // screen on phones; see .dlg-full in css/base.css.
  env.dialog = openDialog({
    title: 'Settings',
    body: [tabs.list, tabs.panels],
    size: 'full',
    className: 'st-dialog',
    onClose: () => {
      scope.dispose();
      openController = null;
    },
  });
  tabs.select(tab, { focus: true });
  openController = {
    select: (id) => tabs.select(id, { focus: true }),
    close: () => env.dialog.close(),
  };
  return openController;
}

// ---- infrastructure ---------------------------------------------------------------

/** Collects everything to undo when the dialog closes. */
function createScope() {
  const cleanups = [];
  let closed = false;
  return {
    get closed() {
      return closed;
    },
    add(cleanup) {
      if (closed) cleanup();
      else cleanups.push(cleanup);
    },
    /** Subscribe to an Emitter (whose on() returns an unsubscribe function). */
    on(emitter, type, handler) {
      this.add(emitter.on(type, handler));
    },
    every(ms, fn) {
      const id = setInterval(fn, ms);
      this.add(() => clearInterval(id));
    },
    later(ms, fn) {
      const id = setTimeout(fn, ms);
      this.add(() => clearTimeout(id));
    },
    dispose() {
      closed = true;
      while (cleanups.length) {
        try {
          cleanups.pop()();
        } catch (err) {
          console.error('Settings cleanup failed', err);
        }
      }
    },
  };
}

function nextId(prefix) {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

/** Update text only when it changed (live regions re-announce on every write). */
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function section(title, ...children) {
  const id = nextId('st-section');
  return h(
    'section',
    { class: 'st-section', 'aria-labelledby': id },
    h('h3', { class: 'st-section-title', id }, title),
    children,
  );
}

function externalLink(href, text, className = null) {
  return h(
    'a',
    { href, target: '_blank', rel: 'noopener noreferrer', class: className },
    text,
    h('span', { class: 'sr-only' }, ' (opens in a new tab)'),
  );
}

function plural(n, word) {
  return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
}

// ---- tabs (WAI-ARIA tabs pattern, automatic activation) ---------------------------

function createTabs(env) {
  const list = h('div', { class: 'st-tabs', role: 'tablist', 'aria-label': 'Settings sections' });
  const panels = h('div', { class: 'st-panels' });
  const entries = TABS.map((def) => {
    const tab = h(
      'button',
      {
        type: 'button',
        role: 'tab',
        id: `st-tab-${def.id}`,
        class: 'st-tab',
        'aria-controls': `st-panel-${def.id}`,
        'aria-selected': 'false',
        tabindex: '-1',
      },
      def.label,
    );
    const panel = h('div', {
      role: 'tabpanel',
      id: `st-panel-${def.id}`,
      class: 'st-panel',
      'aria-labelledby': tab.id,
      tabindex: '0',
      hidden: true,
    });
    tab.addEventListener('click', () => select(def.id));
    list.append(tab);
    panels.append(panel);
    return { def, tab, panel, view: null };
  });
  let current = null;

  function select(id, { focus = false } = {}) {
    const target = entries.find((entry) => entry.def.id === id) ?? entries[0];
    for (const entry of entries) {
      const selected = entry === target;
      entry.tab.setAttribute('aria-selected', String(selected));
      entry.tab.tabIndex = selected ? 0 : -1;
      entry.panel.hidden = !selected;
    }
    if (current !== target) {
      current = target;
      if (env.dialog) env.dialog.body.scrollTop = 0;
    }
    target.view ??= target.def.build(target.panel, env) ?? {};
    target.view.onShow?.();
    if (focus) target.tab.focus();
    target.tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  list.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const index = entries.indexOf(current);
    const last = entries.length - 1;
    const moves = { ArrowRight: index === last ? 0 : index + 1, ArrowLeft: index === 0 ? last : index - 1, Home: 0, End: last };
    if (!Object.hasOwn(moves, e.key)) return;
    e.preventDefault();
    select(entries[moves[e.key]].def.id, { focus: true });
  });

  return { list, panels, select };
}

// ---- shared controls --------------------------------------------------------------
// Each control registers an updater that copies the current setting into it; a panel
// runs all of its updaters on every settings 'change'.

function switchRow(ctx, updaters, { key, label, help }) {
  const id = nextId('st-switch');
  const input = h('input', {
    type: 'checkbox',
    role: 'switch',
    id,
    class: 'switch',
    'aria-describedby': help ? `${id}-help` : null,
  });
  input.addEventListener('change', () => ctx.settings.set(key, input.checked));
  updaters.push(() => {
    input.checked = ctx.settings.get(key);
  });
  return h(
    'div',
    { class: 'st-row' },
    h(
      'div',
      { class: 'st-row-text' },
      h('label', { class: 'st-label', for: id }, label),
      help && h('p', { class: 'st-help', id: `${id}-help` }, help),
    ),
    input,
  );
}

function segRow(ctx, updaters, { key, label, help, options }) {
  const id = nextId('st-seg');
  const buttons = options.map(([value, text]) => {
    const button = h('button', { type: 'button', 'aria-pressed': 'false' }, text);
    button.addEventListener('click', () => ctx.settings.set(key, value));
    return { value, button };
  });
  updaters.push(() => {
    const current = ctx.settings.get(key);
    for (const { value, button } of buttons) button.setAttribute('aria-pressed', String(value === current));
  });
  return h(
    'div',
    { class: 'st-row st-row-stack' },
    h(
      'div',
      { class: 'st-row-text' },
      h('span', { class: 'st-label', id: `${id}-label` }, label),
      help && h('p', { class: 'st-help', id: `${id}-help` }, help),
    ),
    h(
      'div',
      { class: 'seg', role: 'group', 'aria-labelledby': `${id}-label`, 'aria-describedby': help ? `${id}-help` : null },
      buttons.map((b) => b.button),
    ),
  );
}

function bindToSettings(panel, { ctx, scope }, updaters) {
  const refresh = () => {
    for (const update of updaters) update();
  };
  refresh();
  scope.on(ctx.settings, 'change', refresh);
  return panel;
}

// ---- Appearance -------------------------------------------------------------------

const APPEARANCE_KEYS = Object.freeze([
  'preset', 'bg', 'fg', 'accent', 'timerColor', 'readyColor', 'holdColor', 'inspectColor',
  'timerFont', 'timerSize', 'scrambleSize', 'showScrambleImage',
]);

// Changing any of these colors switches the preset to 'custom' (DESIGN.md 11.5), so a
// theme's swatch only stays selected while the colors are that theme's.
const COLOR_FIELDS = Object.freeze([
  { key: 'bg', label: 'Background' },
  { key: 'fg', label: 'Text' },
  { key: 'accent', label: 'Accent' },
  { key: 'timerColor', label: 'Timer', sameAsText: true },
  { key: 'readyColor', label: 'Ready' },
  { key: 'holdColor', label: 'Holding' },
  { key: 'inspectColor', label: 'Inspection' },
]);

const SIZE_SLIDERS = Object.freeze({
  timerSize: { label: 'Timer size', min: 40, max: 250, step: 5 },
  scrambleSize: { label: 'Scramble size', min: 50, max: 250, step: 5 },
});

// WCAG AA: 4.5:1 for normal text, 3:1 for large text (the timer digits).
const TEXT_CONTRAST = 4.5;
const LARGE_CONTRAST = 3;

function buildAppearanceTab(panel, env) {
  const { ctx } = env;
  const updaters = [];
  panel.append(
    themePreview(),
    section('Color theme', presetSwatches(ctx, updaters)),
    section('Colors', colorRows(ctx, updaters), contrastWarning(ctx, updaters)),
    section(
      'Timer and scramble',
      timerFontField(ctx, updaters),
      sizeSlider(ctx, updaters, 'timerSize'),
      sizeSlider(ctx, updaters, 'scrambleSize'),
      switchRow(ctx, updaters, {
        key: 'showScrambleImage',
        label: 'Show scramble picture',
        help: 'A drawing of the scrambled puzzle, for every event except Multi-Blind. The image button by the scramble turns it on and off too.',
      }),
    ),
    h(
      'div',
      { class: 'st-actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => resetAppearance(ctx) }, icon('refresh'), 'Reset appearance'),
    ),
  );
  bindToSettings(panel, env, updaters);
}

/** A small sample of the timer screen; it follows the theme variables on <html>. */
function themePreview() {
  return h(
    'div',
    { class: 'st-preview', 'aria-hidden': 'true' },
    h('p', { class: 'st-preview-scramble' }, "R U R' U' F2 D' L2 B"),
    h('p', { class: 'st-preview-time' }, '12.34'),
    h(
      'p',
      { class: 'st-preview-states' },
      h('span', { class: 'st-preview-ready' }, 'Ready'),
      h('span', { class: 'st-preview-holding' }, 'Holding'),
      h('span', { class: 'st-preview-inspect' }, 'Inspection'),
      h('span', { class: 'st-preview-accent' }, 'Accent'),
    ),
  );
}

function presetSwatches(ctx, updaters) {
  const buttons = Object.entries(PRESETS).map(([id, preset]) => {
    const sample = h(
      'span',
      { class: 'st-swatch-sample', 'aria-hidden': 'true' },
      h('span', { class: 'st-swatch-digits' }, '12.34'),
      h('span', { class: 'st-swatch-dot' }),
    );
    sample.style.setProperty('--sw-bg', preset.bg);
    sample.style.setProperty('--sw-fg', preset.fg);
    sample.style.setProperty('--sw-accent', preset.accent);
    const button = h(
      'button',
      { type: 'button', class: 'st-swatch', 'aria-pressed': 'false', onclick: () => ctx.settings.applyPreset(id) },
      sample,
      h('span', { class: 'st-swatch-name' }, preset.name),
    );
    updaters.push(() => button.setAttribute('aria-pressed', String(ctx.settings.get('preset') === id)));
    return button;
  });
  const customNote = h('p', { class: 'st-help' }, 'You are using your own colors. Pick a theme to start again from it.');
  updaters.push(() => {
    customNote.hidden = ctx.settings.get('preset') !== 'custom';
  });
  return [h('div', { class: 'st-swatches', role: 'group', 'aria-label': 'Color themes' }, buttons), customNote];
}

function colorRows(ctx, updaters) {
  return h(
    'div',
    { class: 'st-colors' },
    COLOR_FIELDS.map((field) => colorRow(ctx, updaters, field)),
    h('p', { class: 'st-help' }, 'Timer colors: Ready means let go to start, Holding means keep holding, Inspection is the 15-second countdown.'),
  );
}

function colorRow(ctx, updaters, field) {
  const { settings } = ctx;
  const id = nextId('st-color');
  const input = h('input', { type: 'color', id, class: 'st-color-input' });
  const hex = h('span', { class: 'st-color-hex mono' });
  const save = () => {
    // 'change' repeats the value 'input' already saved; only a real change leaves the preset.
    if (input.value.toLowerCase() === settings.get(field.key).toLowerCase()) return;
    settings.patch({ [field.key]: input.value, preset: 'custom' });
  };
  input.addEventListener('input', save);
  input.addEventListener('change', save);

  let sameAsText = null;
  if (field.sameAsText) {
    sameAsText = h('input', { type: 'checkbox', class: 'st-check-input' });
    sameAsText.addEventListener('change', () =>
      settings.patch({ [field.key]: sameAsText.checked ? '' : input.value, preset: 'custom' }),
    );
  }
  updaters.push(() => {
    const value = settings.get(field.key);
    const shown = (value || settings.get('fg')).toLowerCase();
    if (input.value !== shown) input.value = shown;
    setText(hex, shown);
    if (sameAsText) {
      sameAsText.checked = value === '';
      input.disabled = value === '';
    }
  });
  return h(
    'div',
    { class: 'st-color-row' },
    h('label', { class: 'st-color-label', for: id }, field.label),
    h('span', { class: 'st-color-pick' }, input, hex),
    sameAsText && h('label', { class: 'st-check' }, sameAsText, 'Same as text'),
  );
}

function contrastWarning(ctx, updaters) {
  const message = h('span', {});
  const box = h('p', { class: 'st-warning', role: 'status' }, icon('alert'), message);
  updaters.push(() => {
    const text = contrastProblems(ctx.settings);
    setText(message, text);
    box.hidden = text === '';
  });
  return box;
}

/** Plain-language description of colors that are hard to see, or '' when all is well. */
function contrastProblems(settings) {
  const bg = settings.get('bg');
  // Round down so a ratio just below the limit never looks like it passes.
  const show = (ratio) => (Math.floor(ratio * 10) / 10).toFixed(1);
  const problems = [];
  const text = contrastRatio(settings.get('fg'), bg);
  if (text < TEXT_CONTRAST) {
    problems.push(`Text contrast is only ${show(text)}:1, so text may be hard to read (aim for at least 4.5:1).`);
  }
  const weak = [
    ['Timer', settings.get('timerColor')],
    ['Ready', settings.get('readyColor')],
    ['Holding', settings.get('holdColor')],
    ['Inspection', settings.get('inspectColor')],
  ]
    .filter(([, color]) => color && contrastRatio(color, bg) < LARGE_CONTRAST)
    .map(([label, color]) => `${label} ${show(contrastRatio(color, bg))}:1`);
  if (weak.length) problems.push(`Hard to see on this background: ${weak.join(', ')} (aim for at least 3:1).`);
  return problems.join(' ');
}

function timerFontField(ctx, updaters) {
  const id = nextId('st-font');
  const select = h(
    'select',
    { id, class: 'select' },
    Object.entries(TIMER_FONTS).map(([value, font]) => h('option', { value }, font.label)),
  );
  select.addEventListener('change', () => ctx.settings.set('timerFont', select.value));
  updaters.push(() => {
    select.value = ctx.settings.get('timerFont');
  });
  return h('div', { class: 'field st-font-field' }, h('label', { for: id }, 'Timer font'), select);
}

function sizeSlider(ctx, updaters, key) {
  const { label, min, max, step } = SIZE_SLIDERS[key];
  const id = nextId('st-size');
  const input = h('input', { type: 'range', id, class: 'st-range', min: String(min), max: String(max), step: String(step) });
  const output = h('output', { class: 'st-range-value mono', for: id });
  input.addEventListener('input', () => ctx.settings.set(key, Number(input.value)));
  updaters.push(() => {
    const value = ctx.settings.get(key);
    if (Number(input.value) !== value) input.value = String(value);
    input.setAttribute('aria-valuetext', `${value}%`);
    setText(output, `${value}%`);
  });
  return h('div', { class: 'st-range-row' }, h('label', { class: 'st-label', for: id }, label), input, output);
}

async function resetAppearance(ctx) {
  const ok = await confirmDialog({
    title: 'Reset appearance?',
    message: 'Colors, the timer font, text sizes and the scramble picture go back to the defaults: white text on black.',
    confirmLabel: 'Reset',
  });
  if (ok) ctx.settings.reset(APPEARANCE_KEYS);
}

// ---- Timer --------------------------------------------------------------------------

const TIMER_ROWS = Object.freeze([
  {
    type: 'switch',
    key: 'inspection',
    label: 'WCA inspection',
    help: '15 seconds to inspect: starting after 15 s adds +2, after 17 s it is a DNF. Never used for blindfolded events, Fewest Moves or Multi-Blind.',
  },
  {
    type: 'seg',
    key: 'inspectionAlerts',
    label: 'Inspection alerts',
    help: 'Warnings at 8 and 12 seconds of inspection, like a judge calls them.',
    options: [['off', 'Off'], ['beep', 'Beep'], ['voice', 'Voice']],
  },
  {
    type: 'seg',
    key: 'holdDelay',
    label: 'Hold to start',
    help: 'How long to hold space or your finger before the timer turns green.',
    options: [[0, 'Instant'], [300, '0.3 s'], [550, '0.55 s'], [1000, '1 s']],
  },
  {
    type: 'seg',
    key: 'liveTimer',
    label: 'While running, show',
    help: 'What the timer shows during a solve. The result always appears when you stop.',
    options: [['full', 'Time'], ['seconds', 'Seconds only'], ['hidden', '"Solving"']],
  },
  {
    type: 'seg',
    key: 'decimals',
    label: 'Decimals',
    help: 'Digits after the seconds. The WCA uses 2 (hundredths).',
    options: [[2, '2'], [3, '3']],
  },
  {
    type: 'seg',
    key: 'inputMode',
    label: 'Enter times with',
    help: 'Type in times to log results from another timer, such as a stackmat.',
    options: [['timer', 'Timer'], ['typing', 'Type in times']],
  },
  {
    type: 'switch',
    key: 'memoSplit',
    label: 'Memo split for blindfolded events',
    help: 'The first tap ends memorization and the second stops the timer.',
  },
  {
    type: 'switch',
    key: 'focusMode',
    label: 'Hide everything while solving',
    help: 'Only the timer stays on screen while you inspect and solve.',
  },
  {
    type: 'switch',
    key: 'wakeLock',
    label: 'Keep screen awake',
    help: 'Stops the screen from dimming while the timer is open, where the browser allows it.',
  },
]);

function buildTimerTab(panel, env) {
  const updaters = [];
  panel.append(
    h(
      'div',
      { class: 'st-rows' },
      TIMER_ROWS.map((row) => (row.type === 'seg' ? segRow(env.ctx, updaters, row) : switchRow(env.ctx, updaters, row))),
    ),
  );
  bindToSettings(panel, env, updaters);
}

// ---- Sync (DESIGN.md 10.3) --------------------------------------------------------

// GitHub's documented template parameters for a fine-grained token: name (<= 40 chars),
// description, expires_in ('none' = no expiration) and permissions (contents=write
// includes read; metadata read is added automatically). Repositories can't be preselected.
const TOKEN_URL = (() => {
  const params = {
    name: `${APP_NAME} sync`.slice(0, 40),
    description: `Lets ${APP_NAME} read and save your solve times. Give it access to your times repository only.`,
    expires_in: 'none',
    contents: 'write',
  };
  const query = Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
  return `https://github.com/settings/personal-access-tokens/new?${query}`;
})();

// Same labels and icons as the header indicator (DESIGN.md 10.4), plus a sentence each.
const SYNC_STATES = Object.freeze({
  off: { label: 'Sync off', icon: 'cloud-off', detail: "Sync isn't running on this device yet." },
  idle: { label: 'Synced', icon: 'cloud-check', detail: 'All times on this device are saved in your repository.' },
  pending: { label: 'Waiting', icon: 'cloud-up', detail: 'New changes will be uploaded in a few seconds.' },
  syncing: { label: 'Syncing', icon: 'sync', spin: true, detail: 'Exchanging times with GitHub…' },
  offline: { label: 'Offline', icon: 'cloud-off', detail: "No connection. Times are kept here and sync when you're back online." },
  error: { label: 'Sync error', icon: 'alert', detail: 'Something went wrong. Sync will try again by itself.' },
  auth: { label: 'Fix sync', icon: 'alert', detail: "GitHub didn't accept the token. It may have been deleted or lost access to the repository." },
});

const NETWORK_FAILURE = Object.freeze({
  ok: false,
  code: 'network',
  message: "Couldn't reach GitHub. Check your internet connection and try again.",
});

// testConnection() failure codes, by the form field that needs fixing (focus moves there).
const REPO_FAILURES = new Set(['invalid_repo', 'not_found']);
const TOKEN_FAILURES = new Set(['invalid_token', 'auth', 'forbidden', 'read_only']);

function buildSyncTab(panel, env) {
  const { ctx, scope } = env;
  let view = null;
  let connected = null;
  const render = ({ focus = false } = {}) => {
    const cfg = loadSyncConfig();
    connected = cfg !== null;
    view = cfg ? connectedView(env, cfg, rerender) : setupView(env, { onConnected: rerender });
    setChildren(panel, view.el);
    // The control the user just pressed (Connect, Disconnect) is gone: keep focus nearby.
    if (focus) panel.focus();
  };
  const rerender = () => render({ focus: true });
  scope.on(ctx.bus, 'sync', (status) => {
    if ((loadSyncConfig() !== null) !== connected) render();
    else view.update?.(status);
  });
  // Keeps "last synced 3 minutes ago" current.
  scope.every(30_000, () => view.update?.(ctx.sync.status));
  render();
  return { onShow: () => view.update?.(ctx.sync.status) };
}

// -- not connected

function setupView(env, { onConnected }) {
  return {
    el: h(
      'div',
      { class: 'st-sync-setup' },
      h(
        'p',
        { class: 'st-lead' },
        'Sync keeps your times in a private GitHub repository that you own, so every device you connect, your phone included, shows the same times.',
      ),
      h(
        'p',
        { class: 'st-help' },
        'Without sync, times stay in this browser only. Setup takes a few minutes: you make a token (a key that can only open your times repository) and paste it here on each device.',
      ),
      setupSteps(),
      h('p', { class: 'st-actions' }, externalLink(TOKEN_URL, 'Create a token on GitHub', 'btn btn-primary')),
      connectForm(env, { repo: DEFAULT_DATA_REPO, replacing: false, onConnected }),
      sharedAddressNote(),
    ),
  };
}

/**
 * Browsers share storage, the token included, between all pages of one origin. README
 * ("Where your token is kept", "Custom domain") explains the subdomain set-up and how to
 * move: a moved timer leaves the token behind unless each device disconnects first.
 */
function sharedAddressNote() {
  return h(
    'p',
    { class: 'st-help' },
    `The timer saves the token in this browser for ${location.origin}, and every page served from that address can read it. If other pages there load scripts from other companies (analytics, comments, embeds), it's safer to serve the timer from its own subdomain, such as timer.example.com. Before you move it, disconnect sync on each device that uses this address. The README explains the steps.`,
  );
}

function setupSteps() {
  return h(
    'ol',
    { class: 'st-steps' },
    h(
      'li',
      {},
      "You need a free GitHub account and a private repository for your times. If you don't have one, ",
      externalLink('https://github.com/new', 'create a repository'),
      ': any name, set to Private.',
    ),
    h('li', {}, 'Press "Create a token on GitHub" below. GitHub opens with the token form already filled in.'),
    h('li', {}, 'Under "Repository access", choose "Only select repositories" and pick your times repository.'),
    h(
      'li',
      {},
      'Check that "Contents: Read and write" is listed under permissions. "No expiration" is already selected, so sync never stops; the token can only touch that one repository.',
    ),
    h('li', {}, 'Click "Generate token", copy the token, and paste it below together with the repository name.'),
    h('li', {}, 'On your other devices, paste the same token, or use "Add another device" here once connected to scan a QR code.'),
  );
}

/** owner/name from what people paste: "owner/name", a github.com link, or a git URL. */
function normalizeRepo(text) {
  const cleaned = text
    .trim()
    .replace(/^git@github\.com:/i, '')
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const parts = cleaned.split('/');
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : cleaned;
}

/**
 * The connect form: a real <form> with username/password autocomplete hints so password
 * managers offer to save the token. Used for first setup and for replacing a token.
 */
function connectForm(env, { repo, replacing, onConnected, onCancel }) {
  const { ctx, scope } = env;
  const repoId = nextId('st-repo');
  const tokenId = nextId('st-token');
  const submitLabel = replacing ? 'Save new token' : 'Connect';
  const plain = { spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' };
  const repoInput = h('input', {
    id: repoId,
    class: 'input mono',
    type: 'text',
    name: 'username',
    autocomplete: 'username',
    placeholder: 'owner/name',
    'aria-describedby': `${repoId}-hint`,
    value: repo || null,
    ...plain,
  });
  const tokenInput = h('input', {
    id: tokenId,
    class: 'input mono',
    type: 'password',
    name: 'password',
    autocomplete: 'current-password',
    placeholder: 'github_pat_…',
    'aria-describedby': `${tokenId}-hint`,
    ...plain,
  });
  const error = h('p', { class: 'st-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn btn-primary' }, submitLabel);
  const cancel = onCancel ? h('button', { type: 'button', class: 'btn btn-ghost', onclick: onCancel }, 'Cancel') : null;
  // method="dialog" is a safety net: the submit handler always cancels the submission, but
  // if anything (e.g. a password manager calling form.submit()) bypasses it, the form only
  // closes the dialog. The default GET would put the token in the page URL.
  const form = h(
    'form',
    { class: 'st-sync-form', method: 'dialog', novalidate: true, 'aria-label': replacing ? 'Replace sync token' : 'Connect sync' },
    h(
      'div',
      { class: 'field' },
      h('label', { for: repoId }, 'Repository'),
      repoInput,
      h('p', { class: 'field-hint', id: `${repoId}-hint` }, 'Your times repository as owner/name. A GitHub link works too.'),
    ),
    h(
      'div',
      { class: 'field' },
      h('label', { for: tokenId }, 'Token'),
      tokenInput,
      h('p', { class: 'field-hint', id: `${tokenId}-hint` }, 'Saved in this browser. The timer only ever sends it to GitHub.'),
    ),
    error,
    h('div', { class: 'st-actions' }, submit, cancel),
  );

  let busy = false;
  const setBusy = (on) => {
    busy = on;
    for (const el of [repoInput, tokenInput, submit, cancel]) if (el) el.disabled = on;
    if (on) setChildren(submit, icon('sync', { className: 'spin' }), 'Checking…');
    else setChildren(submit, submitLabel);
  };
  const fail = (message, field = null) => {
    setBusy(false);
    error.textContent = message;
    error.hidden = false;
    if (field) {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
    }
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    error.hidden = true;
    repoInput.removeAttribute('aria-invalid');
    tokenInput.removeAttribute('aria-invalid');

    const repoName = normalizeRepo(repoInput.value);
    const token = tokenInput.value.trim();
    if (!repoName) return fail('Enter your times repository as owner/name, for example "octocat/cube-times".', repoInput);
    if (!isValidRepo(repoName)) {
      return fail(`"${repoName}" isn't a repository name. Write it as owner/name, for example "octocat/cube-times".`, repoInput);
    }
    repoInput.value = repoName;
    if (!token) return fail('Paste the token you created on GitHub.', tokenInput);
    if (!isPlausibleToken(token)) {
      return fail(`That doesn't look like a GitHub token. Copy it again on GitHub (it starts with "github_pat_") and paste it here.`, tokenInput);
    }

    setBusy(true);
    // While we wait, the dialog may close or the panel may change (Disconnect, for one, is
    // still there while a new token is checked). A form that left the page must not connect.
    const gone = () => scope.closed || !form.isConnected;
    const result = await testConnection(ctx, { repo: repoName, token });
    if (gone()) return;
    if (!result.ok) {
      const field = REPO_FAILURES.has(result.code) ? repoInput : TOKEN_FAILURES.has(result.code) ? tokenInput : null;
      return fail(result.message || NETWORK_FAILURE.message, field);
    }
    const info = result.repo ?? {};
    if (info.canPush === false) {
      return fail('This token can read the repository but not save to it. Create a token with "Contents: Read and write" for this repository.', tokenInput);
    }
    const fullName = isValidRepo(info.fullName) ? info.fullName : repoName;
    if (info.private === false) {
      const connectAnyway = await confirmPublic(fullName);
      if (gone()) return;
      if (!connectAnyway) {
        return fail('Not connected. Choose a private repository, or make this one private on GitHub, then try again.', repoInput);
      }
    }
    if (!storeSyncConfig({ repo: fullName, token })) {
      // A replaced token keeps syncing only while the timer can still read it.
      const keptOld = replacing && loadSyncConfig() !== null;
      return fail(
        keptOld
          ? "This browser didn't let the timer save the new token, so this device still has the old one. Check that it isn't blocking site data for this page, then try again."
          : "This browser didn't let the timer save the connection, so sync stays off on this device. Check that it isn't blocking site data for this page, then try again.",
      );
    }
    onConnected();
    try {
      await ctx.sync.reconfigure();
    } catch (err) {
      console.error('Sync could not restart', err);
    }
  });
  return form;
}

/**
 * Save the connection and read it back. False when the browser refused (saveSyncConfig()
 * throws when storage is blocked or full) or didn't keep it.
 */
function storeSyncConfig(cfg) {
  try {
    saveSyncConfig(cfg);
  } catch (err) {
    console.error('Could not save the sync settings', err);
    return false;
  }
  const saved = loadSyncConfig();
  return saved?.repo === cfg.repo && saved?.token === cfg.token;
}

/** Remove the connection. False when the token may still be there (clearSyncConfig() throws when storage fails). */
function forgetSyncConfig() {
  try {
    clearSyncConfig();
  } catch (err) {
    console.error('Could not remove the sync settings', err);
    return false;
  }
  return loadSyncConfig() === null;
}

/** ctx.sync.testConnection() that never throws. */
async function testConnection(ctx, cfg) {
  try {
    const result = await ctx.sync.testConnection(cfg);
    if (result && typeof result === 'object') return result;
  } catch (err) {
    console.error('Sync connection test failed', err);
  }
  return NETWORK_FAILURE;
}

function confirmPublic(repo) {
  return confirmDialog({
    title: 'This repository is public',
    message: `Anyone on the internet can see the times saved in ${repo}. To keep them to yourself, make it private in the repository's settings on GitHub, or use another repository. Connect anyway?`,
    confirmLabel: 'Connect anyway',
  });
}

// -- connected

function connectedView(env, cfg, rerender) {
  const { ctx, scope } = env;
  const pill = h('span', { class: 'st-pill' });
  const detail = h('p', { class: 'st-sync-detail' });
  const lastSync = h('p', { class: 'st-help' });
  const pairId = nextId('st-pair');
  const pairPanel = h('div', { id: pairId, class: 'st-pair', hidden: true });
  const replaceBox = h('div', { class: 'st-replace', hidden: true });
  const syncButton = h('button', { type: 'button', class: 'btn btn-primary' }, icon('sync'), 'Sync now');
  const pairButton = h(
    'button',
    { type: 'button', class: 'btn', 'aria-expanded': 'false', 'aria-controls': pairId },
    icon('qr'),
    'Add another device',
  );
  const disconnectButton = h('button', { type: 'button', class: 'btn btn-danger' }, 'Disconnect');
  const fixButton = h('button', { type: 'button', class: 'btn' }, 'Use a new token');
  const fixBox = h(
    'div',
    { class: 'st-fix', hidden: true },
    h('p', { class: 'st-help' }, 'Create a new token for the same repository and paste it here. Your times stay safe on this device meanwhile.'),
    h('div', { class: 'st-actions' }, externalLink(TOKEN_URL, 'Create a token on GitHub', 'btn'), fixButton),
  );
  let shownState = null;

  function update(status = ctx.sync.status) {
    const state = Object.hasOwn(SYNC_STATES, status?.state) ? status.state : 'off';
    const info = SYNC_STATES[state];
    if (state !== shownState) {
      shownState = state;
      pill.dataset.state = state;
      setChildren(pill, icon(info.icon, { className: info.spin ? 'spin' : '' }), info.label);
    }
    setText(detail, status?.message || info.detail);
    const at = status?.lastSyncAt;
    setText(lastSync, Number.isFinite(at) ? `Last synced ${relativeTime(at)}.` : 'Not synced yet.');
    syncButton.disabled = state === 'syncing';
    fixBox.hidden = state !== 'auth' || !replaceBox.hidden;
  }

  syncButton.addEventListener('click', async () => {
    syncButton.disabled = true;
    try {
      await ctx.sync.syncNow();
    } catch (err) {
      console.error('Sync failed', err);
    }
    if (!scope.closed) update();
  });
  pairButton.addEventListener('click', () => (pairPanel.hidden ? showPairing() : hidePairing()));
  disconnectButton.addEventListener('click', disconnect);
  fixButton.addEventListener('click', showReplaceForm);

  async function showPairing() {
    const current = loadSyncConfig();
    if (!current) return rerender();
    pairButton.setAttribute('aria-expanded', 'true');
    pairPanel.hidden = false;
    setChildren(pairPanel, h('p', { class: 'st-help' }, 'Making the code…'));
    const link = buildPairLink(location.href, current);
    const code = await renderQrCode(link);
    if (scope.closed || pairPanel.hidden) return;
    const done = () => {
      hidePairing();
      pairButton.focus();
    };
    setChildren(pairPanel, pairingContents(env, link, code, done));
    pairPanel.scrollIntoView?.({ block: 'nearest' });
  }

  function hidePairing() {
    pairPanel.hidden = true;
    clear(pairPanel);
    pairButton.setAttribute('aria-expanded', 'false');
  }

  async function disconnect() {
    const ok = await confirmDialog({
      title: 'Disconnect sync?',
      message: 'This device stops syncing and forgets its token. Times already on this device stay here, your GitHub repository keeps its copy, and other devices keep syncing.',
      confirmLabel: 'Disconnect',
      danger: true,
    });
    if (!ok || scope.closed) return;
    if (!forgetSyncConfig()) {
      await alertDialog({
        title: "Couldn't remove the token",
        message:
          "This browser didn't let the timer remove the token from this device. Try again, or clear this site's data in your browser settings. To stop sync on every device right away, delete the token on GitHub.",
      });
      // Still connected while the timer can read the token; otherwise sync is off anyway.
      if (loadSyncConfig() !== null) return;
    }
    if (!scope.closed) rerender();
    try {
      await ctx.sync.reconfigure();
    } catch (err) {
      console.error('Sync could not stop', err);
    }
  }

  function showReplaceForm() {
    fixBox.hidden = true;
    replaceBox.hidden = false;
    const close = () => {
      replaceBox.hidden = true;
      clear(replaceBox);
      update();
      (fixBox.hidden ? syncButton : fixButton).focus();
    };
    setChildren(replaceBox, connectForm(env, { repo: cfg.repo, replacing: true, onConnected: rerender, onCancel: close }));
    replaceBox.querySelector('input[type="password"]')?.focus();
  }

  const el = h(
    'div',
    { class: 'st-sync-connected' },
    h('div', { class: 'st-sync-status' }, h('div', { role: 'status' }, pill, detail), lastSync),
    h(
      'dl',
      { class: 'st-facts' },
      h('dt', {}, 'Repository'),
      h('dd', {}, isValidRepo(cfg.repo) ? externalLink(`https://github.com/${cfg.repo}`, cfg.repo, 'mono') : h('span', { class: 'mono' }, cfg.repo)),
    ),
    fixBox,
    replaceBox,
    h('div', { class: 'st-actions' }, syncButton, pairButton, disconnectButton),
    pairPanel,
    h(
      'p',
      { class: 'st-help' },
      'To stop sync on every device at once, delete the token on GitHub (Settings, Developer settings, Personal access tokens, Fine-grained tokens).',
    ),
    sharedAddressNote(),
  );
  update();
  return { el, update };
}

/** "just now", "5 minutes ago", "yesterday", ... in English like the rest of the sentence. */
function relativeTime(ms, now = Date.now()) {
  const seconds = Math.min(0, Math.round((ms - now) / 1000)); // a clock skew never says "in 2 minutes"
  const abs = Math.abs(seconds);
  if (abs < 45) return 'just now';
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return format.format(Math.round(seconds / 3600), 'hour');
  return format.format(Math.round(seconds / 86400), 'day');
}

// -- pairing QR code

const SVG_NS = 'http://www.w3.org/2000/svg';
const QR_QUIET_ZONE = 4; // modules of white border required around a QR code

/** SVG of `text` as a QR code, or null when it cannot be drawn (e.g. offline, not cached). */
async function renderQrCode(text) {
  try {
    // Loaded on demand: most visits never open the pairing panel.
    const { default: qrcode } = await import('../vendor/qrcode.js');
    return qrSvg(qrcode, text);
  } catch (err) {
    console.error('Could not draw the QR code', err);
    return null;
  }
}

/**
 * Draws the code with DOM APIs from isDark(): one path of 1x1 squares on a white square
 * that includes the quiet zone. Black on white whatever the theme, so every camera reads it.
 */
function qrSvg(qrcode, text) {
  const qr = qrcode(0, 'M'); // smallest version that fits; medium error correction
  qr.addData(text); // byte mode: the link is plain ASCII
  qr.make();
  const count = qr.getModuleCount();
  const size = count + QR_QUIET_ZONE * 2;
  const squares = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) squares.push(`M${col + QR_QUIET_ZONE} ${row + QR_QUIET_ZONE}h1v1h-1z`);
    }
  }
  const svg = svgElement('svg', {
    viewBox: `0 0 ${size} ${size}`,
    class: 'st-qr-code',
    role: 'img',
    'aria-label': 'QR code that connects another device',
    'shape-rendering': 'crispEdges',
  });
  svg.append(
    svgElement('rect', { width: size, height: size, fill: '#ffffff' }),
    svgElement('path', { d: squares.join(''), fill: '#000000' }),
  );
  return svg;
}

function svgElement(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, String(value));
  return el;
}

function pairingContents({ scope }, link, code, onDone) {
  const copyButton = h('button', { type: 'button', class: 'btn' }, icon('copy'), 'Copy link');
  const manual = h('div', { class: 'st-pair-manual', hidden: true });
  copyButton.addEventListener('click', async () => {
    if (await copyText(link)) {
      setChildren(copyButton, icon('check'), 'Link copied');
      scope.later(2500, () => setChildren(copyButton, icon('copy'), 'Copy link'));
      return;
    }
    // No clipboard access (e.g. not a secure page): let the user copy it by hand.
    const field = h('input', { type: 'text', class: 'input mono', readonly: true, value: link, 'aria-label': 'Pairing link', spellcheck: 'false' });
    setChildren(manual, h('p', { class: 'st-help' }, "Copying isn't available here. Select the link below and copy it yourself."), field);
    manual.hidden = false;
    field.focus();
    field.select();
  });
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.protocol === 'file:';
  return [
    h(
      'p',
      { class: 'st-warning' },
      icon('alert'),
      h('span', {}, "Anyone who has this code or link can read and change your times. Only use it on your own devices and don't share it."),
    ),
    local &&
      h('p', { class: 'st-help' }, 'This page is open from a local address, so the link only works on this computer. Pair from the published site instead.'),
    code
      ? h('div', { class: 'st-qr' }, code)
      : h('p', { class: 'st-error' }, 'The QR code couldn\'t be drawn. Use "Copy link" and open the link on your other device.'),
    h(
      'p',
      { class: 'st-help' },
      'On your other device, scan the code with the camera, or open the copied link there. The timer opens, asks you to confirm, and starts syncing.',
    ),
    h(
      'p',
      { class: 'st-help' },
      "That device's browser may keep the link, token included, in its history. If other people use that browser, type the token there instead, or clear the history afterwards.",
    ),
    h('div', { class: 'st-actions' }, copyButton, h('button', { type: 'button', class: 'btn btn-ghost', onclick: onDone }, 'Hide code')),
    manual,
  ];
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---- Data -------------------------------------------------------------------------

const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

function buildDataTab(panel, env) {
  const feedback = h('p', { class: 'st-feedback', role: 'status' });
  const say = (text) => setText(feedback, text);
  const counts = solveCounts(env);
  panel.append(
    section('Saved times', storageNote(env), persistControls(env), counts.el),
    section('Export and import', transferButtons(env, say), feedback),
    section('Current session', sessionControls(env)),
  );
  return { onShow: counts.refresh };
}

function storageNote({ ctx, scope }) {
  if (ctx.store.persistent === false) {
    return h(
      'p',
      { class: 'st-warning' },
      icon('alert'),
      h('span', {}, "This browser isn't keeping your times after the page closes. Export them to keep a copy."),
    );
  }
  const note = h('p', { class: 'st-help' });
  const update = () =>
    setText(note, loadSyncConfig() ? 'Saved in this browser and synced with your GitHub repository.' : 'Saved in this browser on this device.');
  update();
  scope.on(ctx.bus, 'sync', update); // connected or disconnected meanwhile
  return note;
}

/**
 * "Ask the browser to keep them": browsers may clear a site's data when space runs low, and
 * Safari clears it after 7 days without a visit (Home Screen apps are exempt). Installed apps
 * ask on their own at startup (js/store.js); in a browser tab the request must come from a
 * tap, because Firefox answers it with a permission prompt.
 */
function persistControls({ ctx, scope }) {
  const storage = globalThis.navigator?.storage;
  if (ctx.store.persistent === false || typeof storage?.persist !== 'function') return null;
  const status = h('p', { class: 'st-help', role: 'status' });
  const button = h('button', { type: 'button', class: 'btn', hidden: true }, 'Ask the browser to keep them');
  const messages = {
    kept: 'This browser has agreed to keep your times.',
    ask: 'Browsers may clear saved data when space runs low, and Safari clears it after 7 days without a visit (not for Home Screen apps).',
    declined: "The browser didn't agree. Add the timer to your Home Screen, or turn on sync, so a copy is always kept.",
  };
  const show = (state) => {
    if (scope.closed) return;
    button.hidden = state === 'kept';
    setText(status, messages[state]);
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    const kept = await requestPersistentStorage();
    button.disabled = false;
    show(kept ? 'kept' : 'declined');
  });
  Promise.resolve()
    .then(() => (typeof storage.persisted === 'function' ? storage.persisted() : false))
    .catch(() => false)
    .then((kept) => show(kept === true ? 'kept' : 'ask'));
  return h('div', { class: 'st-persist' }, status, button);
}

function solveCounts({ ctx, scope }) {
  const box = h('div', { class: 'st-counts-box' }, h('p', { class: 'st-help' }, 'Counting your times…'));
  let request = 0;
  let debounce = null;
  async function refresh() {
    const mine = ++request;
    let counts;
    try {
      counts = await ctx.store.counts();
    } catch (err) {
      console.error('Could not count solves', err);
      counts = null;
    }
    if (mine !== request || scope.closed) return;
    setChildren(box, counts ? countsTable(counts) : h('p', { class: 'st-error' }, "Couldn't count the saved times."));
  }
  scope.on(ctx.store, 'change', () => {
    clearTimeout(debounce);
    debounce = setTimeout(refresh, 300);
  });
  scope.add(() => clearTimeout(debounce));
  return { el: box, refresh };
}

function countsTable(counts) {
  const events = EVENTS.filter((ev) => (counts[ev.id] ?? 0) > 0);
  if (events.length === 0) return h('p', { class: 'st-help' }, 'No times saved yet.');
  const total = events.reduce((sum, ev) => sum + counts[ev.id], 0);
  return h(
    'table',
    { class: 'st-counts' },
    h('caption', { class: 'sr-only' }, 'Saved solves per event'),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Event'), h('th', { scope: 'col' }, 'Solves'))),
    h(
      'tbody',
      {},
      events.map((ev) => h('tr', {}, h('th', { scope: 'row' }, ev.name), h('td', {}, counts[ev.id].toLocaleString()))),
    ),
    h('tfoot', {}, h('tr', {}, h('th', { scope: 'row' }, 'Total'), h('td', {}, total.toLocaleString()))),
  );
}

function transferButtons(env, say) {
  const { ctx, scope } = env;
  const exportAllButton = h('button', { type: 'button', class: 'btn' }, icon('download'), 'Export all times');
  const csvButton = h('button', { type: 'button', class: 'btn' });
  const importButton = h('button', { type: 'button', class: 'btn' }, icon('upload'), 'Import times');
  const fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true, tabindex: '-1' });

  const labelCsv = () => {
    const ev = ctx.view.event();
    setChildren(csvButton, icon('download'), `Export ${ev.short} as CSV`);
    csvButton.setAttribute('aria-label', `Export ${ev.name} times as CSV`);
  };
  labelCsv();
  scope.on(ctx.bus, 'event', labelCsv);

  exportAllButton.addEventListener('click', () => withBusy(exportAllButton, () => exportAll(env, say)));
  csvButton.addEventListener('click', () => exportEventCsv(env, say));
  importButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    fileInput.value = ''; // lets the same file be chosen again
    if (file) withBusy(importButton, () => importFile(env, file, say));
  });

  return [
    h('div', { class: 'st-actions' }, exportAllButton, csvButton, importButton, fileInput),
    h(
      'p',
      { class: 'st-help' },
      'Export all saves every event in one JSON file, a backup you can import again on any device. The CSV opens in spreadsheets. Importing merges: nothing already saved is lost.',
    ),
  ];
}

async function withBusy(button, task) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await task();
  } finally {
    button.disabled = false;
  }
}

async function exportAll({ ctx, scope, dialog }, say) {
  let solves;
  try {
    solves = await ctx.store.exportAll();
  } catch (err) {
    console.error('Export failed', err);
    await alertDialog({ title: "Couldn't export", message: 'Reading your saved times failed. Reload the page and try again.' });
    return;
  }
  if (scope.closed) return;
  if (solves.length === 0) {
    say('There are no times to export yet.');
    return;
  }
  const now = new Date();
  const text = buildExportJson(solves, { exportedAt: now, appVersion: APP_VERSION });
  downloadFile(dialog.el, [text], exportFileName('json', null, now), 'application/json');
  say(`Exported ${plural(solves.length, 'solve')}.`);
}

function exportEventCsv({ ctx, dialog }, say) {
  const ev = ctx.view.event();
  const solves = ctx.view.allSolves();
  if (solves.length === 0) {
    say(`There are no ${ev.name} times to export yet.`);
    return;
  }
  const now = new Date();
  const csv = buildCsv(solves, ev, { decimals: ctx.settings.get('decimals') });
  // The byte order mark makes Excel read the file as UTF-8 (accents in comments).
  downloadFile(dialog.el, ['﻿', csv], exportFileName('csv', ev.id, now), 'text/csv;charset=utf-8');
  say(`Exported ${plural(solves.length, 'solve')} of ${ev.name}.`);
}

/** Save a file through a temporary <a download>; it lives in the dialog, which is not inert. */
function downloadFile(host, parts, fileName, type) {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const link = h('a', { href: url, download: fileName, hidden: true });
  host.append(link);
  link.click();
  link.remove();
  // Some browsers read the blob after click() returns; free it a little later.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function importFile({ ctx, scope }, file, say) {
  if (file.size > MAX_IMPORT_BYTES) {
    await alertDialog({ title: "Couldn't import that file", message: 'This file is too large to be a times export.' });
    return;
  }
  let text;
  try {
    text = await file.text();
  } catch (err) {
    console.error('Could not read the import file', err);
    await alertDialog({ title: "Couldn't import that file", message: "The file couldn't be opened. Choose it again." });
    return;
  }
  let parsed;
  try {
    parsed = parseImportJson(text); // its errors are plain-language messages
  } catch (err) {
    await alertDialog({ title: "Couldn't import that file", message: err.message });
    return;
  }
  if (parsed.solves.length === 0) {
    await alertDialog({
      title: 'Nothing to import',
      message: parsed.skipped ? `None of the ${plural(parsed.skipped, 'record')} in this file could be used.` : 'This file has no times in it.',
    });
    return;
  }
  let result;
  try {
    result = await ctx.store.importSolves(parsed.solves);
  } catch (err) {
    console.error('Import failed', err);
    await alertDialog({ title: "Couldn't import that file", message: `Saving the imported times failed: ${err?.message ?? err}` });
    return;
  }
  const message = importSummary(result?.added ?? 0, result?.updated ?? 0, result?.skipped ?? 0, parsed.skipped);
  toast(message, { kind: 'success', timeout: 6000 });
  if (!scope.closed) say(message);
}

/**
 * "Import finished: 3 added, 1 updated, 5 skipped (4 already saved, 1 damaged)."
 * The file was validated and de-duplicated before import, so what the store skips is
 * already saved here (the same record, or a newer version of it).
 */
function importSummary(added, updated, alreadySaved, damaged) {
  const skipped = alreadySaved + damaged;
  const reasons = [];
  if (alreadySaved) reasons.push(`${alreadySaved} already saved`);
  if (damaged) reasons.push(`${damaged} damaged`);
  const why = reasons.length ? ` (${reasons.join(', ')})` : '';
  return `Import finished: ${added} added, ${updated} updated, ${skipped} skipped${why}.`;
}

function sessionControls({ ctx, scope }) {
  const info = h('p', { class: 'st-help' });
  const button = h('button', { type: 'button', class: 'btn btn-danger' });
  const update = () => {
    const ev = ctx.view.event();
    const n = ctx.state.session;
    const count = ctx.view.allSolves().filter((s) => s.s === n).length;
    setChildren(button, icon('trash'), `Delete session ${n}`);
    button.disabled = count === 0;
    setText(
      info,
      count
        ? `${ev.name}, session ${n}: ${plural(count, 'solve')}. Deleting removes them on every synced device.`
        : `${ev.name}, session ${n} has no solves.`,
    );
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await ctx.actions.deleteSession(); // asks for confirmation, showing the count
    } catch (err) {
      console.error('Deleting the session failed', err);
    }
    if (!scope.closed) update();
  });
  for (const type of ['event', 'scope', 'data']) scope.on(ctx.bus, type, update);
  update();
  return [info, h('div', { class: 'st-actions' }, button)];
}

// ---- About --------------------------------------------------------------------------

// Mirrors installShortcuts() in js/main.js (DESIGN.md 9.3 plus the qqtimer keys).
const SHORTCUTS = Object.freeze([
  { keys: [['Space']], action: 'Start or stop the timer (hold until it turns green, then let go)' },
  { keys: [['Esc']], action: 'Cancel inspection' },
  { keys: [['Alt', '1'], ['-']], action: 'Last solve: no penalty' },
  { keys: [['Alt', '2'], ['=']], action: 'Last solve: +2 (= switches it on and off)' },
  { keys: [['Alt', '3'], ['Backspace']], action: 'Last solve: DNF (Backspace switches it on and off)' },
  { keys: [['Alt', 'Z'], ['Delete']], action: 'Delete the last solve' },
  { keys: [['Shift', 'Delete']], action: 'Delete the current session' },
  { keys: [['Alt', 'N']], action: 'New scramble' },
]);

function buildAboutTab(panel) {
  const source = /^https:\/\//.test(SOURCE_REPO_URL) ? h('p', {}, externalLink(SOURCE_REPO_URL, 'Source code')) : null;
  panel.append(
    h(
      'div',
      { class: 'st-about-head' },
      h('p', { class: 'st-about-name' }, APP_NAME),
      h('p', { class: 'muted' }, `Version ${APP_VERSION}`),
    ),
    h('p', {}, 'A speedcubing timer with a separate log for every WCA event, WCA-style averages and a scramble for every event.'),
    section('Keyboard shortcuts', shortcutsTable(), h('p', { class: 'st-help' }, 'On a Mac, Alt is Option, Backspace is the delete key and Delete is fn + delete. Shortcuts pause while you type or while a dialog is open.')),
    section(
      'How sync works',
      h(
        'p',
        {},
        'Your times are always saved in this browser first, so the timer works offline. If you turn on sync, they are also copied to a private GitHub repository that belongs to you, one small file per event and month. Every connected device reads those files and adds its own times, so all of them end up with the same log; if two devices change the same solve, the latest change wins.',
      ),
      h(
        'p',
        {},
        'A token made with the steps under Sync can only read and write that one repository. The timer keeps it in this browser, only ever sends it to GitHub, and never puts it in an export.',
      ),
    ),
    section(
      'Credits',
      h(
        'ul',
        { class: 'st-credits' },
        h('li', {}, externalLink('https://github.com/cubing/cubing.js', 'cubing.js'), ' for scrambles and puzzle pictures (MPL-2.0).'),
        h(
          'li',
          {},
          externalLink('https://github.com/kazuhikoarase/qrcode-generator', 'qrcode-generator'),
          ' by Kazuhiko Arase for the pairing QR code (MIT License). QR Code is a registered trademark of DENSO WAVE INCORPORATED.',
        ),
        h('li', {}, 'Event rules follow the WCA Regulations. Not affiliated with the World Cube Association.'),
      ),
    ),
    // Native append() would print a null as the text "null".
    ...(source ? [source] : []),
  );
}

function shortcutsTable() {
  const combo = (keys) => keys.flatMap((key, i) => (i ? [' + ', h('kbd', {}, key)] : [h('kbd', {}, key)]));
  return h(
    'table',
    { class: 'st-keys' },
    h('caption', { class: 'sr-only' }, 'Keyboard shortcuts'),
    h(
      'tbody',
      {},
      SHORTCUTS.map(({ keys, action }) =>
        h(
          'tr',
          {},
          h('th', { scope: 'row' }, keys.flatMap((k, i) => (i ? [' or ', combo(k)] : [combo(k)]))),
          h('td', {}, action),
        ),
      ),
    ),
  );
}
