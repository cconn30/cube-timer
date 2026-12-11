// In-memory store with the sync-facing API and events of js/store.js (DESIGN.md section 8),
// built on js/sync/merge.js, for Node tests of the sync engine (or anything else that needs a
// store without IndexedDB).
//
// Sync-facing (same semantics as the real store):
//   shardMetas()                         [{ path, sha, dirty, rev }] for every known shard
//   readShard(path)                      { path, event, month, solves (tombstones too), sha, dirty, rev } | null
//   mergeRemote(path, solves, sha)       merge, store, sha = sha, dirty = merged differs from remote,
//                                        rev++ if local content changed -> { changed, dirty }
//   markPushed(path, sha, rev)           sha = sha; dirty = false only if the shard is still at rev
//   resetSyncState()                     every shard: sha = null, dirty = it has records
// Test helpers (UI-like local changes):
//   add(fields), update(id, patch), remove(id), solves(eventId), get(id), records()
// Events (an Emitter, like the real store):
//   'dirty'  { path }                    a local change made a shard dirty
//   'change' { eventId, kind, ids }      live solves changed ('add' | 'update' | 'remove' | 'merge')
//
// The sync-facing methods, add(), update() and remove() are async and apply their change
// atomically after one microtask, like an IndexedDB transaction; they reject arguments the
// real store rejects. solves(), get() and records() are synchronous views for assertions.
// Everything returned is a copy.

import { Emitter } from '../../js/util/bus.js';
import { newId as randomId } from '../../js/util/id.js';
import {
  canonicalSolve,
  isTombstone,
  mergeSolves,
  parseShardPath,
  sameSolves,
  shardPathOf,
  sortSolves,
  tombstoneOf,
  validateSolve,
} from '../../js/sync/merge.js';

const EDITABLE = ['t', 'p', 'c', 'mb', 'm', 's'];

const tick = () => Promise.resolve();
const copy = (solve) => structuredClone(solve);
const sameRecord = (a, b) => JSON.stringify(canonicalSolve(a)) === JSON.stringify(canonicalSolve(b));

function shardPathOrThrow(path) {
  const where = parseShardPath(path);
  if (!where) throw new Error(`Not a shard path: ${path}`);
  return where;
}

/** Ids whose live version differs between `before` (Map id -> record) and `after` (records). */
function liveChanges(before, after) {
  const ids = [];
  for (const solve of after) {
    const old = before.get(solve.id);
    const wasLive = Boolean(old) && !isTombstone(old);
    const isLive = !isTombstone(solve);
    if (wasLive !== isLive || (isLive && !sameRecord(old, solve))) ids.push(solve.id);
  }
  return ids;
}

export class FakeStore extends Emitter {
  /** Like the real store's flag: this one never persists anything. */
  persistent = false;

  #shards = new Map(); // path -> { sha, dirty, rev, solves: Map<id, record> }
  #pathOf = new Map(); // id -> shard path
  #now;
  #newId;

  /**
   * @param {object} [opts]
   * @param {() => number} [opts.now]          clock for d (new solves) and u (edits), epoch ms
   * @param {(now: number) => string} [opts.newId]  id generator (seed it for reproducible tests)
   */
  constructor({ now = () => Date.now(), newId = randomId } = {}) {
    super();
    this.#now = now;
    this.#newId = newId;
  }

  // ---- local changes (what the UI does) -------------------------------------------------

