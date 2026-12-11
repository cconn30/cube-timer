// The times list and the solve dialog (js/ui/log-view.js, js/ui/solve-dialog.js; DESIGN.md
// 11.4): personal-best markers, the # column, the penalty buttons of a DNF entered without
// a time, and Multi-Blind cube counts that a re-render must not undo. Runs the real modules
// in the fake DOM over a real Store (MemoryBackend) and real Settings, wired like js/main.js.
//
// What only a browser can show is not tested here: how wide the digits of a real font are,
// and whether the page itself scrolls. The # column and the screen reader notes are checked
// against a model of the stylesheets instead (bottom of the file): what the cascade of
// css/*.css gives the elements the views build, without any layout.
import { describe, test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeDom, typeInto, leave, press, FakeEvent } from './helpers/fake-dom.mjs';

/** Let promise chains, queued re-renders and store writes run. */
async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

let app;
let restoreDom = () => {};

describe('times list and solve dialog', () => {
  before(async () => {
    // js/ui/icons.js needs a DOMParser while it loads.
    const restore = installFakeDom();
    try {
      const [logView, solveDialog, store, settings, stats, events, bus] = await Promise.all([
        import('../js/ui/log-view.js'),
        import('../js/ui/solve-dialog.js'),
        import('../js/store.js'),
        import('../js/settings.js'),
        import('../js/stats.js'),
        import('../js/events.js'),
        import('../js/util/bus.js'),
      ]);
      app = {
        mountLogView: logView.mountLogView,
        openSolveDialog: solveDialog.openSolveDialog,
        openStore: store.openStore,
        MemoryBackend: store.MemoryBackend,
        Settings: settings.Settings,
        computeStats: stats.computeStats,
        personalBests: stats.personalBests,
        getEvent: events.getEvent,
        Emitter: bus.Emitter,
      };
    } finally {
      restore();
    }
  });
  beforeEach(() => {
    restoreDom = installFakeDom();
  });
  afterEach(() => restoreDom());

  // ---- personal-best markers (panels:1) -------------------------------------------------

  test('rows are marked when they beat every earlier session, like the personal-best toast', async () => {
    const log = await openLog();
    for (const t of [12000, 10000, 11000]) await log.add(1, t);
    await log.showSession(2);
    await log.add(2, 15000);
    await log.add(2, 14000); // the session's best so far, but not a personal best
    assert.deepEqual(log.marked(), [], 'no row of session 2 is a personal best yet');

    await log.add(2, 9000);
    await log.add(2, 8500);
    assert.deepEqual(log.rows().map((r) => `${r.result}${r.marked ? '*' : ''}`), ['8.50*', '9.00*', '14.00', '15.00']);
    assert.deepEqual(log.marked(), log.toastedSingles(), 'session 2: the marks match the toasts');
    for (const row of log.rows()) assert.equal(row.announced, row.marked, `screen readers hear "personal best" on ${row.result}`);

    await log.showAll();
    assert.equal(log.rows().length, 7);
    assert.deepEqual(log.marked(), log.toastedSingles(), 'all sessions: the same marks');
    for (const row of log.rows()) assert.equal(row.announced, row.marked, `screen readers hear "personal best" on ${row.result}`);
  });

  test('a record set by the first solve of a session is marked', async () => {
    const log = await openLog();
    await log.add(1, 10000);
    await log.showSession(2);
    const { solve, pbs } = await log.add(2, 8500);
    assert.ok(pbs.includes('single'), 'the toast says personal best');
    assert.deepEqual(log.marked(), [solve.id]);
  });

  test('the marks follow an edit in another session', async () => {
    const log = await openLog();
    await log.add(1, 10000);
    const { solve: record } = await log.add(1, 8000);
    await log.showSession(2);
    const { solve: nine } = await log.add(2, 9000);
    assert.deepEqual(log.marked(), [], '8.00 is still the record');
    await log.store.update(record.id, { p: 2000 }); // +2 on the record: it becomes 10.00
    await settle();
    assert.deepEqual(log.marked(), [nine.id], '9.00 now beat every earlier result');
  });

  test('the marks follow the decimals setting', async () => {
    const log = await openLog({ scope: 'all' });
    await log.add(1, 10004);
    const { solve: better } = await log.add(1, 10001);
    assert.deepEqual(log.marked(), [], 'both show as 10.00');
    log.settings.set('decimals', 3);
    await settle();
    assert.deepEqual(log.marked(), [better.id], '10.001 beat 10.004');
    log.settings.set('decimals', 2);
    await settle();
    assert.deepEqual(log.marked(), []);
  });

  // ---- the # column (panels:2) ----------------------------------------------------------

  test('the # column has room for the largest number shown, at the size of the row text, and grows only at 1,000 and 10,000 (panels:2)', async () => {
    // San Francisco's tabular digits (0.62 of the text size), on the Apple devices where
    // 4-digit numbers used to be cut off. With table-layout: fixed, the header row sets the
    // column widths, and its text is smaller than the rows'.
    const SF_DIGIT = 0.62;
    const log = await openLog({ scope: 'all' });
    const columnWidths = (shown) => {
      const rows = log.rows();
      assert.equal(rows[0].number, String(shown), 'the newest row has the largest number');
      assert.equal(rows.at(-1).number, String(shown - rows.length + 1));
      const header = log.table().querySelector('thead').querySelector('th');
      const cell = log.table().querySelector('tbody').querySelector('th');
      return SCREENS.map((screen) => {
        const room = contentWidth(header, screen);
        const needed = String(shown).length * SF_DIGIT * fontSize(cell, screen);
        assert.ok(room >= needed, `${screen.name}, #${shown}: ${room.toFixed(2)}px of room for ${needed.toFixed(2)}px`);
        return room;
      });
    };

    await log.add(1, 9000);
    const small = columnWidths(1);
    await log.importSolves(1, 998);
    assert.deepEqual(columnWidths(999), small, 'the same width from 1 to 999');
    await log.importSolves(1, 1);
    const four = columnWidths(1000);
    four.forEach((room, i) => assert.ok(room > small[i], `${SCREENS[i].name}: wider at 1,000`));
    await log.importSolves(1, 9000);
    columnWidths(10000);

    await log.showSession(2); // follows the list shown
    await log.add(2, 9000);
    assert.deepEqual(columnWidths(1), small);
  });

  // ---- the screen reader note in personal-best rows (panels:3) -----------------------------

  test("a personal-best row's screen reader note is held inside the list's scroll box, so it cannot make the page scroll (panels:3)", async () => {
    // The note is visually hidden as an absolutely positioned box. Such a box is placed, and
    // clipped, by its containing block: the nearest ancestor that is positioned (or
    // transformed, contained, ...). If that is outside the scroll box, a note far down the
    // list sticks out below the page and makes the whole page scrollable.
    const log = await openLog();
    await log.add(1, 12000);
    await log.add(1, 10000);
    const row = log.rows().find((r) => r.announced);
    assert.ok(row, 'a personal-best row with its note');
    const note = row.note;
    for (const screen of SCREENS) {
      assert.equal(declared(note, 'position', screen), 'absolute', `${screen.name}: the note is an absolutely positioned box`);
      const scroller = ancestors(note).find((el) => /^(auto|scroll)$/.test(declared(el, 'overflow-y', screen) ?? ''));
      assert.ok(scroller, `${screen.name}: the rows are in a scroll box`);
      const holder = ancestors(note).find((el) => holdsAbsoluteBoxes(el, screen));
      assert.ok(
        holder && scroller.contains(holder),
        `${screen.name}: the note's containing block is ${holder ? describeElement(holder) : 'the page'}, outside the scroll box ${describeElement(scroller)}`,
      );
    }
  });

  // ---- a DNF entered without a time (panels:4) -----------------------------------------

  test('a DNF entered without a time can only stay a DNF, and the dialog says why', async () => {
    const d = await openSolve('333', { t: 0, p: -1 });
    assert.deepEqual(d.penaltyButtons(), ['OK (disabled)', '+2 (disabled)', 'DNF (pressed)']);
    const note = d.penaltyNote();
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, 'No time was recorded, so this solve can only be a DNF.');
    assert.equal(d.penaltyGroup().getAttribute('aria-describedby'), note.id, 'screen readers hear the note with the buttons');

    press(d.button('OK'));
    press(d.button('+2'));
    // A click event that arrives anyway (a disabled button ignores real clicks).
    d.button('OK').dispatchEvent(new FakeEvent('click', { bubbles: true }));
    d.button('+2').dispatchEvent(new FakeEvent('click', { bubbles: true }));
    await settle();
    assert.deepEqual(d.penalties, [], 'nothing is sent');
    assert.deepEqual([d.solve.t, d.solve.p], [0, -1]);
    assert.equal(d.result(), 'DNF');
  });

  test('a DNF with a time can still become OK or +2', async () => {
    const d = await openSolve('333', { t: 12340, p: -1 });
    assert.deepEqual(d.penaltyButtons(), ['OK', '+2', 'DNF (pressed)']);
    assert.equal(d.penaltyNote().hidden, true);
    assert.equal(d.penaltyGroup().getAttribute('aria-describedby'), null);
    press(d.button('OK'));
    await settle();
    assert.equal(d.solve.p, 0);
    press(d.button('+2'));
    await settle();
    assert.equal(d.solve.p, 2000);
    assert.equal(d.result(), '14.34+');
    press(d.button('DNF'));
    await settle();
    assert.equal(d.solve.p, -1);
  });

  test('a 0.00 solve saved without a time can be made a DNF, but not a +2', async () => {
    const d = await openSolve('333', { t: 0, p: 0 });
    assert.deepEqual(d.penaltyButtons(), ['OK (pressed, disabled)', '+2 (disabled)', 'DNF']);
    press(d.button('+2'));
    await settle();
    assert.equal(d.solve.p, 0);
    press(d.button('DNF'));
    await settle();
    assert.equal(d.solve.p, -1);
    assert.equal(d.result(), 'DNF');
  });

  test('Fewest Moves: a DNF without a move count stays a DNF; Multi-Blind is not restricted', async () => {
    const fm = await openSolve('333fm', { t: 0, p: -1 });
    assert.deepEqual(fm.penaltyButtons(), ['OK (disabled)', 'DNF (pressed)']);
    assert.equal(fm.penaltyNote().textContent, 'No move count was recorded, so this solve can only be a DNF.');
    fm.dialog.close();

    const mbld = await openSolve('333mbf', { t: 0, p: -1, mb: [2, 4] });
    assert.deepEqual(mbld.penaltyButtons(), ['OK', 'DNF (pressed)']);
    assert.equal(mbld.penaltyNote().hidden, true);
  });

  // ---- Multi-Blind cube counts (panels:5) -------------------------------------------------

  test('an unsaved cube count survives a re-render: Attempted lowered, DNF pressed, Solved fixed', async () => {
    const d = await openSolve('333mbf', { t: 3_000_000, p: 0, mb: [8, 9] });
    typeInto(d.attempted, '7');
    press(d.button('DNF')); // leaves Attempted: 8 of 7 can't be saved, the error names Solved
    await settle();
    assert.equal(d.solved.getAttribute('aria-invalid'), 'true');
    assert.equal(d.attempted.getAttribute('aria-invalid'), 'false');
    assert.equal(d.solve.p, -1);
    assert.equal(d.attempted.value, '7', 'the re-render after the penalty change keeps Attempted');

    typeInto(d.solved, '6');
    leave(d.solved);
    await settle();
    assert.deepEqual(d.solve.mb, [6, 7], 'the counts the user entered');
    assert.equal(d.error.hidden, true);
  });

  test('an unsaved cube count survives a re-render: the mirror case, through a comment', async () => {
    const d = await openSolve('333mbf', { t: 3_000_000, p: 0, mb: [8, 9] });
    typeInto(d.solved, '10');
    leave(d.solved); // 10 of 9: the error names Solved
    typeInto(d.attempted, '1');
    leave(d.attempted); // 10 of 1: now the error names Attempted
    await settle();
    assert.equal(d.solved.getAttribute('aria-invalid'), 'false');
    assert.equal(d.attempted.getAttribute('aria-invalid'), 'true');
    typeInto(d.comment, 'hi');
    leave(d.comment); // the comment is saved: the dialog re-renders
    await settle();
    assert.equal(d.solve.c, 'hi');
    assert.equal(d.solved.value, '10', 'the re-render keeps Solved');

    typeInto(d.attempted, '11');
    leave(d.attempted);
    await settle();
    assert.deepEqual(d.solve.mb, [10, 11]);
  });

  test('a cube count that could not be saved stays, and the failure is reported', async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] }); // the toast's own timers
    const d = await openSolve('333mbf', { t: 3_000_000, p: 0, mb: [8, 9] });
    d.failNextWrite();
    typeInto(d.solved, '5');
    leave(d.solved);
    await settle();
    assert.deepEqual(d.solve.mb, [8, 9]);
    assert.match(d.toastText(), /Could not save the cube counts\./);
    press(d.button('DNF')); // a store change: the dialog re-renders
    await settle();
    assert.equal(d.solved.value, '5');
  });

  test('cube counts follow changes from another device, also after a save', async () => {
    const d = await openSolve('333mbf', { t: 3_000_000, p: 0, mb: [8, 9] });
    await d.remote([3, 4]);
    assert.deepEqual([d.solved.value, d.attempted.value], ['3', '4']);

    typeInto(d.solved, '2');
    leave(d.solved);
    await settle();
    assert.deepEqual(d.solve.mb, [2, 4]);
    await d.remote([1, 5]);
    assert.deepEqual([d.solved.value, d.attempted.value], ['1', '5'], 'a saved count goes back to following the store');
  });
});

