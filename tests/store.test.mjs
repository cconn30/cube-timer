// Tests for js/store.js (DESIGN.md section 8). Most use MemoryBackend; the IndexedDB
// backend runs against a small in-process fake of the IndexedDB API (bottom of the helpers).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, MemoryBackend, requestPersistentStorage } from '../js/store.js';
import { EVENTS } from '../js/events.js';
import { sortSolves, tombstoneOf, MAX_EPOCH_MS } from '../js/sync/merge.js';
import { Emitter } from '../js/util/bus.js';

const NOV = Date.UTC(2026, 10, 15, 12, 0, 0); // 2026-11-15T12:00:00Z
const NOV_PATH = 'solves/333/2026-11.json';

/** A clock the test controls. */
function makeClock(start = NOV) {
  let t = start;
  const now = () => t;
  now.set = (value) => {
    t = value;
  };
  return now;
}

/** A store over a MemoryBackend with a fixed clock, `load` events loaded, and an event log. */
async function setup({ backend = new MemoryBackend(), now = makeClock(), load = ['333'] } = {}) {
  const store = await openStore({ backend, now });
  for (const eventId of load) await store.loadEvent(eventId);
  const events = [];
  store.on('change', (detail) => events.push(['change', detail]));
  store.on('dirty', (detail) => events.push(['dirty', detail]));
  return { store, backend, now, events };
}

/** Like setup(), plus one solve in a shard that is in sync with GitHub (sha 'sha1'). */
async function syncedSetup(options) {
  const ctx = await setup(options);
  const solve = await ctx.store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R U' });
  const shard = await ctx.store.readShard(NOV_PATH);
  await ctx.store.markPushed(NOV_PATH, 'sha1', shard.rev);
  ctx.events.length = 0;
  return { ...ctx, solve };
}

