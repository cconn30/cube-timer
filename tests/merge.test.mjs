import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FILE_FORMAT,
  FILE_VERSION,
  SHARD_RE,
  MAX_EPOCH_MS,
  MAX_DURATION_MS,
  MAX_MOVES,
  monthOf,
  shardPath,
  shardPathOf,
  parseShardPath,
  isTombstone,
  tombstoneOf,
  validateSolve,
  canonicalSolve,
  newer,
  sortSolves,
  mergeSolves,
  sameSolves,
  serializeShard,
  NewerFormatError,
  parseShard,
} from '../js/sync/merge.js';

const D = Date.UTC(2026, 11, 1, 12); // 2026-12-01 12:00 UTC
const PATH = 'solves/333/2026-12.json';

function live(overrides = {}) {
  return { id: 'mx5pzuse-3mb659dni2', e: '333', s: 1, t: 12345, p: 0, sc: "R U R' U'", d: D, u: D, ...overrides };
}

function tomb(overrides = {}) {
  return { id: 'mx5pzuse-3mb659dni2', e: '333', d: D, u: D + 5, x: 1, ...overrides };
}

const canon = (list) => JSON.stringify(list.map(canonicalSolve));

// Small seeded PRNG (mulberry32) so property tests are reproducible.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Random versions of a few solves: few ids and few distinct `u` values, so ties on `u`,
 * tombstone-vs-live ties and fully identical records all happen often.
 */
function randomVersions(rand, count) {
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const out = [];
  for (let i = 0; i < count; i++) {
    const n = Math.floor(rand() * 6);
    const id = `id-${n}`;
    const d = D + n * 1000; // d never changes for a solve
    const u = d + Math.floor(rand() * 3);
    if (rand() < 0.25) {
      out.push({ id, e: '333', d, u, x: 1 });
      continue;
    }
    const solve = { id, e: '333', s: 1 + Math.floor(rand() * 2), t: 1000 + Math.floor(rand() * 3), p: pick([0, 2000, -1]), sc: pick(['R U', 'F2 ✓']), d, u };
    if (rand() < 0.3) solve.c = pick(['', 'nice', 'pop']);
    if (rand() < 0.1) solve.future = { v: Math.floor(rand() * 2) };
    out.push(solve);
  }
  return out;
}

test('constants', () => {
  assert.equal(FILE_FORMAT, 'cubetimer-solves');
  assert.equal(FILE_VERSION, 1);
  assert.ok(SHARD_RE.test(PATH));
});

test('validateSolve accepts valid live solves and tombstones', () => {
  const valid = [
    live(),
    live({ p: 2000 }),
    live({ p: 4000 }),
    live({ p: -1 }),
    live({ t: 0, p: -1 }),
    live({ c: 'nice' }),
    live({ c: '' }),
    live({ sc: '' }),
    live({ s: 7 }),
    live({ m: 0 }),
    live({ m: 65000 }),
    live({ e: '333mbf', t: 3252340, mb: [8, 9] }),
    live({ e: '333mbf', mb: [0, 1] }),
    live({ e: '333fm', t: 28 }),
    live({ id: 'x'.repeat(64) }),
    live({ d: 253402300799999, u: 253402300799999 }), // last millisecond of year 9999
    live({ future: { nested: [1, 2] } }),
    tomb(),
    tomb({ s: 1, t: 5 }), // extra fields on a tombstone are ignored
  ];
  for (const solve of valid) assert.equal(validateSolve(solve), true, JSON.stringify(solve));
  assert.equal(validateSolve(live(), '333'), true);
  assert.equal(validateSolve(tomb(), '333'), true);
});