// ---- the app around the views ---------------------------------------------------------------

/**
 * The times list on a fresh store, with the view data and events wired as in js/main.js.
 * add() works like actions.addResult and remembers which solves got a personal-best toast
 * for 'single'.
 */
async function openLog({ eventId = '333', scope = 'session' } = {}) {
  // The view finds its panel by id: one times list per page.
  assert.equal(globalThis.document.getElementById('log-panel'), null, 'one times list per test');
  const panel = globalThis.document.createElement('section');
  panel.id = 'log-panel';
  globalThis.document.body.append(panel);
  let clock = Date.UTC(2026, 10, 1, 12);
  const store = await app.openStore({ backend: new app.MemoryBackend(), now: () => (clock += 60_000) });
  const saved = new Map();
  const settings = new app.Settings({
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
    removeItem: (key) => saved.delete(key),
  });
  settings.patch({ eventId, scope });
  const ev = app.getEvent(eventId);
  const bus = new app.Emitter();
  const state = { eventId, session: 1 };
  await store.loadEvent(eventId);

  let cache = null;
  const invalidate = () => {
    cache = null;
  };
  function ensureCache() {
    if (cache) return cache;
    const all = store.solves(eventId);
    const solves = settings.get('scope') === 'all' ? all : all.filter((s) => s.s === state.session);
    cache = { all, solves, stats: null };
    return cache;
  }
  const view = {
    solves: () => ensureCache().solves,
    allSolves: () => ensureCache().all,
    stats() {
      const c = ensureCache();
      c.stats ??= app.computeStats(c.solves, ev, { decimals: settings.get('decimals') });
      return c.stats;
    },
    event: () => ev,
  };
  store.on('change', ({ eventId: changed }) => {
    if (changed !== eventId) return;
    invalidate();
    bus.emit('data', { eventId });
  });
  settings.on('change', ({ key }) => {
    if (key !== 'decimals') return;
    invalidate();
    bus.emit('data', { eventId });
  });
  const ctx = { settings, store, bus, state, view, actions: { openSolve() {} } };
  app.mountLogView(ctx);

  const singles = new Set(); // solves whose toast named 'single'
  const emitScope = async () => {
    invalidate();
    bus.emit('scope', { scope: settings.get('scope'), session: state.session });
    await settle();
  };
  const log = {
    panel,
    store,
    settings,
    table: () => panel.querySelector('table'),
    async add(session, t, p = 0) {
      const before = store.solves(eventId).slice();
      const solve = await store.add({ e: eventId, s: session, t, p, sc: '' });
      const pbs = app.personalBests(before, store.solves(eventId), ev, { decimals: settings.get('decimals') });
      if (pbs.includes('single')) singles.add(solve.id);
      await settle();
      return { solve, pbs };
    },
    /** `count` solves in `session`, added at once (an import or a sync merge). */
    async importSolves(session, count) {
      const start = clock;
      clock += count * 1000;
      const list = Array.from({ length: count }, (_, i) => {
        const d = start + i * 1000;
        return { id: `import-${start}-${i}`, e: eventId, s: session, t: 10000 + ((i * 7919) % 5000), p: 0, sc: '', d, u: d };
      });
      await store.importSolves(list);
      await settle();
    },
    async showSession(n) {
      state.session = n;
      settings.set('scope', 'session');
      await emitScope();
    },
    async showAll() {
      settings.set('scope', 'all');
      await emitScope();
    },
    /**
     * The rows shown, newest first: number, result, whether the row has the personal-best
     * marker, and whether screen readers hear "personal best" on it (`note`).
     */
    rows() {
      return panel.querySelectorAll('tr').filter((tr) => tr.hasAttribute('data-id')).map((tr) => {
        const button = tr.querySelector('button');
        const note = button.childNodes.find((n) => n.textContent === ', personal best');
        return {
          id: tr.dataset.id,
          number: tr.children[0].textContent,
          result: button.querySelector('.log-time').textContent,
          marked: tr.classList.contains('is-pb'),
          announced: Boolean(note) && !note.hidden,
          note,
        };
      });
    },
    /** Ids of the rows shown with the personal-best marker, newest first. */
    marked() {
      return this.rows().filter((r) => r.marked).map((r) => r.id);
    },
    /** Ids of the rows shown whose solve got a personal-best toast for 'single', newest first. */
    toastedSingles() {
      return this.rows().filter((r) => singles.has(r.id)).map((r) => r.id);
    },
  };
  await settle();
  return log;
}