let seq = 0;
/** A valid solve record as another device or an export file would provide it (November 2026). */
function record(fields = {}) {
  seq++;
  const d = fields.d ?? NOV + seq * 1000;
  return { id: `r${String(seq).padStart(5, '0')}-remote`, e: '333', s: 1, t: 10000 + seq, p: 0, sc: "R U R' U'", d, u: d, ...fields };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * In-process fake of the parts of IndexedDB that IndexedDbBackend uses: open with upgrade,
 * object stores with a keyPath, one-field indexes, get / getAll / put, key ranges, unique
 * key cursors and transactions that apply their writes only when they complete.
 * `control` injects failures; closeAll() and versionChange() play the browser's part.
 */
function fakeIndexedDb() {
  const stores = new Map(); // name -> { keyPath, indexes: Map(name -> keyPath), rows: Map(key -> value) }
  const connections = new Set();
  const control = { opens: 0, failOpens: 0, failTransactions: 0 };
  let version = 0;
  const later = (fn) => setTimeout(fn, 0);
  const inRange = (query, key) =>
    query == null ? true : typeof query === 'object' ? key >= query.lower && key <= query.upper : key === query;
  const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

  function transaction(names, mode) {
    const queue = [];
    const writes = [];
    const tx = { oncomplete: null, onerror: null, onabort: null, error: null, aborted: false };
    const request = (compute) => {
      const req = { result: undefined, onsuccess: null };
      queue.push(() => {
        req.result = compute();
        req.onsuccess?.({ target: req });
      });
      return req;
    };
    tx.abort = () => {
      tx.aborted = true;
    };
    tx.objectStore = (name) => {
      if (!names.includes(name)) throw new DOMException(`${name} is not in this transaction`, 'NotFoundError');
      const store = stores.get(name);
      const entries = (keyPath) => [...store.rows.values()].map((row) => [row[keyPath], row]).sort(byKey);
      return {
        get: (key) => request(() => structuredClone(store.rows.get(key))),
        getAll: (query) =>
          request(() => entries(store.keyPath).filter(([k]) => inRange(query, k)).map(([, row]) => structuredClone(row))),
        put: (row) => {
          if (mode !== 'readwrite') throw new DOMException('read-only transaction', 'ReadOnlyError');
          writes.push([store, structuredClone(row)]);
          return request(() => row[store.keyPath]);
        },
        index: (indexName) => {
          const keyPath = store.indexes.get(indexName);
          return {
            getAll: (query) =>
              request(() => entries(keyPath).filter(([k]) => inRange(query, k)).map(([, row]) => structuredClone(row))),
            openKeyCursor: (query) => {
              const keys = [...new Set(entries(keyPath).map(([k]) => k))].filter((k) => inRange(query, k));
              const req = { result: null, onsuccess: null };
              let i = 0;
              const step = () => {
                req.result = i < keys.length ? { key: keys[i], continue: () => (i++, queue.push(step)) } : null;
                req.onsuccess?.({ target: req });
              };
              queue.push(step);
              return req;
            },
          };
        },
      };
    };
    later(() => {
      if (control.failTransactions > 0) {
        control.failTransactions--;
        tx.error = new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError');
        tx.onerror?.({ target: { error: tx.error } });
        tx.onabort?.();
        return;
      }
      while (queue.length > 0 && !tx.aborted) queue.shift()();
      if (tx.aborted) {
        tx.error ??= new DOMException('The transaction was aborted', 'AbortError');
        tx.onabort?.();
        return;
      }
      for (const [store, row] of writes) store.rows.set(row[store.keyPath], row);
      tx.oncomplete?.();
    });
    return tx;
  }

  function connection() {
    const db = {
      closed: false,
      onclose: null,
      onversionchange: null,
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore(name, { keyPath }) {
        const store = { keyPath, indexes: new Map(), rows: new Map() };
        stores.set(name, store);
        return { createIndex: (indexName, indexKeyPath) => store.indexes.set(indexName, indexKeyPath) };
      },
      transaction(names, mode) {
        if (db.closed) throw new DOMException('The database connection is closing.', 'InvalidStateError');
        return transaction([names].flat(), mode);
      },
      close() {
        db.closed = true;
        connections.delete(db);
      },
    };
    connections.add(db);
    return db;
  }

  const factory = {
    open(name, requestedVersion) {
      control.opens++;
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      later(() => {
        if (control.failOpens > 0) {
          control.failOpens--;
          req.error = new DOMException('The database could not be opened', 'UnknownError');
          req.onerror?.({ target: req, preventDefault() {} });
          return;
        }
        req.result = connection();
        if (requestedVersion > version) {
          req.onupgradeneeded?.({ oldVersion: version, newVersion: requestedVersion });
          version = requestedVersion;
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return {
    factory,
    IDBKeyRange: { bound: (lower, upper) => ({ lower, upper }) },
    stores,
    connections,
    control,
    /** The browser drops every connection (e.g. "Connection to Indexed Database server lost"). */
    closeAll() {
      for (const db of [...connections]) {
        db.closed = true;
        connections.delete(db);
        db.onclose?.();
      }
    },
    /** Another tab opens a newer database version. */
    versionChange() {
      for (const db of [...connections]) db.onversionchange?.({ oldVersion: 1, newVersion: 2 });
    },
  };
}

/** openStore() options that use `idb`, with no window or navigator (no persistence request). */
const idbOptions = (idb, extra = {}) => ({
  indexedDB: idb.factory,
  IDBKeyRange: idb.IDBKeyRange,
  window: null,
  navigator: null,
  now: makeClock(),
  ...extra,
});

describe('add()', () => {
  test('assigns id, d and u, stores a canonical frozen record, emits change then dirty', async () => {
    const { store, backend, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12345, p: 0, sc: "R U R'", c: '', mb: undefined });
    assert.match(solve.id, /^[0-9a-z]+-[0-9a-z]{10}$/);
    assert.deepEqual(Object.keys(solve), ['id', 'e', 's', 't', 'p', 'sc', 'd', 'u']);
    assert.deepEqual(solve, { id: solve.id, e: '333', s: 1, t: 12345, p: 0, sc: "R U R'", d: NOV, u: NOV });
    assert.ok(Object.isFrozen(solve));
    assert.deepEqual(store.solves('333'), [solve]);
    assert.equal(store.get(solve.id), solve);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'add', ids: [solve.id] }],
      ['dirty', { path: NOV_PATH }],
    ]);
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: null, dirty: true, rev: 1 }]);

    const reloaded = await openStore({ backend });
    await reloaded.loadEvent('333');
    assert.deepEqual(reloaded.solves('333'), [solve]);
    assert.deepEqual(await reloaded.shardMetas(), [{ path: NOV_PATH, sha: null, dirty: true, rev: 1 }]);
  });

  test('keeps an explicit date and the optional fields', async () => {
    const { store } = await setup({ load: ['333mbf'] });
    const d = Date.UTC(2026, 5, 1, 9, 30);
    const solve = await store.add({ e: '333mbf', s: 2, t: 3254000, p: 0, sc: 'R\nU', mb: [8, 9], m: 1200000, c: 'nice', d });
    assert.deepEqual(solve, { id: solve.id, e: '333mbf', s: 2, t: 3254000, p: 0, mb: [8, 9], m: 1200000, sc: 'R\nU', c: 'nice', d, u: d });
    assert.ok(Object.isFrozen(solve.mb));
    assert.deepEqual(await store.shardMetas(), [{ path: 'solves/333mbf/2026-06.json', sha: null, dirty: true, rev: 1 }]);
  });

  test('null optional fields mean "not given"; the caller\'s arrays are not aliased', async () => {
    const { store } = await setup({ load: ['333mbf'] });
    const plain = await store.add({ e: '333', s: 1, t: 5000, p: 0, sc: '', c: null, mb: null, m: null, d: null });
    assert.deepEqual(plain, { id: plain.id, e: '333', s: 1, t: 5000, p: 0, sc: '', d: NOV, u: NOV });
    const mb = [3, 4];
    const multi = await store.add({ e: '333mbf', s: 1, t: 900000, p: 0, sc: 'R', mb });
    mb[0] = 0;
    assert.deepEqual(multi.mb, [3, 4]);
    await assert.rejects(store.add({ e: '333', s: 1, t: null, p: 0, sc: '' }), /invalid t: null/);
  });

  test('rejects invalid input with a descriptive error and writes nothing', async () => {
    const { store, events } = await setup();
    const base = { e: '333', s: 1, t: 1000, p: 0, sc: '' };
    await assert.rejects(store.add({ ...base, s: 0 }), /invalid s: 0/);
    await assert.rejects(store.add({ ...base, s: 1.5 }), /invalid s: 1\.5/);
    await assert.rejects(store.add({ ...base, p: 1000 }), /invalid p: 1000/);
    await assert.rejects(store.add({ ...base, t: -5 }), /invalid t: -5/);
    await assert.rejects(store.add({ ...base, t: Number.NaN }), /invalid t: NaN/);
    await assert.rejects(store.add({ ...base, e: 'nope' }), /invalid e: "nope"/);
    await assert.rejects(store.add({ ...base, mb: [3, 2] }), /invalid mb: \[3,2\]/);
    await assert.rejects(store.add({ ...base, c: 42 }), /invalid c: 42/);
    await assert.rejects(store.add({ ...base, d: -1 }), /invalid d: -1/);
    await assert.rejects(store.add({ ...base, t: 2e10 }), /invalid t: 20000000000$/);
    await assert.rejects(store.add({ ...base, e: '333fm', t: 20000 }), /invalid t: 20000$/); // moves
    await assert.rejects(store.add({ e: '333', s: 1, t: 1000, p: 0 }), /missing field "sc"/);
    await assert.rejects(store.add({ ...base, id: 'mine' }), /field "id" is not accepted/);
    await assert.rejects(store.add({ ...base, u: 5 }), /field "u" is not accepted/);
    await assert.rejects(store.add({ ...base, x: 1 }), /field "x" is not accepted/);
    await assert.rejects(store.add(null), TypeError);
    assert.deepEqual(store.solves('333'), []);
    assert.deepEqual(await store.shardMetas(), []);
    assert.deepEqual(events, []);
  });

  test('works for an event that is not loaded: dirty, but no change event', async () => {
    const { store, events } = await setup();
    const solve = await store.add({ e: '222', s: 1, t: 3000, p: 0, sc: 'R U' });
    assert.equal(store.isLoaded('222'), false);
    assert.equal(store.get(solve.id), undefined);
    assert.deepEqual(events, [['dirty', { path: 'solves/222/2026-11.json' }]]);
    assert.equal((await store.counts())['222'], 1);
    await store.loadEvent('222');
    assert.deepEqual(store.solves('222'), [solve]);
  });
});