  /**
   * Add a solve. `fields`: { e, s, t, p, sc, c?, mb?, m?, d?, id? }; d defaults to now, u = d.
   * @returns {Promise<object>} the stored solve
   */
  async add(fields) {
    await tick();
    const d = fields.d ?? this.#now();
    const solve = canonicalSolve({ ...fields, id: fields.id ?? this.#newId(d), d, u: d });
    if (!validateSolve(solve)) throw new Error(`Invalid solve ${JSON.stringify(solve)}`);
    if (this.#pathOf.has(solve.id)) throw new Error(`Duplicate solve id ${solve.id}`);
    this.#writeLocal(solve, 'add');
    return copy(solve);
  }

  /**
   * Edit a live solve. `patch` may set t, p, c, mb, m, s (undefined removes c/mb/m).
   * u becomes max(now, old u + 1), so the edit beats the version it was made from.
   * @returns {Promise<object>} the stored solve
   */
  async update(id, patch) {
    await tick();
    const next = this.#live(id);
    for (const key of EDITABLE) if (Object.hasOwn(patch, key)) next[key] = patch[key];
    next.u = Math.max(this.#now(), next.u + 1);
    const solve = canonicalSolve(next);
    if (!validateSolve(solve)) throw new Error(`Invalid solve ${JSON.stringify(solve)}`);
    this.#writeLocal(solve, 'update');
    return copy(solve);
  }

  /**
   * Delete a live solve (it becomes a tombstone).
   * @returns {Promise<object>} the tombstone
   */
  async remove(id) {
    await tick();
    const old = this.#live(id);
    const tomb = tombstoneOf(old, Math.max(this.#now(), old.u + 1));
    this.#writeLocal(tomb, 'remove');
    return copy(tomb);
  }

  /** Live solves of an event, sorted by (d, id). */
  solves(eventId) {
    return this.#all()
      .filter((s) => s.e === eventId && !isTombstone(s))
      .map(copy);
  }

  /** A live solve, or undefined. */
  get(id) {
    const path = this.#pathOf.get(id);
    const solve = path && this.#shards.get(path).solves.get(id);
    return solve && !isTombstone(solve) ? copy(solve) : undefined;
  }

  /** Every record (tombstones included) of every shard, sorted by (d, id). */
  records() {
    return this.#all().map(copy);
  }

  // ---- sync-facing API --------------------------------------------------------------------

  async shardMetas() {
    await tick();
    return [...this.#shards]
      .map(([path, s]) => ({ path, sha: s.sha, dirty: s.dirty, rev: s.rev }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async readShard(path) {
    const where = shardPathOrThrow(path);
    await tick();
    const shard = this.#shards.get(path);
    if (!shard) return null;
    return {
      path,
      event: where.event,
      month: where.month,
      solves: sortSolves([...shard.solves.values()]).map(copy),
      sha: shard.sha,
      dirty: shard.dirty,
      rev: shard.rev,
    };
  }

  async mergeRemote(path, remoteSolves, remoteSha) {
    const where = shardPathOrThrow(path);
    if (!Array.isArray(remoteSolves)) throw new TypeError('mergeRemote() expects an array of solves');
    if (remoteSha !== null && (typeof remoteSha !== 'string' || remoteSha === '')) {
      throw new TypeError('mergeRemote() expects the blob sha of the remote file, or null');
    }
    await tick();
    const shard = this.#shard(path);
    const local = [...shard.solves.values()];
    const merged = mergeSolves(local, remoteSolves);
    const changed = !sameSolves(merged, local);
    const ids = liveChanges(shard.solves, merged);
    if (changed) {
      shard.solves = new Map(merged.map((s) => [s.id, canonicalSolve(s)]));
      for (const s of merged) this.#pathOf.set(s.id, path);
      shard.rev++;
    }
    shard.sha = remoteSha ?? null;
    shard.dirty = !sameSolves(merged, remoteSolves);
    if (ids.length) this.emit('change', { eventId: where.event, kind: 'merge', ids });
    return { changed, dirty: shard.dirty };
  }

  async markPushed(path, sha, rev) {
    if (typeof sha !== 'string' || sha === '') throw new TypeError('markPushed() expects the blob sha of the pushed file');
    if (!Number.isInteger(rev)) throw new TypeError('markPushed() expects the rev returned by readShard()');
    await tick();
    const shard = this.#shards.get(path);
    if (!shard) return;
    shard.sha = sha;
    if (shard.rev === rev) shard.dirty = false;
  }

  async resetSyncState() {
    await tick();
    for (const shard of this.#shards.values()) {
      shard.sha = null;
      shard.dirty = shard.solves.size > 0;
    }
  }

  // ---- internals ------------------------------------------------------------------------

  #shard(path) {
    let shard = this.#shards.get(path);
    if (!shard) {
      shard = { sha: null, dirty: false, rev: 0, solves: new Map() };
      this.#shards.set(path, shard);
    }
    return shard;
  }

  /** A copy of the live solve `id`; throws when it is missing or deleted. */
  #live(id) {
    const path = this.#pathOf.get(id);
    const solve = path && this.#shards.get(path).solves.get(id);
    if (!solve || isTombstone(solve)) throw new Error(`No live solve ${id}`);
    return copy(solve);
  }

  #writeLocal(solve, kind) {
    // A solve never moves: edits and deletions stay in the shard that holds it.
    const path = this.#pathOf.get(solve.id) ?? shardPathOf(solve);
    const shard = this.#shard(path);
    shard.solves.set(solve.id, solve);
    shard.dirty = true;
    shard.rev++;
    this.#pathOf.set(solve.id, path);
    this.emit('change', { eventId: solve.e, kind, ids: [solve.id] });
    this.emit('dirty', { path });
  }

  #all() {
    const all = [];
    for (const shard of this.#shards.values()) all.push(...shard.solves.values());
    return sortSolves(all);
  }
}