/**
 * The solve dialog for a new solve with `fields`. ctx.actions.setPenalty has no check of
 * its own here (js/main.js has one), so the tests see what the dialog itself sends.
 */
async function openSolve(eventId, fields) {
  let clock = Date.UTC(2026, 0, 1);
  const store = await app.openStore({ backend: new app.MemoryBackend(), now: () => (clock += 1000) });
  await store.loadEvent(eventId);
  const { id } = await store.add({ e: eventId, s: 1, sc: 'R U', ...fields });
  const bus = new app.Emitter();
  store.on('change', ({ eventId: changed }) => {
    if (changed === eventId) bus.emit('data', { eventId });
  });
  const penalties = [];
  let failNext = false;
  const ctx = {
    store: {
      get: (solveId) => store.get(solveId),
      solves: (e) => store.solves(e),
      async update(solveId, patch) {
        if (failNext) {
          failNext = false;
          throw new Error('disk full (test)');
        }
        return store.update(solveId, patch);
      },
    },
    bus,
    state: { eventId },
    settings: { get: (key) => (key === 'decimals' ? 2 : undefined), on: () => () => {} },
    view: { event: () => app.getEvent(eventId), solves: () => store.solves(eventId) },
    actions: {
      setPenalty(solveId, p) {
        penalties.push(p);
        return store.update(solveId, { p });
      },
      setComment: (solveId, c) => store.update(solveId, { c }),
      deleteSolve: (solveId) => store.remove(solveId),
    },
  };
  const dialog = app.openSolveDialog(ctx, id);
  const [solved, attempted] = dialog.el.querySelectorAll('input');
  const penaltyGroup = () => dialog.el.querySelector('[aria-label="Penalty"]');
  const buttons = () => [...penaltyGroup().children];
  return {
    dialog,
    penalties,
    solved,
    attempted,
    comment: dialog.el.querySelector('textarea'),
    error: dialog.el.querySelector('.solve-cubes-error'),
    get solve() {
      const solve = store.get(id);
      return { ...solve, mb: solve.mb && [...solve.mb] };
    },
    penaltyGroup,
    penaltyNote: () => dialog.el.querySelector('.solve-penalty-note'),
    /** 'OK', '+2 (disabled)', 'DNF (pressed)', ... */
    penaltyButtons: () =>
      buttons().map((b) => {
        const states = [b.getAttribute('aria-pressed') === 'true' && 'pressed', b.disabled && 'disabled'].filter(Boolean);
        return states.length ? `${b.textContent} (${states.join(', ')})` : b.textContent;
      }),
    button: (label) => buttons().find((b) => b.textContent === label || (label === '+2' && b.textContent.startsWith('+'))),
    result: () => dialog.el.querySelector('.solve-big').textContent,
    toastText: () => globalThis.document.getElementById('toasts')?.textContent ?? '',
    failNextWrite() {
      failNext = true;
    },
    /** Another device changes the counts (a sync merge writes straight into the store). */
    async remote(mb) {
      await store.update(id, { mb });
      await settle();
    },
  };
}