describe('update()', () => {
  test('applies the patch, sets u to now and emits update then dirty', async () => {
    const { store, now, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R' });
    events.length = 0;
    now.set(NOV + 5000);
    const edited = await store.update(solve.id, { p: 2000, c: 'nice', s: 2, t: 11990 });
    assert.deepEqual(edited, { ...solve, s: 2, t: 11990, p: 2000, c: 'nice', u: NOV + 5000 });
    assert.deepEqual(Object.keys(edited), ['id', 'e', 's', 't', 'p', 'sc', 'c', 'd', 'u']);
    assert.ok(Object.isFrozen(edited));
    assert.equal(store.get(solve.id), edited);
    assert.deepEqual(store.solves('333'), [edited]);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'update', ids: [solve.id] }],
      ['dirty', { path: NOV_PATH }],
    ]);
    assert.equal((await store.shardMetas())[0].rev, 2);
  });

  test('returns the stored solve without writing when nothing changes', async () => {
    const { store, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R' });
    events.length = 0;
    assert.equal(await store.update(solve.id, { p: 0 }), solve);
    assert.equal(await store.update(solve.id, { c: '' }), solve);
    assert.equal(await store.update(solve.id, { c: null, mb: null, t: undefined }), solve);
    assert.equal(await store.update(solve.id, {}), solve);
    assert.deepEqual(events, []);
    assert.equal((await store.shardMetas())[0].rev, 1);
  });

  test('u = old u + 1 when the clock is behind the record (skewed clock)', async () => {
    const { store, now } = await setup();
    const ahead = NOV + 10 * 86400000; // made on a device whose clock ran 10 days fast
    const solve = await store.add({ e: '333', s: 1, t: 9000, p: 0, sc: 'R', d: ahead });
    assert.equal(solve.u, ahead);
    now.set(NOV);
    assert.equal((await store.update(solve.id, { p: -1 })).u, ahead + 1);
    assert.equal(await store.remove(solve.id), true);
    const shard = await store.readShard(NOV_PATH);
    assert.deepEqual(shard.solves, [{ id: solve.id, e: '333', d: ahead, u: ahead + 2, x: 1 }]);
  });

  test('"" or null clears the comment, null clears mb, undefined is ignored', async () => {
    const { store } = await setup({ load: ['333mbf'] });
    const solve = await store.add({ e: '333mbf', s: 1, t: 600000, p: 0, sc: 'R', mb: [2, 3], c: 'first' });
    const a = await store.update(solve.id, { c: '' });
    assert.equal(Object.hasOwn(a, 'c'), false);
    const b = await store.update(solve.id, { c: 'again', mb: undefined });
    assert.deepEqual([b.c, b.mb], ['again', [2, 3]]);
    const c = await store.update(solve.id, { c: null, mb: null });
    assert.equal(Object.hasOwn(c, 'c'), false);
    assert.equal(Object.hasOwn(c, 'mb'), false);
  });

  test('rejects other fields, invalid results and missing or deleted solves', async () => {
    const { store, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R' });
    events.length = 0;
    await assert.rejects(store.update(solve.id, { d: 1 }), /field "d" cannot be changed/);
    await assert.rejects(store.update(solve.id, { sc: 'U' }), /field "sc" cannot be changed/);
    await assert.rejects(store.update(solve.id, { m: 5 }), /field "m" cannot be changed/);
    await assert.rejects(store.update(solve.id, { p: 5 }), /invalid p: 5/);
    await assert.rejects(store.update(solve.id, { s: null }), /invalid s: null/);
    await assert.rejects(store.update(solve.id, null), TypeError);
    await assert.rejects(store.update(undefined, { p: 0 }), TypeError);
    await assert.rejects(store.update('missing', { p: 0 }), /no such solve/);
    assert.deepEqual(events, []);
    assert.equal(store.get(solve.id), solve);
    await store.remove(solve.id);
    await assert.rejects(store.update(solve.id, { p: 2000 }), /no such solve/);
  });

  test('takes the patch as it was when update() was called', async () => {
    const { store } = await setup({ load: ['333mbf'] });
    const solve = await store.add({ e: '333mbf', s: 1, t: 600000, p: 0, sc: 'R', mb: [2, 3] });
    const patch = { mb: [3, 3], c: 'clean' };
    const pending = store.update(solve.id, patch);
    patch.mb[0] = 0;
    patch.c = 'changed later';
    const edited = await pending;
    assert.deepEqual([edited.mb, edited.c], [[3, 3], 'clean']);
  });

  test('works for an event that is not loaded', async () => {
    const backend = new MemoryBackend();
    const first = await openStore({ backend, now: makeClock() });
    const solve = await first.add({ e: '444', s: 1, t: 60000, p: 0, sc: 'Rw' });
    const { store, now, events } = await setup({ backend });
    now.set(NOV + 1);
    const edited = await store.update(solve.id, { p: 2000 });
    assert.equal(edited.p, 2000);
    assert.equal(edited.u, NOV + 1);
    assert.deepEqual(events, [['dirty', { path: 'solves/444/2026-11.json' }]]);
    assert.equal(await store.remove(solve.id), true);
    assert.equal((await store.counts())['444'], 0);
  });
});

describe('remove() and removeMany()', () => {
  test('remove() tombstones a solve and hides it from solves() and get()', async () => {
    const { store, now, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R' });
    events.length = 0;
    now.set(NOV + 60000);
    assert.equal(await store.remove(solve.id), true);
    assert.deepEqual(store.solves('333'), []);
    assert.equal(store.get(solve.id), undefined);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'remove', ids: [solve.id] }],
      ['dirty', { path: NOV_PATH }],
    ]);
    const shard = await store.readShard(NOV_PATH);
    assert.deepEqual(shard.solves, [{ id: solve.id, e: '333', d: NOV, u: NOV + 60000, x: 1 }]);
    assert.equal(shard.rev, 2);
  });

  test('remove() of an unknown or already deleted id returns false and writes nothing', async () => {
    const { store, events } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 12000, p: 0, sc: 'R' });
    await store.remove(solve.id);
    events.length = 0;
    assert.equal(await store.remove(solve.id), false);
    assert.equal(await store.remove('nope'), false);
    assert.deepEqual(events, []);
    assert.equal((await store.shardMetas())[0].rev, 2);
  });

  test('removeMany() deletes across shards in one commit and ignores unknown ids', async () => {
    const { store, backend, events } = await setup();
    const oct = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: 'R', d: Date.UTC(2026, 9, 10) });
    const nov1 = await store.add({ e: '333', s: 1, t: 2000, p: 0, sc: 'R' });
    const nov2 = await store.add({ e: '333', s: 2, t: 3000, p: 0, sc: 'R', d: NOV + 1 });
    events.length = 0;
    let commits = 0;
    const commit = backend.commit.bind(backend);
    backend.commit = (batch) => {
      commits++;
      return commit(batch);
    };
    assert.equal(await store.removeMany([nov1.id, 'nope', oct.id, nov1.id]), 2);
    assert.equal(commits, 1);
    assert.deepEqual(store.solves('333'), [nov2]);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'remove', ids: [nov1.id, oct.id] }],
      ['dirty', { path: NOV_PATH }],
      ['dirty', { path: 'solves/333/2026-10.json' }],
    ]);
    assert.equal(await store.removeMany([oct.id]), 0);
    assert.equal(await store.removeMany(new Set([nov2.id])), 1);
    await assert.rejects(store.removeMany(null), TypeError);
  });
});

describe('a solve whose u is at the limit (crafted data)', () => {
  test('deleting it writes a valid tombstone at the limit that pulls, reloads and imports respect', async () => {
    const backend = new MemoryBackend();
    const { store, now } = await setup({ backend });
    const planted = record({ u: MAX_EPOCH_MS });
    const nearly = record({ u: MAX_EPOCH_MS - 0.5 });
    await store.importSolves([planted, nearly]);
    assert.equal(await store.removeMany([planted.id, nearly.id]), 2);
    const shard = await store.readShard(NOV_PATH);
    assert.deepEqual(shard.solves, [tombstoneOf(planted, MAX_EPOCH_MS), tombstoneOf(nearly, MAX_EPOCH_MS)]);
    // A pulled file that still has the live copies does not bring them back, and the shard
    // stays dirty so that the next push spreads the deletions.
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [planted, nearly], 'sha2'), { changed: false, dirty: true });
    assert.deepEqual(store.solves('333'), []);
    const reloaded = await openStore({ backend, now });
    await reloaded.loadEvent('333');
    assert.deepEqual(reloaded.solves('333'), []);
    assert.deepEqual(await reloaded.importSolves([planted, nearly]), { added: 0, updated: 0, skipped: 2 });
    assert.deepEqual(reloaded.solves('333'), []);
  });

  test('an edit gets u up to the limit; at the limit it is refused with a clear message', async () => {
    const { store, events } = await setup();
    const nearly = record({ u: MAX_EPOCH_MS - 1 });
    const planted = record({ u: MAX_EPOCH_MS });
    await store.importSolves([nearly, planted]);
    events.length = 0;
    assert.equal((await store.update(nearly.id, { p: -1 })).u, MAX_EPOCH_MS);
    // A tie on u could lose to the original when syncing (the larger JSON wins), so an edit
    // that cannot get a later u is refused rather than silently undone later.
    const refused = { message: "This solve can't be edited because it says it was last changed in the year 9999. You can still delete it." };
    await assert.rejects(store.update(nearly.id, { p: 0 }), refused);
    await assert.rejects(store.update(planted.id, { c: 'nice' }), refused);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'update', ids: [nearly.id] }],
      ['dirty', { path: NOV_PATH }],
    ]);
    // A patch that changes nothing still succeeds, and deleting works.
    assert.equal(await store.update(planted.id, { p: 0 }), store.get(planted.id));
    assert.equal(await store.remove(planted.id), true);
  });
});

