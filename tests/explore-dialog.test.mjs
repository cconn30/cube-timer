// The Explore dialog (js/ui/explore-dialog.js) and its Distribution chart (js/ui/histogram.js)
// on the fake DOM: where focus goes when the button that had it goes away, and which touches
// show a bar's tooltip. The pure parts are tested in tests/explore.test.mjs; the drawing
// itself needs a browser and is checked there.
//
// The fake DOM does not move focus when a dialog closes. closeLikeBrowser() does what a
// browser does: focus goes back to the element that had it before the dialog opened, if that
// element can still take it, and otherwise to the page itself (document.body).
import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, press, FakeEvent } from './helpers/fake-dom.mjs';

const DAY = Date.UTC(2026, 11, 1, 12);

/** 3x3x3 solves with these times, one a minute: ids s1, s2, ... */
function solvesOf(times) {
  return times.map((t, i) => {
    const d = DAY + i * 60_000;
    return { id: `s${i + 1}`, e: '333', s: 1, t, p: 0, sc: '', d, u: d };
  });
}

let app;
let restoreDom = () => {};
const saved = {};
const observers = new Set();
// What the chart and the histogram need from a browser beyond the fake DOM.
const STUBS = {
  ResizeObserver: class {
    constructor(callback) {
      this.callback = callback;
      observers.add(this);
    }
    observe() {}
    disconnect() {
      observers.delete(this);
    }
  },
  // The probe asks for one token at a time: black for --bg, a light gray for the rest.
  getComputedStyle: (el) => ({ color: el.style.color === 'var(--bg)' ? 'rgb(0, 0, 0)' : 'rgb(200, 200, 200)', fontFamily: 'system-ui' }),
  cancelAnimationFrame: (id) => clearTimeout(id),
  window: { devicePixelRatio: 1 },
};

before(async () => {
  // js/ui/icons.js needs a DOMParser while it loads: the fake DOM stays for the whole file.
  restoreDom = installFakeDom();
  for (const key of Object.keys(STUBS)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    globalThis[key] = STUBS[key];
  }
  // Every element can be a 400 x 200 canvas: a context that takes every call and draws nothing.
  const proto = globalThis.HTMLElement.prototype;
  proto.getContext = () =>
    new Proxy({ measureText: (text) => ({ width: String(text).length * 6 }) }, { get: (t, key) => (key in t ? t[key] : () => {}), set: () => true });
  proto.getBoundingClientRect = () => ({ left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200 });
  const [explore, histogram, dialog, settings, bus, stats, events] = await Promise.all([
    import('../js/ui/explore-dialog.js'),
    import('../js/ui/histogram.js'),
    import('../js/ui/dialog.js'),
    import('../js/settings.js'),
    import('../js/util/bus.js'),
    import('../js/stats.js'),
    import('../js/events.js'),
  ]);
  app = {
    openExploreDialog: explore.openExploreDialog,
    mountHistogram: histogram.mountHistogram,
    openDialog: dialog.openDialog,
    Settings: settings.Settings,
    Emitter: bus.Emitter,
    computeStats: stats.computeStats,
    getEvent: events.getEvent,
  };
});

