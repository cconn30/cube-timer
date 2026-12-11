// Local solve storage (docs/DESIGN.md section 8).
//
// Two layers:
//   Store    the API the UI and the sync engine use. It owns every decision: validation,
//            the merge rule (via js/sync/merge.js), shard bookkeeping (sha / dirty / rev),
//            the in-memory model of loaded events, and the 'change' / 'dirty' / 'error' events.
//   backend  plain persistence behind a small interface (StoreBackend below) with a single
//            atomic write, commit(). IndexedDbBackend is used in browsers; MemoryBackend
//            serves tests and is the fallback when IndexedDB cannot be opened.
//
// Invariants:
//   - stored records are canonical (canonicalSolve) and valid (validateSolve);
//   - every record lives in exactly one shard, shardPathOf(record), and every shard that
//     holds records has a meta { path, sha, dirty, rev };
//   - mutations run one at a time through a promise queue and touch memory only after the
//     backend commit succeeded, so memory always mirrors what is stored;
//   - records handed out are deeply frozen: cached arrays are shared between callers, and
//     an accidental mutation throws instead of silently corrupting them.
//
// Nothing here touches indexedDB or navigator at import time; openStore() reads them (or
// injected stand-ins) only when it is called.

import { Emitter } from './util/bus.js';
import { newId } from './util/id.js';
import { EVENTS, isEventId } from './events.js';
import {
  MAX_EPOCH_MS,
  validateSolve,
  canonicalSolve,
  mergeSolves,
  sameSolves,
  tombstoneOf,
  isTombstone,
  shardPathOf,
  parseShardPath,
  sortSolves,
} from './sync/merge.js';

/**
 * A solve record (docs/DESIGN.md section 3.1). Deleted solves are tombstones:
 * { id, e, d, u, x: 1 }.
 * @typedef {object} Solve
 * @property {string} id
 * @property {string} e         event id
 * @property {number} [s]       session number (live solves)
 * @property {number} [t]       time in ms, or moves for Fewest Moves (live solves)
 * @property {number} [p]       penalty: 0, a multiple of 2000, or -1 for DNF (live solves)
 * @property {string} [sc]      scramble (live solves)
 * @property {string} [c]       comment
 * @property {number[]} [mb]    Multi-Blind [solved, attempted]
 * @property {number} [m]       memo split in ms
 * @property {number} d         when the attempt finished (epoch ms); decides the shard
 * @property {number} u         last modified (epoch ms); drives merging
 * @property {1} [x]            present on tombstones
 */

/**
 * Sync bookkeeping for one shard file (solves/<eventId>/<YYYY-MM>.json).
 * @typedef {object} ShardMeta
 * @property {string} path
 * @property {string|null} sha  blob sha of the file version last pulled or pushed; null if none
 * @property {boolean} dirty    the local content differs from that file version
 * @property {number} rev       increases with every change of the local content
 */

/**
 * One shard as returned by Store#readShard.
 * @typedef {object} ShardData
 * @property {string} path
 * @property {string} event
 * @property {string} month     "YYYY-MM"
 * @property {Solve[]} solves   every record, tombstones included, sorted by (d, id)
 * @property {string|null} sha
 * @property {boolean} dirty
 * @property {number} rev
 */

/**
 * Persistence used by the Store. A backend makes no decisions: it stores what it is given
 * and returns copies the caller may keep. Every method returns a Promise.
 *
 * @typedef {object} StoreBackend
 * @property {boolean} persistent  true when the data survives a page reload
 * @property {() => Promise<ShardMeta[]>} getShardMetas  every stored shard meta
 * @property {(path: string) => Promise<Solve[]>} getRecordsByPath  records stored under one shard path
 * @property {(prefix: string) => Promise<Solve[]>} getRecordsByPrefix
 *   records of every shard whose path starts with `prefix` (e.g. "solves/333/")
 * @property {(ids: string[]) => Promise<Array<Solve|undefined>>} getRecordsByIds
 *   records by solve id, aligned with `ids` (undefined where there is none)
 * @property {() => Promise<Solve[]>} getAllRecords
 * @property {() => Promise<string[]>} getRecordPaths  distinct shard paths holding at least one record
 * @property {(batch: { records: Array<{ path: string, solve: Solve }>, metas: ShardMeta[] }) => Promise<void>} commit
 *   Atomically upserts the records (keyed by solve id: a record whose path changed moves)
 *   and the metas (keyed by path). Either all of it is written or none of it is, in which
 *   case the promise rejects.
 * @property {(type: 'error', fn: (detail: { message: string, error: Error }) => void) => void} [on]
 *   Optional. A backend that can break while in use (IndexedDB) emits 'error' once when it
 *   becomes unusable; the Store re-emits it.
 */

// Fields add() accepts; id and u are assigned by the store.
const ADD_FIELDS = Object.freeze(['e', 's', 't', 'p', 'sc', 'c', 'mb', 'm', 'd']);
const REQUIRED_ADD_FIELDS = Object.freeze(['e', 's', 't', 'p', 'sc']);
// Optional add() fields, for which null means "none" (as undefined does).
const OPTIONAL_ADD_FIELDS = new Set(['c', 'mb', 'm', 'd']);
// Fields update() may change. d and e never change: they decide where a solve is stored.
const PATCH_FIELDS = Object.freeze(['t', 'p', 'c', 'mb', 's']);
// Optional fields that a patch value of null removes.
const CLEARABLE_FIELDS = new Set(['c', 'mb']);

// With more live-array edits than this, re-sorting once is cheaper than splicing each.
const MAX_INCREMENTAL_EDITS = 32;

// A minimal valid solve. Substituting one field at a time from a rejected record finds the
// field validateSolve() objects to, without duplicating its rules here.
const PROBE = Object.freeze({ id: 'probe', e: '333', s: 1, t: 0, p: 0, sc: '', d: 1, u: 1 });

const noop = () => {};

