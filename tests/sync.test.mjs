import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../js/sync/sync.js';
import { GitHubClient } from '../js/sync/github.js';
import {
  canonicalSolve,
  mergeSolves,
  NewerFormatError,
  parseShard,
  parseShardPath,
  sameSolves,
  serializeShard,
} from '../js/sync/merge.js';
import { FakeGitHub, FAKE_TOKEN } from './helpers/fake-github.mjs';
import { FakeStore } from './helpers/fake-store.mjs';
import { MemoryBackend, openStore } from '../js/store.js';

const SEC = 1000;
const MIN = 60 * SEC;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 12); // 2026-12-01 12:00 UTC
const REPO = 'octocat/cube-times';
const CONFIG = Object.freeze({ repo: REPO, token: FAKE_TOKEN });
const DEC = 'solves/333/2026-12.json';
const NOV = 'solves/333/2026-11.json';
const DEC_222 = 'solves/222/2026-12.json';

/** Let every pending promise chain run (the fakes never wait on real I/O or real timers). */
async function settle() {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Manual clock and timers: advance() runs due timers in order, settling promises in between. */
class FakeClock {
  #now;
  #timers = new Map();
  #nextId = 1;

  constructor(start = T0) {
    this.#now = start;
  }

  now = () => this.#now;

  setTimeout = (fn, ms = 0) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + Math.max(0, Number(ms) || 0), fn });
    return id;
  };

  clearTimeout = (id) => {
    this.#timers.delete(id);
  };

  get timerCount() {
    return this.#timers.size;
  }

  async advance(ms) {
    const target = this.#now + ms;
    for (;;) {
      await settle();
      let next = null;
      for (const [id, timer] of this.#timers) {
        if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
      }
      if (!next) break;
      this.#timers.delete(next.id);
      this.#now = next.timer.at;
      next.timer.fn();
    }
    this.#now = target;
    await settle();
  }
}

// Small seeded PRNG (mulberry32), so a failing randomized run can be replayed.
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

function world(githubOpts = {}) {
  const clock = new FakeClock();
  const github = new FakeGitHub({ now: clock.now, ...githubOpts });
  return { clock, github };
}

/**
 * One device: a FakeStore and a SyncEngine with fake document/window/navigator, talking to
 * `github` (or to githubFor(cfg)). `delay` makes every request take that long on the clock.
 */
function device({ clock, github, githubFor, config = CONFIG, visible = true, online = true, name = 'a', delay = 0, engine = {} }) {
  let ids = 0;
  let times = 0;
  const store = new FakeStore({ now: clock.now, newId: () => `${name}-${String(ids++).padStart(4, '0')}` });
  const document = Object.assign(new EventTarget(), { visibilityState: visible ? 'visible' : 'hidden' });
  const window = new EventTarget();
  const navigator = { onLine: online };
  const state = { busy: false, config };
  const traffic = { inFlight: 0, maxInFlight: 0 };
  const fetchFor = (cfg) => {
    const target = githubFor ? githubFor(cfg) : github;
    if (!delay) return target.fetch;
    return async (url, init) => {
      traffic.inFlight++;
      traffic.maxInFlight = Math.max(traffic.maxInFlight, traffic.inFlight);
      try {
        await new Promise((resolve) => clock.setTimeout(resolve, delay));
        return await target.fetch(url, init);
      } finally {
        traffic.inFlight--;
      }
    };
  };
  const sync = new SyncEngine({
    store,
    loadConfig: () => state.config,
    isBusy: () => state.busy,
    createClient: (cfg) => new GitHubClient({ ...cfg, fetch: fetchFor(cfg), now: clock.now }),
    env: { document, window, navigator },
    now: clock.now,
    timers: clock,
    writeGap: 0,
    ...engine,
  });
  const statuses = [];
  sync.on('status', (status) => statuses.push(status));
  return {
    store,
    engine: sync,
    state,
    statuses,
    traffic,
    add: (fields = {}) => store.add({ e: '333', s: 1, t: 10_000 + times++, p: 0, sc: "R U R' U'", ...fields }),
    setVisible(visibleNow) {
      document.visibilityState = visibleNow ? 'visible' : 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    },
    setOnline(onlineNow) {
      navigator.onLine = onlineNow;
      window.dispatchEvent(new Event(onlineNow ? 'online' : 'offline'));
    },
  };
}

const remoteSolves = (github, path) => parseShard(github.readFile(path), path).solves;
const canon = (list) => JSON.stringify(list.map(canonicalSolve));
const putsTo = (github, path) => github.requests.filter((r) => r.endpoint === 'putContents' && r.path === path);

function solveIn(path, id, extra = {}) {
  const { event, month } = parseShardPath(path);
  const d = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1, 8);
  return { id, e: event, s: 1, t: 9000, p: 0, sc: 'F R', d, u: d, ...extra };
}

/** A race writer: "another device" adds `solve` to the file just before our upload lands. */
const addToFile = (solve) => (path, text) => {
  const { event, month } = parseShardPath(path);
  return serializeShard(event, month, [...(text === null ? [] : parseShard(text, path).solves), solve]);
};

// ---- basic flows ---------------------------------------------------------------------------

test('initial upload: every local shard becomes a file in an empty repository', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add({ d: Date.UTC(2026, 11, 1, 10) });
  await a.add({ d: Date.UTC(2026, 11, 1, 11), p: 2000, c: 'lockup ✓' });
  await a.add({ d: Date.UTC(2026, 10, 30, 23, 59) });
  await a.add({ e: '222', d: Date.UTC(2026, 11, 1, 9) });

  const status = await a.engine.syncNow();

  assert.deepEqual(status, { state: 'idle', message: 'All times are synced.', lastSyncAt: T0, repo: REPO, pending: 0 });
  assert.deepEqual(github.paths(), [DEC_222, NOV, DEC]);
  for (const path of github.paths()) {
    const shard = await a.store.readShard(path);
    const { event, month } = parseShardPath(path);
    assert.equal(github.readFile(path), serializeShard(event, month, shard.solves), path);
    assert.equal(shard.sha, github.fileSha(path));
    assert.equal(shard.dirty, false);
  }
  assert.deepEqual(github.commits.map((c) => c.message).sort(), [
    'Sync 222 2026-12 (1 solve)',
    'Sync 333 2026-11 (1 solve)',
    'Sync 333 2026-12 (2 solves)',
  ]);
  assert.deepEqual(
    { repo: github.counts.repo, tree: github.counts.tree, blob: github.counts.blob, put: github.counts.putContents },
    { repo: 1, tree: 1, blob: 0, put: 3 },
  );
});