after(() => {
  for (const [key, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  delete globalThis.HTMLElement.prototype.getContext;
  delete globalThis.HTMLElement.prototype.getBoundingClientRect;
  restoreDom();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Give every chart a size, as the ResizeObserver does once the page is laid out. */
function layOut() {
  for (const observer of observers) observer.callback([{ contentRect: { width: 400, height: 200 } }]);
}

const memorySettings = () => new app.Settings({ getItem: () => null, setItem() {}, removeItem() {} });

/** True when `el` or one of its ancestors is hidden: a browser cannot focus it then. */
function hiddenOnPage(el) {
  for (let node = el; node; node = node.parentNode) if (node.hidden) return true;
  return false;
}

/** Close `dialog` (from openDialog()) as a browser does; `opener` had focus before it opened. */
function closeLikeBrowser(dialog, opener) {
  if (opener.isConnected && !hiddenOnPage(opener)) opener.focus();
  else globalThis.document.activeElement.blur();
  dialog.close();
}

describe('the Explore dialog', () => {
  const handles = [];
  afterEach(() => {
    for (const handle of handles.splice(0)) handle.close();
    for (const el of globalThis.document.querySelectorAll('dialog')) el.close();
  });

  /**
   * Explore over solves with these times, wired like js/main.js. Opening a solve or an
   * average opens a stand-in dialog (`dialogs`) whose first button takes focus, as with
   * showModal(). remove() deletes a solve as the solve dialog's Delete button does.
   */
  async function openExplore(times, opts) {
    const ev = app.getEvent('333');
    const bus = new app.Emitter();
    let solves = solvesOf(times);
    let stats = app.computeStats(solves, ev, { decimals: 2 });
    const dialogs = [];
    const standIn = (title) => {
      const dialog = app.openDialog({ title, body: 'stands in for the real dialog' });
      dialog.el.querySelector('button').focus();
      dialogs.push(dialog);
    };
    const ctx = {
      settings: memorySettings(),
      bus,
      state: { session: 1 },
      view: { solves: () => solves, allSolves: () => solves, stats: () => stats, event: () => ev },
      actions: {
        openSolve: (id) => standIn(`Solve ${id}`),
        openAverage: (key, index) => standIn(`${key} ending at #${index + 1}`),
        openExplore() {},
        setScope() {},
      },
    };
    const handle = app.openExploreDialog(ctx, opts);
    handles.push(handle);
    layOut();
    await settle();
    const el = handle.el;
    return {
      ctx,
      el,
      dialogs,
      plot: el.querySelector('.chart-plot'),
      card: el.querySelector('.ex-card'),
      cardButton: (key) => el.querySelector('.ex-card').querySelector(`button[data-key="${key}"]`),
      tab: (label) => el.querySelectorAll('.ex-tab').find((tab) => tab.textContent === label),
      async remove(id) {
        solves = solves.filter((s) => s.id !== id);
        stats = app.computeStats(solves, ev, { decimals: 2 });
        bus.emit('data', { eventId: ev.id });
        await settle();
      },
    };
  }

  test('a solve dialog opened from the card gives focus back to its button, and to the chart when that solve was deleted', async () => {
    const x = await openExplore([12000, 11000, 13000, 10000, 14000, 12500], { index: 3 });
    assert.equal(x.card.hidden, false);
    const single = x.cardButton('single');

    press(single);
    assert.equal(x.dialogs.length, 1, 'the solve dialog opens');
    closeLikeBrowser(x.dialogs[0], single);
    assert.equal(globalThis.document.activeElement, single, 'back on the button that opened it');

    press(single);
    await x.remove('s4'); // Delete: the store sends 'data', and the card goes away
    assert.equal(x.card.hidden, true);
    closeLikeBrowser(x.dialogs[1], single); // then the solve dialog closes
    assert.equal(globalThis.document.activeElement, x.plot, 'focus stays in Explore, on the chart');
  });

  test('when the average dialog opened from the card closes before the solve dialog opened from it, focus still ends on the chart', async () => {
    const x = await openExplore([12000, 11000, 13000, 10000, 14000, 12500, 11500], { index: 5 });
    press(x.cardButton('ao5')); // the average dialog
    const [average] = x.dialogs;
    const item = globalThis.document.createElement('button'); // stands in for a solve of the average
    average.body.append(item);
    press(item);
    x.ctx.actions.openSolve('s6'); // as the average dialog does: the solve dialog, on top of it
    const solve = x.dialogs[1];
    const inSolve = globalThis.document.activeElement;
    assert.ok(solve.el.contains(inSolve));

    await x.remove('s6');
    average.close(); // its average is gone: the average dialog closes itself first
    assert.equal(globalThis.document.activeElement, inSolve, 'focus stays in the solve dialog, still open');
    closeLikeBrowser(solve, item); // then the solve dialog; the item went away with the average dialog
    assert.equal(globalThis.document.activeElement, x.plot);
  });

  test('a record deleted in the solve dialog opened from the Records list leaves focus on the Records tab', async () => {
    const x = await openExplore([12000, 11000, 13000, 10000, 14000], { tab: 'records' });
    const list = x.el.querySelector('.ex-records-list');
    const row = list.querySelector('button[data-index="3"]'); // 10.00, the best single
    assert.ok(row);
    press(row);
    await x.remove('s4');
    assert.equal(row.isConnected, false, 'that record is no longer in the list');
    closeLikeBrowser(x.dialogs[0], row);
    assert.equal(globalThis.document.activeElement, x.tab('Records'));
  });

  test('a card button that has focus when its solve goes away (a sync) hands focus to the chart', async () => {
    const x = await openExplore([12000, 11000, 13000, 10000, 14000], { index: 3 });
    x.cardButton('single').focus();
    await x.remove('s4');
    assert.equal(x.card.hidden, true);
    assert.equal(globalThis.document.activeElement, x.plot);
  });
});

describe('the Distribution chart', () => {
  const mounted = [];
  afterEach(() => {
    for (const histogram of mounted.splice(0)) histogram.destroy();
  });

  /** An event from the browser, with any extra fields. */
  function fire(el, type, fields = {}) {
    const event = Object.assign(new FakeEvent(type, { bubbles: true }), { pointerId: 1, isPrimary: true, button: 0, ...fields });
    el.dispatchEvent(event);
    return event;
  }

  test('a tap shows the tooltip of a bar and a second tap hides it; a finger that moves (scrolling the dialog) changes nothing', async () => {
    const container = globalThis.document.createElement('div');
    globalThis.document.body.append(container);
    const histogram = app.mountHistogram({ settings: memorySettings() }, container);
    mounted.push(histogram);
    const times = Array.from({ length: 60 }, (_, i) => 10000 + i * 100); // 10.0 to 15.9 s
    histogram.update({ values: times, ev: app.getEvent('333'), decimals: 2 });
    layOut();
    await settle();
    const plot = container.querySelector('.hist-plot');
    const tip = container.querySelector('.hist-tip');
    const touch = async (from, to, end = 'pointerup') => {
      fire(plot, 'pointerdown', { pointerType: 'touch', clientX: from[0], clientY: from[1] });
      fire(plot, end, { pointerType: 'touch', clientX: to[0], clientY: to[1] });
      await settle();
    };

    await touch([200, 100], [200, 160]); // a swipe up or down
    assert.equal(tip.hidden, true);
    await touch([200, 100], [200, 100], 'pointercancel'); // the browser took over to scroll
    assert.equal(tip.hidden, true);

    await touch([200, 100], [202, 101]); // a tap: a finger moves a little anyway
    assert.equal(tip.hidden, false);
    const shown = tip.textContent;
    assert.match(shown, /solves/);
    await touch([100, 100], [100, 40]); // a swipe elsewhere leaves it alone
    assert.equal(tip.hidden, false);
    assert.equal(tip.textContent, shown);

    await touch([200, 100], [200, 100]); // the same bar again
    assert.equal(tip.hidden, true);
  });
});