/** Freeze an object graph in place (records, their arrays, unknown nested fields). */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// The order of sortSolves() in merge.js (date, then id), for binary-search inserts.
function compareSolves(a, b) {
  return a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function insertionIndex(list, solve) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareSolves(list[mid], solve) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Copy of a frozen, sorted live list with `removedIds` dropped and `inserted` added in order. */
function patchLive(live, removedIds, inserted) {
  const list = removedIds.size > 0 ? live.filter((solve) => !removedIds.has(solve.id)) : live.slice();
  for (const solve of inserted) list.splice(insertionIndex(list, solve), 0, solve);
  return Object.freeze(list);
}

function liveOf(records) {
  const out = [];
  for (const record of records) if (!isTombstone(record)) out.push(record);
  return out;
}

const eventPrefix = (eventId) => `solves/${eventId}/`;

// Records compare equal when their canonical JSON is equal (the merge module's notion).
const contentKey = (solve) => JSON.stringify(canonicalSolve(solve));

function makeMeta(path, sha, dirty, rev) {
  return Object.freeze({ path, sha, dirty, rev });
}

function sameMeta(a, b) {
  return a.sha === b.sha && a.dirty === b.dirty && a.rev === b.rev;
}

/** A trustworthy meta from whatever the backend returned, or null for an unusable row. */
function normalizeMeta(raw) {
  if (!raw || typeof raw.path !== 'string' || !parseShardPath(raw.path)) return null;
  return makeMeta(
    raw.path,
    typeof raw.sha === 'string' && raw.sha !== '' ? raw.sha : null,
    raw.dirty === true,
    Number.isInteger(raw.rev) && raw.rev >= 0 ? raw.rev : 0,
  );
}

/**
 * Valid records of `eventId`, frozen. Stored data is validated before it is written, so a
 * failure means the database was edited by hand; such records are skipped, not shown.
 */
function validRecords(records, eventId) {
  const out = [];
  for (const record of records) {
    if (validateSolve(record, eventId)) out.push(deepFreeze(record));
  }
  if (out.length < records.length) {
    console.warn(`[store] ignored ${records.length - out.length} invalid stored record(s) of ${eventId}`);
  }
  return out;
}

/** Every shard path a set of writes touches: where each record lands and where it was. */
function touchedPaths(changes) {
  const paths = new Set();
  for (const { prev, next } of changes) {
    paths.add(shardPathOf(next));
    if (prev) paths.add(shardPathOf(prev));
  }
  return paths;
}

function describeValue(value) {
  try {
    return typeof value === 'string' || (typeof value === 'object' && value !== null)
      ? JSON.stringify(value)
      : String(value);
  } catch {
    return String(value);
  }
}

/**
 * The `u` an edit or deletion of `prev` gets: later than prev.u even when this device's clock
 * is behind, but never past the latest `u` validateSolve() accepts. Only a record already at
 * that limit gets its own u back.
 */
function bumpedU(prev, now) {
  return Math.min(MAX_EPOCH_MS, Math.max(now, prev.u + 1));
}

function invalidSolveError(action, solve) {
  // Probe with the solve's own event: the limits for t depend on it.
  const probe = isEventId(solve.e) ? { ...PROBE, e: solve.e } : PROBE;
  const field = Object.keys(solve).find((key) => !validateSolve({ ...probe, [key]: solve[key] }));
  const detail = field === undefined ? 'the record is not a valid solve' : `invalid ${field}: ${describeValue(solve[field])}`;
  return new Error(`Cannot ${action} solve: ${detail}`);
}

function assertPlainObject(value, message) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(message);
}

/** A new, validated, canonical solve from add() fields (see Store#add). */
function newSolveFrom(fields, now) {
  assertPlainObject(fields, 'add() expects an object of solve fields');
  const given = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!ADD_FIELDS.includes(key)) {
      throw new Error(`Cannot add solve: field "${key}" is not accepted (allowed: ${ADD_FIELDS.join(', ')})`);
    }
    if (value === undefined || (value === null && OPTIONAL_ADD_FIELDS.has(key))) continue;
    given[key] = value;
  }
  const missing = REQUIRED_ADD_FIELDS.find((key) => given[key] === undefined);
  if (missing) throw new Error(`Cannot add solve: missing field "${missing}"`);
  const d = given.d ?? now;
  const solve = canonicalSolve({ ...given, id: newId(), d, u: d });
  if (!validateSolve(solve)) throw invalidSolveError('add', solve);
  return solve;
}

/** A checked copy of an update() patch, taken when update() is called (it runs later). */
function copyPatch(patch) {
  assertPlainObject(patch, 'update() expects an object patch');
  const copy = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!PATCH_FIELDS.includes(key)) {
      throw new Error(`Cannot update solve: field "${key}" cannot be changed (allowed: ${PATCH_FIELDS.join(', ')})`);
    }
    copy[key] = Array.isArray(value) ? [...value] : value;
  }
  return copy;
}

/** `prev` with `patch` applied, canonical, u unchanged (see Store#update for the rules). */
function patchedSolve(prev, patch) {
  const next = { ...prev };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null && CLEARABLE_FIELDS.has(key)) delete next[key];
    else next[key] = value;
  }
  return canonicalSolve(next);
}

// ---------------------------------------------------------------------------------------
// Memory backend
// ---------------------------------------------------------------------------------------

/**
 * StoreBackend that keeps everything in memory (lost on reload). Used by tests and as the
 * fallback when IndexedDB is unavailable. Like IndexedDB it stores and returns structured
 * clones, so callers can never alias its data.
 * @implements {StoreBackend}
 */
export class MemoryBackend {
  /** Data held here does not survive a reload. */
  persistent = false;
  #rows = new Map(); // id -> { path, solve }
  #shards = new Map(); // path -> Map(id -> solve); only non-empty shards are kept
  #metas = new Map(); // path -> meta