test('pull: solves from another device arrive, and only changed files are downloaded', async () => {
  const { clock, github } = world();
  const b = device({ clock, github, name: 'b' });
  const b1 = await b.add({ d: Date.UTC(2026, 11, 1, 10) });
  await b.add({ e: '222' });
  await b.engine.syncNow();

  github.writeFile('README.md', '# Cube times\n'); // files that aren't shards are ignored
  github.writeFile('solves/333/notes.txt', 'PB ideas\n');
  const a = device({ clock, github, name: 'a' });
  const changes = [];
  a.store.on('change', (change) => changes.push(change));
  github.resetCounts();
  const status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.deepEqual(a.store.records(), b.store.records());
  assert.deepEqual([github.counts.blob, github.counts.putContents], [2, 0], 'nothing to upload after a pure pull');
  assert.deepEqual(changes.map((c) => c.kind), ['merge', 'merge']);

  await b.store.update(b1.id, { p: -1 });
  await b.engine.syncNow();
  github.resetCounts();
  await a.engine.syncNow();
  assert.equal(a.store.get(b1.id).p, -1);
  assert.deepEqual([github.counts.blob, github.counts.putContents], [1, 0], 'only the changed file was read');
});

test('deletions propagate as tombstones', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, name: 'a' });
  const b = device({ clock, github, name: 'b' });
  const s1 = await a.add();
  const s2 = await a.add();
  await a.engine.syncNow();
  await b.engine.syncNow();
  assert.equal(b.store.solves('333').length, 2);

  await clock.advance(SEC);
  await a.store.remove(s1.id);
  await a.engine.syncNow();
  assert.equal(github.commits.at(-1).message, 'Sync 333 2026-12 (1 solve)', 'deleted solves are not counted');
  await b.engine.syncNow();
  assert.deepEqual(b.store.solves('333').map((s) => s.id), [s2.id]);
  const marker = remoteSolves(github, DEC).find((s) => s.id === s1.id);
  assert.deepEqual(Object.keys(marker), ['id', 'e', 'd', 'u', 'x']);

  await b.store.remove(s2.id);
  await b.engine.syncNow();
  await a.engine.syncNow();
  assert.deepEqual(a.store.solves('333'), []);
  assert.deepEqual(a.store.records(), b.store.records());
});

test('a file deleted on GitHub is uploaded again from local data', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add();
  await a.add();
  await a.engine.syncNow();
  github.deleteFile(DEC);
  const status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.ok(sameSolves(remoteSolves(github, DEC), a.store.records()));
});

test('two devices uploading the same file at once converge without losing solves', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, name: 'a' });
  const b = device({ clock, github, name: 'b' });
  await a.engine.syncNow();
  await b.engine.syncNow();
  const ids = [(await a.add()).id, (await a.add()).id, (await b.add()).id, (await b.add({ p: -1 })).id].sort();

  await Promise.all([a.engine.syncNow(), b.engine.syncNow()]);
  assert.ok(github.requests.some((r) => r.endpoint === 'putContents' && (r.status === 409 || r.status === 422)), 'the uploads collided');
  await a.engine.syncNow();
  await b.engine.syncNow();

  for (const dev of [a, b]) {
    assert.deepEqual(dev.store.solves('333').map((s) => s.id).sort(), ids);
    assert.equal(dev.engine.status.state, 'idle');
  }
  assert.deepEqual(remoteSolves(github, DEC).map((s) => s.id).sort(), ids);
});

test('an upload that races another writer is merged and retried (422 and 409)', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  const mine = await a.add();
  // 422: the file appears between reading the file list and uploading
  github.raceNextPut(addToFile(solveIn(DEC, 'other-1')));
  let status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.deepEqual(github.requests.filter((r) => r.endpoint === 'putContents').map((r) => r.status), [422, 200]);
  assert.ok(a.store.get('other-1'), 'the other writer\'s solve was merged locally');
  assert.deepEqual(remoteSolves(github, DEC).map((s) => s.id).sort(), [mine.id, 'other-1'].sort());

  // 409: the file changes between reading the file list and uploading
  const second = await a.add();
  github.resetCounts();
  github.raceNextPut(addToFile(solveIn(DEC, 'other-2')));
  status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.deepEqual(github.requests.filter((r) => r.endpoint === 'putContents').map((r) => r.status), [409, 200]);
  assert.equal(github.counts.getContents, 1);
  assert.deepEqual(remoteSolves(github, DEC).map((s) => s.id).sort(), [mine.id, second.id, 'other-1', 'other-2'].sort());

  // The file is deleted between reading the file list and uploading: it is created again.
  const third = await a.add();
  github.resetCounts();
  github.raceNextPut(() => null);
  status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.deepEqual(github.requests.filter((r) => r.endpoint === 'putContents').map((r) => r.status), [409, 201]);
  assert.deepEqual(
    remoteSolves(github, DEC).map((s) => s.id).sort(),
    [mine.id, second.id, third.id, 'other-1', 'other-2'].sort(),
  );
});

test('an upload GitHub refuses is reported for that file only, then retried after a while', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  await a.add({ e: '222' });
  // GitHub messages are shown to the user, so the client blanks the token if one is echoed.
  github.failNext(1, { status: 422, endpoint: 'putContents', message: `Invalid request: content too large (${FAKE_TOKEN}).` });
  const status = await a.engine.syncNow();
  assert.equal(status.state, 'error');
  assert.ok(status.message.startsWith(`GitHub refused the upload of ${DEC_222} (`), status.message);
  assert.match(status.message, /Sync will try again later\.$/);
  assert.ok(!status.message.includes(FAKE_TOKEN));
  assert.equal(status.pending, 1);
  assert.deepEqual(github.paths(), [DEC]);
  await clock.advance(30 * SEC);
  assert.equal(a.engine.status.state, 'idle');
  assert.deepEqual(github.paths(), [DEC_222, DEC]);
});

test('downloads run at most 4 at a time', async () => {
  const { clock, github } = world();
  const paths = [];
  for (let month = 1; month <= 10; month++) {
    const path = `solves/333/2026-${String(month).padStart(2, '0')}.json`;
    github.writeFile(path, serializeShard('333', parseShardPath(path).month, [solveIn(path, `r${month}`)]));
    paths.push(path);
  }
  const a = device({ clock, github, delay: 100 });
  const done = a.engine.syncNow();
  await clock.advance(5 * SEC);
  assert.equal((await done).state, 'idle');
  assert.equal(github.counts.blob, 10);
  assert.equal(a.traffic.maxInFlight, 4);
  assert.equal(a.store.solves('333').length, 10);
  assert.deepEqual((await a.store.shardMetas()).map((m) => [m.path, m.dirty]), paths.map((p) => [p, false]));
});

