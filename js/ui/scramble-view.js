// Scramble text, its actions, and the scramble picture (DESIGN.md 7.3).
//
// #scramble-panel: the current scramble (Megaminx row by row, Multi-Blind as a numbered list),
// New / Copy / picture toggle, and the Multi-Blind "Cubes" stepper.
// #scramble-image-panel: a 2D drawing of the scrambled puzzle by cubing.js's TwistyPlayer,
// loaded only when a picture is shown, and removed from the page (no CPU use) when hidden.
// Styles: css/scramble.css. Focus mode (html.is-solving) hides both panels in css/base.css.

import { h, setChildren } from '../util/dom.js';
import { getEvent } from '../events.js';
import { displayLines } from '../scramble.js';
import { icon } from './icons.js';
import { toast } from './toast.js';

const MBLD = '333mbf';
const MBLD_MIN = 2;
const MBLD_MAX = 200;
// A Square-1 turn such as "(1, -3)" is one move: lines never break inside it.
const MOVE_RE = /\([^)]*\)|\S+/g;
// Events whose scrambles run to many lines. In a narrow column (phones) css/scramble.css
// sets their text smaller, so the timer keeps its room on the screen. Chosen by event, not
// by the length of each scramble, so the text size stays the same from scramble to scramble.
const LONG_SCRAMBLES = new Map([
  ['444', 'is-long'],
  ['444bf', 'is-long'],
  ['sq1', 'is-long'],
  ['555', 'is-longer'],
  ['555bf', 'is-longer'],
  ['666', 'is-longer'],
  ['777', 'is-longer'],
]);
const CUBING = new URL('../vendor/cubing/cubing/', import.meta.url);

let pictureModules = null;
let pictureImports = 0; // attempts to import the picture modules so far

/**
 * URL of a vendored entry module. A browser may remember a failed module fetch for the rest
 * of the page's life, so a retry asks for it under a new URL.
 */
function cubingUrl(file, attempt) {
  const url = new URL(file, CUBING);
  if (attempt > 1) url.searchParams.set('retry', String(attempt - 1));
  return url.href;
}

/** cubing.js's TwistyPlayer and puzzle definitions, imported on first use. */
function loadPictureModules() {
  if (!pictureModules) {
    const attempt = ++pictureImports;
    pictureModules = Promise.all([
      import(cubingUrl('twisty.js', attempt)),
      import(cubingUrl('puzzles.js', attempt)),
    ]).then(([twisty, puzzles]) => ({
      TwistyPlayer: twisty.TwistyPlayer,
      eventInfo: puzzles.eventInfo,
      puzzles: puzzles.puzzles,
    }));
    // A failed import is tried again for a later scramble (e.g. back online).
    pictureModules.catch(() => {
      pictureModules = null;
    });
  }
  return pictureModules;
}

/**
 * Renders the scramble into #scramble-panel and the scramble picture into
 * #scramble-image-panel, and keeps them current ('scramble' and 'event' on ctx.bus,
 * settings showScrambleImage / scrambleSize / mbldCount).
 *
 * @param {object} ctx  the app context (DESIGN.md 9.1)
 * @param {object} [options]  overrides, for tests
 * @param {HTMLElement} [options.panel]  default #scramble-panel
 * @param {HTMLElement | null} [options.imagePanel]  default #scramble-image-panel (null: no picture)
 * @param {() => Promise<{TwistyPlayer: Function, eventInfo: Function, puzzles: object}>} [options.loadPicture]
 * @returns {{ destroy(): void }}
 */
export function mountScrambleView(ctx, options = {}) {
  const panel = options.panel ?? document.getElementById('scramble-panel');
  if (!panel) throw new Error('mountScrambleView: #scramble-panel is missing');
  const imagePanel = options.imagePanel === undefined ? document.getElementById('scramble-image-panel') : options.imagePanel;

  const text = createScrambleText(ctx, panel);
  const picture = imagePanel
    ? createScramblePicture(ctx, imagePanel, options.loadPicture ?? loadPictureModules, () => text.focusPictureToggle())
    : null;

  const renderAll = () => {
    text.render();
    picture?.render();
  };

  const onSettingChange = ({ key }) => {
    if (key === 'showScrambleImage') {
      renderAll();
    } else if (key === 'scrambleSize') {
      text.render(); // the size itself is the --scramble-scale CSS variable (applyTheme)
    } else if (key === 'mbldCount') {
      text.render();
      if (ctx.state.eventId === MBLD) ctx.actions.newScramble();
    }
  };

  const unsubscribe = [
    ctx.bus.on('scramble', renderAll),
    ctx.bus.on('event', renderAll),
    ctx.settings.on('change', onSettingChange),
  ];
  renderAll();

  return {
    destroy() {
      for (const off of unsubscribe) off();
      text.destroy();
      picture?.destroy();
    },
  };
}