describe('solves() and sessions', () => {
  test('sorted by (d, id), without tombstones, cached until a change, frozen', async () => {
    const { store } = await setup();
    const at = (d, t) => store.add({ e: '333', s: 1, t, p: 0, sc: 'R', d });
    await at(NOV + 3000, 3);
    const a = await at(NOV + 1000, 1);
    const b = await at(NOV + 2000, 2);
    const list = store.solves('333');
    assert.deepEqual(list.map((s) => s.t), [1, 2, 3]);
    assert.equal(store.solves('333'), list);
    assert.ok(Object.isFrozen(list));
    assert.throws(() => list.push(a), TypeError);
    assert.throws(() => {
      list[0].t = 5;
    }, TypeError);
    await store.remove(b.id);
    const after = store.solves('333');
    assert.notEqual(after, list);
    assert.deepEqual(after.map((s) => s.t), [1, 3]);
    assert.deepEqual(list.map((s) => s.t), [1, 2, 3], 'arrays handed out earlier never change');
  });

  test('incremental cache updates match a full rebuild (ties ordered by id)', async () => {
    const { store, backend } = await setup();
    let state = 42;
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const ids = [];
    for (let i = 0; i < 300; i++) {
      const r = random();
      if (r < 0.6 || ids.length === 0) {
        // Few distinct dates, so many solves tie on d and are ordered by id.
        const d = NOV + Math.floor(random() * 40) * 1000;
        ids.push((await store.add({ e: '333', s: 1 + Math.floor(random() * 3), t: i, p: 0, sc: '', d })).id);
      } else if (r < 0.8) {
        await store.update(ids[Math.floor(random() * ids.length)], { t: i, s: 1 + Math.floor(random() * 4) }).catch(() => {});
      } else {
        await store.remove(ids[Math.floor(random() * ids.length)]);
      }
      store.solves('333'); // keep the cache warm so the next change patches it
      store.sessionNumbers('333');
    }
    const rebuilt = await openStore({ backend });
    await rebuilt.loadEvent('333');
    assert.ok(rebuilt.solves('333').length > 50);
    assert.deepEqual(store.solves('333'), rebuilt.solves('333'));
    assert.deepEqual(store.solves('333'), sortSolves(store.solves('333')));
    assert.deepEqual(store.sessionNumbers('333'), rebuilt.sessionNumbers('333'));
  });

  test('sessionNumbers() and latestSession()', async () => {
    const { store } = await setup();
    assert.deepEqual(store.sessionNumbers('333'), []);
    assert.equal(store.latestSession('333'), 1);
    const one = await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    const three = await store.add({ e: '333', s: 3, t: 2, p: 0, sc: '', d: NOV + 1 });
    await store.add({ e: '333', s: 1, t: 3, p: 0, sc: '', d: NOV + 2 });
    assert.deepEqual(store.sessionNumbers('333'), [1, 3]);
    assert.ok(Object.isFrozen(store.sessionNumbers('333')));
    assert.equal(store.latestSession('333'), 3);
    await store.update(one.id, { s: 7 });
    assert.deepEqual(store.sessionNumbers('333'), [1, 3, 7]);
    assert.equal(store.latestSession('333'), 7);
    await store.removeMany([one.id, three.id]);
    assert.deepEqual(store.sessionNumbers('333'), [1]);
    assert.equal(store.latestSession('333'), 1);
  });

  test('UI reads of an event that is not loaded throw a clear error', async () => {
    const { store } = await setup();
    for (const read of [() => store.solves('222'), () => store.sessionNumbers('222'), () => store.latestSession('222')]) {
      assert.throws(read, /not loaded: await store\.loadEvent\('222'\) first/);
    }
    await assert.rejects(store.loadEvent('444x'), /Unknown event/);
  });

  test('loadEvent() is idempotent and safe to race with writes', async () => {
    const backend = new MemoryBackend();
    const first = await openStore({ backend });
    await first.add({ e: '222', s: 1, t: 1, p: 0, sc: '', d: NOV });
    const store = await openStore({ backend });
    let reads = 0;
    const read = backend.getRecordsByPrefix.bind(backend);
    backend.getRecordsByPrefix = (prefix) => {
      reads++;
      return read(prefix);
    };
    await Promise.all([store.loadEvent('222'), store.loadEvent('222'), store.add({ e: '222', s: 1, t: 2, p: 0, sc: '', d: NOV + 1 })]);
    await store.loadEvent('222');
    assert.equal(reads, 1, 'concurrent and repeated loads share one read');
    assert.equal(store.isLoaded('222'), true);
    assert.equal(store.isLoaded('333'), false);
    assert.deepEqual(store.solves('222').map((s) => s.t), [1, 2]);
  });
});

describe('shards', () => {
  test('solves are filed by UTC month, boundaries included', async () => {
    const { store } = await setup();
    const lastMsOf2025 = Date.UTC(2025, 11, 31, 23, 59, 59, 999);
    const newYear = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
    const endOfJanuary = Date.UTC(2026, 0, 31, 23, 59, 59, 999);
    const firstOfFebruary = Date.UTC(2026, 1, 1);
    for (const d of [lastMsOf2025, newYear, endOfJanuary, firstOfFebruary]) {
      await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '', d });
    }
    const metas = await store.shardMetas();
    assert.deepEqual(metas.map((m) => [m.path, m.rev]), [
      ['solves/333/2025-12.json', 1],
      ['solves/333/2026-01.json', 2],
      ['solves/333/2026-02.json', 1],
    ]);
    const january = await store.readShard('solves/333/2026-01.json');
    assert.deepEqual(
      { ...january, solves: january.solves.map((s) => s.d) },
      { path: 'solves/333/2026-01.json', event: '333', month: '2026-01', solves: [newYear, endOfJanuary], sha: null, dirty: true, rev: 2 },
    );
  });

  test('readShard() returns null for unknown shards and rejects invalid paths', async () => {
    const { store } = await setup();
    assert.equal(await store.readShard('solves/333/2026-03.json'), null);
    await assert.rejects(store.readShard('solves/999/2026-03.json'), /Not a shard path/);
    await assert.rejects(store.readShard('README.md'), /Not a shard path/);
  });
});