  async getShardMetas() {
    return [...this.#metas.values()].map((meta) => ({ ...meta }));
  }

  async getRecordsByPath(path) {
    return [...(this.#shards.get(path)?.values() ?? [])].map((solve) => structuredClone(solve));
  }

  async getRecordsByPrefix(prefix) {
    const out = [];
    for (const [path, shard] of this.#shards) {
      if (!path.startsWith(prefix)) continue;
      for (const solve of shard.values()) out.push(structuredClone(solve));
    }
    return out;
  }

  async getRecordsByIds(ids) {
    return ids.map((id) => {
      const row = this.#rows.get(id);
      return row ? structuredClone(row.solve) : undefined;
    });
  }

  async getAllRecords() {
    return [...this.#rows.values()].map((row) => structuredClone(row.solve));
  }

  async getRecordPaths() {
    return [...this.#shards.keys()];
  }

  async commit({ records = [], metas = [] } = {}) {
    // Check and copy the whole batch before applying any of it: a bad batch must change
    // nothing, as an aborted IndexedDB transaction would.
    const rows = records.map((record) => {
      if (typeof record?.path !== 'string' || typeof record.solve?.id !== 'string') {
        throw new TypeError('MemoryBackend.commit: each record needs a path and a solve with an id');
      }
      return { path: record.path, solve: structuredClone(record.solve) };
    });
    const metaRows = metas.map((meta) => {
      if (typeof meta?.path !== 'string' || !Number.isInteger(meta.rev)) {
        throw new TypeError('MemoryBackend.commit: each shard meta needs a path and an integer rev');
      }
      return { path: meta.path, sha: meta.sha ?? null, dirty: meta.dirty === true, rev: meta.rev };
    });
    for (const row of rows) this.#put(row);
    for (const meta of metaRows) this.#metas.set(meta.path, meta);
  }

  #put(row) {
    const old = this.#rows.get(row.solve.id);
    if (old && old.path !== row.path) {
      const shard = this.#shards.get(old.path);
      shard.delete(row.solve.id);
      if (shard.size === 0) this.#shards.delete(old.path);
    }
    this.#rows.set(row.solve.id, row);
    let shard = this.#shards.get(row.path);
    if (!shard) this.#shards.set(row.path, (shard = new Map()));
    shard.set(row.solve.id, row.solve);
  }
}

// ---------------------------------------------------------------------------------------
// IndexedDB backend
// ---------------------------------------------------------------------------------------

const DB_NAME = 'cubetimer';
const DB_VERSION = 1;
// Some Safari versions never answer the first open() of a page; do not hang the app.
const OPEN_TIMEOUT_MS = 10000;
const VERSION_CHANGE_MESSAGE = 'The timer was updated in another tab. Reload this page to keep saving times.';
const LOST_MESSAGE = 'Lost the connection to the saved times. Reload this page to keep saving times.';

// Layout (DESIGN.md section 8): solves { id, path, solve } keyed by id with an index on
// path; shards { path, sha, dirty, rev } keyed by path; kv { k, ... } reserved for small
// app values, created now so that using it later needs no schema upgrade.
function createSchema(db) {
  if (!db.objectStoreNames.contains('solves')) {
    db.createObjectStore('solves', { keyPath: 'id' }).createIndex('path', 'path');
  }
  if (!db.objectStoreNames.contains('shards')) db.createObjectStore('shards', { keyPath: 'path' });
  if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
}

function openDatabase(factory, name) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => settle(reject, new Error('Timed out opening the local database')), OPEN_TIMEOUT_MS);
    let request;
    try {
      request = factory.open(name, DB_VERSION);
    } catch (err) {
      settle(reject, err);
      return;
    }
    request.onupgradeneeded = () => createSchema(request.result);
    request.onblocked = () => {
      // Another tab holds an older version open and has not released it. A tab running this
      // code closes on 'versionchange'; otherwise the timeout above ends the wait.
      console.warn('[store] waiting for another tab of the timer to close the database');
    };
    request.onsuccess = () => {
      if (settled) request.result.close(); // timed out meanwhile: nobody will use it
      else settle(resolve, request.result);
    };
    request.onerror = (event) => {
      event?.preventDefault?.();
      settle(reject, request.error ?? new Error('Could not open the local database'));
    };
  });
}

/**
 * Run `work(tx)` in a transaction. `work` issues the requests and may return a function
 * that produces the result; the promise settles only when the transaction has completed
 * (or aborted), never on an individual request's success.
 */
function runTransaction(db, storeNames, mode, work) {
  return new Promise((resolve, reject) => {
    const tx =
      mode === 'readwrite' ? db.transaction(storeNames, mode, { durability: 'strict' }) : db.transaction(storeNames, mode);
    let failure = null;
    let read = noop;
    tx.oncomplete = () => resolve(read());
    tx.onerror = (event) => {
      failure ??= event?.target?.error ?? tx.error;
    };
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('The local database transaction was aborted'));
    try {
      read = work(tx) ?? noop;
    } catch (err) {
      failure = err;
      try {
        tx.abort();
      } catch {
        // already finished; onabort or oncomplete reports the outcome
      }
    }
  });
}

const solveOfRow = (row) => row.solve;

const isConnectionError = (err) => err?.name === 'InvalidStateError' || err?.name === 'UnknownError';

/**
 * StoreBackend on IndexedDB (database "cubetimer", version 1). Create it with
 * IndexedDbBackend.open(), which rejects when IndexedDB is missing or cannot be opened.
 *
 * When the browser drops the connection it is reopened once; if that fails, or another tab
 * upgrades the database, the backend gives up: it emits 'error' { message, error } once and
 * every later call rejects with that message (the page has to be reloaded).
 * @implements {StoreBackend}
 */
export class IndexedDbBackend extends Emitter {
  persistent = true;
  #factory;
  #keyRange;
  #name;
  #db = null;
  #connecting = null;
  #opened = false; // a connection has been established at least once
  #failure = null; // set once the backend is unusable; every call rejects with it

  /**
   * @param {object} [options]
   * @param {IDBFactory} [options.indexedDB]      default: globalThis.indexedDB
   * @param {typeof IDBKeyRange} [options.IDBKeyRange]  default: globalThis.IDBKeyRange
   * @param {string} [options.name]               database name, default "cubetimer"
   */
  constructor({ indexedDB = globalThis.indexedDB, IDBKeyRange: keyRange = globalThis.IDBKeyRange, name = DB_NAME } = {}) {
    super();
    this.#factory = indexedDB;
    this.#keyRange = keyRange;
    this.#name = name;
  }

