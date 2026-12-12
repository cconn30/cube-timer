// The times list, the statistics panel, the solve dialog and the average dialog
// (js/ui/log-view.js, stats-view.js, solve-dialog.js, average-dialog.js; DESIGN.md 11.4):
// personal-best markers, the # column, the penalty buttons of a DNF entered without a time,
// Multi-Blind cube counts that a re-render must not undo; a row for every statistic, the
// average column menus, sorting, the chart highlights, and the average dialog's spread line,
// note and "Show on chart". Runs the real modules in the fake DOM over a real Store
// (MemoryBackend) and real Settings, wired like js/main.js.
//
// What only a browser can show is not tested here: how wide the digits of a real font are,
// and whether the page itself scrolls. The # column and the screen reader notes are checked
// against a model of the stylesheets instead (bottom of the file): what the cascade of
// css/*.css gives the elements the views build, without any layout.
import { describe, test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeDom, typeInto, leave, press, pick, pointTo, keyDown, FakeEvent } from './helpers/fake-dom.mjs';

/** Let promise chains, queued re-renders and store writes run. */
async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve));
}

let app;
let restoreDom = () => {};

/** Load the modules under test (once). */
async function loadApp() {
  if (app) return;
  // js/ui/icons.js needs a DOMParser while it loads.
  const restore = installFakeDom();
  try {
    const [logView, statsView, solveDialog, averageDialog, store, settings, stats, events, bus] = await Promise.all([
      import('../js/ui/log-view.js'),
      import('../js/ui/stats-view.js'),
      import('../js/ui/solve-dialog.js'),
      import('../js/ui/average-dialog.js'),
      import('../js/store.js'),
      import('../js/settings.js'),
      import('../js/stats.js'),
      import('../js/events.js'),
      import('../js/util/bus.js'),
    ]);
    app = {
      mountLogView: logView.mountLogView,
      mountStatsView: statsView.mountStatsView,
      openSolveDialog: solveDialog.openSolveDialog,
      openAverageDialog: averageDialog.openAverageDialog,
      trimNote: averageDialog.trimNote,
      openStore: store.openStore,
      MemoryBackend: store.MemoryBackend,
      Settings: settings.Settings,
      computeStats: stats.computeStats,
      personalBests: stats.personalBests,
      solveValue: stats.solveValue,
      getEvent: events.getEvent,
      Emitter: bus.Emitter,
    };
  } finally {
    restore();
  }
}