test('after 3 conflicting retries the upload waits for the next run', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add();
  await a.engine.syncNow();
  await a.add();
  for (let i = 0; i < 4; i++) github.raceNextPut();
  github.resetCounts();
  const status = await a.engine.syncNow();
  assert.equal(status.state, 'error');
  assert.match(status.message, /kept changing/);
  assert.equal(status.pending, 1);
  assert.deepEqual([github.counts.putContents, github.counts.getContents], [4, 3]);
  const next = await a.engine.syncNow();
  assert.equal(next.state, 'idle');
  assert.equal(remoteSolves(github, DEC).length, 2);
});

// ---- remote files this version must not overwrite ---------------------------------------------

test('a file written by a newer version is never overwritten; other files still sync', async () => {
  const { clock, github } = world();
  const newerText = `${JSON.stringify({ format: 'cubetimer-solves', version: 2, event: '333', month: '2026-12', solves: [] })}\n`;
  const sha = github.writeFile(DEC, newerText);
  const a = device({ clock, github });
  await a.add();
  await a.add({ e: '222' });
  for (let i = 0; i < 2; i++) {
    const status = await a.engine.syncNow();
    assert.equal(status.state, 'error');
    assert.equal(status.message, new NewerFormatError(2).message);
    assert.equal(status.pending, 1, 'the local changes are kept, waiting');
    assert.equal(github.fileSha(DEC), sha);
  }
  assert.equal(putsTo(github, DEC).length, 0);
  assert.equal(remoteSolves(github, DEC_222).length, 1);
});

test('a damaged file is reported and left alone, then merged once it is fixed', async () => {
  const { clock, github } = world();
  const broken = '{"format":"cubetimer-solves","version":1,"solves":[\n{"id":"x"';
  github.writeFile(DEC, broken);
  const a = device({ clock, github });
  const mine = await a.add();
  let status = await a.engine.syncNow();
  assert.equal(status.state, 'error');
  assert.ok(status.message.includes(DEC));
  assert.equal(github.readFile(DEC), broken);

  github.writeFile(DEC, serializeShard('333', '2026-12', [solveIn(DEC, 'theirs')]));
  status = await a.engine.syncNow();
  assert.equal(status.state, 'idle');
  assert.deepEqual(remoteSolves(github, DEC).map((s) => s.id).sort(), [mine.id, 'theirs'].sort());
});

test('a file with entries this version cannot read: readable solves merge, the file is not overwritten', async () => {
  const { clock, github } = world();
  const text = serializeShard('333', '2026-12', [solveIn(DEC, 'good'), solveIn(DEC, 'odd', { p: 1234 })]);
  github.writeFile(DEC, text);
  const a = device({ clock, github });
  await a.add();
  for (let i = 0; i < 2; i++) {
    const status = await a.engine.syncNow();
    assert.equal(status.state, 'error');
    assert.match(status.message, /1 entry this version of the timer can't read/);
    assert.equal(github.readFile(DEC), text);
  }
  assert.ok(a.store.get('good'));
  assert.equal(a.store.get('odd'), undefined);
});

test('the message for unreadable entries says how to update the timer, then to fix or delete them', async () => {
  const cases = [
    { odd: [{ p: 1234 }], entries: '1 entry', them: 'that entry' },
    { odd: [{ p: 1234 }, { t: -5 }], entries: '2 entries', them: 'those entries' },
  ];
  for (const { odd, entries, them } of cases) {
    const { clock, github } = world();
    const solves = [solveIn(DEC, 'good'), ...odd.map((extra, i) => solveIn(DEC, `odd-${i}`, extra))];
    github.writeFile(DEC, serializeShard('333', '2026-12', solves));
    const a = device({ clock, github });
    await a.add();
    const { state, message } = await a.engine.syncNow();
    assert.equal(state, 'error');
    assert.ok(
      message.startsWith(`${DEC} on GitHub has ${entries} this version of the timer can't read, so it won't change that file. `),
      message,
    );
    // A plain reload shows the same saved version (the service worker serves the app from its
    // cache), so the message names the ways a new version really arrives.
    assert.match(message, /Update the timer: tap Update when it offers a new version, or close the timer completely and open it again\./);
    assert.doesNotMatch(message, /reload/i);
    assert.ok(message.endsWith(`If that doesn't help, fix or delete ${them} on GitHub.`), message);
  }
});

// ---- scheduling (fake timers) ------------------------------------------------------------------

test('scheduling: first sync on start, upload after 4 s of quiet, at most one upload run per 15 s', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(0);
  assert.equal(github.counts.tree, 1);
  assert.equal(a.engine.status.state, 'idle');

  await clock.advance(20 * SEC);
  await a.add();
  await clock.advance(0);
  assert.deepEqual([a.engine.status.state, a.engine.status.pending], ['pending', 1]);
  await clock.advance(4 * SEC - 1);
  assert.equal(github.counts.putContents, 0);
  await clock.advance(1);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
  const lastRun = clock.now();

  // Changes in quick succession: one upload, no earlier than 15 s after the previous run.
  await a.add();
  await clock.advance(SEC);
  await a.add();
  await clock.advance(SEC);
  await a.add();
  await clock.advance(4 * SEC);
  assert.equal(github.counts.putContents, 1);
  await clock.advance(lastRun + 15 * SEC - clock.now() - 1);
  assert.equal(github.counts.putContents, 1);
  await clock.advance(1);
  assert.equal(github.counts.putContents, 2);
  assert.equal(remoteSolves(github, DEC).length, 4);
});

test('scheduling: no network while the timer is busy; deferred work runs on notifyIdle()', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(20 * SEC);
  github.resetCounts();
  a.state.busy = true;
  await a.add();
  await clock.advance(60 * SEC); // the upload is long due; the periodic pull (at 90 s) is not
  assert.equal(github.counts.total, 0);
  a.engine.notifyIdle(); // still busy: nothing happens
  await clock.advance(0);
  assert.equal(github.counts.total, 0);
  a.state.busy = false;
  a.engine.notifyIdle();
  await clock.advance(0);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('scheduling: a missed notifyIdle() is made up for by the next periodic pull', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(20 * SEC);
  a.state.busy = true;
  await a.add();
  await clock.advance(10 * SEC);
  a.state.busy = false; // nobody calls notifyIdle()
  await clock.advance(59 * SEC);
  assert.equal(github.counts.putContents, 0);
  await clock.advance(1 * SEC); // 90 s after the first pull
  assert.equal(github.counts.putContents, 1);
});