test('validateSolve rejects malformed records', () => {
  const omit = (key) => {
    const s = live();
    delete s[key];
    return s;
  };
  const invalid = {
    null: null,
    undefined,
    array: [live()],
    string: 'solve',
    number: 42,
    'missing id': omit('id'),
    'empty id': live({ id: '' }),
    'id too long': live({ id: 'x'.repeat(65) }),
    'numeric id': live({ id: 7 }),
    'unknown event': live({ e: 'abc' }),
    'missing event': omit('e'),
    'd zero': live({ d: 0 }),
    'd negative': live({ d: -1 }),
    'd NaN': live({ d: NaN }),
    'd Infinity': live({ d: Infinity }),
    'd string': live({ d: String(D) }),
    'd after year 9999': live({ d: 253402300800000 }),
    'd beyond Date range': live({ d: 8.65e15 }),
    'u zero': live({ u: 0 }),
    'u after year 9999': live({ u: 253402300800000 }),
    'missing u': omit('u'),
    'x 0': live({ x: 0 }),
    'x true': tomb({ x: true }),
    'x 2': tomb({ x: 2 }),
    's 0': live({ s: 0 }),
    's fraction': live({ s: 1.5 }),
    's string': live({ s: '1' }),
    'missing s': omit('s'),
    't negative': live({ t: -1 }),
    't NaN': live({ t: NaN }),
    't Infinity': live({ t: Infinity }),
    't string': live({ t: '12' }),
    'missing t': omit('t'),
    'p 1000': live({ p: 1000 }),
    'p 1999': live({ p: 1999 }),
    'p -2': live({ p: -2 }),
    'p fraction': live({ p: 2000.5 }),
    'p string': live({ p: '0' }),
    'missing p': omit('p'),
    'missing sc': omit('sc'),
    'sc number': live({ sc: 123 }),
    'sc null': live({ sc: null }),
    'c number': live({ c: 5 }),
    'c null': live({ c: null }),
    'm negative': live({ m: -1 }),
    'm NaN': live({ m: NaN }),
    'm string': live({ m: '1' }),
    'mb short': live({ mb: [8] }),
    'mb long': live({ mb: [8, 9, 10] }),
    'mb solved > attempted': live({ mb: [9, 8] }),
    'mb fraction': live({ mb: [1.5, 2] }),
    'mb attempted 0': live({ mb: [0, 0] }),
    'mb negative': live({ mb: [-1, 2] }),
    'mb attempted fraction': live({ mb: [8, 9.5] }),
    'mb string': live({ mb: '8/9' }),
  };
  for (const [name, solve] of Object.entries(invalid)) assert.equal(validateSolve(solve), false, name);
  assert.equal(validateSolve(live(), '222'), false, 'wrong expected event');
  assert.equal(validateSolve(tomb(), '222'), false, 'tombstone of another event');
});

test('validateSolve rejects results no real attempt can reach', () => {
  assert.equal(MAX_EPOCH_MS, 253402300799999);
  assert.equal(MAX_DURATION_MS, 1e10); // about 115 days
  assert.equal(MAX_MOVES, 10000);
  const valid = [
    live({ t: MAX_DURATION_MS }),
    live({ p: MAX_DURATION_MS }), // a multiple of 2000
    live({ m: MAX_DURATION_MS }),
    live({ e: '333mbf', t: MAX_DURATION_MS, mb: [8, 9] }), // far beyond the WCA's 60 minutes
    live({ e: '333fm', t: MAX_MOVES }),
    live({ e: '333fm', t: 0, p: -1 }),
    live({ e: '444', t: 20000 }), // a timed event counts milliseconds, not moves
  ];
  for (const solve of valid) assert.equal(validateSolve(solve), true, JSON.stringify(solve));
  const invalid = {
    't above the limit': live({ t: MAX_DURATION_MS + 1 }),
    't 5e18': live({ t: 5e18 }),
    'p above the limit': live({ p: MAX_DURATION_MS + 2000 }),
    'p 5e18 (a multiple of 2000)': live({ p: 5e18 }),
    'm above the limit': live({ m: MAX_DURATION_MS + 1 }),
    'Multi-Blind t above the limit': live({ e: '333mbf', t: MAX_DURATION_MS + 1, mb: [8, 9] }),
    'Fewest Moves above the limit': live({ e: '333fm', t: MAX_MOVES + 1 }),
    'Fewest Moves 1e16': live({ e: '333fm', t: 1e16 }),
  };
  for (const [name, solve] of Object.entries(invalid)) assert.equal(validateSolve(solve), false, name);
  // A tombstone has no result to check.
  assert.equal(validateSolve(tomb({ e: '333fm', t: 1e16 })), true);
  // A pulled or imported file is read without such records, counted in `dropped` (the review's
  // example: two solves of 5e18 ms). Sync then leaves that file unchanged (js/sync/sync.js).
  const text = serializeShard('333', '2026-12', [live({ t: 5e18 }), live({ id: 'second', t: 5e18 }), live({ id: 'fine' })]);
  const parsed = parseShard(text, PATH);
  assert.equal(parsed.dropped, 2);
  assert.deepEqual(parsed.solves.map((s) => s.id), ['fine']);
});

test('newer(): at the latest u a deletion still beats the live version', () => {
  const planted = live({ u: MAX_EPOCH_MS });
  const deleted = tombstoneOf(planted, MAX_EPOCH_MS);
  assert.equal(validateSolve(deleted), true);
  assert.equal(newer(planted, deleted), deleted);
  assert.equal(newer(deleted, planted), deleted);
  assert.deepEqual(mergeSolves([planted], [deleted]), [deleted]);
});