describe('times list and solve dialog', () => {
  before(loadApp);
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

describe('statistics panel, times list menus and the average dialog', () => {
  before(loadApp);
  beforeEach(() => {
    restoreDom = installFakeDom();
  });
  afterEach(() => restoreDom());

  const active = () => globalThis.document.activeElement;

  // ---- the statistics panel -------------------------------------------------------------

  test('the statistics table shows a statistic only once there are enough solves for it', async () => {
    const log = await openLog({ withStats: true });
    assert.equal(log.statsPanel.querySelector('.stats-body').textContent, 'No solves in this session yet.');

    await log.add(1, 12000);
    assert.deepEqual(log.statsLabels(), ['single'], 'one solve: only the single');
    for (const t of [11000, 13000, 10000, 14000, 12500, 11500]) await log.add(1, t);
    assert.deepEqual(log.statsLabels(), ['single', 'mo3', 'ao5'], 'seven solves: no ao12 row yet');
    for (const key of ['single', 'mo3', 'ao5']) {
      assert.ok(log.statButton(`${key}:current`) && log.statButton(`${key}:best`), `${key}: both values are buttons`);
    }
    assert.equal(log.statsPanel.querySelector('.stat-more'), null, 'no "N more" cells');

    for (const t of [12000, 11000, 13000, 10000]) await log.add(1, t);
    assert.deepEqual(log.statsLabels(), ['single', 'mo3', 'ao5'], 'eleven solves');
    await log.add(1, 12000);
    assert.deepEqual(log.statsLabels(), ['single', 'mo3', 'ao5', 'ao12'], 'ao12 from 12 solves on');
    assert.ok(log.statButton('ao12:current') && log.statButton('ao12:best'));

    for (let i = 12; i < 99; i++) await log.add(1, 11000 + (i % 7) * 100);
    assert.deepEqual(log.statsLabels(), ['single', 'mo3', 'ao5', 'ao12', 'ao50'], '99 solves: no ao100 yet');
    await log.add(1, 11000);
    assert.deepEqual(log.statsLabels(), ['single', 'mo3', 'ao5', 'ao12', 'ao50', 'ao100'], 'ao100 from 100 solves on');
    assert.ok(log.statButton('ao100:current') && log.statButton('ao100:best'));
  });

  test('the Explore button shows from two solves on and opens Explore; Multi-Blind has none', async () => {
    const log = await openLog({ withStats: true });
    const explore = log.statsPanel.querySelector('.stats-explore');
    assert.equal(explore.hidden, true, 'no solves');
    await log.add(1, 12000);
    assert.equal(explore.hidden, true, 'one solve: nothing to chart yet');
    await log.add(1, 11000);
    assert.equal(explore.hidden, false, 'two solves');
    assert.equal(explore.textContent, 'Explore');
    press(explore);
    assert.deepEqual(log.calls, [['openExplore', undefined]]);

    await log.showEvent('333mbf');
    await log.add(1, 3_000_000, 0, { mb: [8, 9] });
    await log.add(1, 3_100_000, 0, { mb: [7, 9] });
    assert.equal(explore.hidden, true, 'Multi-Blind');
  });

  test('pointing at a value in the statistics table, or focusing it, marks its solves on the chart until the pointer or focus leaves', async () => {
    const log = await openLog({ withStats: true });
    // Solves 0-5. Best single: 9.00 (1). Best mo3: 10.67 (1-3). Best ao5: 11.67 (0-4).
    for (const t of [12000, 9000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    log.takeHighlights();

    pointTo(log.statButton('ao5:current'));
    pointTo(log.statButton('single:best'));
    pointTo(log.statButton('mo3:best'));
    pointTo(log.statsPanel.querySelector('thead')); // off the values
    pointTo(log.statButton('single:current'), 'touch'); // a tap opens the solve at once
    pointTo(null, 'touch');
    assert.deepEqual(log.takeHighlights(), [{ from: 1, to: 5 }, { from: 1, to: 1 }, { from: 1, to: 3 }, null]);

    log.statButton('ao5:best').focus();
    log.statButton('ao5:best').blur();
    assert.deepEqual(log.takeHighlights(), [{ from: 0, to: 4 }, null]);

    // The chart forgets its marks when the data changes: each render sends the mark again,
    // for the solves the value stands for now, and null once the value is gone.
    pointTo(log.statButton('ao5:current'));
    await log.removeNewest();
    await log.removeNewest(); // 4 solves: no ao5 any more
    assert.deepEqual(log.takeHighlights(), [{ from: 1, to: 5 }, { from: 0, to: 4 }, null]);
  });

  test('the quick stats under the timer show the two averages picked for the times list', async () => {
    const log = await openLog({ withStats: true });
    for (let i = 0; i < 12; i++) await log.add(1, 10000 + i * 100);
    assert.deepEqual(log.quickKeys(), ['ao5', 'ao12']);
    pick(log.columnMenus()[0], 'mo3');
    await settle();
    assert.deepEqual(log.quickKeys(), ['mo3', 'ao12']);
    press(log.quick.querySelector('button'));
    assert.deepEqual(log.calls, [['openAverage', 'mo3', 11]]);
  });

  // ---- the times list: average columns ----------------------------------------------------

  test("the average column headers are menus: a pick is shown in every row and saved for the event; picking the other column's average swaps the two", async () => {
    const log = await openLog();
    log.settings.set('statColumns', { 222: ['ao50', 'ao100'] }); // another event's columns
    for (let i = 0; i < 13; i++) await log.add(1, 10000 + ((i * 7) % 5) * 500);
    const [first, second] = log.columnMenus();
    assert.equal(first.getAttribute('aria-label'), 'First average column');
    assert.equal(second.getAttribute('aria-label'), 'Second average column');
    for (const menu of [first, second]) {
      assert.deepEqual(
        [...menu.children].map((option) => option.getAttribute('value')),
        ['mo3', 'ao5', 'ao12', 'ao50', 'ao100', 'ao1000'],
      );
    }
    assert.deepEqual(log.headers(), ['#Number', 'time', 'ao5 (menu)', 'ao12 (menu)']);
    const labels = (n) => log.row(n).averages.map((button) => button?.getAttribute('aria-label') ?? null);
    assert.match(labels(13)[0], /^ao5 of solves 9–13: \d+\.\d\d$/);

    pick(first, 'mo3');
    await settle();
    assert.deepEqual(log.settings.get('statColumns'), { 222: ['ao50', 'ao100'], 333: ['mo3', 'ao12'] });
    assert.deepEqual(log.headers(), ['#Number', 'time', 'mo3 (menu)', 'ao12 (menu)']);
    assert.equal(active(), first, 'the menu keeps focus');
    assert.match(labels(13)[0], /^mo3 of solves 11–13: /);
    assert.match(labels(13)[1], /^ao12 of solves 2–13: /);
    assert.deepEqual(labels(11).map(Boolean), [true, false], 'no ao12 before the 12th solve: an empty cell');
    assert.equal(log.row(11).cells[1].textContent, '');

    pick(second, 'mo3');
    await settle();
    assert.deepEqual(log.settings.get('statColumns'), { 222: ['ao50', 'ao100'], 333: ['ao12', 'mo3'] });
    assert.deepEqual(log.headers(), ['#Number', 'time', 'ao12 (menu)', 'mo3 (menu)']);
    assert.match(labels(13)[0], /^ao12 of solves 2–13: /);
    assert.match(labels(13)[1], /^mo3 of solves 11–13: /);
  });

  test('after a choice with the mouse or a finger, a menu hands the keyboard back to the page, like the header pickers; keyboard users keep their focus', async () => {
    const log = await openLog();
    for (let i = 0; i < 12; i++) await log.add(1, 10000 + i * 100);
    const body = globalThis.document.body;
    const pointerDown = (el) => el.dispatchEvent(new FakeEvent('pointerdown', { bubbles: true }));
    const menus = [log.sortMenu(), ...log.columnMenus()];
    const [sort, first, second] = menus;

    pointerDown(sort);
    pick(sort, 'oldest');
    assert.equal(active(), body, 'sort menu: the next Space goes to the page');
    pointerDown(first);
    pick(first, 'mo3');
    assert.equal(active(), body, 'column menu');
    await settle();
    assert.deepEqual(log.headers(), ['#Number', 'time', 'mo3 (menu)', 'ao12 (menu)']);

    second.focus();
    keyDown(second, 'ArrowDown');
    pick(second, 'ao50');
    assert.equal(active(), second, 'a keyboard choice keeps the focus');
    pointerDown(sort);
    keyDown(sort, 'ArrowDown'); // the menu was opened with the mouse, the choice made with keys
    pick(sort, 'fastest');
    assert.equal(active(), sort);
  });

  test('Multi-Blind shows its points instead of averages, without menus', async () => {
    const log = await openLog({ eventId: '333mbf' });
    await log.add(1, 3_000_000, 0, { mb: [8, 9] });
    assert.deepEqual(log.headers(), ['#Number', 'result', 'points']);
    assert.equal(log.columnMenus().length, 0);
    assert.equal(log.row(1).cells[0].textContent, '7');
  });

  test('an average in a row opens its breakdown, for the window that ends at that solve; a click elsewhere in the row opens the solve', async () => {
    const log = await openLog();
    for (const t of [12000, 11000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    const newest = log.row(6);
    assert.equal(newest.averages[0].getAttribute('aria-label'), 'ao5 of solves 2–6: 12.17');
    assert.equal(newest.averages[0].textContent, '12.17');
    assert.equal(newest.averages[1], null, 'no ao12 yet');
    assert.equal(newest.cells[1].textContent, '');
    assert.equal(log.row(4).averages[0], null, 'no ao5 before the 5th solve');

    press(newest.averages[0]);
    press(log.row(5).averages[0]);
    assert.deepEqual(log.calls, [['openAverage', 'ao5', 5], ['openAverage', 'ao5', 4]]);

    log.calls.length = 0;
    newest.tr.children[0].click(); // the # cell
    log.row(4).cells[0].click(); // an empty average cell
    press(newest.open);
    assert.deepEqual(log.calls, [['openSolve', newest.id], ['openSolve', log.row(4).id], ['openSolve', newest.id]]);
  });

  test('arrow keys move between the buttons of the list: Up and Down keep the column, Left and Right move along the row', async () => {
    const log = await openLog();
    for (const t of [12000, 11000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    log.row(6).open.focus();
    assert.equal(keyDown(active(), 'ArrowRight').defaultPrevented, true, 'the key is used');
    assert.equal(active(), log.row(6).averages[0]);
    keyDown(active(), 'ArrowDown');
    assert.equal(active(), log.row(5).averages[0], 'the same average, one row down');
    keyDown(active(), 'ArrowDown');
    assert.equal(active(), log.row(4).open, 'a row without that average: its result');
    keyDown(active(), 'ArrowUp');
    assert.equal(active(), log.row(5).open);
    assert.equal(keyDown(active(), 'ArrowLeft').defaultPrevented, false, 'nothing left of the result');
    assert.equal(active(), log.row(5).open);
    keyDown(active(), 'ArrowRight');
    assert.equal(keyDown(active(), 'ArrowRight').defaultPrevented, false, 'no second average yet');
    assert.equal(active(), log.row(5).averages[0]);
  });

  // ---- the times list: sorting ------------------------------------------------------------

  test('the sort menu orders the list: newest or oldest first, fastest first (DNFs last, ties newest first), or best average first (rows without one last)', async () => {
    const log = await openLog();
    // Solves 1-7: 12.00, DNF, 10.00, 11.00, 10.00, DNF, 9.50.
    // ao5 of solves 1-5: 11.00, of 2-6: DNF (two DNFs), of 3-7: 10.33.
    for (const [t, p] of [[12000, 0], [9000, -1], [10000, 0], [11000, 0], [10000, 0], [8000, -1], [9500, 0]]) {
      await log.add(1, t, p);
    }
    const menu = log.sortMenu();
    assert.equal(menu.getAttribute('aria-label'), 'Sort times');
    assert.deepEqual(log.sortChoices(), [
      'newest=Newest first',
      'oldest=Oldest first',
      'fastest=Fastest first',
      'stat:ao5=Best ao5 first',
      'stat:ao12=Best ao12 first',
    ]);
    assert.equal(log.sortShown(), 'Newest first');
    assert.deepEqual(log.numbers(), [7, 6, 5, 4, 3, 2, 1]);
    assert.equal(log.table().getAttribute('aria-label'), 'Times, newest first');

    const sortBy = (value) => {
      pick(menu, value);
      return log.numbers();
    };
    assert.deepEqual(sortBy('oldest'), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(log.table().getAttribute('aria-label'), 'Times, oldest first');
    assert.deepEqual(sortBy('fastest'), [7, 5, 3, 4, 1, 6, 2]);
    assert.deepEqual(sortBy('stat:ao5'), [7, 5, 6, 4, 3, 2, 1]);
    assert.equal(log.sortShown(), 'Best ao5 first');
    assert.equal(log.table().getAttribute('aria-label'), 'Times, best ao5 first');
    assert.deepEqual(
      log.rows().map((row) => row.result),
      ['9.50', '10.00', 'DNF', '11.00', '10.00', 'DNF', '12.00'],
      'each row keeps its own result',
    );
    assert.deepEqual(sortBy('stat:ao12'), [7, 6, 5, 4, 3, 2, 1], 'no ao12 yet: newest first');

    // An average still opens the window that ends at its own solve.
    sortBy('stat:ao5');
    press(log.row(5).averages[0]);
    assert.deepEqual(log.calls, [['openAverage', 'ao5', 4]]);
  });

  test('"Show more" follows the sort order', async () => {
    const log = await openLog();
    await log.importSolves(1, 150);
    const ev = app.getEvent('333');
    const values = log.view.solves().map((solve) => app.solveValue(solve, ev, 2));
    const fastest = values
      .map((_, i) => i)
      .sort((a, b) => values[a] - values[b] || b - a)
      .map((i) => i + 1);
    /** from, from ± 1, ..., to */
    const count = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => (from < to ? from + i : from - i));

    pick(log.sortMenu(), 'fastest');
    assert.deepEqual(log.numbers(), fastest.slice(0, 100));
    assert.equal(log.more().textContent, 'Show more (50 not shown)');
    press(log.more());
    assert.deepEqual(log.numbers(), fastest);
    assert.equal(log.more().hidden, true);

    pick(log.sortMenu(), 'oldest');
    assert.deepEqual(log.numbers(), count(1, 100), 'a new order starts at its first page');
    assert.equal(log.more().textContent, 'Show more (50 newer)');
    pick(log.sortMenu(), 'newest');
    assert.deepEqual(log.numbers(), count(150, 51));
    assert.equal(log.more().textContent, 'Show more (50 older)');
  });

  test('the sort is not saved: it stays through new solves, and is newest first again for another scope or event', async () => {
    const log = await openLog();
    for (const t of [12000, 11000, 13000]) await log.add(1, t);
    pick(log.sortMenu(), 'fastest');
    await log.add(1, 10500);
    assert.equal(log.sortMenu().value, 'fastest');
    assert.deepEqual(log.numbers(), [4, 2, 1, 3]);

    await log.showAll();
    assert.equal(log.sortMenu().value, 'newest');
    assert.equal(log.sortShown(), 'Newest first');
    assert.deepEqual(log.numbers(), [4, 3, 2, 1]);

    pick(log.sortMenu(), 'oldest');
    await log.showEvent('222');
    assert.equal(log.sortMenu().value, 'newest');
    assert.equal(log.table().getAttribute('aria-label'), 'Times, newest first');
  });

  test('sorting by an average that leaves the columns sorts by the one that took its place', async () => {
    const log = await openLog();
    for (let i = 0; i < 12; i++) await log.add(1, 10000 + i * 100);
    pick(log.sortMenu(), 'stat:ao12');
    const [first, second] = log.columnMenus();
    pick(second, 'ao50');
    await settle();
    assert.equal(log.sortShown(), 'Best ao50 first');
    assert.equal(log.table().getAttribute('aria-label'), 'Times, best ao50 first');
    assert.deepEqual(log.sortChoices().slice(3), ['stat:ao5=Best ao5 first', 'stat:ao50=Best ao50 first']);

    pick(first, 'ao50'); // swaps the columns: ao50 is still one of them
    await settle();
    assert.equal(log.sortMenu().value, 'stat:ao50');
    assert.deepEqual(log.sortChoices().slice(3), ['stat:ao50=Best ao50 first', 'stat:ao5=Best ao5 first']);
  });

  test('Multi-Blind sorts newest or oldest first, or by the best result', async () => {
    const log = await openLog({ eventId: '333mbf' });
    await log.add(1, 3_000_000, 0, { mb: [5, 6] }); // 4 points
    await log.add(1, 2_000_000, 0, { mb: [1, 4] }); // DNF
    await log.add(1, 3_300_000, 0, { mb: [7, 8] }); // 6 points in 55:00
    await log.add(1, 3_000_000, 0, { mb: [7, 8] }); // 6 points in 50:00
    assert.deepEqual(log.sortChoices(), ['newest=Newest first', 'oldest=Oldest first', 'best=Best first']);
    pick(log.sortMenu(), 'best');
    assert.deepEqual(log.numbers(), [4, 3, 1, 2]);
    assert.equal(log.table().getAttribute('aria-label'), 'Times, best first');
  });

  // ---- the times list: chart highlights -----------------------------------------------------

  test('pointing at a row, or focusing it, marks that solve on the chart, and an average its window; nothing stays marked', async () => {
    const log = await openLog();
    for (const t of [12000, 11000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    log.takeHighlights();

    pointTo(log.row(6).tr.children[0]); // the # cell of solve 6 (index 5)
    pointTo(log.row(6).averages[0]); // its ao5: solves 2-6
    pointTo(log.row(6).open.querySelector('.log-time')); // back on the row
    pointTo(log.row(5).cells[0]); // next to an average, in the row of solve 5
    pointTo(log.table().querySelector('thead')); // off the rows
    pointTo(log.row(6).tr, 'touch'); // a tap opens the solve at once
    pointTo(null, 'touch');
    assert.deepEqual(log.takeHighlights(), [{ from: 5, to: 5 }, { from: 1, to: 5 }, { from: 5, to: 5 }, { from: 4, to: 4 }, null]);

    log.row(5).open.focus();
    keyDown(active(), 'ArrowRight'); // its ao5: solves 1-5
    log.row(5).averages[0].blur();
    assert.deepEqual(log.takeHighlights(), [{ from: 4, to: 4 }, { from: 0, to: 4 }, null]);

    // The pointer wins over focus, and focus counts again once the pointer leaves.
    log.row(5).open.focus();
    pointTo(log.row(6).open);
    pointTo(null);
    log.row(5).open.blur();
    assert.deepEqual(log.takeHighlights(), [{ from: 4, to: 4 }, { from: 5, to: 5 }, { from: 4, to: 4 }, null]);
  });

  test('the focus a click leaves on a button marks nothing, also when a closing dialog gives it back', async () => {
    // The fake DOM has no :focus-visible, and the views then count every focus (as in an
    // old browser). A click's focus does not match it.
    const clickFocus = (el) => {
      const matches = el.matches.bind(el);
      el.matches = (selector) => selector !== ':focus-visible' && matches(selector);
      el.focus();
    };
    const log = await openLog({ withStats: true });
    for (const t of [12000, 11000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    const dialog = globalThis.document.createElement('button'); // stands in for a dialog's button
    globalThis.document.body.append(dialog);
    log.takeHighlights();

    for (const button of [log.row(6).averages[0], log.row(5).open, log.statButton('ao5:current')]) {
      clickFocus(button);
      button.click();
      dialog.focus(); // the dialog opens
      button.focus(); // and closes: the button gets its focus back
    }
    await log.add(1, 9000); // the views render again
    assert.deepEqual(log.takeHighlights(), []);
    assert.deepEqual(
      log.calls.map((call) => call[0]),
      ['openAverage', 'openSolve', 'openAverage'],
    );
  });

  test('after new data the list sends its mark again (the chart forgot it), and null when the marked row is gone', async () => {
    const log = await openLog();
    for (const t of [12000, 11000, 13000, 10000, 14000, 12500]) await log.add(1, t);
    pointTo(log.row(5).open);
    await log.add(1, 9000);
    assert.deepEqual(log.takeHighlights(), [{ from: 4, to: 4 }, { from: 4, to: 4 }]);

    pointTo(log.row(7).open);
    await log.removeNewest(); // the row under the pointer is gone, without a pointerout
    assert.deepEqual(log.takeHighlights(), [{ from: 6, to: 6 }, null]);
    await log.add(1, 9000);
    assert.deepEqual(log.takeHighlights(), [], 'nothing marked, nothing sent');
  });

  // ---- the average dialog -------------------------------------------------------------------

  test('the average dialog shows the best and worst result and the spread, and says which results are not counted', async () => {
    const avg = await averageApp({ results: [[12000], [9000, -1], [10000], [11000], [10000]] });
    const d = avg.open('ao5', 4);
    assert.equal(d.title(), 'Average of 5: 11.00');
    assert.match(d.summary(), /^Solves 1–5 · /);
    assert.equal(d.spread(), 'Best 10.00 · worst DNF · σ 1.00 · 1 DNF');
    assert.equal(d.dialog.el.querySelector('.avg-spread').querySelector('abbr')?.getAttribute('title'), 'standard deviation');
    assert.equal(d.note(), 'Results in parentheses are not counted (the best and the worst).');
    assert.deepEqual(d.trimmed(), [false, true, true, false, false]);
    assert.deepEqual(d.actions(), ['Show on chart', 'Copy', 'Close']);
    d.dialog.close();

    const dnf = (await averageApp({ results: [[12000], [9000, -1], [10000], [11000, -1], [10000]] })).open('ao5', 4);
    assert.equal(dnf.title(), 'Average of 5: DNF');
    assert.equal(dnf.spread(), 'Best 10.00 · worst DNF · 2 DNF', 'no spread for a DNF average');
    dnf.dialog.close();

    const mean = (await averageApp({ results: [[12000], [11000], [10000]] })).open('mo3', 2);
    assert.equal(mean.title(), 'Mean of 3: 11.00');
    assert.equal(mean.spread(), 'Best 10.00 · worst 12.00 · σ 1.00');
    assert.equal(mean.note(), null, 'a mean counts every result');
    mean.dialog.close();
  });

  test('the note names how many results are not counted', () => {
    const note = (which) => `Results in parentheses are not counted (${which}).`;
    assert.equal(app.trimNote(5), note('the best and the worst'));
    assert.equal(app.trimNote(12), note('the best and the worst'));
    assert.equal(app.trimNote(50), note('the 3 best and 3 worst'));
    assert.equal(app.trimNote(100), note('the 5 best and 5 worst'));
    assert.equal(app.trimNote(1000), note('the 50 best and 50 worst'));
  });

  test('"Show on chart" closes the dialog and opens Explore on the solves of the window', async () => {
    const avg = await averageApp({ results: Array.from({ length: 14 }, (_, i) => [10000 + i * 100]) });
    const d = avg.open('ao12', 13);
    press(d.action('Show on chart'));
    assert.equal(d.dialog.el.open, false);
    assert.deepEqual(avg.calls, [['openExplore', { window: { from: 2, to: 13 } }]]);
  });

  test('Copy still copies the breakdown and says so on its own button', async (t) => {
    const copied = [];
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async (text) => void copied.push(text) } },
      configurable: true,
      writable: true,
    });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, 'navigator', saved);
      else delete globalThis.navigator;
    });
    const d = (await averageApp({ results: [[12000], [11000], [13000], [10000], [14000]] })).open('ao5', 4);
    press(d.action('Copy'));
    await settle();
    assert.deepEqual(copied, ['ao5: 12.00\n\n1. 12.00   R U 0\n2. 11.00   R U 1\n3. 13.00   R U 2\n4. (10.00)   R U 3\n5. (14.00)   R U 4']);
    assert.deepEqual(d.actions(), ['Show on chart', 'Copied', 'Close']);
    d.dialog.close();
  });

  test('the dialog follows a penalty change: the value, the spread and the results in parentheses', async () => {
    const avg = await averageApp({ results: [[12000], [9000, -1], [10000], [11000], [10000]] });
    const d = avg.open('ao5', 4);
    await avg.store.update('avg-1', { p: 0 }); // the DNF becomes 9.00
    await settle();
    assert.equal(d.title(), 'Average of 5: 10.33');
    assert.equal(d.spread(), 'Best 9.00 · worst 12.00 · σ 0.58');
    assert.deepEqual(d.trimmed(), [true, true, false, false, false]);
    d.dialog.close();
  });

  test('an average of 1000 lists every solve, built once and without a listener per item', async () => {
    const results = Array.from({ length: 1000 }, (_, i) => [8000 + ((i * 6007) % 7000), i % 97 === 5 ? -1 : 0]);
    const avg = await averageApp({ results });
    const d = avg.open('ao1000', 999);
    const items = d.items();
    assert.equal(items.length, 1000);
    assert.equal(d.trimmed().filter(Boolean).length, 100);
    assert.equal(d.note(), 'Results in parentheses are not counted (the 50 best and 50 worst).');
    assert.match(d.spread(), /^Best 8\.\d\d · worst DNF · σ \d+\.\d\d · 11 DNF$/);
    assert.equal(
      items.reduce((sum, li) => sum + listenerCount(li), 0),
      0,
      'one listener on the list serves every item',
    );

    await avg.store.update('avg-500', { p: 2000 });
    await settle();
    assert.ok(
      d.items().every((li, i) => li === items[i]),
      'a change patches the items in place',
    );
    d.dialog.close();
  });
});

// ---- the stylesheets --------------------------------------------------------------------------

test('no :has() rule styles elements picked with * (any element): Chrome would restyle the whole page at each change in a dialog', () => {
  // With `body:has(> #timer-overlay:not([hidden])) :is(#toasts, #toasts *)`, Chrome restyled
  // every element of the page at each change inside the Explore dialog, whose tooltips change
  // on every frame: about 80 ms a frame with 2,100 rows in the times list.
  const anyElement = styleRules()
    .map((rule) => rule.selector)
    .filter((selector) => afterHas(selector).includes('*'));
  assert.deepEqual(anyElement, []);
});

/** The part of a selector after its last :has(...): the elements that :has() is a condition for. */
function afterHas(selector) {
  const at = selector.lastIndexOf(':has(');
  if (at === -1) return '';
  let depth = 0;
  for (let i = at + ':has'.length; i < selector.length; i++) {
    if (selector[i] === '(') depth++;
    else if (selector[i] === ')' && --depth === 0) return selector.slice(i + 1);
  }
  return '';
}

// ---- the app around the views ---------------------------------------------------------------

/** Settings kept in memory (a fresh, empty localStorage). */
function memorySettings() {
  const saved = new Map();
  return new app.Settings({
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
    removeItem: (key) => saved.delete(key),
  });
}

/**
 * The times list on a fresh store, with the view data and events wired as in js/main.js;
 * with `withStats`, the statistics panel and the quick stats too (the chart left out).
 * add() works like actions.addResult and remembers which solves got a personal-best toast
 * for 'single'. The views' calls of ctx.actions are kept in `calls`, and every 'highlight'
 * bus event in `highlights`.
 */
async function openLog({ eventId = '333', scope = 'session', withStats = false } = {}) {
  const doc = globalThis.document;
  // The views find their panels by id: one of each per page.
  assert.equal(doc.getElementById('log-panel'), null, 'one times list per test');
  const panel = doc.createElement('section');
  panel.id = 'log-panel';
  doc.body.append(panel);
  const statsPanel = withStats ? doc.createElement('section') : null;
  const quick = withStats ? doc.createElement('div') : null;
  if (withStats) {
    statsPanel.id = 'stats-panel';
    quick.id = 'quick-stats';
    doc.body.append(statsPanel, quick);
  }
  let clock = Date.UTC(2026, 10, 1, 12);
  const store = await app.openStore({ backend: new app.MemoryBackend(), now: () => (clock += 60_000) });
  const settings = memorySettings();
  settings.patch({ eventId, scope });
  let current = eventId; // the event shown (showEvent() changes it)
  let ev = app.getEvent(eventId);
  const bus = new app.Emitter();
  const state = { eventId, session: 1 };
  await store.loadEvent(eventId);

  let cache = null;
  const invalidate = () => {
    cache = null;
  };
  function ensureCache() {
    if (cache) return cache;
    const all = store.solves(current);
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
    if (changed !== current) return;
    invalidate();
    bus.emit('data', { eventId: changed });
  });
  settings.on('change', ({ key }) => {
    if (key !== 'decimals') return;
    invalidate();
    bus.emit('data', { eventId: current });
  });
  // What the views ask the app to do: ['openSolve', id], ['openAverage', key, endIndex] and
  // ['openExplore', options].
  const calls = [];
  const actions = {
    openSolve: (id) => calls.push(['openSolve', id]),
    openAverage: (key, endIndex) => calls.push(['openAverage', key, endIndex]),
    openExplore: (options) => calls.push(['openExplore', options]),
  };
  const highlights = []; // solves the chart is asked to mark: { from, to } or null
  bus.on('highlight', (range) => highlights.push(range));
  const ctx = { settings, store, bus, state, view, actions };
  app.mountLogView(ctx);
  if (withStats) app.mountStatsView(ctx, { mountChart: () => ({ destroy() {} }) });

  const singles = new Set(); // solves whose toast named 'single'
  const emitScope = async () => {
    invalidate();
    bus.emit('scope', { scope: settings.get('scope'), session: state.session });
    await settle();
  };
  const log = {
    panel,
    statsPanel,
    quick,
    store,
    settings,
    view,
    calls,
    highlights,
    table: () => panel.querySelector('table'),
    /** A new result (`fields`: more of the solve record, such as Multi-Blind's mb). */
    async add(session, t, p = 0, fields = {}) {
      const before = store.solves(current).slice();
      const solve = await store.add({ e: current, s: session, t, p, sc: '', ...fields });
      const pbs = app.personalBests(before, store.solves(current), ev, { decimals: settings.get('decimals') });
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
        return { id: `import-${start}-${i}`, e: current, s: session, t: 10000 + ((i * 7919) % 5000), p: 0, sc: '', d, u: d };
      });
      await store.importSolves(list);
      await settle();
    },
    /** Deletes the newest solve of the event. */
    async removeNewest() {
      await store.remove(store.solves(current).at(-1).id);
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
    /** Another event, as actions.setEvent shows it. */
    async showEvent(id) {
      await store.loadEvent(id);
      current = id;
      ev = app.getEvent(id);
      state.eventId = id;
      settings.set('eventId', id);
      invalidate();
      bus.emit('event', { eventId: id });
      await settle();
    },
    /** The 'highlight' events sent since the last call. */
    takeHighlights: () => highlights.splice(0),

    // ---- the times list's controls

    sortMenu: () => panel.querySelector('.log-sort'),
    /** What the sort menu shows: the label of its choice. */
    sortShown() {
      const menu = this.sortMenu();
      const face = menu.parentNode.querySelector('.log-menu-face').textContent;
      const option = [...menu.children].find((o) => o.getAttribute('value') === menu.value);
      assert.equal(face, option?.textContent, 'the sort menu shows its choice');
      return face;
    },
    /** The sort menu's choices, 'value=label'. */
    sortChoices() {
      return [...this.sortMenu().children].map((option) => `${option.getAttribute('value')}=${option.textContent}`);
    },
    /** The menus in the average column headers (none for Multi-Blind). */
    columnMenus: () => panel.querySelectorAll('.log-col-select'),
    /** The column headers: their text, or for a menu what it shows and " (menu)". */
    headers() {
      return this.table()
        .querySelector('thead')
        .querySelectorAll('th')
        .map((th) => {
          const menu = th.querySelector('select');
          if (!menu) return th.textContent;
          const face = th.querySelector('.log-menu-face').textContent;
          assert.equal(face, menu.value, 'the menu shows its choice');
          return `${face} (menu)`;
        });
    },
    more: () => panel.querySelector('.log-more'),
    /** The solve numbers of the rows shown, top to bottom. */
    numbers() {
      return this.rows().map((row) => Number(row.number));
    },
    /** The row of solve number `n`: its result button, its average cells and their buttons. */
    row(n) {
      const tr = panel.querySelectorAll('tr').find((el) => el.hasAttribute('data-id') && el.children[0].textContent === String(n));
      assert.ok(tr, `the row of solve ${n} is shown`);
      const cells = tr.querySelectorAll('.log-stat');
      return { tr, id: tr.dataset.id, open: tr.querySelector('.log-open'), cells, averages: cells.map((cell) => cell.querySelector('button')) };
    },

    // ---- the statistics panel and the quick stats

    /** The statistics table: [label, current, best] per row. */
    statsRows() {
      return [...statsPanel.querySelector('tbody').children].map((tr) => [...tr.children].map((cell) => cell.textContent));
    },
    /** The labels of the statistics table's rows, top to bottom. */
    statsLabels() {
      return this.statsRows().map((row) => row[0]);
    },
    /** A value button of the statistics table: 'ao5:current', 'single:best', ... */
    statButton: (key) => statsPanel.querySelector(`[data-focus-key="${key}"]`),
    /** The statistics named in the quick stats. */
    quickKeys: () => quick.querySelectorAll('.qs-key').map((el) => el.textContent),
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

/**
 * A store with one solve per [t, p] of `results` (ids 'avg-0', 'avg-1', ..., one minute
 * apart, scrambles 'R U 0', 'R U 1', ...), and open(key, endIndex) for the average dialog
 * over them. The dialog's calls of ctx.actions are kept in `calls`.
 */
async function averageApp({ eventId = '333', results }) {
  const store = await app.openStore({ backend: new app.MemoryBackend() });
  await store.loadEvent(eventId);
  const start = Date.UTC(2026, 10, 1, 12);
  await store.importSolves(
    results.map(([t, p = 0], i) => {
      const d = start + i * 60_000;
      return { id: `avg-${i}`, e: eventId, s: 1, t, p, sc: `R U ${i}`, d, u: d };
    }),
  );
  const bus = new app.Emitter();
  store.on('change', ({ eventId: changed }) => {
    if (changed === eventId) bus.emit('data', { eventId });
  });
  const calls = [];
  const ctx = {
    store,
    bus,
    settings: memorySettings(),
    state: { eventId, session: 1 },
    view: { event: () => app.getEvent(eventId), solves: () => store.solves(eventId) },
    actions: {
      openSolve: (id) => calls.push(['openSolve', id]),
      openExplore: (options) => calls.push(['openExplore', options]),
    },
  };
  return {
    store,
    calls,
    open(key, endIndex) {
      const dialog = app.openAverageDialog(ctx, key, endIndex);
      assert.ok(dialog, `the ${key} dialog opens`);
      const el = dialog.el;
      const footer = () => [...el.querySelector('.dlg-actions').children];
      return {
        dialog,
        title: () => el.querySelector('.dlg-title').textContent,
        summary: () => el.querySelector('.avg-summary').textContent,
        spread: () => el.querySelector('.avg-spread').textContent,
        note: () => el.querySelector('.avg-note')?.textContent ?? null,
        /** The footer buttons' labels. */
        actions: () => footer().map((button) => button.textContent),
        action: (label) => footer().find((button) => button.textContent === label),
        items: () => el.querySelectorAll('.avg-item'),
        /** Per solve of the window: whether it is shown in parentheses (not counted). */
        trimmed: () => el.querySelectorAll('.avg-item').map((li) => li.classList.contains('is-trimmed')),
      };
    },
  };
}

/** Event listeners on `node` and everything inside it. */
function listenerCount(node) {
  const own = [...node._listeners.values()].reduce((sum, list) => sum + list.length, 0);
  return node.childNodes.reduce((sum, child) => sum + listenerCount(child), own);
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