test('a run in progress pauses while the timer is busy', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add();
  let armed = true;
  github.onRequest = (request) => {
    if (armed && request.endpoint === 'tree') {
      armed = false;
      a.state.busy = true; // a solve starts while the file list is being read
    }
  };
  let done = false;
  const run = a.engine.syncNow().then(() => {
    done = true;
  });
  await clock.advance(30 * SEC);
  assert.deepEqual([github.counts.tree, github.counts.putContents, done], [1, 0, false]);
  assert.equal(a.engine.status.state, 'syncing');
  a.state.busy = false;
  a.engine.notifyIdle();
  await run;
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('a paused run resumes at the next periodic pull when notifyIdle() is missed', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start(); // first pull at T0; periodic pulls are due 90 s after the last one
  await clock.advance(20 * SEC);
  await a.add();
  let armed = true;
  github.onRequest = (request) => {
    if (armed && request.endpoint === 'tree') {
      armed = false;
      a.state.busy = true;
    }
  };
  await clock.advance(4 * SEC); // the upload run reads the file list, then pauses
  assert.deepEqual([github.counts.tree, github.counts.putContents], [2, 0]);
  a.state.busy = false; // nobody calls notifyIdle()
  await clock.advance(T0 + 90 * SEC - clock.now() - 1);
  assert.equal(github.counts.putContents, 0);
  await clock.advance(1);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('scheduling: pulls every 90 s while visible, and when shown again if the last pull is over 15 s old', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(0);
  assert.equal(github.counts.tree, 1);
  await clock.advance(90 * SEC);
  assert.equal(github.counts.tree, 2);
  await clock.advance(90 * SEC);
  assert.equal(github.counts.tree, 3);

  a.setVisible(false);
  await clock.advance(10 * MIN);
  assert.equal(github.counts.tree, 3, 'no pulls while hidden');
  a.setVisible(true);
  await clock.advance(0);
  assert.equal(github.counts.tree, 4, 'pull when shown again');

  a.setVisible(false);
  await clock.advance(5 * SEC);
  a.setVisible(true);
  await clock.advance(0);
  assert.equal(github.counts.tree, 4, 'the last pull is only 5 s old');
  await clock.advance(85 * SEC - 1);
  assert.equal(github.counts.tree, 4);
  await clock.advance(1);
  assert.equal(github.counts.tree, 5, '90 s after the last pull');
});

test('scheduling: offline pauses syncing; coming back online syncs at once', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(20 * SEC);
  a.setOnline(false);
  assert.equal(a.engine.status.state, 'offline');
  await a.add();
  await clock.advance(30 * SEC);
  assert.equal(github.counts.putContents, 0);
  assert.deepEqual([a.engine.status.state, a.engine.status.pending], ['offline', 1]);
  a.setOnline(true);
  await clock.advance(0);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('hiding the page uploads waiting changes right away', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  await clock.advance(SEC);
  assert.equal(github.counts.putContents, 0);
  a.setVisible(false);
  await clock.advance(0);
  assert.equal(github.counts.putContents, 1);
});

test('runs never overlap; requests during a run add exactly one more run', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, delay: 100 });
  await a.add();
  const calls = [a.engine.syncNow()];
  let once = true;
  github.onRequest = (request) => {
    if (once && request.endpoint === 'putContents') {
      once = false;
      a.add(); // a change lands while the upload is in flight
      calls.push(a.engine.syncNow(), a.engine.syncNow(), a.engine.syncNow());
    }
  };
  await clock.advance(10 * SEC);
  const results = await Promise.all(calls);
  assert.deepEqual(github.requests.map((r) => r.endpoint), ['repo', 'tree', 'putContents', 'tree', 'putContents']);
  assert.equal(a.traffic.maxInFlight, 1);
  assert.equal(results[0].state, 'pending', 'the first run ended with the new change still waiting');
  assert.ok(results.slice(1).every((s) => s.state === 'idle'));
  assert.equal(remoteSolves(github, DEC).length, 2);
});

test('uploads are at least writeGap apart', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { writeGap: 1000 } });
  await a.add();
  await a.add({ e: '222' });
  await a.add({ d: Date.UTC(2026, 10, 15) });
  const done = a.engine.syncNow();
  await clock.advance(5 * SEC);
  assert.equal((await done).state, 'idle');
  const at = github.requests.filter((r) => r.endpoint === 'putContents').map((r) => r.at - T0);
  assert.deepEqual(at, [0, 1000, 2000]);
});

// ---- errors --------------------------------------------------------------------------------

test('rate limit: nothing is sent before GitHub\'s reset time, not even by syncNow()', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(20 * SEC);
  const reset = Math.floor(clock.now() / 1000) + 600;
  github.failNext(1, {
    status: 403,
    endpoint: 'tree',
    message: 'API rate limit exceeded for user ID 1.',
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
  });
  await a.add();
  await clock.advance(4 * SEC); // this upload run hits the limit
  assert.equal(a.engine.status.state, 'error');
  assert.match(a.engine.status.message, /slow down/);

  github.resetCounts();
  await a.add();
  a.setOnline(true);
  a.setVisible(false);
  a.setVisible(true);
  assert.equal((await a.engine.syncNow()).state, 'error');
  await clock.advance(reset * 1000 - clock.now() - 1);
  assert.equal(github.counts.total, 0);
  await clock.advance(1);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(remoteSolves(github, DEC).length, 2);
});

test('rate limit: retry-after is honoured to the millisecond', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(0);
  github.failNext(1, { status: 429, endpoint: 'tree', headers: { 'retry-after': '30' } });
  await a.engine.syncNow();
  assert.equal(a.engine.status.state, 'error');
  github.resetCounts();
  await clock.advance(30 * SEC - 1);
  assert.equal(github.counts.total, 0);
  await clock.advance(1);
  assert.equal(github.counts.tree, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('rate limit without a reset time: wait 1 min, then 2 min', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(0);
  github.resetCounts();
  github.failNext(2, { status: 403, endpoint: 'tree', message: 'You have exceeded a secondary rate limit.' });
  const start = clock.now();
  await a.engine.syncNow();
  await clock.advance(10 * MIN);
  assert.deepEqual(github.requests.filter((r) => r.endpoint === 'tree').map((r) => r.at - start), [0, MIN, 3 * MIN]);
  assert.equal(a.engine.status.state, 'idle');
});

test('server errors back off exponentially from 30 s to at most 10 min, then recover', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(0);
  github.resetCounts();
  github.failNext(7, { status: 502, endpoint: 'tree' });
  await a.engine.syncNow();
  assert.equal(a.engine.status.state, 'error');
  assert.match(a.engine.status.message, /isn't responding properly\. Sync will try again in 30 seconds\./);
  await a.add(); // a local change does not cut the backoff short
  await clock.advance(60 * MIN);
  const at = github.requests.filter((r) => r.endpoint === 'tree').map((r) => r.at);
  const gaps = at.slice(1).map((t, i) => (t - at[i]) / SEC);
  assert.deepEqual(gaps, [30, 60, 120, 240, 480, 600, 600]);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(github.counts.putContents, 1);
});

test('network errors: offline state, retry after 60 s, or at once when back online', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  github.resetCounts();
  github.failNextNetwork(1, { endpoint: 'tree' });
  await a.engine.syncNow();
  assert.equal(a.engine.status.state, 'offline');
  await a.add(); // waits for the retry, not for the 4 s upload delay
  await clock.advance(60 * SEC - 1);
  assert.equal(github.counts.tree, 1);
  await clock.advance(1);
  assert.deepEqual([github.counts.tree, github.counts.putContents], [2, 1]);
  assert.equal(a.engine.status.state, 'idle');

  github.failNextNetwork(1, { endpoint: 'tree' });
  await a.add();
  await clock.advance(15 * SEC);
  assert.equal(a.engine.status.state, 'offline');
  a.setOnline(true);
  await clock.advance(0);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(github.counts.putContents, 2);
});