test('canonicalSolve: fixed key order, empty fields dropped, unknown keys kept and sorted', () => {
  const input = { zeta: 1, u: D + 1, c: 'hi', d: D, sc: 'R', alpha: { deep: [1] }, mb: [8, 9], p: 0, t: 5, s: 2, e: '333mbf', id: 'a', m: 3 };
  const out = canonicalSolve(input);
  assert.deepEqual(Object.keys(out), ['id', 'e', 's', 't', 'p', 'mb', 'm', 'sc', 'c', 'd', 'u', 'alpha', 'zeta']);
  assert.notEqual(out.mb, input.mb, 'arrays are copied');
  assert.notEqual(out.alpha, input.alpha, 'unknown values are cloned');
  assert.deepEqual(out.alpha, input.alpha);
  assert.equal(input.zeta, 1, 'input untouched');
  assert.deepEqual(Object.keys(canonicalSolve(live({ c: '' }))), ['id', 'e', 's', 't', 'p', 'sc', 'd', 'u']);
  assert.deepEqual(Object.keys(canonicalSolve(live({ c: undefined, m: undefined }))), ['id', 'e', 's', 't', 'p', 'sc', 'd', 'u']);
});

test('canonicalSolve reduces tombstones to their identity', () => {
  const out = canonicalSolve({ ...live({ c: 'x', future: 1 }), u: D + 9, x: 1 });
  assert.deepEqual(out, { id: live().id, e: '333', d: D, u: D + 9, x: 1 });
  assert.deepEqual(Object.keys(out), ['id', 'e', 'd', 'u', 'x']);
});

test('isTombstone and tombstoneOf', () => {
  assert.equal(isTombstone(tomb()), true);
  assert.equal(isTombstone(live()), false);
  assert.equal(isTombstone({ ...live(), x: 0 }), false);
  const t = tombstoneOf(live({ c: 'gone', mb: [1, 2] }), D + 50);
  assert.deepEqual(t, { id: live().id, e: '333', d: D, u: D + 50, x: 1 });
  assert.equal(validateSolve(t), true);
});

test('newer(): larger u wins, then the tombstone, then the larger canonical JSON', () => {
  const old = live({ t: 9000 });
  const edited = live({ t: 1, u: D + 1 });
  assert.equal(newer(old, edited), edited);
  assert.equal(newer(edited, old), edited);

  const deleted = tomb({ u: D });
  assert.equal(newer(old, deleted), deleted);
  assert.equal(newer(deleted, old), deleted);
  assert.equal(newer(edited, deleted), edited, 'a later edit beats an earlier deletion');

  const a = live({ t: 1000 });
  const b = live({ t: 2000 });
  const winner = JSON.stringify(canonicalSolve(a)) > JSON.stringify(canonicalSolve(b)) ? a : b;
  assert.equal(newer(a, b), winner);
  assert.equal(newer(b, a), winner);

  // canonically equal: either object is fine, the result is the same record
  const withEmptyComment = live({ c: '' });
  assert.deepEqual(canonicalSolve(newer(live(), withEmptyComment)), canonicalSolve(live()));
});

test('newer() is symmetric on random pairs', () => {
  const rand = rng(7);
  for (let i = 0; i < 2000; i++) {
    const [a, b] = randomVersions(rand, 2).map((s) => ({ ...s, id: 'same', d: D }));
    assert.equal(JSON.stringify(canonicalSolve(newer(a, b))), JSON.stringify(canonicalSolve(newer(b, a))));
  }
});

test('sortSolves orders by d, then id, and returns a new array', () => {
  const list = [live({ id: 'b', d: D + 1 }), live({ id: 'c', d: D }), live({ id: 'a', d: D })];
  const sorted = sortSolves(list);
  assert.deepEqual(sorted.map((s) => s.id), ['a', 'c', 'b']);
  assert.notEqual(sorted, list);
  assert.deepEqual(list.map((s) => s.id), ['b', 'c', 'a']);
});