  /**
   * Open the database (creating it on first use) and resolve with a ready backend.
   * @param {ConstructorParameters<typeof IndexedDbBackend>[0]} [options]
   * @returns {Promise<IndexedDbBackend>}
   */
  static async open(options) {
    const backend = new IndexedDbBackend(options);
    if (typeof backend.#factory?.open !== 'function') throw new Error('IndexedDB is not available');
    if (typeof backend.#keyRange?.bound !== 'function') throw new Error('IDBKeyRange is not available');
    await backend.#connect();
    return backend;
  }

  /** Close the connection for good; later calls reject. Emits nothing. */
  close() {
    this.#failure ??= new Error('The local database was closed.');
    const db = this.#db;
    this.#db = null;
    db?.close();
  }

  getShardMetas() {
    return this.#run('shards', 'readonly', (tx) => {
      const request = tx.objectStore('shards').getAll();
      return () => request.result;
    });
  }

  getRecordsByPath(path) {
    return this.#run('solves', 'readonly', (tx) => {
      const request = tx.objectStore('solves').index('path').getAll(path);
      return () => request.result.map(solveOfRow);
    });
  }

  getRecordsByPrefix(prefix) {
    return this.#run('solves', 'readonly', (tx) => {
      const range = this.#keyRange.bound(prefix, `${prefix}\uffff`);
      const request = tx.objectStore('solves').index('path').getAll(range);
      return () => request.result.map(solveOfRow);
    });
  }

  async getRecordsByIds(ids) {
    if (ids.length === 0) return [];
    return this.#run('solves', 'readonly', (tx) => {
      const store = tx.objectStore('solves');
      const requests = ids.map((id) => store.get(id));
      return () => requests.map((request) => (request.result ? solveOfRow(request.result) : undefined));
    });
  }

  getAllRecords() {
    return this.#run('solves', 'readonly', (tx) => {
      const request = tx.objectStore('solves').getAll();
      return () => request.result.map(solveOfRow);
    });
  }

  getRecordPaths() {
    return this.#run('solves', 'readonly', (tx) => {
      const paths = [];
      // A key cursor over unique index keys visits each path once without loading records.
      const request = tx.objectStore('solves').index('path').openKeyCursor(null, 'nextunique');
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        paths.push(cursor.key);
        cursor.continue();
      };
      return () => paths;
    });
  }

  async commit({ records = [], metas = [] } = {}) {
    if (records.length === 0 && metas.length === 0) return;
    await this.#run(['solves', 'shards'], 'readwrite', (tx) => {
      const solves = tx.objectStore('solves');
      const shards = tx.objectStore('shards');
      for (const { path, solve } of records) solves.put({ id: solve.id, path, solve });
      for (const { path, sha, dirty, rev } of metas) shards.put({ path, sha, dirty, rev });
    });
  }

  #connect() {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#db) return Promise.resolve(this.#db);
    this.#connecting ??= openDatabase(this.#factory, this.#name)
      .then(
        (db) => this.#adopt(db),
        (err) => {
          // A failed first open is for openStore() to handle (it falls back to memory).
          // Failing to reopen a connection that used to work leaves only a reload.
          if (this.#opened) this.#fail(LOST_MESSAGE, err);
          throw this.#failure ?? err;
        },
      )
      .finally(() => {
        this.#connecting = null;
      });
    return this.#connecting;
  }

  #adopt(db) {
    if (this.#failure) {
      db.close(); // closed for good while this connection was being opened
      throw this.#failure;
    }
    this.#opened = true;
    db.onversionchange = () => {
      // A newer version of the app wants to upgrade the schema; holding on would block it.
      db.close();
      if (this.#db === db) this.#db = null;
      this.#fail(VERSION_CHANGE_MESSAGE);
    };
    db.onclose = () => {
      // Closed by the browser (iOS 17.4+ "Connection to Indexed Database server lost",
      // storage cleared): reopen once right away; #connect reports a failure.
      if (this.#db !== db) return;
      this.#db = null;
      this.#connect().catch(noop);
    };
    this.#db = db;
    return db;
  }

  /** Give up for good: later calls reject with `message`; 'error' lets the app offer a reload. */
  #fail(message, cause) {
    if (this.#failure) return;
    this.#failure = new Error(message, cause ? { cause } : undefined);
    this.#forget(this.#db);
    this.emit('error', { message, error: cause ?? this.#failure });
  }

  #forget(db) {
    if (!db || this.#db !== db) return;
    this.#db = null;
    try {
      db.close();
    } catch {
      // already closed
    }
  }

  async #run(storeNames, mode, work) {
    for (let attempt = 1; ; attempt++) {
      const db = await this.#connect();
      try {
        return await runTransaction(db, storeNames, mode, work);
      } catch (err) {
        if (this.#failure) throw this.#failure;
        if (!isConnectionError(err)) throw err;
        // Safari can lose the connection of a page that sat in the background without a
        // 'close' event. A failed transaction wrote nothing, so reopening and trying once
        // more is safe; failing again means the database is unusable.
        if (attempt > 1) {
          this.#fail(LOST_MESSAGE, err);
          throw this.#failure;
        }
        this.#forget(db);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------

/**
 * Solve storage for one page; create it with openStore().
 *
 * Events:
 *   'change' { eventId, kind, ids }  live solves of a LOADED event changed. kind is 'add',
 *            'update', 'remove', 'merge' or 'import'; ids are the solves whose live state
 *            changed (added, edited or deleted).
 *   'dirty'  { path }  a local edit or an import changed a shard, which now needs a push.
 *   'error'  { message, error }  local storage stopped working (the IndexedDB connection was
 *            lost and could not be reopened, or another tab upgraded the database). Every
 *            later read or write rejects; show `message` with a "Reload" button.
 *
 * Solves and arrays handed out are frozen; copy before editing. A page should open one
 * Store: writes made by another tab are not seen until that page reloads.
 */
class Store extends Emitter {
  #backend;
  #now;
  #metas = new Map(); // path -> frozen ShardMeta, for every known shard
  #events = new Map(); // eventId -> { byId: Map<id, Solve>, live: Solve[] | null, sessions: number[] | null }
  #loading = new Map(); // eventId -> pending loadEvent() promise
  #queue = Promise.resolve();

  /**
   * @param {StoreBackend} backend
   * @param {{ now?: () => number }} [options]
   */
  constructor(backend, { now = Date.now } = {}) {
    super();
    this.#backend = backend;
    this.#now = now;
    backend.on?.('error', (detail) => this.emit('error', detail));
  }

  /**
   * A store over `backend`, with the shard metas read.
   * @param {StoreBackend} backend
   * @param {{ now?: () => number }} [options]
   * @returns {Promise<Store>}
   */
  static async open(backend, options) {
    const store = new Store(backend, options);
    for (const raw of await backend.getShardMetas()) {
      const meta = normalizeMeta(raw);
      if (meta) store.#metas.set(meta.path, meta);
    }
    return store;
  }

  /** False when data only lives in memory and is lost on reload. */
  get persistent() {
    return this.#backend.persistent === true;
  }

  // ---- solves (UI-facing) ----

  /**
   * Load every record of an event into memory. Idempotent; concurrent calls share one load.
   * Must complete before solves(), sessionNumbers() or latestSession() is used for the event.
   * @param {string} eventId
   * @returns {Promise<void>}
   */
  async loadEvent(eventId) {
    if (!isEventId(eventId)) throw new Error(`Unknown event: ${eventId}`);
    if (this.#events.has(eventId)) return;
    let pending = this.#loading.get(eventId);
    if (!pending) {
      // Queued like a mutation: a write landing between reading the records and installing
      // them would otherwise be missing from the loaded copy.
      pending = this.#enqueue(async () => {
        if (this.#events.has(eventId)) return;
        const records = validRecords(await this.#backend.getRecordsByPrefix(eventPrefix(eventId)), eventId);
        this.#events.set(eventId, { byId: new Map(records.map((r) => [r.id, r])), live: null, sessions: null });
      });
      this.#loading.set(eventId, pending);
      const done = () => this.#loading.delete(eventId);
      pending.then(done, done);
    }
    return pending;
  }

  /** True once loadEvent(eventId) has completed. */
  isLoaded(eventId) {
    return this.#events.has(eventId);
  }

  /**
   * Live solves of a loaded event, sorted by (d, id). The array is cached and frozen: the
   * same object is returned until the event's data changes. Throws if not loaded.
   * @param {string} eventId
   * @returns {readonly Solve[]}
   */
  solves(eventId) {
    const cache = this.#loaded(eventId);
    cache.live ??= Object.freeze(sortSolves(liveOf(cache.byId.values())));
    return cache.live;
  }

  /**
   * A live solve by id; undefined if deleted, unknown, or its event is not loaded.
   * @param {string} id
   * @returns {Solve | undefined}
   */
  get(id) {
    const record = this.#memoryRecord(id);
    return record && !isTombstone(record) ? record : undefined;
  }

  /**
   * Distinct session numbers of a loaded event's live solves, ascending (cached, frozen).
   * Throws if the event is not loaded.
   * @param {string} eventId
   * @returns {readonly number[]}
   */
  sessionNumbers(eventId) {
    const cache = this.#loaded(eventId);
    if (!cache.sessions) {
      const numbers = new Set();
      for (const record of cache.byId.values()) if (!isTombstone(record)) numbers.add(record.s);
      cache.sessions = Object.freeze([...numbers].sort((a, b) => a - b));
    }
    return cache.sessions;
  }

  /**
   * Highest session number among a loaded event's live solves, or 1 when there are none.
   * Throws if the event is not loaded.
   * @param {string} eventId
   * @returns {number}
   */
  latestSession(eventId) {
    const numbers = this.sessionNumbers(eventId);
    return numbers.length > 0 ? numbers[numbers.length - 1] : 1;
  }

  /**
   * Save a new solve. Accepts only { e, s, t, p, sc, c?, mb?, m?, d? }; undefined values,
   * and null for the optional fields, mean "not given". Assigns id = newId(), d = now unless
   * given, and u = d. Works whether or not the event is loaded. Rejects with a descriptive
   * Error for invalid input.
   * @param {object} fields
   * @returns {Promise<Solve>} the stored, frozen record
   */
  async add(fields) {
    const solve = deepFreeze(newSolveFrom(fields, this.#now()));
    return this.#enqueue(async () => {
      await this.#write([{ prev: undefined, next: solve }], 'add');
      return solve;
    });
  }

  /**
   * Edit a live solve. `patch` may hold t, p, c, mb and s; undefined values are ignored,
   * c: '' or null removes the comment and mb: null removes mb. When nothing changes, the
   * stored record is returned and nothing is written; otherwise u = max(now, old u + 1),
   * capped at MAX_EPOCH_MS.
   * Rejects for other fields, an invalid result, or a missing or deleted solve, and for a
   * solve whose u already is MAX_EPOCH_MS (only crafted data has one): its edit would tie
   * with the original, and the merge rule could then bring the original back. It can still
   * be deleted.
   * @param {string} id
   * @param {{ t?: number, p?: number, c?: string|null, mb?: number[]|null, s?: number }} patch
   * @returns {Promise<Solve>}
   */
  async update(id, patch) {
    if (typeof id !== 'string') throw new TypeError('update() expects a solve id');
    const changes = copyPatch(patch);
    return this.#enqueue(async () => {
      const prev = (await this.#lookup([id])).get(id);
      if (!prev || isTombstone(prev)) throw new Error(`Cannot update solve ${id}: no such solve (it may have been deleted)`);
      const next = patchedSolve(prev, changes);
      if (contentKey(next) === contentKey(prev)) return prev;
      if (prev.u >= MAX_EPOCH_MS) {
        throw new Error("This solve can't be edited because it says it was last changed in the year 9999. You can still delete it.");
      }
      next.u = bumpedU(prev, this.#now());
      if (!validateSolve(next)) throw invalidSolveError('update', next);
      deepFreeze(next);
      await this.#write([{ prev, next }], 'update');
      return next;
    });
  }

  /**
   * Delete a solve: it becomes a tombstone, kept forever so that sync cannot resurrect it.
   * @param {string} id
   * @returns {Promise<boolean>} false when there was no live solve with that id
   */
  async remove(id) {
    return (await this.removeMany([id])) === 1;
  }

  /**
   * Delete several solves in one write (e.g. a whole session). Unknown and already deleted
   * ids are ignored. Each tombstone gets u = max(now, old u + 1), capped at MAX_EPOCH_MS: at
   * the cap it ties with the live version, and a deletion wins a tie (merge rule 2).
   * @param {Iterable<string>} ids
   * @returns {Promise<number>} how many solves were deleted
   */
  async removeMany(ids) {
    if (ids == null || typeof ids[Symbol.iterator] !== 'function') {
      throw new TypeError('removeMany() expects an array of solve ids');
    }
    const unique = [...new Set([...ids].filter((id) => typeof id === 'string'))];
    return this.#enqueue(async () => {
      const now = this.#now();
      const changes = [];
      for (const prev of (await this.#lookup(unique)).values()) {
        if (isTombstone(prev)) continue;
        changes.push({ prev, next: deepFreeze(tombstoneOf(prev, bumpedU(prev, now))) });
      }
      if (changes.length > 0) await this.#write(changes, 'remove');
      return changes.length;
    });
  }

  /**
   * Live solve count per event over all stored data, loaded or not.
   * @returns {Promise<Record<string, number>>} one key per event of js/events.js (0 when empty)
   */
  async counts() {
    return this.#enqueue(async () => {
      const lists = await Promise.all(EVENTS.map(({ id }) => this.#storedRecords(id)));
      const result = {};
      EVENTS.forEach(({ id }, i) => {
        result[id] = liveOf(lists[i]).length;
      });
      return result;
    });
  }

  /**
   * Every live solve of every event, loaded or not, sorted by (d, id). Records are frozen.
   * @returns {Promise<Solve[]>}
   */
  async exportAll() {
    return this.#enqueue(async () => {
      const lists = await Promise.all(EVENTS.map(({ id }) => this.#storedRecords(id)));
      return sortSolves(lists.flatMap((records) => liveOf(records)));
    });
  }

  /**
   * Merge solves (e.g. from an export file) into storage with the merge rule. Invalid
   * records are skipped; tombstones are accepted. Changed shards become dirty.
   * Counts: added = live solves not stored before; updated = stored records replaced by a
   * newer version; skipped = the rest (invalid, older, identical, a losing duplicate, or a
   * deletion of a solve this device never had, which is stored but adds nothing visible).
   * @param {object[]} solves
   * @returns {Promise<{ added: number, updated: number, skipped: number }>}
   */
  async importSolves(solves) {
    if (!Array.isArray(solves)) throw new TypeError('importSolves() expects an array of solves');
    return this.#enqueue(async () => {
      const incoming = [];
      for (const raw of solves) if (validateSolve(raw)) incoming.push(deepFreeze(canonicalSolve(raw)));
      const changes = await this.#plan(incoming);
      if (changes.length > 0) await this.#write(changes, 'import');
      const added = changes.filter((change) => !change.prev && change.next.x !== 1).length;
      const updated = changes.filter((change) => change.prev).length;
      return { added, updated, skipped: solves.length - added - updated };
    });
  }

  // ---- shards (sync-facing) ----

  /**
   * Metas of every known shard, sorted by path (frozen objects).
   * @returns {Promise<ShardMeta[]>}
   */
  async shardMetas() {
    return this.#enqueue(async () => [...this.#metas.values()].sort((a, b) => (a.path < b.path ? -1 : 1)));
  }

  /**
   * One shard with all its records (tombstones included), or null for an unknown shard.
   * Pass its rev to markPushed() after pushing exactly these records.
   * @param {string} path
   * @returns {Promise<ShardData | null>}
   */
  async readShard(path) {
    const shard = parseShardPath(path);
    if (!shard) throw new Error(`Not a shard path: ${path}`);
    return this.#enqueue(async () => {
      const meta = this.#metas.get(path);
      if (!meta) return null;
      const records = validRecords(await this.#backend.getRecordsByPath(path), shard.event);
      return {
        path,
        event: shard.event,
        month: shard.month,
        solves: sortSolves(records),
        sha: meta.sha,
        dirty: meta.dirty,
        rev: meta.rev,
      };
    });
  }

  /**
   * Merge a shard file pulled from GitHub: its parsed solves and blob sha ([] and null when
   * the file disappeared). Works whether or not the event is loaded. Afterwards the shard's
   * sha is `remoteSha`; it is dirty when the merged content differs from the remote file;
   * its rev moves on only if the local content changed. Emits 'change' (kind 'merge') for
   * loaded events whose live solves changed, and never 'dirty'.
   * Remote records filed under the wrong month move to their own shard (which becomes
   * dirty); invalid remote records are ignored and make this shard dirty, so that the next
   * push repairs the file.
   * @param {string} path
   * @param {object[]} remoteSolves
   * @param {string|null} remoteSha
   * @returns {Promise<{ changed: boolean, dirty: boolean }>} changed: local data changed
   */
  async mergeRemote(path, remoteSolves, remoteSha) {
    const shard = parseShardPath(path);
    if (!shard) throw new Error(`Not a shard path: ${path}`);
    if (!Array.isArray(remoteSolves)) throw new TypeError('mergeRemote() expects an array of solves');
    if (remoteSha !== null && (typeof remoteSha !== 'string' || remoteSha === '')) {
      throw new TypeError('mergeRemote() expects the blob sha of the remote file, or null');
    }
    return this.#enqueue(async () => {
      const remote = [];
      for (const raw of remoteSolves) if (validateSolve(raw, shard.event)) remote.push(deepFreeze(canonicalSolve(raw)));
      const local = validRecords(await this.#backend.getRecordsByPath(path), shard.event);
      const known = new Map(local.map((record) => [record.id, record]));
      const changes = await this.#plan(remote, known);

      // This shard's content once the changes are applied.
      const content = new Map(known);
      let touched = false;
      for (const { prev, next } of changes) {
        if (prev && shardPathOf(prev) === path) {
          content.delete(prev.id);
          touched = true;
        }
        if (shardPathOf(next) === path) {
          content.set(next.id, next);
          touched = true;
        }
      }
      const dirty = remote.length !== remoteSolves.length || !sameSolves([...content.values()], remote);
      const old = this.#metas.get(path);
      const meta = makeMeta(path, remoteSha, dirty, (old?.rev ?? 0) + (touched ? 1 : 0));
      // An unknown shard that stays empty and has no remote file is not worth a meta.
      const writeMeta = old ? !sameMeta(old, meta) : content.size > 0 || remoteSha !== null;
      if (changes.length > 0 || writeMeta) {
        await this.#write(changes, 'merge', { metas: writeMeta ? [meta] : [], emitDirty: false });
      }
      return { changed: changes.length > 0, dirty };
    });
  }

  /**
   * Record a successful push: the shard's sha becomes `sha`, and it is clean only if its
   * content has not changed since the readShard() that returned `rev`.
   * @param {string} path
   * @param {string} sha  blob sha of the pushed file
   * @param {number} rev  the rev readShard() returned for the pushed content
   * @returns {Promise<void>}
   */
  async markPushed(path, sha, rev) {
    if (typeof sha !== 'string' || sha === '') throw new TypeError('markPushed() expects the blob sha of the pushed file');
    if (!Number.isInteger(rev)) throw new TypeError('markPushed() expects the rev returned by readShard()');
    return this.#enqueue(async () => {
      const old = this.#metas.get(path);
      if (!old) return;
      const meta = makeMeta(path, sha, old.rev === rev ? false : old.dirty, old.rev);
      if (!sameMeta(old, meta)) await this.#commitMetas([meta]);
    });
  }

  /**
   * Forget the remote side (e.g. after switching repositories): every shard gets sha = null
   * and is dirty when it holds any records. The rev of those shards moves on, so that a push
   * to the previous repository finishing late cannot mark them clean.
   * @returns {Promise<void>}
   */
  async resetSyncState() {
    return this.#enqueue(async () => {
      const withRecords = new Set((await this.#backend.getRecordPaths()).filter((path) => parseShardPath(path)));
      const metas = [];
      for (const path of new Set([...this.#metas.keys(), ...withRecords])) {
        const old = this.#metas.get(path);
        const hasRecords = withRecords.has(path);
        const meta = makeMeta(path, null, hasRecords, (old?.rev ?? 0) + (hasRecords ? 1 : 0));
        if (!old || !sameMeta(old, meta)) metas.push(meta);
      }
      if (metas.length > 0) await this.#commitMetas(metas);
    });
  }

  // ---- internals ----

  /** Run `task` after every operation queued before it; a failure does not stop the queue. */
  #enqueue(task) {
    const result = this.#queue.then(task);
    this.#queue = result.then(noop, noop);
    return result;
  }

  #loaded(eventId) {
    const cache = this.#events.get(eventId);
    if (!cache) throw new Error(`Solves of event "${eventId}" are not loaded: await store.loadEvent('${eventId}') first`);
    return cache;
  }

  #memoryRecord(id) {
    for (const cache of this.#events.values()) {
      const record = cache.byId.get(id);
      if (record) return record;
    }
    return undefined;
  }

  /** An event's records, tombstones included: from memory when loaded, else from storage. */
  async #storedRecords(eventId) {
    const cache = this.#events.get(eventId);
    if (cache) return [...cache.byId.values()];
    return validRecords(await this.#backend.getRecordsByPrefix(eventPrefix(eventId)), eventId);
  }

  /** Stored records (tombstones included) by id: memory for loaded events, else storage. */
  async #lookup(ids) {
    const found = new Map();
    const missing = [];
    for (const id of ids) {
      const record = this.#memoryRecord(id);
      if (record) found.set(id, record);
      else missing.push(id);
    }
    if (missing.length > 0) {
      const records = await this.#backend.getRecordsByIds(missing);
      records.forEach((record, i) => {
        if (record?.id === missing[i] && validateSolve(record)) found.set(record.id, deepFreeze(record));
      });
    }
    return found;
  }

  /**
   * Which incoming records win against the stored ones (the merge rule, via mergeSolves).
   * `known` holds stored records the caller has already read.
   * @returns {Promise<Array<{ prev: Solve | undefined, next: Solve }>>} the records to write
   */
  async #plan(incoming, known = new Map()) {
    const ids = [...new Set(incoming.map((solve) => solve.id))];
    const found = await this.#lookup(ids.filter((id) => !known.has(id)));
    const prevOf = (id) => known.get(id) ?? found.get(id);
    const prevs = ids.map(prevOf).filter(Boolean);
    const changes = [];
    // Stored versions go first so that a tie between identical records keeps the stored one.
    for (const next of mergeSolves(prevs, incoming)) {
      const prev = prevOf(next.id);
      if (next === prev || (prev && contentKey(prev) === contentKey(next))) continue;
      changes.push({ prev, next });
    }
    return changes;
  }

  /**
   * Persist `changes` and the metas of every shard they touch in one commit, then update
   * memory and emit events; memory stays untouched if the commit fails. A touched shard gets
   * dirty = true and rev + 1 unless `metas` supplies its meta.
   */
  async #write(changes, kind, { metas = [], emitDirty = true } = {}) {
    const nextMetas = new Map(metas.map((meta) => [meta.path, meta]));
    const dirtied = [];
    for (const path of touchedPaths(changes)) {
      if (nextMetas.has(path)) continue;
      const old = this.#metas.get(path);
      nextMetas.set(path, makeMeta(path, old?.sha ?? null, true, (old?.rev ?? 0) + 1));
      dirtied.push(path);
    }
    await this.#backend.commit({
      records: changes.map(({ next }) => ({ path: shardPathOf(next), solve: next })),
      metas: [...nextMetas.values()],
    });
    for (const [path, meta] of nextMetas) this.#metas.set(path, meta);
    for (const [eventId, ids] of this.#applyToMemory(changes)) this.emit('change', { eventId, kind, ids });
    if (emitDirty) for (const path of dirtied) this.emit('dirty', { path });
  }

  async #commitMetas(metas) {
    await this.#backend.commit({ records: [], metas });
    for (const meta of metas) this.#metas.set(meta.path, meta);
  }

  /**
   * Apply committed changes to the loaded events and keep their caches current.
   * @returns {Map<string, string[]>} eventId -> ids whose live state changed
   */
  #applyToMemory(changes) {
    const edits = new Map(); // eventId -> { removed: Set<id>, inserted: Solve[], ids: Set<id> }
    const editOf = (eventId) => {
      let edit = edits.get(eventId);
      if (!edit) edits.set(eventId, (edit = { removed: new Set(), inserted: [], ids: new Set() }));
      return edit;
    };
    for (const { prev, next } of changes) {
      // A record only changes event if stored data was edited by hand; stay consistent anyway.
      const leftCache = prev && prev.e !== next.e ? this.#events.get(prev.e) : undefined;
      const left = leftCache?.byId.get(prev.id);
      if (left) {
        leftCache.byId.delete(prev.id);
        if (!isTombstone(left)) {
          const edit = editOf(prev.e);
          edit.removed.add(prev.id);
          edit.ids.add(prev.id);
        }
      }
      const cache = this.#events.get(next.e);
      if (!cache) continue;
      const old = cache.byId.get(next.id);
      cache.byId.set(next.id, next);
      const wasLive = old !== undefined && !isTombstone(old);
      const isLive = !isTombstone(next);
      if (!wasLive && !isLive) continue;
      const edit = editOf(next.e);
      if (wasLive) edit.removed.add(next.id);
      if (isLive) edit.inserted.push(next);
      edit.ids.add(next.id);
    }
    const result = new Map();
    for (const [eventId, edit] of edits) {
      const cache = this.#events.get(eventId);
      const small = edit.removed.size + edit.inserted.length <= MAX_INCREMENTAL_EDITS;
      cache.live = cache.live && small ? patchLive(cache.live, edit.removed, edit.inserted) : null;
      cache.sessions = null;
      result.set(eventId, [...edit.ids]);
    }
    return result;
  }
}