test('auth errors stop automatic syncing until syncNow()', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  github.failNext(1, { status: 401, endpoint: 'tree', message: 'Bad credentials' });
  a.engine.start();
  await clock.advance(0);
  assert.equal(a.engine.status.state, 'auth');
  assert.equal(
    a.engine.status.message,
    'GitHub rejected the sync token. It may have expired or been revoked. Open Settings > Sync and connect again.',
  );
  github.resetCounts();
  await a.add();
  await clock.advance(10 * MIN);
  a.setVisible(false);
  a.setVisible(true);
  a.setOnline(true);
  await clock.advance(10 * MIN);
  assert.equal(github.counts.total, 0);
  assert.deepEqual([a.engine.status.state, a.engine.status.pending], ['auth', 1]);

  assert.equal((await a.engine.syncNow()).state, 'idle');
  assert.equal(github.counts.putContents, 1);
  await clock.advance(20 * SEC); // automatic syncing is back
  await a.add();
  await clock.advance(4 * SEC);
  assert.equal(github.counts.putContents, 2);
});

test('a missing repository or permission needs the user; reconfigure() or syncNow() resumes', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  github.failNext(1, { status: 404, endpoint: 'repo' });
  let status = await a.engine.syncNow();
  assert.equal(status.state, 'auth');
  assert.match(status.message, /^Can't find the sync repository/);
  status = await a.engine.reconfigure();
  assert.equal(status.state, 'idle');

  await a.add();
  github.failNext(1, { status: 403, endpoint: 'putContents', message: 'Resource not accessible by personal access token' });
  status = await a.engine.syncNow();
  assert.equal(status.state, 'auth');
  assert.match(status.message, /Contents: Read and write/);
  assert.equal(status.pending, 1);
  assert.equal((await a.engine.syncNow()).state, 'idle');
});

test('a token without write access stops before any upload', async () => {
  const { clock, github } = world({ canPush: false });
  const a = device({ clock, github });
  await a.add();
  const status = await a.engine.syncNow();
  assert.equal(status.state, 'auth');
  assert.equal(status.message, 'This token can read the repository but not save to it. Give it Contents: Read and write.');
  assert.deepEqual([github.counts.tree, github.counts.putContents], [0, 0]);
});

test('an unusable stored repository name needs the user and sends nothing', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, config: { repo: 'not a repo', token: FAKE_TOKEN } });
  a.engine.start();
  await clock.advance(MIN);
  assert.equal(a.engine.status.state, 'auth');
  assert.match(a.engine.status.message, /Settings > Sync/);
  assert.equal(github.counts.total, 0);
});

// ---- status, configuration and lifecycle -----------------------------------------------------

test('status: transitions, pending counts, and an event only when something changed', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, config: null });
  assert.equal(a.engine.status.state, 'off');
  assert.ok(Object.isFrozen(a.engine.status));
  a.engine.start();
  await clock.advance(0);
  assert.deepEqual(a.statuses, [], 'nothing changed');

  await a.add();
  await clock.advance(10 * SEC);
  assert.deepEqual(a.engine.status, { state: 'off', message: 'Sync is off. Times are saved on this device only.', lastSyncAt: null, repo: null, pending: 1 });
  assert.equal(github.counts.total, 0, 'no network without a configuration');

  a.state.config = CONFIG;
  await a.engine.reconfigure();
  assert.deepEqual(a.engine.status, { state: 'idle', message: 'All times are synced.', lastSyncAt: T0 + 10 * SEC, repo: REPO, pending: 0 });
  await a.add();
  await clock.advance(15 * SEC);
  const trail = a.statuses.map((s) => `${s.state}:${s.pending}`);
  assert.deepEqual(trail, ['off:1', 'syncing:1', 'syncing:0', 'idle:0', 'pending:1', 'syncing:1', 'syncing:0', 'idle:0']);
  for (let i = 1; i < a.statuses.length; i++) assert.notDeepEqual(a.statuses[i], a.statuses[i - 1]);
  assert.equal(a.engine.status.lastSyncAt, T0 + 25 * SEC);

  a.state.config = null; // "Disconnect"
  assert.equal((await a.engine.reconfigure()).state, 'off');
  assert.equal(a.engine.status.repo, null);
});

test('the default branch is looked up once, and again after reconfigure()', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add();
  await a.engine.syncNow();
  await a.engine.syncNow();
  await a.engine.syncNow();
  assert.equal(github.counts.repo, 1);
  github.branch = 'trunk'; // the default branch was renamed on GitHub
  await a.add();
  assert.equal((await a.engine.syncNow()).state, 'idle', 'the new branch name is looked up');
  assert.equal(github.counts.repo, 2);
  assert.equal(JSON.parse(github.readFile(DEC)).solves.length, 2, 'the new solve went to the renamed branch');
  assert.equal((await a.engine.reconfigure()).state, 'idle');
  assert.equal(github.counts.repo, 3);
});

test('a missing branch that was not cached is still an error for the user', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  await a.add();
  const fetchFor = github.fetch.bind(github);
  // GitHub names a default branch that does not exist (it should never, but the run must end).
  github.fetch = async (url, init) => {
    const res = await fetchFor(url, init);
    if (/\/repos\/[^/]+\/[^/]+$/.test(new URL(url).pathname)) {
      const json = await res.json();
      return new Response(JSON.stringify({ ...json, default_branch: 'gone' }), { status: 200, headers: res.headers });
    }
    return res;
  };
  assert.equal((await a.engine.syncNow()).state, 'auth');
  assert.equal(github.counts.repo, 1, 'looked up once: the branch was fresh');
});