/** The scramble to show: null while one is being generated (or it is for another event). */
function currentScramble(state) {
  const scramble = state.scramble;
  return scramble && scramble.eventId === state.eventId ? scramble : null;
}

// ---- text and actions ----------------------------------------------------------------

function createScrambleText(ctx, panel) {
  const { settings, state, actions } = ctx;
  const body = h('div', { class: 'scramble-body' });
  const note = h('p', { class: 'scramble-note muted', hidden: true }, 'Random-move scramble (offline)');
  const newButton = actionButton('refresh', 'New scramble', () => actions.newScramble());
  newButton.title = 'New scramble (Alt+N)';
  const copyButton = actionButton('copy', 'Copy scramble', () => copyScramble());
  const pictureToggle = actionButton('eye', 'Scramble picture', () =>
    settings.set('showScrambleImage', !settings.get('showScrambleImage')),
  );
  const cubes = createCubesStepper(settings);
  const root = h(
    'div',
    { class: 'scramble' },
    h('div', { class: 'scramble-main' }, body, note),
    h('div', { class: 'scramble-actions', dataset: { noTimer: '' } }, cubes.el, newButton, copyButton, pictureToggle),
  );
  panel.append(root);

  let shownScramble;
  let shownEventId;
  let toggleShows;

  function render() {
    const ev = getEvent(state.eventId);
    const scramble = currentScramble(state);
    // Rebuild the text only when it changed, so a selection inside it survives other updates.
    if (scramble !== shownScramble || ev.id !== shownEventId) {
      shownScramble = scramble;
      shownEventId = ev.id;
      renderScramble(body, scramble, ev.id);
    }
    note.hidden = scramble?.source !== 'fallback';
    // aria-disabled rather than disabled: the button keeps keyboard focus while a new
    // scramble is generated.
    copyButton.setAttribute('aria-disabled', String(!scramble));
    cubes.el.hidden = ev.id !== MBLD;
    cubes.update();
    renderPictureToggle(ev);
  }

  function renderPictureToggle(ev) {
    const shows = settings.get('showScrambleImage');
    pictureToggle.hidden = !ev.image;
    pictureToggle.setAttribute('aria-pressed', String(shows));
    pictureToggle.title = shows ? 'Hide scramble picture' : 'Show scramble picture';
    if (shows !== toggleShows) {
      toggleShows = shows;
      setChildren(pictureToggle, icon(shows ? 'eye' : 'eye-off'));
    }
  }

  async function copyScramble() {
    const scramble = currentScramble(state);
    if (!scramble) return;
    const value = scramble.parts ? scramble.parts.map((part, i) => `${i + 1}. ${part}`).join('\n') : scramble.text;
    try {
      await navigator.clipboard.writeText(value);
      toast('Scramble copied', { kind: 'success' });
    } catch {
      selectContents(body);
      toast('Could not copy. The scramble is selected, so you can copy it yourself.', { kind: 'error' });
    }
  }

  return {
    render,
    focusPictureToggle() {
      if (!pictureToggle.hidden) pictureToggle.focus({ preventScroll: true });
    },
    destroy() {
      root.remove();
    },
  };
}

function actionButton(iconName, label, onClick) {
  return h(
    'button',
    { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, onclick: onClick },
    icon(iconName),
  );
}

function renderScramble(body, scramble, eventId) {
  if (!scramble) {
    setChildren(body, h('p', { class: 'scramble-placeholder' }, 'Generating scramble…'));
  } else if (scramble.parts) {
    // The list scrolls when there are many cubes; tabindex lets keyboard users scroll it.
    setChildren(
      body,
      h(
        'ol',
        { class: 'scramble-text scramble-list', tabindex: 0, 'aria-label': 'Scrambles, one per cube' },
        scramble.parts.map((part) => h('li', null, moveNodes(part))),
      ),
    );
  } else {
    // Megaminx rows are separated by newline text nodes (white-space: pre-line).
    const lines = displayLines(eventId, scramble.text);
    const size = lines.length > 1 ? 'is-lines' : LONG_SCRAMBLES.get(eventId);
    setChildren(
      body,
      h(
        'div',
        { class: size ? `scramble-text ${size}` : 'scramble-text' },
        lines.map((line, i) => [i > 0 ? '\n' : null, moveNodes(line)]),
      ),
    );
  }
}

/** One nowrap span per move, separated by spaces, so lines only break between moves. */
function moveNodes(line) {
  const nodes = [];
  for (const [move] of line.matchAll(MOVE_RE)) {
    if (nodes.length > 0) nodes.push(' ');
    nodes.push(h('span', { class: 'scramble-move' }, move));
  }
  return nodes;
}