describe('mergeRemote()', () => {
  test('remote newer: takes it, records the sha, stays clean, bumps rev; change event only', async () => {
    const { store, solve, events } = await syncedSetup();
    const remote = { ...solve, t: 11500, c: 'from my phone', u: solve.u + 100 };
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [remote], 'sha2'), { changed: true, dirty: false });
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha2', dirty: false, rev: 2 }]);
    assert.deepEqual(store.get(solve.id), remote);
    assert.deepEqual(store.solves('333'), [remote]);
    assert.deepEqual(events, [['change', { eventId: '333', kind: 'merge', ids: [solve.id] }]]);
  });

  test('local newer: keeps the local version, records the sha, shard dirty; no events', async () => {
    const { store, solve, now, events } = await syncedSetup();
    now.set(NOV + 5000);
    const local = await store.update(solve.id, { p: 2000 });
    const { rev } = await store.readShard(NOV_PATH);
    events.length = 0;
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [solve], 'sha2'), { changed: false, dirty: true });
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha2', dirty: true, rev }]);
    assert.equal(store.get(solve.id), local);
    assert.deepEqual(events, []);
  });

  test('equal (also when the remote copy is not canonical): only the sha is recorded', async () => {
    const { store, solve, backend, events } = await syncedSetup();
    const reordered = { u: solve.u, d: solve.d, sc: solve.sc, c: '', p: 0, t: solve.t, s: 1, e: '333', id: solve.id };
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [reordered], 'sha2'), { changed: false, dirty: false });
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha2', dirty: false, rev: 1 }]);
    let commits = 0;
    const commit = backend.commit.bind(backend);
    backend.commit = (batch) => {
      commits++;
      return commit(batch);
    };
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [reordered], 'sha2'), { changed: false, dirty: false });
    assert.equal(commits, 0, 'nothing to write when nothing changed');
    assert.deepEqual(events, []);
  });

  test('remote file gone ([] and sha null): local data kept, shard dirty for re-upload', async () => {
    const { store, solve, events } = await syncedSetup();
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [], null), { changed: false, dirty: true });
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: null, dirty: true, rev: 1 }]);
    assert.deepEqual(store.solves('333'), [solve]);
    assert.deepEqual(events, []);
  });

  test('unknown shards: no file stays unknown, an empty file is remembered by its sha', async () => {
    const { store, events } = await setup();
    assert.deepEqual(await store.mergeRemote('solves/444/2026-01.json', [], null), { changed: false, dirty: false });
    assert.deepEqual(await store.shardMetas(), []);
    assert.deepEqual(await store.mergeRemote('solves/444/2026-01.json', [], 'shaEmpty'), { changed: false, dirty: false });
    assert.deepEqual(await store.shardMetas(), [{ path: 'solves/444/2026-01.json', sha: 'shaEmpty', dirty: false, rev: 0 }]);
    assert.deepEqual(events, []);
  });

  test('works for an event that is not loaded: stored, no events, visible after loadEvent()', async () => {
    const { store, events } = await setup();
    const path = 'solves/222/2026-11.json';
    const remote = [record({ e: '222' }), record({ e: '222' }), tombstoneOf(record({ e: '222' }), NOV + 99)];
    assert.deepEqual(await store.mergeRemote(path, remote, 'shaR'), { changed: true, dirty: false });
    assert.equal(store.isLoaded('222'), false);
    assert.deepEqual(events, []);
    assert.deepEqual(await store.shardMetas(), [{ path, sha: 'shaR', dirty: false, rev: 1 }]);
    assert.equal((await store.counts())['222'], 2);
    assert.equal((await store.readShard(path)).solves.length, 3);
    await store.loadEvent('222');
    assert.deepEqual(store.solves('222'), remote.slice(0, 2));
    // Merging the same file again changes nothing.
    assert.deepEqual(await store.mergeRemote(path, remote, 'shaR'), { changed: false, dirty: false });
    assert.deepEqual(events, []);
  });

  test('remote deletions remove live solves; a tombstone for an unknown solve changes no live data', async () => {
    const { store, solve, events } = await syncedSetup();
    const stranger = tombstoneOf(record(), NOV + 1);
    const deleted = tombstoneOf(solve, solve.u + 1);
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [deleted, stranger], 'sha2'), { changed: true, dirty: false });
    assert.deepEqual(store.solves('333'), []);
    assert.equal(store.get(solve.id), undefined);
    assert.deepEqual(events, [['change', { eventId: '333', kind: 'merge', ids: [solve.id] }]]);
    events.length = 0;
    const another = tombstoneOf(record(), NOV + 2);
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [deleted, stranger, another], 'sha3'), { changed: true, dirty: false });
    assert.deepEqual(events, []);
    assert.equal((await store.readShard(NOV_PATH)).solves.length, 3);
  });

  test('newer on both sides: merged content kept, changed and dirty', async () => {
    const { store, now, events } = await setup();
    const a = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: '' });
    const b = await store.add({ e: '333', s: 1, t: 2000, p: 0, sc: '', d: NOV + 1 });
    await store.markPushed(NOV_PATH, 'sha1', 2);
    now.set(NOV + 9000);
    const bLocal = await store.update(b.id, { p: -1 });
    events.length = 0;
    const aRemote = { ...a, t: 999, u: NOV + 10000 };
    const c = record();
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [aRemote, b, c], 'sha2'), { changed: true, dirty: true });
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha2', dirty: true, rev: 4 }]);
    assert.deepEqual(store.solves('333'), [aRemote, bLocal, c]);
    assert.deepEqual(events, [['change', { eventId: '333', kind: 'merge', ids: [a.id, c.id] }]]);
    const shard = await store.readShard(NOV_PATH);
    assert.deepEqual(shard.solves, [aRemote, bLocal, c]);
  });

  test('records filed under the wrong month move to their own shard', async () => {
    const { store, events } = await setup();
    const december = record({ d: Date.UTC(2026, 11, 3) });
    const november = record();
    assert.deepEqual(await store.mergeRemote(NOV_PATH, [november, december], 'sha1'), { changed: true, dirty: true });
    assert.deepEqual(await store.shardMetas(), [
      { path: NOV_PATH, sha: 'sha1', dirty: true, rev: 1 },
      { path: 'solves/333/2026-12.json', sha: null, dirty: true, rev: 1 },
    ]);
    assert.deepEqual((await store.readShard(NOV_PATH)).solves, [november]);
    assert.deepEqual((await store.readShard('solves/333/2026-12.json')).solves, [december]);
    assert.deepEqual(events, [['change', { eventId: '333', kind: 'merge', ids: [november.id, december.id] }]]);
  });

  test('invalid remote records are ignored and leave the shard dirty, so a push repairs the file', async () => {
    const { store } = await setup();
    const good = record();
    const result = await store.mergeRemote(NOV_PATH, [good, { id: 'broken', e: '333' }, record({ e: '222' })], 'sha1');
    assert.deepEqual(result, { changed: true, dirty: true });
    assert.deepEqual((await store.readShard(NOV_PATH)).solves, [good]);
  });

  test('rejects bad arguments', async () => {
    const { store } = await setup();
    await assert.rejects(store.mergeRemote('solves/333/2026-13.json', [], null), /Not a shard path/);
    await assert.rejects(store.mergeRemote(NOV_PATH, null, null), TypeError);
    await assert.rejects(store.mergeRemote(NOV_PATH, [], ''), TypeError);
    await assert.rejects(store.mergeRemote(NOV_PATH, [], undefined), TypeError);
  });
});