test('switching repositories uploads everything there; switching back only re-reads', async () => {
  const clock = new FakeClock();
  const first = new FakeGitHub({ now: clock.now });
  const second = new FakeGitHub({ now: clock.now, name: 'other-times' });
  const githubFor = (cfg) => (cfg.repo === second.fullName ? second : first);
  const a = device({ clock, github: first, githubFor });
  await a.add();
  await a.add({ e: '222' });
  await a.engine.syncNow();

  a.state.config = { repo: second.fullName, token: FAKE_TOKEN };
  let status = await a.engine.reconfigure();
  assert.deepEqual([status.state, status.repo], ['idle', second.fullName]);
  assert.deepEqual(second.paths(), first.paths());

  first.resetCounts();
  a.state.config = CONFIG;
  status = await a.engine.reconfigure();
  assert.equal(status.state, 'idle');
  assert.deepEqual([first.counts.blob, first.counts.putContents], [2, 0]);
});

test('reconfigure() cancels a run in progress; its callers get the new run\'s result', async () => {
  const clock = new FakeClock();
  const first = new FakeGitHub({ now: clock.now });
  const second = new FakeGitHub({ now: clock.now, name: 'other-times' });
  const githubFor = (cfg) => (cfg.repo === second.fullName ? second : first);
  const a = device({ clock, github: first, githubFor, delay: 100 });
  await a.add();
  const earlier = a.engine.syncNow();
  await clock.advance(150); // repository facts read; the file list request is in flight
  a.state.config = { repo: second.fullName, token: FAKE_TOKEN };
  const later = a.engine.reconfigure();
  await clock.advance(5 * SEC);
  const [s1, s2] = await Promise.all([earlier, later]);
  assert.deepEqual([s1.state, s1.repo], ['idle', second.fullName]);
  assert.deepEqual(s2, s1);
  assert.equal(first.counts.putContents, 0, 'the cancelled run uploaded nothing');
  assert.deepEqual(second.paths(), [DEC]);
  assert.equal(a.traffic.maxInFlight, 1);
});

test('stop() removes every listener and timer', async () => {
  const { clock, github } = world();
  const a = device({ clock, github });
  a.engine.start();
  await clock.advance(0);
  assert.ok(clock.timerCount > 0);
  a.engine.stop();
  assert.equal(clock.timerCount, 0);
  assert.equal(a.engine.status.state, 'off');
  github.resetCounts();
  await a.add();
  a.setVisible(false);
  a.setVisible(true);
  a.setOnline(true);
  await clock.advance(10 * MIN);
  assert.equal(github.counts.total, 0);
  a.engine.start(); // and it can start again
  await clock.advance(0);
  assert.equal(github.counts.putContents, 1);
});

test('stop() during a run: nothing more is sent, and syncNow() callers get the stopped status', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, delay: 100 });
  await a.add();
  const pending = a.engine.syncNow();
  await clock.advance(150); // the file list request is in flight
  a.engine.stop();
  await clock.advance(SEC);
  assert.equal((await pending).state, 'off');
  assert.deepEqual(github.requests.map((r) => r.endpoint), ['repo', 'tree']);
  assert.deepEqual((await a.store.shardMetas()).map((m) => [m.path, m.sha, m.dirty]), [[DEC, null, true]]);
  assert.equal(clock.timerCount, 0);
});

test('testConnection() checks the input, then asks GitHub, and answers in plain language', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, config: null });
  const check = (repo, token = FAKE_TOKEN) => a.engine.testConnection({ repo, token });

  assert.deepEqual(await check('octocat'), {
    ok: false,
    code: 'invalid_repo',
    message: 'Enter the repository as owner/name, for example octocat/cube-times.',
  });
  assert.equal((await check(FAKE_TOKEN)).code, 'invalid_repo');
  assert.equal((await check('octocat/..')).code, 'invalid_repo');
  assert.equal((await check(REPO, 'not a token')).code, 'invalid_token');
  assert.equal(github.counts.total, 0, 'checked locally first');

  assert.deepEqual(await check(REPO, `ghp_${'x'.repeat(36)}`), {
    ok: false,
    code: 'auth',
    message: 'GitHub rejected this token. It may be mistyped, expired, or revoked.',
  });
  assert.deepEqual(await check('octocat/missing'), {
    ok: false,
    code: 'not_found',
    message: "Can't find that repository, or this token isn't allowed to use it. Check the name and that the token includes this repository.",
  });
  github.failNextNetwork(1);
  assert.deepEqual(await check(REPO), { ok: false, code: 'network', message: "Can't reach GitHub. Check your internet connection." });
  github.failNext(1, { status: 503 });
  assert.equal((await check(REPO)).code, 'server');
  github.failNext(1, { status: 429 });
  assert.equal((await check(REPO)).code, 'rate_limit');
  github.canPush = false;
  assert.deepEqual(await check(REPO), {
    ok: false,
    code: 'read_only',
    message: 'This token can read the repository but not save to it. Give it Contents: Read and write.',
  });
  github.canPush = true;
  assert.deepEqual(await check(`  ${REPO} `, ` ${FAKE_TOKEN}\n`), {
    ok: true,
    repo: { fullName: REPO, private: true, defaultBranch: 'main', canPush: true },
  });
  assert.deepEqual(a.statuses, [], 'the engine itself is untouched');
});

// ---- with the real store -----------------------------------------------------------------------

/** Every record (tombstones too) a store holds, in canonical form. */
async function storedRecords(store) {
  const shards = await Promise.all((await store.shardMetas()).map((meta) => store.readShard(meta.path)));
  return canon(mergeSolves(shards.flatMap((shard) => shard?.solves ?? []), []));
}