function selectContents(el) {
  const selection = globalThis.getSelection?.();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Multi-Blind "Cubes" stepper bound to settings.mbldCount (2..200). */
function createCubesStepper(settings) {
  const input = h('input', {
    id: 'scramble-cubes',
    class: 'input scramble-cubes-input',
    type: 'number',
    inputmode: 'numeric',
    min: MBLD_MIN,
    max: MBLD_MAX,
    step: 1,
    value: settings.get('mbldCount'),
  });

  // Shows the stored count, but never while the user is typing a new one.
  const update = (force = false) => {
    if (!force && document.activeElement === input) return;
    const value = String(settings.get('mbldCount'));
    if (input.value !== value) input.value = value;
  };

  const commit = (n) => {
    if (Number.isFinite(n)) settings.set('mbldCount', Math.min(MBLD_MAX, Math.max(MBLD_MIN, Math.round(n))));
    update(true); // shows the clamped value, or the old one after invalid input
  };

  input.addEventListener('change', () => commit(input.valueAsNumber));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit(input.valueAsNumber);
    }
  });

  const stepButton = (label, glyph, delta) =>
    h(
      'button',
      { type: 'button', class: 'icon-btn scramble-step', 'aria-label': label, title: label, onclick: () => commit(settings.get('mbldCount') + delta) },
      glyph,
    );

  const el = h(
    'div',
    { class: 'scramble-cubes', hidden: true },
    h('label', { class: 'scramble-cubes-label', for: input.id }, 'Cubes'),
    stepButton('One cube fewer', '−', -1),
    input,
    stepButton('One cube more', '+', 1),
  );
  return { el, update };
}

// ---- picture --------------------------------------------------------------------------

function createScramblePicture(ctx, panel, loadPicture, onHide) {
  const { settings, state } = ctx;
  const frame = h('div', { class: 'scramble-image-frame' });
  const hideButton = h(
    'button',
    {
      type: 'button',
      class: 'icon-btn scramble-image-hide',
      'aria-label': 'Hide scramble picture',
      title: 'Hide scramble picture',
      dataset: { noTimer: '' },
      onclick: () => {
        settings.set('showScrambleImage', false);
        onHide(); // keyboard focus moves to the picture toggle by the scramble
      },
    },
    icon('eye-off'),
  );
  const root = h('div', { class: 'scramble-image' }, frame, hideButton);
  let player = null;
  let playerPuzzle = null;
  let renderId = 0;

  function removePlayer() {
    player?.remove();
    player = null;
    playerPuzzle = null;
  }

  /** Empties and hides the panel; css/base.css collapses it so the timer gets the room. */
  function collapse() {
    removePlayer();
    root.remove();
    panel.hidden = true;
  }

  function expand() {
    if (root.parentNode !== panel) panel.append(root);
    panel.hidden = false;
  }

  async function render() {
    const id = ++renderId;
    if (!settings.get('showScrambleImage') || !getEvent(state.eventId).image) {
      collapse();
      return;
    }
    expand();
    const scramble = currentScramble(state);
    // While a scramble is generated, the old picture is hidden but keeps its space.
    if (!scramble) frame.classList.add('is-pending');
    try {
      const modules = await loadPicture(); // starts loading while the scramble is generated
      if (id !== renderId || !scramble) return;
      const puzzleID = modules.eventInfo(scramble.eventId)?.puzzleID;
      if (!puzzleID || !(await isDrawable(modules.puzzles, puzzleID, scramble.text))) {
        throw new Error(`cubing.js cannot draw the scramble "${scramble.text}"`);
      }
      if (id !== renderId) return;
      if (player && playerPuzzle === puzzleID) {
        player.alg = scramble.text;
      } else {
        removePlayer();
        player = createPlayer(modules.TwistyPlayer, puzzleID, scramble.text);
        playerPuzzle = puzzleID;
        frame.append(player);
      }
      frame.classList.remove('is-pending');
    } catch (err) {
      if (id !== renderId) return;
      // No picture for this scramble; the next scramble tries again.
      console.warn('Scramble picture unavailable:', err);
      collapse();
    }
  }

  return {
    render,
    destroy() {
      renderId++;
      removePlayer();
      root.remove();
      panel.hidden = false;
    },
  };
}

function createPlayer(TwistyPlayer, puzzleID, alg) {
  // hintFacelets 'none' (as cubing.js's own scramble display does): otherwise some 2D nets
  // add faint, 30%-opaque copies of the side stickers around the U face.
  const player = new TwistyPlayer({ visualization: '2D', controlPanel: 'none', background: 'none', hintFacelets: 'none' });
  // The puzzle goes first, so the scramble is never read as a move sequence of another puzzle.
  player.puzzle = puzzleID;
  player.alg = alg;
  player.setAttribute('role', 'img');
  player.setAttribute('aria-label', 'Picture of the scrambled puzzle');
  return player;
}

/**
 * True when cubing.js can apply `alg` to the puzzle. TwistyPlayer would show an alg it cannot
 * read as a SOLVED puzzle, which is worse than no picture.
 */
async function isDrawable(puzzles, puzzleID, alg) {
  try {
    const kpuzzle = await puzzles[puzzleID].kpuzzle();
    kpuzzle.algToTransformation(alg);
    return true;
  } catch {
    return false;
  }
}