// ---- a model of the stylesheets --------------------------------------------------------------
//
// What the cascade of the stylesheets gives an element of the fake DOM, without any layout:
// the files index.html loads, in that order; @media conditions for a phone-sized and a
// desktop screen; specificity, source order and !important; inheritance of font-size and of
// custom properties; var(), and calc() with px, rem and em. Selectors are compounds the fake
// DOM knows, joined by descendant or child combinators, and :is() lists. A rule with any
// other pseudo-class or a pseudo-element depends on a state or styles something else, so it
// never applies here, and neither does one with a sibling combinator.

const SCREENS = [
  { name: 'phone', width: 375, hover: 'none', pointer: 'coarse' },
  { name: 'desktop', width: 1280, hover: 'hover', pointer: 'fine' },
];
const ROOT_FONT_PX = 16; // nothing changes the root font size

/** Split a selector list (or :is() list) at its top-level commas. */
function splitList(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    else if (text[i] === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** Split a value at its top-level spaces: 'calc(1px + 2px) 6px' -> ['calc(1px + 2px)', '6px']. */
function splitValue(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text.trim()) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (current) parts.push(current);
      current = '';
    } else current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

let rulesCache = null;

/** Every style rule, in cascade order: { selector, specificity, conditions, decls, order }. */
function styleRules() {
  if (rulesCache) return rulesCache;
  const rules = [];
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const sheets = [...html.matchAll(/<link\b[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => /\brel="stylesheet"/.test(tag))
    .map((tag) => /\bhref="([^"]+)"/.exec(tag)[1]);
  assert.ok(sheets.length > 0, 'index.html loads no stylesheet');
  const collect = (text, conditions) => {
    let i = 0;
    for (;;) {
      const open = text.indexOf('{', i);
      if (open === -1) return;
      const prelude = text.slice(i, open).trim();
      let depth = 1;
      let end = open + 1;
      for (; depth > 0; end++) {
        if (text[end] === '{') depth++;
        else if (text[end] === '}') depth--;
      }
      const body = text.slice(open + 1, end - 1);
      const at = /^@(media|supports|container)\b\s*(.*)$/s.exec(prelude);
      if (at) collect(body, [...conditions, { type: at[1], text: at[2].trim() }]);
      else if (!prelude.startsWith('@')) {
        const decls = [];
        for (const decl of body.split(';')) {
          const colon = decl.indexOf(':');
          if (colon <= 0) continue;
          let value = decl.slice(colon + 1).trim();
          const important = /!\s*important$/i.test(value);
          if (important) value = value.replace(/\s*!\s*important$/i, '');
          decls.push({ name: decl.slice(0, colon).trim(), value, important });
        }
        for (const selector of splitList(prelude)) {
          const clean = selector.replace(/\s+/g, ' ');
          rules.push({ selector: clean, specificity: specificity(clean), conditions, decls, order: rules.length });
        }
      }
      i = end;
    }
  };
  for (const href of sheets) {
    const text = readFileSync(new URL(`../${href}`, import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@(import|charset|namespace|layer)[^;{]*;/g, '');
    collect(text, []);
  }
  rulesCache = rules;
  return rules;
}

/** [ids, classes and attributes and pseudo-classes, types]; :is() and :not() count their most specific argument. */
function specificity(selector) {
  const total = [0, 0, 0];
  const add = (s) => s.forEach((n, i) => (total[i] += n));
  const rest = selector.replace(/:(is|not|where|has)\(((?:[^()]|\([^()]*\))*)\)/g, (_, fn, args) => {
    if (fn !== 'where') add(splitList(args).map(specificity).reduce((a, b) => (compare(a, b) >= 0 ? a : b)));
    return ' ';
  });
  total[0] += (rest.match(/#[\w-]+/g) ?? []).length;
  total[1] += (rest.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):(?!:)[\w-]+/g) ?? []).length;
  total[2] += (rest.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length + (rest.match(/::[\w-]+/g) ?? []).length;
  return total;
}

function compare(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function conditionHolds({ type, text }, screen) {
  if (type === 'container') return false; // depends on the size of a container
  if (type === 'supports') return !/^not\b/.test(text); // `not ...` blocks are fallbacks for older browsers
  return splitList(text).some((query) => mediaQueryHolds(query, screen));
}

function mediaQueryHolds(query, screen) {
  let q = query.replace(/^only\s+/, '');
  const negate = /^not\s+/.test(q);
  q = q.replace(/^not\s+/, '');
  const holds = q.split(/\s+and\s+/).every((part) => {
    if (part === 'screen' || part === 'all') return true;
    if (part === 'print') return false;
    const range = /^\(\s*width\s*(<=|<|>=|>)\s*([^)]+?)\s*\)$/.exec(part);
    if (range) {
      const limit = cssPixels(range[2]);
      return { '<=': screen.width <= limit, '<': screen.width < limit, '>=': screen.width >= limit, '>': screen.width > limit }[range[1]];
    }
    const feature = /^\(\s*([\w-]+)\s*:\s*([^)]+?)\s*\)$/.exec(part);
    if (!feature) return false;
    const [, name, value] = feature;
    if (name === 'min-width') return screen.width >= cssPixels(value);
    if (name === 'max-width') return screen.width <= cssPixels(value);
    if (name === 'hover' || name === 'any-hover') return value === screen.hover;
    if (name === 'pointer' || name === 'any-pointer') return value === screen.pointer;
    return false; // prefers-reduced-motion: reduce, prefers-color-scheme: dark, ...: not on these screens
  });
  return negate ? !holds : holds;
}

const selectorParts = new Map(); // selector -> compounds and combinators of each alternative

function matchesSelector(el, selector) {
  let alternatives = selectorParts.get(selector);
  if (!alternatives) {
    alternatives = expandIs(selector.replace(/:root\b/g, 'html'))
      .filter((alternative) => !alternative.includes(':'))
      .map((alternative) => alternative.replace(/\s*([>+~])\s*/g, ' $1 ').trim().split(/\s+/));
    selectorParts.set(selector, alternatives);
  }
  return alternatives.some((parts) => matchFrom(el, parts, parts.length - 1));
}

function expandIs(selector) {
  const m = /:is\(([^()]*)\)/.exec(selector);
  if (!m) return [selector];
  return splitList(m[1]).flatMap((choice) => expandIs(selector.slice(0, m.index) + choice + selector.slice(m.index + m[0].length)));
}

function matchFrom(el, parts, i) {
  if (!el?.tagName) return false;
  const compound = parts[i].replace(/^\*(?=.)/, '');
  if (compound !== '*') {
    try {
      if (!el.matches(compound)) return false;
    } catch {
      return false; // syntax the fake DOM does not know
    }
  }
  if (i === 0) return true;
  const combinator = parts[i - 1];
  if (combinator === '+' || combinator === '~') return false;
  if (combinator === '>') return matchFrom(el.parentElement, parts, i - 2);
  for (let up = el.parentElement; up; up = up.parentElement) if (matchFrom(up, parts, i - 1)) return true;
  return false;
}

/** The longhand properties a declaration sets (only the shorthands the checks here need). */
function longhands(name, value) {
  const sides = (prefix, list) => {
    const [top, right = top, bottom = top, left = right] = list;
    return [
      [`${prefix}-top`, top],
      [`${prefix}-right`, right],
      [`${prefix}-bottom`, bottom],
      [`${prefix}-left`, left],
    ];
  };
  const keyword = /^(inherit|initial|unset|revert)$/.test(value);
  if (name === 'padding') return keyword ? sides('padding', [value]) : sides('padding', splitValue(value));
  if (name === 'padding-inline') {
    const [start, end = start] = keyword ? [value] : splitValue(value);
    return [
      ['padding-left', start],
      ['padding-right', end],
    ];
  }
  if (name === 'padding-inline-start') return [['padding-left', value]];
  if (name === 'padding-inline-end') return [['padding-right', value]];
  if (name === 'overflow') {
    const [x, y = x] = keyword ? [value] : splitValue(value);
    return [
      ['overflow-x', x],
      ['overflow-y', y],
    ];
  }
  if (name === 'container') return [['container-type', value.includes('/') ? value.split('/')[1].trim() : 'normal']];
  if (name === 'font') {
    if (keyword) return [['font-size', value]];
    const size = splitValue(value).find((part) => /^(\d*\.?\d+(px|rem|em|%)|var\(.*\))(\/|$)/.test(part));
    return size ? [['font-size', size.split('/')[0]]] : [];
  }
  return [[name, value]];
}

/** The value the cascade gives `name` on `el` (no inheritance), or undefined. */
function declared(el, name, screen) {
  let best = null;
  for (const rule of styleRules()) {
    if (!rule.conditions.every((condition) => conditionHolds(condition, screen))) continue;
    if (!matchesSelector(el, rule.selector)) continue;
    for (const decl of rule.decls) {
      for (const [longhand, value] of longhands(decl.name, decl.value)) {
        if (longhand !== name) continue;
        const candidate = { value, important: decl.important, specificity: rule.specificity, order: rule.order };
        if (!best || outranks(candidate, best)) best = candidate;
      }
    }
  }
  if (best?.important) return best.value;
  const inline = el.style?.getPropertyValue(name);
  return inline ? inline : best?.value;
}

function outranks(a, b) {
  if (a.important !== b.important) return a.important;
  const bySpecificity = compare(a.specificity, b.specificity);
  return bySpecificity !== 0 ? bySpecificity > 0 : a.order > b.order;
}

/** A custom property of `el`, its own or inherited. */
function customProperty(el, name, screen) {
  for (let node = el; node?.tagName; node = node.parentElement) {
    const value = declared(node, name, screen);
    if (value !== undefined && value !== 'inherit') return value;
  }
  return undefined;
}

/** The font size of `el` in px. */
function fontSize(el, screen) {
  if (!el?.tagName) return ROOT_FONT_PX;
  const parent = fontSize(el.parentElement, screen);
  const value = declared(el, 'font-size', screen);
  if (value === undefined || /^(inherit|unset|revert)$/.test(value)) return parent;
  if (value === 'initial' || value === 'medium') return ROOT_FONT_PX;
  return cssPixels(value, { el, screen, em: parent, percent: parent });
}

/** A length in px: var() (from `el`), calc() arithmetic, px, rem, em and %. */
function cssPixels(value, { el, screen, em, percent } = {}) {
  let expr = String(value);
  for (let i = 0; i < 10 && expr.includes('var('); i++) {
    expr = replaceVars(expr, (name, fallback) => {
      const v = (el && customProperty(el, name, screen)) ?? fallback;
      assert.ok(v !== undefined, `no value for ${name}`);
      return `(${v})`;
    });
  }
  expr = expr
    .replace(/calc\(/g, '(')
    .replace(/(\d*\.?\d+)rem\b/g, `($1*${ROOT_FONT_PX})`)
    .replace(/(\d*\.?\d+)em\b/g, (_, n) => {
      assert.ok(em !== undefined, `${value}: em needs a font size`);
      return `(${n}*${em})`;
    })
    .replace(/(\d*\.?\d+)%/g, (_, n) => {
      assert.ok(percent !== undefined, `${value}: % needs a size`);
      return `(${n}/100*${percent})`;
    })
    .replace(/(\d*\.?\d+)px\b/g, '$1');
  assert.match(expr, /^[\d.+\-*/()\s]+$/, `can't work out ${value}`);
  return Function(`return (${expr});`)();
}

/** Replace every var(--name[, fallback]) in `text` with resolve(name, fallback). */
function replaceVars(text, resolve) {
  let out = '';
  let i = 0;
  for (;;) {
    const start = text.indexOf('var(', i);
    if (start === -1) return out + text.slice(i);
    let depth = 0;
    let comma = -1;
    let end = start + 3;
    for (; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
      else if (text[end] === ',' && depth === 1 && comma === -1) comma = end;
    }
    const name = text.slice(start + 4, comma === -1 ? end : comma).trim();
    const fallback = comma === -1 ? undefined : text.slice(comma + 1, end).trim();
    out += text.slice(i, start) + resolve(name, fallback);
    i = end + 1;
  }
}

/** The width of the content box of `el` in px, from its width, padding and box-sizing. */
function contentWidth(el, screen) {
  const width = declared(el, 'width', screen);
  assert.ok(width !== undefined && width !== 'auto', `${describeElement(el)} has no width on the ${screen.name}`);
  const size = { el, screen, em: fontSize(el, screen) };
  let px = cssPixels(width, size);
  if (declared(el, 'box-sizing', screen) === 'border-box') {
    for (const side of ['padding-left', 'padding-right']) px -= cssPixels(declared(el, side, screen) ?? '0px', size);
  }
  return px;
}

/** Whether `el` is the containing block of the absolutely positioned boxes inside it. */
function holdsAbsoluteBoxes(el, screen) {
  const value = (name) => declared(el, name, screen) ?? '';
  if (/^(relative|absolute|fixed|sticky)$/.test(value('position'))) return true;
  for (const name of ['transform', 'translate', 'rotate', 'scale', 'perspective', 'filter', 'backdrop-filter']) {
    if (!/^(|none|initial|unset|inherit|revert)$/.test(value(name))) return true;
  }
  return (
    /\b(layout|paint|strict|content)\b/.test(value('contain')) ||
    /\b(size|inline-size)\b/.test(value('container-type')) ||
    /\b(auto|hidden)\b/.test(value('content-visibility')) ||
    /\b(transform|translate|rotate|scale|perspective|filter)\b/.test(value('will-change')) ||
    value('transform-style') === 'preserve-3d'
  );
}

function ancestors(el) {
  const list = [];
  for (let up = el.parentElement; up?.tagName; up = up.parentElement) list.push(up);
  return list;
}

function describeElement(el) {
  const id = el.id ? `#${el.id}` : '';
  const classes = el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
  return `<${el.tagName.toLowerCase()}${id}${classes}>`;
}