// ---------------------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------------------

/**
 * Open the solve store.
 *
 * Without `backend` it uses IndexedDB. If IndexedDB is unavailable or cannot be opened, it
 * falls back to a MemoryBackend and `store.persistent` is false: times are lost on reload,
 * so tell the user. When running as an installed app it then asks the browser, once and
 * best effort, to keep the data (see requestPersistentStorage); that never delays or fails
 * the open.
 *
 * @param {object} [options]
 * @param {StoreBackend} [options.backend]  use this backend as is (tests)
 * @param {IDBFactory|null} [options.indexedDB]  stand-in for globalThis.indexedDB (null: none)
 * @param {typeof IDBKeyRange} [options.IDBKeyRange]  stand-in for globalThis.IDBKeyRange
 * @param {{ matchMedia?: (query: string) => { matches: boolean } }|null} [options.window]
 *   stand-in for the window (display-mode check), default globalThis
 * @param {{ storage?: StorageManager, standalone?: boolean }|null} [options.navigator]
 *   stand-in for globalThis.navigator
 * @param {() => number} [options.now]  clock in epoch ms, default Date.now
 * @returns {Promise<Store>}
 */
export async function openStore(options = {}) {
  const { backend, now } = options;
  if (backend) return Store.open(backend, { now });
  let idb = null;
  try {
    idb = await IndexedDbBackend.open({
      indexedDB: Object.hasOwn(options, 'indexedDB') ? options.indexedDB : globalThis.indexedDB,
      IDBKeyRange: options.IDBKeyRange ?? globalThis.IDBKeyRange,
    });
    const store = await Store.open(idb, { now });
    const nav = Object.hasOwn(options, 'navigator') ? options.navigator : globalThis.navigator;
    const win = Object.hasOwn(options, 'window') ? options.window : globalThis;
    // Firefox turns persist() into a permission prompt, so only installed apps ask unprompted;
    // elsewhere it is a button in Settings > Data.
    if (isInstalledApp(win, nav)) requestPersistentStorage({ navigator: nav }).catch(noop);
    return store;
  } catch (err) {
    idb?.close();
    console.warn('[store] IndexedDB is unavailable; times will only be kept until this page is closed.', err);
    return Store.open(new MemoryBackend(), { now });
  }
}

/** True when running as an installed app (Home Screen or desktop "standalone" window). */
function isInstalledApp(win, nav) {
  try {
    return win?.matchMedia?.('(display-mode: standalone)')?.matches === true || nav?.standalone === true;
  } catch {
    return false;
  }
}

/**
 * Ask the browser to keep this site's data under storage pressure. Safari otherwise deletes
 * it after 7 days of use without a visit (Home Screen apps are effectively exempt). Firefox
 * shows a permission prompt, so outside an installed app call this only from a user action
 * (the button in Settings > Data). Never rejects.
 * @param {{ navigator?: { storage?: StorageManager } | null }} [env]  default: globalThis.navigator
 * @returns {Promise<boolean|null>} true when the data is persistent (already or now), false
 *   when the browser declined, null when the browser has no Storage API
 */
export async function requestPersistentStorage({ navigator: nav = globalThis.navigator } = {}) {
  const storage = nav?.storage;
  if (typeof storage?.persist !== 'function') return null;
  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted()) === true) return true;
    return (await storage.persist()) === true;
  } catch {
    return false;
  }
}