describe('markPushed()', () => {
  test('marks the shard clean when its rev still matches', async () => {
    const { store, events } = await setup();
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    events.length = 0;
    const shard = await store.readShard(NOV_PATH);
    await store.markPushed(NOV_PATH, 'sha1', shard.rev);
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha1', dirty: false, rev: 1 }]);
    assert.deepEqual(events, []);
  });

  test('a change made while the push was in flight keeps the shard dirty but records the sha', async () => {
    const { store, events } = await setup();
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    const shard = await store.readShard(NOV_PATH);
    await store.add({ e: '333', s: 1, t: 2, p: 0, sc: '', d: NOV + 1 });
    events.length = 0;
    await store.markPushed(NOV_PATH, 'sha1', shard.rev);
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: 'sha1', dirty: true, rev: 2 }]);
    assert.deepEqual(events, []);
  });

  test('ignores unknown shards and rejects bad arguments', async () => {
    const { store } = await setup();
    await store.markPushed('solves/222/2026-11.json', 'sha1', 1);
    assert.deepEqual(await store.shardMetas(), []);
    await assert.rejects(store.markPushed(NOV_PATH, '', 1), TypeError);
    await assert.rejects(store.markPushed(NOV_PATH, 'sha1', '1'), TypeError);
  });
});

describe('resetSyncState()', () => {
  test('forgets every sha and marks shards with records dirty; no events', async () => {
    const { store, events } = await setup();
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    await store.markPushed(NOV_PATH, 'sha1', 1);
    await store.mergeRemote('solves/222/2026-01.json', [], 'shaEmpty');
    events.length = 0;
    await store.resetSyncState();
    assert.deepEqual(await store.shardMetas(), [
      { path: 'solves/222/2026-01.json', sha: null, dirty: false, rev: 0 },
      { path: NOV_PATH, sha: null, dirty: true, rev: 2 },
    ]);
    assert.deepEqual(events, []);
    // A push to the previous repository that finishes late cannot mark the shard clean.
    await store.markPushed(NOV_PATH, 'sha-from-old-repo', 1);
    assert.deepEqual((await store.shardMetas())[1], { path: NOV_PATH, sha: 'sha-from-old-repo', dirty: true, rev: 2 });
  });
});

describe('importSolves()', () => {
  test('merges with last-writer-wins and is idempotent', async () => {
    const { store, events } = await setup();
    const a = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: '' });
    const b = await store.add({ e: '333', s: 1, t: 2000, p: 0, sc: '', d: NOV + 1 });
    events.length = 0;
    const aNewer = { ...a, t: 900, u: a.u + 50 };
    const bOlder = { ...b, t: 1, u: b.u - 1 };
    const c = record();
    const cOlderDuplicate = { ...c, t: 1, u: c.u - 1 };
    const input = [aNewer, bOlder, c, { id: 'broken' }, cOlderDuplicate, { ...b }, null];
    assert.deepEqual(await store.importSolves(input), { added: 1, updated: 1, skipped: 5 });
    assert.deepEqual(store.get(a.id), aNewer);
    assert.equal(store.get(b.id), b);
    assert.deepEqual(store.get(c.id), c);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'import', ids: [a.id, c.id] }],
      ['dirty', { path: NOV_PATH }],
    ]);
    const metas = await store.shardMetas();
    events.length = 0;
    assert.deepEqual(await store.importSolves(input), { added: 0, updated: 0, skipped: 7 });
    assert.deepEqual(events, []);
    assert.deepEqual(await store.shardMetas(), metas);
  });

  test('files solves of several events and months; unloaded events get no change event', async () => {
    const { store, events } = await setup();
    const list = [
      record({ e: '222', d: Date.UTC(2026, 0, 5) }),
      record({ e: '222', d: Date.UTC(2026, 1, 5) }),
      record({ e: '333' }),
      tombstoneOf(record({ e: '444' }), NOV + 5),
    ];
    // The deletion of a solve this device never had is stored but not counted as added.
    assert.deepEqual(await store.importSolves(list), { added: 3, updated: 0, skipped: 1 });
    assert.deepEqual(
      events.filter(([type]) => type === 'change'),
      [['change', { eventId: '333', kind: 'import', ids: [list[2].id] }]],
    );
    assert.deepEqual(events.filter(([type]) => type === 'dirty').map(([, detail]) => detail.path).sort(), [
      'solves/222/2026-01.json',
      'solves/222/2026-02.json',
      'solves/333/2026-11.json',
      'solves/444/2026-11.json',
    ]);
    const counts = await store.counts();
    assert.deepEqual([counts['222'], counts['333'], counts['444']], [2, 1, 0]);
  });

  test('a large import into a loaded event with a warm cache keeps solves() sorted', async () => {
    const { store } = await setup();
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    store.solves('333');
    const many = Array.from({ length: 200 }, (_, i) => record({ d: NOV - ((i * 7919) % 200) * 1000 - 1 }));
    assert.equal((await store.importSolves(many)).added, 200);
    const list = store.solves('333');
    assert.equal(list.length, 201);
    assert.deepEqual(list, sortSolves(list));
  });

  test('a newer record under another event moves the solve there (memory and shards follow)', async () => {
    const { store, events } = await setup({ load: ['333', '222'] });
    const solve = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: '' });
    events.length = 0;
    const moved = { ...solve, e: '222', u: solve.u + 1 };
    assert.deepEqual(await store.importSolves([moved]), { added: 0, updated: 1, skipped: 0 });
    assert.deepEqual(store.solves('333'), []);
    assert.deepEqual(store.solves('222'), [moved]);
    assert.deepEqual(store.get(solve.id), moved);
    assert.deepEqual(events, [
      ['change', { eventId: '333', kind: 'import', ids: [solve.id] }],
      ['change', { eventId: '222', kind: 'import', ids: [solve.id] }],
      ['dirty', { path: 'solves/222/2026-11.json' }],
      ['dirty', { path: NOV_PATH }],
    ]);
    assert.deepEqual((await store.readShard(NOV_PATH)).solves, []);
    assert.deepEqual((await store.readShard('solves/222/2026-11.json')).solves, [moved]);
  });

  test('rejects anything but an array', async () => {
    const { store } = await setup();
    await assert.rejects(store.importSolves({ solves: [] }), TypeError);
  });

  test('skips results no real attempt can reach', async () => {
    const { store, events } = await setup({ load: ['333', '333fm'] });
    const absurd = [record({ t: 5e18 }), record({ p: 5e18 }), record({ e: '333fm', t: 1e16 })];
    assert.deepEqual(await store.importSolves(absurd), { added: 0, updated: 0, skipped: 3 });
    assert.deepEqual([store.solves('333'), store.solves('333fm')], [[], []]);
    assert.deepEqual(events, []);
  });
});