test('works with the real store (js/store.js over MemoryBackend)', async () => {
  const clock = new FakeClock();
  const first = new FakeGitHub({ now: clock.now });
  const second = new FakeGitHub({ now: clock.now, name: 'other-times' });
  const open = async () => {
    const store = await openStore({ backend: new MemoryBackend(), now: clock.now });
    const state = { config: CONFIG };
    const engine = new SyncEngine({
      store,
      loadConfig: () => state.config,
      createClient: (cfg) => {
        const github = cfg.repo === second.fullName ? second : first;
        return new GitHubClient({ ...cfg, fetch: github.fetch, now: clock.now });
      },
      env: {},
      now: clock.now,
      timers: clock,
      writeGap: 0,
    });
    return { store, engine, state };
  };
  const a = await open();
  const b = await open();
  const solve = (fields = {}) => ({ e: '333', s: 1, t: 12_345, p: 0, sc: "R U R' U'", ...fields });

  const kept = await a.store.add(solve());
  const doomed = await a.store.add(solve({ t: 15_000 }));
  await a.store.add(solve({ e: '222', t: 4567 }));
  await a.store.add(solve({ d: Date.UTC(2026, 10, 3, 9) }));
  assert.equal((await a.engine.syncNow()).state, 'idle');
  await b.store.add(solve({ t: 9999, c: 'PB ✓' }));
  assert.equal((await b.engine.syncNow()).state, 'idle');
  await clock.advance(SEC);
  await b.store.update(kept.id, { p: 2000 });
  assert.equal(await b.store.remove(doomed.id), true);
  await b.engine.syncNow();
  await a.engine.syncNow();

  for (const dev of [a, b]) assert.deepEqual([dev.engine.status.state, dev.engine.status.pending], ['idle', 0]);
  const records = await storedRecords(a.store);
  assert.equal(records, await storedRecords(b.store));
  const remote = first.paths().flatMap((path) => parseShard(first.readFile(path), path).solves);
  assert.equal(canon(mergeSolves(remote, [])), records);
  assert.deepEqual((await a.store.exportAll()).map((s) => s.id).sort(), (await b.store.exportAll()).map((s) => s.id).sort());
  assert.equal((await a.store.exportAll()).find((s) => s.id === kept.id).p, 2000);

  // Another repository: the store forgets the old shas and everything is uploaded there.
  a.state.config = { repo: second.fullName, token: FAKE_TOKEN };
  assert.equal((await a.engine.reconfigure()).state, 'idle');
  assert.deepEqual(second.paths(), first.paths());
  for (const path of first.paths()) assert.equal(second.readFile(path), first.readFile(path), path);
});

// ---- randomized convergence ------------------------------------------------------------------

function injectFault(rand, github, clock, raceWriter) {
  const r = rand();
  const endpoint = [undefined, 'tree', 'blob', 'putContents', 'getContents'][Math.floor(rand() * 5)];
  if (r < 0.12) github.raceNextPut(raceWriter);
  else if (r < 0.2) github.failNext(1 + Math.floor(rand() * 2), { status: [500, 502, 503][Math.floor(rand() * 3)], endpoint });
  else if (r < 0.28) github.failNextNetwork(1, { endpoint, when: rand() < 0.5 ? 'before' : 'after' });
  else if (r < 0.31) github.failNext(1, { status: 500, endpoint: 'putContents', when: 'after' });
  else if (r < 0.34) {
    const reset = String(Math.floor(clock.now() / 1000) + 20);
    github.failNext(1, { status: 403, endpoint, message: 'API rate limit exceeded', headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } });
  }
}

/** Local changes through FakeStore (seeded ids, so a failing seed replays exactly). */
async function fakeStoreDevice({ name, seed, now }) {
  let n = 0;
  const store = new FakeStore({ now, newId: () => `${name}${seed}-${n++}` });
  return {
    store,
    add: (fields) => store.add(fields),
    update: (id, patch) => store.update(id, patch),
    remove: (id) => store.remove(id),
    records: async () => store.records(),
  };
}

/** Local changes through the real store over MemoryBackend. */
async function realStoreDevice({ now }) {
  const store = await openStore({ backend: new MemoryBackend(), now });
  const records = async () => {
    const shards = await Promise.all((await store.shardMetas()).map((meta) => store.readShard(meta.path)));
    return mergeSolves(shards.flatMap((shard) => shard?.solves ?? []), []);
  };
  return {
    store,
    add: (fields) => store.add(fields),
    update: (id, patch) => store.update(id, { ...patch, c: patch.c ?? null }), // null removes the comment
    async remove(id) {
      await store.remove(id);
      return (await records()).find((solve) => solve.id === id); // the tombstone
    },
    records,
  };
}

async function convergence(seed, rounds, makeDevice = fakeStoreDevice) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const clock = new FakeClock(Date.UTC(2026, 11, 20, 12));
  const github = new FakeGitHub({ now: clock.now });
  const versions = []; // every version of every solve ever written anywhere
  let others = 0;

  // "Another device" that sneaks a new solve into a file just before an upload lands.
  const raceWriter = (path, text) => {
    const { event, month } = parseShardPath(path);
    const d = Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 2) + Math.floor(rand() * DAY);
    const solve = { id: `x${seed}-${others++}`, e: event, s: 1, t: 5000 + Math.floor(rand() * 5000), p: 0, sc: 'other', d, u: d };
    versions.push(solve);
    return addToFile(solve)(path, text);
  };

  const devices = [];
  for (const name of ['a', 'b', 'c']) {
    const skew = Math.round((rand() - 0.5) * 10 * SEC); // device clocks disagree by up to 10 s
    const now = () => clock.now() + skew;
    const local = await makeDevice({ name, seed, now });
    const engine = new SyncEngine({
      store: local.store,
      loadConfig: () => CONFIG,
      createClient: (cfg) => new GitHubClient({ ...cfg, fetch: github.fetch, now }),
      env: {},
      now,
      timers: clock,
      writeGap: 0,
    });
    devices.push({ name, local, engine, now });
  }

  for (let round = 0; round < rounds; round++) {
    await clock.advance(Math.floor(rand() * 3 * SEC));
    const dev = pick(devices);
    const live = (await dev.local.records()).filter((s) => !s.x);
    const action = rand();
    if (action < 0.4 || live.length === 0) {
      const fields = {
        e: pick(['333', '222', 'minx']),
        s: 1 + Math.floor(rand() * 3),
        t: 3000 + Math.floor(rand() * 60_000),
        p: pick([0, 0, 0, 2000, -1]),
        sc: pick(["R U R' U'", 'F2 D’ ✓', '']),
        d: dev.now() - Math.floor(rand() * 80 * DAY), // spread over several monthly files
      };
      if (rand() < 0.3) fields.c = pick(['nice', 'pop 🧊', 'lockup']);
      versions.push(await dev.local.add(fields));
    } else if (action < 0.55) {
      versions.push(await dev.local.update(pick(live).id, { p: pick([0, 2000, -1]), c: pick([undefined, 'edited']) }));
    } else if (action < 0.65) {
      versions.push(await dev.local.remove(pick(live).id));
    } else {
      injectFault(rand, github, clock, raceWriter);
      await dev.engine.syncNow();
    }
  }

  // The network calms down and every backoff and rate limit runs out; then every device syncs.
  github.clearFaults();
  await clock.advance(2 * 60 * MIN);
  for (let pass = 0; pass < 2; pass++) for (const dev of devices) await dev.engine.syncNow();
  const uploads = github.counts.putContents;
  for (const dev of devices) await dev.engine.syncNow();
  assert.equal(github.counts.putContents, uploads, `seed ${seed}: still uploading after two full passes`);

  const expected = mergeSolves(versions, []);
  for (const dev of devices) {
    const label = `seed ${seed}, device ${dev.name}`;
    assert.equal(canon(await dev.local.records()), canon(expected), label);
    assert.deepEqual([dev.engine.status.state, dev.engine.status.pending], ['idle', 0], `${label}: ${dev.engine.status.message}`);
  }
  const remote = github.paths().flatMap((path) => parseShard(github.readFile(path), path).solves);
  assert.equal(canon(mergeSolves(remote, [])), canon(expected), `seed ${seed}: repository`);
  return { faults: github.counts.failed, conflicts: github.requests.filter((r) => r.status === 409 || r.status === 422).length };
}