test('mergeSolves is commutative, associative and idempotent on random data', () => {
  const rand = rng(2026);
  for (let round = 0; round < 500; round++) {
    const a = randomVersions(rand, Math.floor(rand() * 8));
    const b = randomVersions(rand, Math.floor(rand() * 8));
    const c = randomVersions(rand, Math.floor(rand() * 8));
    const before = JSON.stringify([a, b, c]);
    const ab = mergeSolves(a, b);
    assert.equal(canon(ab), canon(mergeSolves(b, a)), 'commutative');
    assert.equal(canon(mergeSolves(ab, c)), canon(mergeSolves(a, mergeSolves(b, c))), 'associative');
    assert.equal(canon(mergeSolves(a, a)), canon(mergeSolves(a, [])), 'idempotent');
    assert.equal(canon(mergeSolves(ab, b)), canon(ab), 'merging again changes nothing');
    assert.equal(JSON.stringify([a, b, c]), before, 'inputs untouched');
    assert.ok(sameSolves(ab, mergeSolves(b, a)));

    // one record per id, sorted, and each one is the newer() maximum of that id's versions
    const ids = ab.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ab, sortSolves(ab));
    for (const solve of ab) {
      const versions = [...a, ...b].filter((s) => s.id === solve.id);
      const best = versions.reduce((x, y) => newer(x, y));
      assert.equal(JSON.stringify(canonicalSolve(solve)), JSON.stringify(canonicalSolve(best)));
    }
  }
});

test('sameSolves compares canonical records regardless of order', () => {
  const a = [live({ id: 'a' }), tomb({ id: 'b' })];
  assert.equal(sameSolves(a, [...a].reverse()), true);
  assert.equal(sameSolves([live({ c: '' })], [live()]), true, 'empty comment is the same as none');
  assert.equal(sameSolves(a, [a[0]]), false);
  assert.equal(sameSolves([live()], [live({ p: 2000 })]), false);
  assert.equal(sameSolves([live({ future: 1 })], [live({ future: 2 })]), false, 'unknown fields count');
  assert.equal(sameSolves([], []), true);
});

test('serializeShard: header line, one canonical solve per line, deterministic', () => {
  const solves = [live({ id: 'b', d: D + 1, c: 'nice ✓' }), tomb({ id: 'c' }), live({ id: 'a', p: -1 })];
  const text = serializeShard('333', '2026-12', solves);
  const lines = text.split('\n');
  assert.equal(lines[0], '{"format":"cubetimer-solves","version":1,"event":"333","month":"2026-12","solves":[');
  assert.equal(lines.at(-1), '', 'ends with a newline');
  assert.equal(lines.at(-2), ']}');
  const body = lines.slice(1, -2);
  const expected = mergeSolves(solves, []).map((s) => JSON.stringify(canonicalSolve(s)));
  assert.deepEqual(body, expected.map((line, i) => (i < expected.length - 1 ? `${line},` : line)));
  // any order and duplicates give the same text
  assert.equal(serializeShard('333', '2026-12', [...solves].reverse()), text);
  assert.equal(serializeShard('333', '2026-12', [...solves, ...solves]), text);
  assert.deepEqual(JSON.parse(text).solves.map((s) => s.id), ['a', 'c', 'b']);
});

test('serializeShard of an empty shard is valid JSON', () => {
  const text = serializeShard('222', '2026-01', []);
  assert.deepEqual(JSON.parse(text), { format: FILE_FORMAT, version: 1, event: '222', month: '2026-01', solves: [] });
  assert.deepEqual(parseShard(text, 'solves/222/2026-01.json').solves, []);
});

test('serialize/parse round-trips random shards, unknown fields and non-ASCII text included', () => {
  const rand = rng(99);
  for (let round = 0; round < 300; round++) {
    const solves = randomVersions(rand, Math.floor(rand() * 10));
    const parsed = parseShard(serializeShard('333', '2026-12', solves), PATH);
    assert.equal(parsed.event, '333');
    assert.equal(parsed.month, '2026-12');
    assert.equal(parsed.dropped, 0);
    assert.equal(canon(parsed.solves), canon(mergeSolves(solves, [])));
  }
  const exotic = live({ c: 'Ünïcödé 🧊 "quoted" \\ back\nline', sc: "R U R' U’", future: { list: [1, 'two'], flag: true } });
  const [back] = parseShard(serializeShard('333', '2026-12', [exotic]), PATH).solves;
  assert.deepEqual(canonicalSolve(back), canonicalSolve(exotic));
});

test('parseShard rejects what is not a solves file', () => {
  assert.throws(() => parseShard('{"solves":[', PATH), SyntaxError);
  assert.throws(() => parseShard('', PATH), SyntaxError);
  for (const text of ['null', '[]', '{}', '{"solves":{}}', '42']) {
    assert.throws(() => parseShard(text, PATH), (err) => err instanceof Error && /Not a solves file/.test(err.message), text);
  }
  assert.throws(() => parseShard('{"format":"other","solves":[]}', PATH), /Unknown file format "other"/);
  assert.throws(() => parseShard('{"solves":[]}'), /Unknown event/, 'no path and no event');
  assert.throws(() => parseShard('{"event":"abc","solves":[]}'), /Unknown event/);
});