describe('counts() and exportAll()', () => {
  test('cover loaded and unloaded events and only live solves', async () => {
    const backend = new MemoryBackend();
    const writer = await openStore({ backend, now: makeClock() });
    const x = await writer.add({ e: '333', s: 1, t: 1, p: 0, sc: '', d: NOV + 3 });
    const y = await writer.add({ e: '222', s: 1, t: 2, p: 0, sc: '', d: NOV + 1 });
    const z = await writer.add({ e: 'skewb', s: 1, t: 3, p: 0, sc: '', d: NOV + 2 });
    const gone = await writer.add({ e: '222', s: 1, t: 4, p: 0, sc: '', d: NOV });
    await writer.remove(gone.id);
    const { store } = await setup({ backend, load: ['333'] });
    const counts = await store.counts();
    assert.deepEqual(Object.keys(counts).sort(), EVENTS.map((ev) => ev.id).sort());
    assert.deepEqual(
      Object.entries(counts).filter(([, n]) => n > 0).sort(),
      [['222', 1], ['333', 1], ['skewb', 1]],
    );
    assert.deepEqual(await store.exportAll(), [y, z, x]);
    // A solve added to the loaded event shows up in both.
    await store.add({ e: '333', s: 1, t: 5, p: 0, sc: '', d: NOV + 4 });
    assert.equal((await store.counts())['333'], 2);
    assert.equal((await store.exportAll()).length, 4);
  });
});

describe('concurrency and failures', () => {
  test('concurrent add() calls lose nothing', async () => {
    const { store, backend } = await setup();
    const added = await Promise.all(
      Array.from({ length: 100 }, (_, i) => store.add({ e: '333', s: 1, t: i, p: 0, sc: '', d: NOV + i })),
    );
    assert.equal(new Set(added.map((s) => s.id)).size, 100);
    assert.deepEqual(store.solves('333').map((s) => s.t), Array.from({ length: 100 }, (_, i) => i));
    assert.deepEqual(await store.shardMetas(), [{ path: NOV_PATH, sha: null, dirty: true, rev: 100 }]);
    const reloaded = await openStore({ backend });
    await reloaded.loadEvent('333');
    assert.equal(reloaded.solves('333').length, 100);
  });

  test('concurrent edits of one solve apply in call order, each beating the previous one', async () => {
    const { store } = await setup();
    const solve = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: '' });
    const [first, second, third] = await Promise.all([
      store.update(solve.id, { p: 2000 }),
      store.update(solve.id, { c: 'x' }),
      store.update(solve.id, { p: -1 }),
    ]);
    assert.deepEqual([first.u, second.u, third.u], [solve.u + 1, solve.u + 2, solve.u + 3]);
    assert.deepEqual([store.get(solve.id).p, store.get(solve.id).c], [-1, 'x']);
  });

  test('a failed commit rejects and leaves memory, metas and storage untouched', async () => {
    class FlakyBackend extends MemoryBackend {
      failures = 0;
      async commit(batch) {
        if (this.failures > 0) {
          this.failures--;
          throw new Error('disk full');
        }
        return super.commit(batch);
      }
    }
    const backend = new FlakyBackend();
    const { store, events } = await setup({ backend });
    const solve = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: '' });
    const list = store.solves('333');
    const sessions = store.sessionNumbers('333');
    const metas = await store.shardMetas();
    events.length = 0;
    const attempts = [
      () => store.add({ e: '333', s: 2, t: 2000, p: 0, sc: '' }),
      () => store.update(solve.id, { p: 2000, s: 3 }),
      () => store.remove(solve.id),
      () => store.removeMany([solve.id]),
      () => store.importSolves([record(), { ...solve, t: 1, u: solve.u + 1 }]),
      () => store.mergeRemote(NOV_PATH, [record(), tombstoneOf(solve, solve.u + 1)], 'sha9'),
      () => store.markPushed(NOV_PATH, 'sha9', 1),
      () => store.resetSyncState(),
    ];
    for (const attempt of attempts) {
      backend.failures = 1;
      await assert.rejects(attempt(), /disk full/);
      assert.equal(store.solves('333'), list);
      assert.equal(store.sessionNumbers('333'), sessions);
      assert.equal(store.get(solve.id), solve);
      assert.deepEqual(await store.shardMetas(), metas);
    }
    assert.deepEqual(events, []);
    // The queue keeps working after failures, and none of them reached storage.
    const next = await store.add({ e: '333', s: 1, t: 3000, p: 0, sc: '', d: NOV + 1 });
    assert.deepEqual(store.solves('333'), [solve, next]);
    const reloaded = await openStore({ backend });
    await reloaded.loadEvent('333');
    assert.deepEqual(reloaded.solves('333'), [solve, next]);
    assert.deepEqual(await reloaded.shardMetas(), [{ path: NOV_PATH, sha: null, dirty: true, rev: 2 }]);
  });

  test("re-emits a backend's error event", async () => {
    class BreakableBackend extends MemoryBackend {
      #bus = new Emitter();
      on(type, fn) {
        return this.#bus.on(type, fn);
      }
      break(detail) {
        this.#bus.emit('error', detail);
      }
    }
    const backend = new BreakableBackend();
    const store = await openStore({ backend });
    const seen = [];
    store.on('error', (detail) => seen.push(detail));
    const detail = { message: 'Lost the connection', error: new Error('gone') };
    backend.break(detail);
    assert.deepEqual(seen, [detail]);
  });
});

