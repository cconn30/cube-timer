// Multi-Blind cube counts in the solve dialog (js/ui/solve-dialog.js, DESIGN.md 11.4): a
// count the user changed survives re-renders, saves land in the order they were made, and
// the fields follow changes that arrive from another device. Runs the real dialog over a
// real Store (MemoryBackend) in the fake DOM; store writes can be held until a test lets
// them through, or made to fail.
import { describe, test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, typeInto, commit, leave } from './helpers/fake-dom.mjs';

const watchers = new Set(); // run after every task while settle() lets things run

/** Let promise chains, queued re-renders and store writes run, one task at a time. */
async function settle() {
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    for (const watcher of watchers) watcher();
  }
}

/** What `field` shows after every task from now on: what the user could see. */
function watchValue(field) {
  const seen = [];
  watchers.add(() => seen.push(field.value));
  return seen;
}

describe('Multi-Blind cube counts in the solve dialog', () => {
  let app;
  let restoreDom = () => {};

  before(async () => {
    // js/ui/icons.js needs a DOMParser while it loads.
    const restore = installFakeDom();
    try {
      const [dialog, store, bus, events] = await Promise.all([
        import('../js/ui/solve-dialog.js'),
        import('../js/store.js'),
        import('../js/util/bus.js'),
        import('../js/events.js'),
      ]);
      app = {
        openSolveDialog: dialog.openSolveDialog,
        openStore: store.openStore,
        MemoryBackend: store.MemoryBackend,
        Emitter: bus.Emitter,
        getEvent: events.getEvent,
      };
    } finally {
      restore();
    }
  });
  beforeEach(() => {
    restoreDom = installFakeDom();
  });
  afterEach(() => {
    watchers.clear();
    restoreDom();
  });

  /**
   * Opens the dialog for a Multi-Blind solve with counts `mb`. With `held`, every cube-count
   * write waits until release() lets it through, like a slow database.
   */
  async function openCubes(mb, { held = false } = {}) {
    let clock = Date.UTC(2026, 0, 1);
    const store = await app.openStore({ backend: new app.MemoryBackend(), now: () => (clock += 1000) });
    await store.loadEvent('333mbf');
    const solve = await store.add({ e: '333mbf', s: 1, sc: 'R U', t: 3_000_000, p: 0, mb });
    const bus = new app.Emitter();
    // As in js/main.js: a store change in the shown event re-renders the open dialog.
    store.on('change', ({ eventId }) => {
      if (eventId === '333mbf') bus.emit('data', { eventId });
    });
    const writes = []; // counts of every cube-count write the dialog started, in order
    const waiting = []; // releases of held writes
    const failing = new Set(); // indexes into `writes` that fail
    const ctx = {
      store: {
        get: (id) => store.get(id),
        solves: (eventId) => store.solves(eventId),
        async update(id, patch) {
          const n = writes.push([...patch.mb]) - 1;
          if (held) await new Promise((resolve) => waiting.push(resolve));
          if (failing.has(n)) throw new Error('disk full (test)');
          return store.update(id, patch);
        },
      },
      bus,
      state: { eventId: '333mbf' },
      settings: { get: (key) => (key === 'decimals' ? 2 : undefined), on: () => () => {} },
      view: { event: () => app.getEvent('333mbf'), solves: () => store.solves('333mbf') },
      actions: {
        setPenalty: (id, p) => store.update(id, { p }),
        setComment: (id, c) => store.update(id, { c }),
        deleteSolve: (id) => store.remove(id),
      },
    };
    const dialog = app.openSolveDialog(ctx, solve.id);
    const [solved, attempted] = dialog.el.querySelectorAll('input');
    return {
      dialog,
      solved,
      attempted,
      error: dialog.el.querySelector('.solve-cubes-error'),
      writes,
      /** The counts in the store. */
      get mb() {
        return [...store.get(solve.id).mb];
      },
      failWrite(n) {
        failing.add(n);
      },
      /** Lets the oldest held write through and waits for what follows from it. */
      async release() {
        const next = waiting.shift();
        assert.ok(next, 'no write is waiting');
        next();
        await settle();
      },
      /** Lets held writes through one at a time until none is left; `check` runs after each. */
      async releaseAll(check = () => {}) {
        while (waiting.length > 0) {
          await this.release();
          check();
        }
      },
      /** Another device changes the counts (a sync merge writes straight into the store). */
      async remote(next) {
        await store.update(solve.id, { mb: next });
        await settle();
      },
    };
  }

  const toastText = () => globalThis.document.getElementById('toasts')?.textContent ?? '';

  /** Every value in `shown` is `value`: after no task did the field show anything else. */
  function onlyShowed(shown, value) {
    assert.ok(shown.length > 0, 'the field was watched while things ran');
    const changes = shown.filter((v, i) => i === 0 || v !== shown[i - 1]);
    assert.deepEqual(
      changes.filter((v) => v !== value),
      [],
      `the field showed ${changes.join(', then ')}`,
    );
  }

  test('typed back to the saved count and left without a change: a remote edit shows, and the next save keeps it', async () => {
    const t = await openCubes([8, 9]);
    typeInto(t.attempted, '7');
    typeInto(t.attempted, '9');
    leave(t.attempted); // the value it had when the user went in: no 'change', nothing to save
    await settle();
    assert.deepEqual(t.writes, []);

    await t.remote([8, 10]); // another device sets Attempted to 10
    assert.equal(t.attempted.value, '10', 'the untouched field follows the store');

    typeInto(t.solved, '7');
    leave(t.solved);
    await settle();
    assert.deepEqual(t.mb, [7, 10], "the next save keeps the other device's Attempted");
  });

  test('a change and a change back while the first save is written: the last value is saved, without flicker', async () => {
    const t = await openCubes([8, 9], { held: true });
    typeInto(t.solved, '6');
    leave(t.solved);
    await settle();
    typeInto(t.solved, '8');
    const shown = watchValue(t.solved);
    leave(t.solved);
    await settle();
    assert.equal(t.solved.value, '8');

    await t.releaseAll(() => assert.equal(t.solved.value, '8', 'the field never shows an older count'));
    assert.deepEqual(t.mb, [8, 9]);
    assert.equal(t.solved.value, '8');
    onlyShowed(shown, '8');
  });

  test('Enter saves a count, then a change back and leaving the field: the last value is saved, without flicker', async () => {
    const t = await openCubes([8, 9], { held: true });
    typeInto(t.solved, '6');
    commit(t.solved); // Enter: saves 6, the user stays in the field
    await settle();
    typeInto(t.solved, '8');
    const shown = watchValue(t.solved);
    leave(t.solved);
    await settle();
    assert.equal(t.solved.value, '8');

    await t.releaseAll(() => assert.equal(t.solved.value, '8', 'the field never shows an older count'));
    assert.deepEqual(t.mb, [8, 9]);
    onlyShowed(shown, '8');
  });

  test('a remote edit that arrives while the user is in a field shows once they leave it without a change', async () => {
    const t = await openCubes([8, 9]);
    typeInto(t.solved, '7');
    typeInto(t.solved, '8');
    await t.remote([5, 9]); // another device sets Solved to 5
    assert.equal(t.solved.value, '8', 'the field the user is in is never overwritten');

    leave(t.solved); // back where it started: no 'change'
    await settle();
    assert.equal(t.solved.value, '5');

    typeInto(t.attempted, '10');
    leave(t.attempted);
    await settle();
    assert.deepEqual(t.mb, [5, 10], "the next save keeps the other device's Solved");
  });

  test('a count the user changed is kept when a change from another device re-renders the dialog', async () => {
    const t = await openCubes([8, 9]);
    typeInto(t.attempted, '7'); // 8 of 7 can't be saved: the error names Solved
    leave(t.attempted);
    await settle();
    assert.equal(t.solved.getAttribute('aria-invalid'), 'true');
    assert.equal(t.attempted.getAttribute('aria-invalid'), 'false');

    await t.remote([8, 12]); // a sync merge re-renders the dialog
    assert.equal(t.attempted.value, '7', "the user's change is not undone");

    typeInto(t.solved, '6');
    leave(t.solved);
    await settle();
    assert.deepEqual(t.mb, [6, 7], 'the counts the user entered');
  });

  test('a field typed back to the stored count while a save is written follows the store once that save is in', async () => {
    const t = await openCubes([8, 9], { held: true });
    typeInto(t.solved, '6');
    leave(t.solved);
    await settle();
    typeInto(t.attempted, '3');
    typeInto(t.attempted, '9'); // back to the stored count while [6, 9] is still being written
    leave(t.attempted);
    await t.releaseAll();
    assert.deepEqual(t.mb, [6, 9]);

    await t.remote([6, 14]);
    assert.equal(t.attempted.value, '14');
  });

  test('a remote edit that arrives before a save is in does not show in between: the field the user did not touch keeps the count being saved', async () => {
    const t = await openCubes([8, 9], { held: true });
    const shown = watchValue(t.solved);
    typeInto(t.attempted, '10');
    leave(t.attempted); // saves [8, 10]: Solved as the user saw it
    await settle();
    await t.remote([5, 9]); // another device sets Solved to 5 before that save is in
    assert.equal(t.solved.value, '8', 'Solved is part of the save being written');

    await t.releaseAll(() => assert.equal(t.solved.value, '8', 'the field never jumps to a count that is about to be replaced'));
    assert.deepEqual([t.solved.value, t.attempted.value], t.mb.map(String), 'the fields show what the store has');
    onlyShowed(shown, '8');
  });

  test('an error shows at once while a save is written, and the counts it names are not saved', async () => {
    const t = await openCubes([8, 9], { held: true });
    typeInto(t.solved, '6');
    leave(t.solved);
    await settle();
    typeInto(t.attempted, '1');
    leave(t.attempted);
    await settle();
    assert.equal(t.error.hidden, false, 'the error does not wait for the save before it');
    assert.equal(t.attempted.getAttribute('aria-invalid'), 'true');

    await t.releaseAll();
    assert.deepEqual(t.mb, [6, 9]);
    assert.equal(t.attempted.value, '1', 'the count with the error stays for the user to fix');
  });

  test('a count typed differently but equal to the stored one ("09") writes nothing', async () => {
    const t = await openCubes([8, 9]);
    typeInto(t.attempted, '09');
    leave(t.attempted); // 'change' fires: the text differs
    await settle();
    assert.deepEqual(t.writes, []);
    assert.deepEqual(t.mb, [8, 9]);
  });

  test('a failed save is reported and does not stop the saves after it', async (tc) => {
    tc.mock.method(console, 'error', () => {});
    // The toast's own timers would only keep the test process waiting.
    tc.mock.timers.enable({ apis: ['setTimeout'] });
    const t = await openCubes([8, 9], { held: true });
    t.failWrite(0);
    typeInto(t.solved, '6');
    leave(t.solved);
    await settle();
    typeInto(t.attempted, '10');
    leave(t.attempted);
    await settle();

    await t.releaseAll();
    assert.match(toastText(), /Could not save the cube counts\./);
    assert.deepEqual(t.mb, [6, 10]);
    assert.deepEqual([t.solved.value, t.attempted.value], ['6', '10']);
  });

  test('closing the dialog while saves are written: every one still lands, quietly', async (tc) => {
    const errors = tc.mock.method(console, 'error', () => {});
    const t = await openCubes([8, 9], { held: true });
    typeInto(t.solved, '6');
    leave(t.solved); // [6, 9] is being written
    await settle();
    typeInto(t.attempted, '10');
    leave(t.attempted); // [6, 10] waits for it
    await settle();
    t.dialog.close();
    await settle();
    assert.equal(t.dialog.el.isConnected, false);

    await t.releaseAll();
    assert.deepEqual(t.mb, [6, 10]);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(toastText(), '');
  });
});