test('parseShard throws NewerFormatError for files from a newer version', () => {
  const text = JSON.stringify({ format: FILE_FORMAT, version: 2, event: '333', month: '2026-12', solves: [live()] });
  assert.throws(
    () => parseShard(text, PATH),
    (err) => err instanceof NewerFormatError && err instanceof Error && err.name === 'NewerFormatError' && err.version === 2 && /newer version/.test(err.message),
  );
  // version 1, or no version/format at all, is read as the current format
  assert.equal(parseShard(JSON.stringify({ format: FILE_FORMAT, version: 1, solves: [live()] }), PATH).solves.length, 1);
  assert.equal(parseShard(JSON.stringify({ solves: [live()] }), PATH).solves.length, 1);
});

test('the newer-version message names the format and the ways a new version arrives', () => {
  const { message } = new NewerFormatError(3);
  assert.match(message, /^This data was saved by a newer version of the timer \(format 3\)\. /);
  // A plain reload shows the same saved version (the service worker serves the app from its
  // cache): an update comes through the Update toast or after the timer is closed completely.
  assert.match(message, /Update the timer: tap Update when it offers a new version, or close the timer completely and open it again\.$/);
  assert.doesNotMatch(message, /reload/i);
});

test('parseShard drops invalid records, resolves duplicates, and trusts the path for the event', () => {
  const text = JSON.stringify({
    format: FILE_FORMAT,
    version: 1,
    event: '222', // the path wins
    month: '2026-11',
    solves: [
      live({ id: 'ok' }),
      live({ id: 'dup', t: 1 }),
      live({ id: 'dup', t: 2, u: D + 1 }),
      live({ id: 'bad-p', p: 1234 }),
      live({ id: 'other-event', e: '222' }),
      'garbage',
      null,
    ],
  });
  const parsed = parseShard(text, PATH);
  assert.equal(parsed.event, '333');
  assert.equal(parsed.month, '2026-12');
  assert.equal(parsed.dropped, 4);
  assert.deepEqual(parsed.solves.map((s) => [s.id, s.t]), [['dup', 2], ['ok', 12345]]);
  // without a usable path, the header's event and month are used
  const fromHeader = parseShard(text, 'README.md');
  assert.equal(fromHeader.event, '222');
  assert.equal(fromHeader.month, '2026-11');
  assert.deepEqual(fromHeader.solves.map((s) => s.id), ['other-event']);
});

test('parseShardPath edge cases', () => {
  assert.deepEqual(parseShardPath('solves/333/2026-12.json'), { event: '333', month: '2026-12' });
  assert.deepEqual(parseShardPath('solves/333bf/2026-01.json'), { event: '333bf', month: '2026-01' });
  assert.deepEqual(parseShardPath('solves/fto/2027-01.json'), { event: 'fto', month: '2027-01' });
  const rejected = [
    'solves/333/2026-00.json',
    'solves/333/2026-13.json',
    'solves/333/2026-1.json',
    'solves/333/26-12.json',
    'solves/abc/2026-12.json',
    'solves/333BF/2026-12.json',
    'solves/333/x/2026-12.json',
    '/solves/333/2026-12.json',
    'solves/333/2026-12.json.bak',
    'solves/333/2026-12.JSON',
    'solves/333/2026-12.json\n',
    'solves/333/2026-12.json/',
    'solves//2026-12.json',
    'README.md',
    '',
  ];
  for (const path of rejected) assert.equal(parseShardPath(path), null, JSON.stringify(path));
});

test('monthOf, shardPath and shardPathOf use UTC months', () => {
  const lastMs = Date.UTC(2026, 0, 31, 23, 59, 59, 999);
  assert.equal(monthOf(lastMs), '2026-01');
  assert.equal(monthOf(lastMs + 1), '2026-02');
  assert.equal(monthOf(Date.UTC(2026, 11, 31, 23, 59)), '2026-12');
  assert.equal(shardPath('333oh', Date.UTC(2027, 0, 1)), 'solves/333oh/2027-01.json');
  assert.equal(shardPathOf(live()), PATH);
  assert.deepEqual(parseShardPath(shardPathOf(live({ e: 'sq1' }))), { event: 'sq1', month: '2026-12' });
});
