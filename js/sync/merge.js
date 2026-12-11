// Pure data rules shared by local storage (js/store.js) and GitHub sync (js/sync/sync.js):
// solve validation, canonical form, conflict resolution, and the shard file format.
//
// Solves are grouped into "shards": one JSON file per event per calendar month (UTC),
// at solves/<eventId>/<YYYY-MM>.json in the private data repository.
//
// Conflict resolution is per solve, last-writer-wins on `u` (updated-at, epoch ms):
//   1. the larger `u` wins;
//   2. on a tie, a deletion (tombstone, x: 1) wins;
//   3. on a further tie, the lexicographically larger canonical JSON wins.
// The rule is commutative, associative and idempotent, so every device converges
// to the same data no matter the order in which merges happen.
// Deletions are kept forever as small tombstones so they cannot be resurrected
// by a device that has not synced for a while.

import { getEvent, isEventId } from '../events.js';

export const FILE_FORMAT = 'cubetimer-solves';
export const FILE_VERSION = 1;
export const SHARD_RE = /^solves\/([0-9a-z]+)\/(\d{4}-\d{2})\.json$/;

/** "YYYY-MM" (UTC) for an epoch-ms timestamp. */
export function monthOf(d) {
  const dt = new Date(d);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Shard path for an event id and a solve date (epoch ms). */
export function shardPath(eventId, d) {
  return `solves/${eventId}/${monthOf(d)}.json`;
}

/** Shard path a solve belongs to. */
export function shardPathOf(solve) {
  return shardPath(solve.e, solve.d);
}

/** { event, month } for a shard path, or null if `path` is not a valid shard path. */
export function parseShardPath(path) {
  const m = SHARD_RE.exec(path);
  if (!m || !isEventId(m[1])) return null;
  const month = Number(m[2].slice(5));
  if (month < 1 || month > 12) return null;
  return { event: m[1], month: m[2] };
}

/** True if the solve record is a deletion marker. */
export function isTombstone(solve) {
  return solve.x === 1;
}

/** Tombstone replacing `solve`, stamped with updated-at `u`. */
export function tombstoneOf(solve, u) {
  return { id: solve.id, e: solve.e, d: solve.d, u, x: 1 };
}

const KNOWN_KEYS = ['id', 'e', 's', 't', 'p', 'mb', 'm', 'sc', 'c', 'd', 'u', 'x'];
const KNOWN = new Set(KNOWN_KEYS);
const TOMBSTONE_KEYS = new Set(['id', 'e', 'd', 'u', 'x']);

/**
 * 9999-12-31T23:59:59.999Z, the latest `d` and `u` a record may have: later dates would not
 * fit the YYYY-MM shard name. Edits and deletions never stamp a later `u` (see js/store.js).
 */
export const MAX_EPOCH_MS = 253402300799999;

// Upper limits no real attempt comes near. They keep crafted or corrupted files from
// handing statistics and the chart numbers too large to calculate with (1e18 + 1 === 1e18).
/** Largest time, penalty or memo split in ms (timed events and Multi-Blind): about 115 days. */
export const MAX_DURATION_MS = 1e10;
/** Largest Fewest Moves move count. */
export const MAX_MOVES = 10000;

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

/**
 * Check a solve record. When `expectedEvent` is given, the solve must belong to it.
 * Live solves: { id, e, s, t, p, sc, d, u } plus optional c, mb, m.
 *   s   session number (integer >= 1)
 *   t   time in ms (timed events, Multi-Blind), 0 to MAX_DURATION_MS, or move count
 *       (Fewest Moves), 0 to MAX_MOVES
 *   p   penalty: 0, a positive multiple of 2000 ms (+2 each) up to MAX_DURATION_MS, or -1 for DNF
 *   sc  scramble text ("" allowed); c optional comment
 *   mb  Multi-Blind only: [solved, attempted], 0 <= solved <= attempted, attempted >= 1
 *   m   optional memo split in ms (blindfolded events), 0 to MAX_DURATION_MS
 *   d   when the solve happened (epoch ms); u last modified (epoch ms); both up to MAX_EPOCH_MS
 * Tombstones: { id, e, d, u, x: 1 }.
 */
export function validateSolve(solve, expectedEvent) {
  if (!solve || typeof solve !== 'object' || Array.isArray(solve)) return false;
  const { id, e, d, u } = solve;
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
  if (!isEventId(e) || (expectedEvent !== undefined && e !== expectedEvent)) return false;
  if (!isFiniteNum(d) || d <= 0 || d > MAX_EPOCH_MS || !isFiniteNum(u) || u <= 0 || u > MAX_EPOCH_MS) return false;
  if (solve.x !== undefined) return solve.x === 1;
  if (!Number.isInteger(solve.s) || solve.s < 1) return false;
  const maxResult = getEvent(e).kind === 'fmc' ? MAX_MOVES : MAX_DURATION_MS;
  if (!isFiniteNum(solve.t) || solve.t < 0 || solve.t > maxResult) return false;
  const p = solve.p;
  if (!(p === -1 || (isNonNegInt(p) && p % 2000 === 0 && p <= MAX_DURATION_MS))) return false;
  if (typeof solve.sc !== 'string') return false;
  if (solve.c !== undefined && typeof solve.c !== 'string') return false;
  if (solve.m !== undefined && !(isFiniteNum(solve.m) && solve.m >= 0 && solve.m <= MAX_DURATION_MS)) return false;
  if (solve.mb !== undefined) {
    const mb = solve.mb;
    if (!Array.isArray(mb) || mb.length !== 2) return false;
    const [solved, attempted] = mb;
    if (!isNonNegInt(solved) || !Number.isInteger(attempted) || attempted < 1 || solved > attempted) return false;
  }
  return true;
}

/**
 * Canonical copy of a solve: known keys in a fixed order, empty optional fields
 * dropped, tombstones reduced to their identity fields, unknown keys (from a newer
 * app version) preserved after the known ones in alphabetical order.
 */
export function canonicalSolve(solve) {
  const out = {};
  const tomb = isTombstone(solve);
  for (const key of KNOWN_KEYS) {
    const v = solve[key];
    if (v === undefined) continue;
    if (tomb && !TOMBSTONE_KEYS.has(key)) continue;
    if (key === 'c' && v === '') continue;
    out[key] = Array.isArray(v) ? [...v] : v;
  }
  if (!tomb) {
    for (const key of Object.keys(solve).sort()) {
      if (KNOWN.has(key) || solve[key] === undefined) continue;
      // defineProperty, not assignment: a key named "__proto__" (possible in parsed JSON)
      // must stay an ordinary data property instead of changing the object's prototype.
      Object.defineProperty(out, key, {
        value: structuredClone(solve[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Of two versions of the same solve id, return the one that wins (see top of file). */
export function newer(a, b) {
  if (a.u !== b.u) return a.u > b.u ? a : b;
  const ax = isTombstone(a);
  const bx = isTombstone(b);
  if (ax !== bx) return ax ? a : b;
  return JSON.stringify(canonicalSolve(a)) >= JSON.stringify(canonicalSolve(b)) ? a : b;
}

/** Sort by date, then id (returns a new array). */
export function sortSolves(solves) {
  return [...solves].sort((a, b) => a.d - b.d || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Merge two lists of solve records (tombstones included). Each id appears once in
 * the result, resolved with newer(). Returns a new sorted array; inputs are untouched.
 */
export function mergeSolves(a, b) {
  const byId = new Map();
  for (const list of [a, b]) {
    for (const s of list) {
      const cur = byId.get(s.id);
      byId.set(s.id, cur ? newer(cur, s) : s);
    }
  }
  return sortSolves(byId.values());
}

/** True if both lists hold exactly the same records (order-insensitive). */
export function sameSolves(a, b) {
  if (a.length !== b.length) return false;
  const key = (list) => sortSolves(list).map((s) => JSON.stringify(canonicalSolve(s)));
  const ka = key(a);
  const kb = key(b);
  return ka.every((line, i) => line === kb[i]);
}

/**
 * Serialize a shard to its file text: a header object with one solve per line, so
 * GitHub diffs stay small and readable. Deterministic for equal input sets.
 */
export function serializeShard(event, month, solves) {
  const header = JSON.stringify({ format: FILE_FORMAT, version: FILE_VERSION, event, month });
  const lines = mergeSolves(solves, []).map((s) => JSON.stringify(canonicalSolve(s)));
  return `${header.slice(0, -1)},"solves":[\n${lines.join(',\n')}\n]}\n`;
}

/** Thrown by parseShard for files written by a newer, incompatible app version. */
export class NewerFormatError extends Error {
  constructor(version) {
    super(`This data was saved by a newer version of the timer (format ${version}). Update the timer: tap Update when it offers a new version, or close the timer completely and open it again.`);
    this.name = 'NewerFormatError';
    this.version = version;
  }
}

/**
 * Parse shard file text. Invalid solve records are dropped (counted in `dropped`);
 * duplicate ids inside the file are resolved with newer().
 * Throws SyntaxError for invalid JSON, NewerFormatError for a newer file version,
 * and Error for anything that is not a solves file.
 * @returns {{ event: string, month: string, solves: object[], dropped: number }}
 */
export function parseShard(text, path) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || !Array.isArray(data.solves)) {
    throw new Error(`Not a solves file${path ? `: ${path}` : ''}`);
  }
  if (data.format !== undefined && data.format !== FILE_FORMAT) {
    throw new Error(`Unknown file format "${data.format}"${path ? ` in ${path}` : ''}`);
  }
  if (Number.isInteger(data.version) && data.version > FILE_VERSION) throw new NewerFormatError(data.version);
  const fromPath = path ? parseShardPath(path) : null;
  const event = fromPath?.event ?? data.event;
  const month = fromPath?.month ?? data.month;
  if (!isEventId(event)) throw new Error(`Unknown event in solves file${path ? `: ${path}` : ''}`);
  let dropped = 0;
  const valid = [];
  for (const s of data.solves) {
    if (validateSolve(s, event)) valid.push(s);
    else dropped++;
  }
  return { event, month, solves: mergeSolves(valid, []), dropped };
}