test('randomized convergence: devices editing, deleting and syncing in any order through faults end up identical', async () => {
  let faults = 0;
  let conflicts = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const result = await convergence(seed, 250);
    faults += result.faults;
    conflicts += result.conflicts;
  }
  assert.ok(faults > 50, `the scenario injected faults (${faults})`);
  assert.ok(conflicts > 10, `the scenario produced upload conflicts (${conflicts})`);
});

test('randomized convergence with the real store', async () => {
  let faults = 0;
  let conflicts = 0;
  for (let seed = 101; seed <= 103; seed++) {
    const result = await convergence(seed, 250, realStoreDevice);
    faults += result.faults;
    conflicts += result.conflicts;
  }
  assert.ok(faults > 10 && conflicts > 5, `faults ${faults}, conflicts ${conflicts}`);
});

// ---- review fixes: hidden pages, rate limit + offline, deleted files, hung requests ----------

test('a run that failed while the page was hidden is retried as soon as the page is shown', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  github.failNextNetwork(1, { endpoint: 'tree' });
  a.setVisible(false); // the upload starts as the page is hidden; the phone cuts the connection
  await clock.advance(0);
  assert.equal(a.engine.status.state, 'offline');
  assert.equal(github.counts.putContents, 0);
  a.setVisible(true);
  await clock.advance(0);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(github.counts.putContents, 1);
});

test('a run the page was hidden during starts again as soon as the page is shown', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, delay: 100, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  github.failNextNetwork(1, { endpoint: 'tree' }); // how the cut connection would end
  const run = a.engine.syncNow();
  await clock.advance(50); // the file list request is in flight
  a.setVisible(false);
  a.setVisible(true); // shown again before the request fails
  await clock.advance(SEC);
  assert.equal((await run).state, 'idle', "the caller gets the new run's result");
  assert.equal(github.counts.putContents, 1);
  assert.ok(!a.statuses.some((s) => s.state === 'offline'), 'never reported as offline');
});

test('a request left hanging while the page was hidden is dropped when the page is shown', async () => {
  const { clock, github } = world();
  const real = github.fetch;
  const signals = [];
  let hang = false;
  github.fetch = (url, init) => {
    if (!hang) return real(url, init);
    signals.push(init.signal);
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  hang = true; // the phone locks; its connection dies without an error
  a.setVisible(false); // uploads the waiting change at once
  await clock.advance(15 * SEC);
  assert.deepEqual([signals.length, a.engine.status.state], [1, 'syncing']);
  hang = false;
  a.setVisible(true);
  await clock.advance(0);
  assert.equal(signals[0].aborted, true);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(github.counts.putContents, 1);
  assert.ok(!a.statuses.some((s) => s.state === 'offline'));
});

test('a page shown again while offline lets the run go on; its network failure is retried after 5 s', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, delay: 100, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  github.failNextNetwork(1, { endpoint: 'tree' });
  const run = a.engine.syncNow();
  await clock.advance(50); // the file list request is in flight
  a.setVisible(false);
  a.setOnline(false);
  a.setVisible(true); // shown while offline: nothing to start again yet
  a.setOnline(true); // the network is back before the request fails
  await clock.advance(50);
  assert.equal((await run).state, 'offline');
  github.resetCounts();
  await clock.advance(5 * SEC - 1);
  assert.equal(github.counts.total, 0);
  await clock.advance(1 + 500);
  assert.equal(github.counts.putContents, 1);
  assert.equal(a.engine.status.state, 'idle');
});

test('callers of a run cancelled to start again still get an answer when the device goes offline', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, delay: 100, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(20 * SEC);
  await a.add();
  const run = a.engine.syncNow();
  await clock.advance(50); // the file list request is in flight
  a.setVisible(false);
  a.setVisible(true); // the run is cancelled, to start again...
  a.setOnline(false); // ...but the device goes offline before it has stopped
  await clock.advance(SEC);
  assert.equal((await run).state, 'offline');
  assert.equal(github.counts.putContents, 0);
  a.setOnline(true);
  await clock.advance(SEC);
  assert.equal(a.engine.status.state, 'idle');
  assert.equal(github.counts.putContents, 1);
});

test('going offline during a rate limit keeps its message', async () => {
  const { clock, github } = world();
  const a = device({ clock, github, engine: { pullInterval: 1e9 } });
  a.engine.start();
  await clock.advance(0);
  github.failNext(1, { status: 429, endpoint: 'tree', headers: { 'retry-after': '30' } });
  await a.engine.syncNow();
  assert.match(a.engine.status.message, /slow down/);
  a.setOnline(false);
  assert.match(a.engine.status.message, /slow down/);
});

test('solves read from a file with unreadable entries are uploaded again if that file is deleted', async () => {
  const { clock, github } = world();
  github.writeFile(DEC, serializeShard('333', '2026-12', [solveIn(DEC, 'good'), solveIn(DEC, 'odd', { p: 1234 })]));
  const a = device({ clock, github });
  assert.equal((await a.engine.syncNow()).state, 'error');
  assert.ok(a.store.get('good'));
  github.deleteFile(DEC);
  assert.equal((await a.engine.syncNow()).state, 'idle');
  assert.deepEqual(remoteSolves(github, DEC).map((s) => s.id), ['good']);
});

test('reconfigure() ends a request that hangs, and syncs again at once', async () => {
  const { clock, github } = world();
  const real = github.fetch;
  const signals = [];
  let hang = true;
  github.fetch = (url, init) => {
    if (!hang) return real(url, init);
    signals.push(init.signal);
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const a = device({ clock, github });
  await a.add();
  const first = a.engine.syncNow();
  await clock.advance(0);
  assert.equal(signals.length, 1);
  hang = false;
  const second = a.engine.reconfigure();
  await clock.advance(0);
  assert.equal(signals[0].aborted, true);
  const [s1, s2] = await Promise.all([first, second]);
  assert.deepEqual([s1.state, s2.state], ['idle', 'idle']);
  assert.equal(remoteSolves(github, DEC).length, 1);
});