describe('openStore() and the IndexedDB backend', () => {
  test('without IndexedDB it falls back to memory (persistent = false)', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const store = await openStore({ indexedDB: null, now: makeClock() });
    assert.equal(store.persistent, false);
    await store.loadEvent('333');
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    assert.equal(store.solves('333').length, 1);
    assert.equal(warn.mock.callCount(), 1);
  });

  test('a failing open also falls back to memory', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const idb = fakeIndexedDb();
    idb.control.failOpens = 1;
    const store = await openStore(idbOptions(idb));
    assert.equal(store.persistent, false);
  });

  test('a given backend is used as is', async () => {
    const custom = Object.assign(new MemoryBackend(), { persistent: true });
    assert.equal((await openStore({ backend: custom })).persistent, true);
    assert.equal((await openStore({ backend: new MemoryBackend() })).persistent, false);
  });

  test('keeps solves and shard metas in IndexedDB across a reload', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    assert.equal(store.persistent, true);
    assert.deepEqual([...idb.stores.keys()].sort(), ['kv', 'shards', 'solves']);
    assert.equal(idb.stores.get('solves').indexes.get('path'), 'path');
    await store.loadEvent('333');
    const a = await store.add({ e: '333', s: 1, t: 1000, p: 0, sc: 'R' });
    const b = await store.add({ e: '333', s: 2, t: 2000, p: 0, sc: 'U', d: Date.UTC(2026, 9, 1) });
    await store.update(a.id, { p: 2000 });
    await store.remove(b.id);
    await store.mergeRemote('solves/222/2026-11.json', [record({ e: '222' })], 'shaR');
    await store.markPushed(NOV_PATH, 'sha1', 2);
    assert.deepEqual(Object.keys(idb.stores.get('solves').rows.get(a.id)).sort(), ['id', 'path', 'solve']);

    const reloaded = await openStore(idbOptions(idb));
    await reloaded.loadEvent('333');
    assert.deepEqual(reloaded.solves('333'), store.solves('333'));
    assert.deepEqual(await reloaded.shardMetas(), await store.shardMetas());
    assert.deepEqual(await reloaded.counts(), await store.counts());
    assert.deepEqual(await reloaded.exportAll(), await store.exportAll());
    assert.deepEqual((await reloaded.readShard('solves/333/2026-10.json')).solves, [tombstoneOf(b, NOV)]);
    await reloaded.resetSyncState();
    assert.deepEqual((await reloaded.shardMetas()).map((m) => [m.path, m.sha, m.dirty]), [
      ['solves/222/2026-11.json', null, true],
      ['solves/333/2026-10.json', null, true],
      ['solves/333/2026-11.json', null, true],
    ]);
  });

  test('reopens once when the browser closes the connection', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    const errors = [];
    store.on('error', (detail) => errors.push(detail));
    idb.closeAll();
    await store.loadEvent('333');
    await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    assert.equal(idb.control.opens, 2);
    assert.equal(store.solves('333').length, 1);
    assert.deepEqual(errors, []);
  });

  test('emits error once when the connection cannot be reopened; later calls reject', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    const errors = [];
    store.on('error', (detail) => errors.push(detail));
    idb.control.failOpens = 1;
    idb.closeAll();
    await settle();
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Reload this page/);
    assert.ok(errors[0].error instanceof Error);
    await assert.rejects(store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' }), /Reload this page/);
    await assert.rejects(store.loadEvent('333'), /Reload this page/);
    assert.equal(errors.length, 1);
    assert.equal(idb.control.opens, 2, 'no further reopen attempts');
  });

  test('retries a transaction that lost its connection, once', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    await store.loadEvent('333');
    idb.control.failTransactions = 1;
    const solve = await store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' });
    assert.deepEqual(store.solves('333'), [solve]);
    assert.equal(idb.stores.get('solves').rows.size, 1);
    assert.equal(idb.control.opens, 2);
  });

  test('gives up and emits error when the retry fails as well', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    await store.loadEvent('333');
    const errors = [];
    store.on('error', (detail) => errors.push(detail));
    idb.control.failTransactions = 2;
    await assert.rejects(store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' }), /Reload this page/);
    assert.deepEqual(store.solves('333'), []);
    assert.equal(idb.stores.get('solves').rows.size, 0);
    assert.equal(errors.length, 1);
  });

  test('closes when another tab upgrades the database, and reports it', async () => {
    const idb = fakeIndexedDb();
    const store = await openStore(idbOptions(idb));
    const errors = [];
    store.on('error', (detail) => errors.push(detail));
    idb.versionChange();
    assert.equal(idb.connections.size, 0, 'the connection is released so the upgrade can proceed');
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /updated in another tab/);
    await assert.rejects(store.add({ e: '333', s: 1, t: 1, p: 0, sc: '' }), /updated in another tab/);
    await assert.rejects(store.loadEvent('333'), /updated in another tab/);
    assert.equal(idb.control.opens, 1, 'it does not reopen: that would block the upgrade');
  });

  test('asks for persistent storage only when running as an installed app', async () => {
    const calls = [];
    const navigator = {
      storage: {
        persisted: async () => false,
        persist: async () => {
          calls.push('persist');
          return true;
        },
      },
    };
    const installed = { matchMedia: (query) => ({ matches: query === '(display-mode: standalone)' }) };
    const browserTab = { matchMedia: () => ({ matches: false }) };
    await openStore(idbOptions(fakeIndexedDb(), { window: browserTab, navigator }));
    await settle();
    assert.deepEqual(calls, []);
    await openStore(idbOptions(fakeIndexedDb(), { window: installed, navigator }));
    await settle();
    assert.deepEqual(calls, ['persist']);
    // iOS Home Screen apps also report navigator.standalone.
    await openStore(idbOptions(fakeIndexedDb(), { window: browserTab, navigator: { ...navigator, standalone: true } }));
    await settle();
    assert.deepEqual(calls, ['persist', 'persist']);
    // A failing request never affects the store.
    const failing = { storage: { persist: async () => Promise.reject(new Error('denied')) } };
    const store = await openStore(idbOptions(fakeIndexedDb(), { window: installed, navigator: failing }));
    await settle();
    assert.equal(store.persistent, true);
  });

  test('requestPersistentStorage()', async () => {
    let asked = 0;
    const storage = (persisted, granted) => ({
      persisted: async () => persisted,
      persist: async () => {
        asked++;
        return granted;
      },
    });
    assert.equal(await requestPersistentStorage({ navigator: null }), null);
    assert.equal(await requestPersistentStorage({ navigator: {} }), null);
    assert.equal(await requestPersistentStorage({ navigator: { storage: storage(true, false) } }), true);
    assert.equal(asked, 0, 'not asked again once granted');
    assert.equal(await requestPersistentStorage({ navigator: { storage: storage(false, true) } }), true);
    assert.equal(await requestPersistentStorage({ navigator: { storage: storage(false, false) } }), false);
    const throwing = { persist: async () => Promise.reject(new Error('no')) };
    assert.equal(await requestPersistentStorage({ navigator: { storage: throwing } }), false);
  });
});

describe('performance', () => {
  test('20 000 solves: first build, cached reads and an add stay fast', async () => {
    const backend = new MemoryBackend();
    const writer = await openStore({ backend });
    const solves = Array.from({ length: 20000 }, (_, i) => {
      const d = NOV - (20000 - i) * 60000; // one per minute over the two weeks before NOV
      const id = `p${String(i).padStart(6, '0')}-perf`;
      return { id, e: '333', s: 1 + Math.floor(i / 1000), t: 8000 + (i % 5000), p: 0, sc: "R U R' U'", d, u: d };
    });
    assert.deepEqual(await writer.importSolves(solves), { added: 20000, updated: 0, skipped: 0 });

    const store = await openStore({ backend, now: makeClock(NOV + 1000) });
    await store.loadEvent('333');
    let t0 = performance.now();
    const list = store.solves('333');
    const firstBuild = performance.now() - t0;
    assert.equal(list.length, 20000);

    t0 = performance.now();
    for (let i = 0; i < 1000; i++) assert.equal(store.solves('333'), list);
    const cachedReads = performance.now() - t0;

    t0 = performance.now();
    await store.add({ e: '333', s: 21, t: 9000, p: 0, sc: '' });
    const after = store.solves('333');
    const addAndRead = performance.now() - t0;
    assert.equal(after.length, 20001);
    assert.equal(after[20000].t, 9000);
    assert.equal(store.latestSession('333'), 21);

    // Generous bounds: they catch accidental quadratic work, not slow machines.
    assert.ok(firstBuild < 1000, `first build took ${firstBuild.toFixed(1)} ms`);
    assert.ok(cachedReads < 50, `1000 cached reads took ${cachedReads.toFixed(1)} ms`);
    assert.ok(addAndRead < 250, `add + read took ${addAndRead.toFixed(1)} ms`);
  });
});
