// Sync engine (DESIGN.md section 10.2): keeps the local store and the private GitHub data
// repository in step, one shard file (event + UTC month) at a time.
//
// A run first pulls (lists the repository's files and merges every file whose sha differs
// from the one this device last saw), then pushes (uploads every dirty shard, one at a time,
// naming the version it replaces). A conflict means "download, merge, upload again". The
// merge rule in js/sync/merge.js gives the same result in any order, so all devices converge.
// A remote file this version can't fully read is never overwritten.
//
// Pure: the store, the client factory, the clock, the timers and the browser environment
// (document, window, navigator) are injected; the defaults are read from globalThis only
// when the engine is created, so this module imports cleanly in Node.

import { Emitter } from '../util/bus.js';
import { isValidRepo, isPlausibleToken } from '../pairing.js';
import { GitHubClient, GitHubError } from './github.js';
import { parseShard, serializeShard, parseShardPath, isTombstone, NewerFormatError } from './merge.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
// A page that becomes visible pulls only when its last pull is older than this.
const VISIBLE_PULL_GAP = 15 * SECOND;
// Retry after a network failure (an 'online' event retries sooner).
const OFFLINE_RETRY = MINUTE;
// ...but soon after a failure of a run the page was hidden during: a phone that locks or
// switches apps cuts the connection, and the network is probably fine once the page is back.
// (Such a run still going when the page is shown starts again at once, unless offline then.)
const RESUME_RETRY = 5 * SECOND;
// Other failures back off exponentially: 30 s, 1 min, 2 min, ... at most 10 min.
const BACKOFF_MIN = 30 * SECOND;
const BACKOFF_MAX = 10 * MINUTE;
// Repeated rate limits wait at least 1 min, 2 min, 4 min, ... at most 10 min.
const RATE_LIMIT_MIN = MINUTE;
// Uploads retried after a conflict before giving up on that file for this run.
const MAX_CONFLICT_RETRIES = 3;
// A periodic pull timer firing this close to its due time counts as due.
const TIMER_SLACK = SECOND;

const STATUS_KEYS = ['state', 'message', 'lastSyncAt', 'repo', 'pending'];

const MESSAGES = {
  off: 'Sync is off. Times are saved on this device only.',
  waiting: 'Waiting for the first sync.',
  idle: 'All times are synced.',
  pending: 'Changes on this device are waiting to be uploaded.',
  syncing: 'Syncing with GitHub…',
  offline: "You're offline. Times are saved on this device and will sync when you're back online.",
  badConfig: 'The sync settings are incomplete. Open Settings > Sync and connect again.',
  readOnly: 'This token can read the repository but not save to it. Give it Contents: Read and write.',
  auth: 'GitHub rejected the sync token. It may have expired or been revoked. Open Settings > Sync and connect again.',
  forbidden:
    "GitHub didn't let the timer save to the repository. Make sure the token has Contents: Read and write, then open Settings > Sync and connect again.",
  not_found:
    "Can't find the sync repository, or the token isn't allowed to use it. Open Settings > Sync to check the repository name and token.",
};

// testConnection() answers, written for someone who has never used GitHub's API.
const CONNECT_MESSAGES = {
  invalid_repo: 'Enter the repository as owner/name, for example octocat/cube-times.',
  invalid_token: "That doesn't look like a GitHub token. Copy the whole token from GitHub and paste it again.",
  auth: 'GitHub rejected this token. It may be mistyped, expired, or revoked.',
  not_found:
    "Can't find that repository, or this token isn't allowed to use it. Check the name and that the token includes this repository.",
  read_only: 'This token can read the repository but not save to it. Give it Contents: Read and write.',
  network: "Can't reach GitHub. Check your internet connection.",
  forbidden: "GitHub didn't let this token use that repository. Check the token's repository access and permissions.",
  rate_limit: 'GitHub is limiting requests right now. Wait a few minutes and try again.',
  server: 'GitHub is having trouble right now. Try again in a few minutes.',
  other: "Couldn't connect to GitHub. Try again.",
};

/** Thrown inside a run that stop() or reconfigure() superseded. */
class Cancelled extends Error {}

/** A failure only the user can fix (state 'auth'); the message says how. */
class NeedsUserError extends Error {}

/** isValidRepo() also accepts "." and "..", which no GitHub repository can be called. */
function usableRepo(repo) {
  return isValidRepo(repo) && !/\/\.{1,2}$/.test(repo);
}

/** Repository names are case-insensitive on GitHub. */
function repoKey(repo) {
  return typeof repo === 'string' ? repo.toLowerCase() : null;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** "in 30 seconds", "in about 5 minutes". */
function inAbout(ms) {
  const seconds = Math.max(1, Math.ceil(ms / SECOND));
  if (seconds < 60) return `in ${plural(seconds, 'second')}`;
  return `in about ${plural(Math.max(1, Math.round(ms / MINUTE)), 'minute')}`;
}

/** Commit message for an upload: "Sync 333 2026-12 (42 solves)". */
function commitMessage(event, month, solves) {
  const live = solves.filter((s) => !isTombstone(s)).length;
  return `Sync ${event} ${month} (${plural(live, 'solve')})`;
}

function unreadableMessage(path) {
  return `The file ${path} on GitHub can't be read, so the timer won't change it. Fix or delete it on GitHub, then sync again.`;
}

function droppedMessage(path, count) {
  const entries = count === 1 ? '1 entry' : `${count} entries`;
  return `${path} on GitHub has ${entries} this version of the timer can't read, so it won't change that file. Update the timer: tap Update when it offers a new version, or close the timer completely and open it again. If that doesn't help, fix or delete ${count === 1 ? 'that entry' : 'those entries'} on GitHub.`;
}

function conflictMessage(path) {
  return `Couldn't upload ${path} because it kept changing on GitHub. Sync will try again shortly.`;
}

function rejectedMessage(path, err) {
  return `GitHub refused the upload of ${path} (${err.message.replace(/\.$/, '')}). Sync will try again later.`;
}

function failureMessage(err, wait) {
  const later = `Sync will try again ${inAbout(wait)}.`;
  if (err instanceof GitHubError && err.code === 'server') return `GitHub isn't responding properly. ${later}`;
  const detail = err instanceof Error ? err.message : String(err);
  return `Sync failed (${detail.replace(/\.$/, '')}). ${later}`;
}

/** One status message for every file that could not be synced in a run (path -> message). */
function summarize(problems) {
  const messages = [...problems.values()];
  if (new Set(messages).size === 1) return messages[0];
  return `${messages[0]} ${plural(messages.length - 1, 'other file')} can't be synced either.`;
}

function browserEnv() {
  return { document: globalThis.document, window: globalThis.window, navigator: globalThis.navigator };
}

function globalTimers() {
  return {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

/**
 * Keeps the store in sync with the data repository. Emits 'status' with the status object
 * every time it changes.
 */
export class SyncEngine extends Emitter {
  #store;
  #loadConfig;
  #isBusy;
  #createClient;
  #env;
  #now;
  #timers;
  #pushDelay;
  #minPushGap;
  #pullInterval;
  #writeGap;
  #concurrency;

  #status;
  #started = false;
  #unsubscribers = [];

  // Run scheduling. Runs never overlap: requests made during a run coalesce into one more run.
  #running = null;
  #runRequested = false;
  #userRequested = false;
  #deferred = false; // a run waits for notifyIdle()
  #waiters = []; // syncNow()/reconfigure() callers waiting for the next run
  #idleWaiters = []; // a paused run waiting for notifyIdle()
  #sleeps = new Set(); // write-gap pauses, cut short by stop()/reconfigure()
  #generation = 0; // bumped by stop()/reconfigure(): runs of older generations stop
  #hiddenDuringRun = false; // the page was hidden at some point of the current run

  // Connection
  #client = null;
  #clientKey = '';
  #branch = null;
  #syncedRepo = null; // the repository the store's shard shas belong to

  // Error handling
  #needsUser = false; // no automatic runs until syncNow()/reconfigure()
  #blockedUntil = 0; // rate limit: no requests at all before this
  #backoffUntil = 0; // other failures: no automatic runs before this
  #failures = 0;

  // Timing
  #lastRunAt = -Infinity;
  #lastPullAt = -Infinity;
  #lastWriteAt = -Infinity;
  #pushTimer = null;
  #pullTimer = null;
  #retryTimer = null;
  #pendingSeq = 0;

  /**
   * @param {object} opts
   * @param {object} opts.store  js/store.js Store (shardMetas, readShard, mergeRemote, markPushed,
   *   resetSyncState; 'dirty' events)
   * @param {() => ({ repo: string, token: string } | null)} opts.loadConfig
   * @param {() => boolean} [opts.isBusy]  true while the timer is active: no network traffic then
   * @param {(cfg: { repo: string, token: string }) => GitHubClient} [opts.createClient]
   * @param {{ document?: object, window?: object, navigator?: object }} [opts.env]  default: globals
   * @param {() => number} [opts.now]  epoch ms
   * @param {{ setTimeout: Function, clearTimeout: Function }} [opts.timers]
   * @param {number} [opts.pushDelay]     quiet time after a local change before uploading (ms)
   * @param {number} [opts.minPushGap]    minimum time between upload runs (ms)
   * @param {number} [opts.pullInterval]  periodic pull while the page is visible (ms)
   * @param {number} [opts.writeGap]      minimum time between two uploads (ms)
   * @param {number} [opts.concurrency]   parallel downloads
   */
  constructor({
    store,
    loadConfig,
    isBusy = () => false,
    createClient = (cfg) => new GitHubClient(cfg),
    env,
    now = () => Date.now(),
    timers,
    pushDelay = 4000,
    minPushGap = 15000,
    pullInterval = 90000,
    writeGap = 1000,
    concurrency = 4,
  } = {}) {
    super();
    if (!store || typeof loadConfig !== 'function') throw new TypeError('SyncEngine needs a store and loadConfig()');
    this.#store = store;
    this.#loadConfig = loadConfig;
    this.#isBusy = isBusy;
    this.#createClient = createClient;
    this.#env = env ?? browserEnv();
    this.#now = now;
    this.#timers = timers ?? globalTimers();
    this.#pushDelay = pushDelay;
    this.#minPushGap = minPushGap;
    this.#pullInterval = pullInterval;
    this.#writeGap = writeGap;
    this.#concurrency = Math.max(1, Math.floor(concurrency) || 1);
    const cfg = this.#config();
    this.#syncedRepo = repoKey(cfg?.repo);
    this.#status = Object.freeze({
      state: cfg ? 'idle' : 'off',
      message: cfg ? MESSAGES.waiting : MESSAGES.off,
      lastSyncAt: null,
      repo: cfg?.repo ?? null,
      pending: 0,
    });
  }

  /**
   * { state, message, lastSyncAt, repo, pending } (frozen).
   *   state: 'off' | 'idle' | 'pending' | 'syncing' | 'offline' | 'error' | 'auth'
   *   message: plain-language explanation; lastSyncAt: epoch ms of the last completed run or null;
   *   repo: configured "owner/name" or null; pending: number of shards with unsynced changes.
   */
  get status() {
    return this.#status;
  }

  /** Start automatic syncing: local changes, visibility, connectivity; first sync when configured. */
  start() {
    if (this.#started) return;
    this.#started = true;
    this.#subscribe(this.#store, 'dirty', () => this.#onDirty());
    this.#subscribe(this.#env.document, 'visibilitychange', () => this.#onVisibilityChange());
    this.#subscribe(this.#env.window, 'online', () => this.#onOnline());
    this.#subscribe(this.#env.window, 'offline', () => this.#onOffline());
    this.#armPullTimer();
    this.#refreshPending();
    if (this.#config()) this.#requestRun(false);
    else this.#setStatus({ state: 'off', message: MESSAGES.off, repo: null });
  }

  /** Stop automatic syncing and cancel a run in progress. Local data is untouched. */
  stop() {
    this.#started = false;
    for (const off of this.#unsubscribers.splice(0)) off();
    this.#clearPushTimer();
    this.#clearPullTimer();
    this.#clearRetryTimer();
    this.#runRequested = false;
    this.#userRequested = false;
    this.#deferred = false;
    this.#cancelRun();
    this.#setStatus({ state: 'off', message: MESSAGES.off });
    for (const resolve of this.#waiters.splice(0)) resolve(this.#status);
  }

  /**
   * Sync now, as asked by the user: pull, then push. Also retries after errors that stopped
   * automatic syncing ('auth', backoff). During a GitHub rate limit it resolves at once,
   * because more requests would only prolong the limit.
   * @returns {Promise<object>} the status once the run is over
   */
  async syncNow() {
    if (this.#now() < this.#blockedUntil) return this.#status;
    return this.#userRun();
  }

  /**
   * Call after the sync settings changed (connected, new token, disconnected): drops the
   * cached client and branch, cancels a run in progress, and syncs with the new settings.
   * Switching to another repository makes every shard upload and download afresh.
   * @returns {Promise<object>} the status after that sync
   */
  async reconfigure() {
    this.#cancelRun();
    this.#client = null;
    this.#clientKey = '';
    this.#branch = null;
    this.#needsUser = false;
    this.#blockedUntil = 0;
    this.#backoffUntil = 0;
    this.#failures = 0;
    this.#clearRetryTimer();
    return this.#userRun();
  }

  /** The timer is idle again: network work deferred while it was busy may run now. */
  notifyIdle() {
    if (this.#busy()) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
    if (this.#deferred) {
      this.#deferred = false;
      this.#pump();
    }
  }

  /**
   * Check a repository and token before they are saved (Settings > Sync, pairing links).
   * Does not change the stored configuration or the engine's state.
   * @param {{ repo: string, token: string }} cfg
   * @returns {Promise<{ ok: true, repo: { fullName: string, private: boolean, defaultBranch: string, canPush: boolean } }
   *   | { ok: false, code: string, message: string }>}
   *   code: 'invalid_repo' | 'invalid_token' | 'read_only' | a GitHubError code | 'other'
   */
  async testConnection({ repo, token } = {}) {
    const name = typeof repo === 'string' ? repo.trim() : '';
    const secret = typeof token === 'string' ? token.trim() : '';
    if (!usableRepo(name)) return connectFailure('invalid_repo');
    if (!isPlausibleToken(secret)) return connectFailure('invalid_token');
    let info;
    try {
      info = await this.#createClient({ repo: name, token: secret }).getRepo();
    } catch (err) {
      return connectFailure(err instanceof GitHubError ? err.code : 'other');
    }
    if (!info.canPush) return connectFailure('read_only');
    return { ok: true, repo: info };
  }

  // ---- scheduling ------------------------------------------------------------------------

  #userRun() {
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
      this.#requestRun(true);
    });
  }

  #requestRun(user) {
    if (!user && !this.#autoRunAllowed()) return;
    this.#runRequested = true;
    if (user) this.#userRequested = true;
    this.#pump();
  }

  /** Automatic runs wait for start(), for the user after 'auth' errors, for backoff, and for a network. */
  #autoRunAllowed() {
    if (!this.#started || this.#needsUser) return false;
    const now = this.#now();
    if (now < this.#blockedUntil || now < this.#backoffUntil) return false;
    if (!this.#config()) {
      this.#setStatus({ state: 'off', message: MESSAGES.off, repo: null });
      return false;
    }
    if (!this.#online()) {
      if (!this.#running) this.#setStatus({ state: 'offline', message: MESSAGES.offline });
      return false;
    }
    return true;
  }

  #pump() {
    if (this.#running || !this.#runRequested) return;
    const user = this.#userRequested;
    if (this.#now() < this.#blockedUntil) {
      // Rate limited (possibly by the run that just ended): the retry timer runs later.
      this.#runRequested = false;
      this.#userRequested = false;
      for (const resolve of this.#waiters.splice(0)) resolve(this.#status);
      return;
    }
    if (!user && !this.#autoRunAllowed()) {
      this.#runRequested = false;
      // Callers of a run cancelled to start again (page shown) get the status instead.
      for (const resolve of this.#waiters.splice(0)) resolve(this.#status);
      return;
    }
    if (this.#busy()) {
      this.#deferred = true;
      return;
    }
    this.#runRequested = false;
    this.#userRequested = false;
    const waiters = this.#waiters.splice(0);
    const generation = this.#generation;
    this.#running = this.#run(user, generation)
      .catch((err) => console.error('Sync run failed unexpectedly', err))
      .then(() => this.#afterRun(waiters, generation));
  }

  #afterRun(waiters, generation) {
    this.#running = null;
    // A cancelled run's callers wait for the run that replaces it.
    if (generation !== this.#generation && this.#runRequested) this.#waiters.unshift(...waiters);
    else for (const resolve of waiters) resolve(this.#status);
    this.#pump();
  }

  #onDirty() {
    this.#refreshPending();
    if (this.#config()) this.#schedulePush();
  }

  /** Upload after `pushDelay` of quiet, and at most one upload run per `minPushGap`. */
  #schedulePush() {
    if (!this.#started) return;
    this.#clearPushTimer();
    this.#pushTimer = this.#timers.setTimeout(() => this.#onPushTimer(), this.#pushDelay);
  }

  #onPushTimer() {
    this.#pushTimer = null;
    const wait = this.#lastRunAt + this.#minPushGap - this.#now();
    if (wait > 0) {
      this.#pushTimer = this.#timers.setTimeout(() => this.#onPushTimer(), wait);
      return;
    }
    this.#requestRun(false);
  }

  #onVisibilityChange() {
    if (this.#visible()) {
      // Back from the background after a run failed there (the phone cut the connection when
      // it locked): try again now rather than after the offline retry delay.
      if (this.#status.state === 'offline' && this.#online() && this.#now() >= this.#blockedUntil) {
        this.#backoffUntil = 0;
        this.#clearRetryTimer();
        this.#armPullTimer();
        this.#requestRun(false);
        return;
      }
      // A run that went on while the page was hidden may be waiting on a connection the phone
      // cut meanwhile, which only a timeout would end: start it again at once instead.
      if (this.#running && this.#hiddenDuringRun && this.#autoRunAllowed()) {
        this.#cancelRun();
        this.#armPullTimer();
        this.#requestRun(false);
        return;
      }
      const sinceLastPull = this.#now() - this.#lastPullAt;
      if (sinceLastPull > VISIBLE_PULL_GAP) {
        this.#armPullTimer();
        this.#requestRun(false);
      } else {
        // Pulled moments ago: keep the periodic pull 'pullInterval' after that pull.
        this.#armPullTimer(Math.max(0, this.#pullInterval - sinceLastPull));
      }
      return;
    }
    if (this.#running) this.#hiddenDuringRun = true;
    this.#clearPullTimer();
    // Leaving the page (switching apps, locking the phone): upload waiting changes now
    // instead of whenever the page is opened again.
    if (this.#pushTimer !== null) {
      this.#clearPushTimer();
      this.#requestRun(false);
    }
  }

  #onOnline() {
    // Back online: forget the network backoff (a rate limit still applies).
    if (this.#now() >= this.#blockedUntil) {
      this.#backoffUntil = 0;
      this.#clearRetryTimer();
    }
    this.#requestRun(false);
  }

  #onOffline() {
    // During a rate limit its message (with the retry time) stays.
    if (this.#running || !this.#config() || this.#now() < this.#blockedUntil) return;
    if (this.#status.state === 'off' || this.#status.state === 'auth') return;
    this.#setStatus({ state: 'offline', message: MESSAGES.offline });
  }

  #armPullTimer(delay = this.#pullInterval) {
    this.#clearPullTimer();
    if (!this.#started || !this.#visible()) return;
    this.#pullTimer = this.#timers.setTimeout(() => this.#onPullTimer(), delay);
  }

  #onPullTimer() {
    this.#pullTimer = null;
    // A missed notifyIdle() must not hold back a deferred or paused run for good.
    this.notifyIdle();
    const remaining = this.#lastPullAt + this.#pullInterval - this.#now();
    if (remaining > TIMER_SLACK) {
      this.#armPullTimer(remaining);
      return;
    }
    this.#requestRun(false);
    this.#armPullTimer();
  }

  #setRetryTimer(delay) {
    this.#clearRetryTimer();
    this.#retryTimer = this.#timers.setTimeout(() => {
      this.#retryTimer = null;
      this.#blockedUntil = 0;
      this.#backoffUntil = 0;
      this.#requestRun(false);
    }, delay);
  }

  #clearPushTimer() {
    if (this.#pushTimer !== null) this.#timers.clearTimeout(this.#pushTimer);
    this.#pushTimer = null;
  }

  #clearPullTimer() {
    if (this.#pullTimer !== null) this.#timers.clearTimeout(this.#pullTimer);
    this.#pullTimer = null;
  }

  #clearRetryTimer() {
    if (this.#retryTimer !== null) this.#timers.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  /** Stop the run in progress at its next step. */
  #cancelRun() {
    this.#generation++;
    // Requests still in flight end at once (as network errors, ignored by the cancelled run).
    this.#client?.abort?.();
    for (const sleep of this.#sleeps) {
      this.#timers.clearTimeout(sleep.id);
      sleep.resolve();
    }
    this.#sleeps.clear();
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  // ---- one run ---------------------------------------------------------------------------

  async #run(user, generation) {
    const cfg = this.#config();
    if (!cfg) {
      this.#client = null;
      this.#clientKey = '';
      this.#branch = null;
      this.#clearRetryTimer();
      this.#setStatus({ state: 'off', message: MESSAGES.off, repo: null });
      await this.#refreshPending();
      return;
    }
    if (user) {
      this.#needsUser = false;
      this.#backoffUntil = 0;
      this.#clearRetryTimer();
    }
    this.#lastRunAt = this.#now();
    this.#hiddenDuringRun = !this.#visible();
    this.#setStatus({ state: 'syncing', message: MESSAGES.syncing, repo: cfg.repo });
    const ctx = { generation, client: null, branch: null, problems: new Map(), retrySoon: false };
    try {
      if (!usableRepo(cfg.repo)) throw new NeedsUserError(MESSAGES.badConfig);
      await this.#adoptRepo(cfg.repo);
      ctx.client = this.#clientFor(cfg);
      const branchWasCached = this.#branch !== null;
      ctx.branch = await this.#defaultBranch(ctx);
      try {
        await this.#pull(ctx);
      } catch (err) {
        // The remembered default branch is gone (renamed on GitHub): look it up once more.
        if (!branchWasCached || !(err instanceof GitHubError) || err.code !== 'not_found') throw err;
        this.#branch = null;
        ctx.branch = await this.#defaultBranch(ctx);
        await this.#pull(ctx);
      }
      await this.#push(ctx);
    } catch (err) {
      if (err instanceof Cancelled || generation !== this.#generation) return;
      await this.#onRunFailed(err);
      return;
    }
    await this.#onRunSucceeded(ctx);
  }

  /** The store's shas belong to one repository; a different repository starts from scratch. */
  async #adoptRepo(repo) {
    const key = repoKey(repo);
    if (this.#syncedRepo === key) return;
    await this.#store.resetSyncState();
    this.#syncedRepo = key;
    this.#branch = null;
  }

  #clientFor(cfg) {
    const key = `${cfg.repo}\n${cfg.token}`;
    if (!this.#client || this.#clientKey !== key) {
      this.#client = this.#createClient({ repo: cfg.repo, token: cfg.token });
      this.#clientKey = key;
      this.#branch = null;
    }
    return this.#client;
  }

  async #defaultBranch(ctx) {
    if (this.#branch) return this.#branch;
    await this.#gate(ctx.generation);
    const info = await ctx.client.getRepo();
    this.#checkGeneration(ctx.generation);
    if (!info.canPush) throw new NeedsUserError(MESSAGES.readOnly);
    this.#branch = info.defaultBranch;
    return this.#branch;
  }

  async #pull(ctx) {
    await this.#gate(ctx.generation);
    const { entries } = await ctx.client.getTree(ctx.branch);
    this.#checkGeneration(ctx.generation);
    this.#lastPullAt = this.#now();
    const remote = new Map(entries.map((entry) => [entry.path, entry.sha]));
    const metas = await this.#store.shardMetas();
    const local = new Map(metas.map((meta) => [meta.path, meta]));
    const changed = [];
    for (const [path, sha] of remote) {
      const localSha = local.get(path)?.sha ?? null;
      if (localSha !== sha && parseShardPath(path)) changed.push({ path, sha, localSha });
    }
    changed.sort((a, b) => (a.path < b.path ? -1 : 1));
    await this.#forEachLimited(changed, (item) => this.#pullShard(ctx, item));
    // A file deleted on GitHub: keep the local solves and upload them again. That includes a
    // clean shard with no sha: one read from a file with entries this version couldn't read
    // (see #mergeRemoteText), whose solves would otherwise never be uploaded again.
    for (const meta of metas) {
      if ((meta.sha || !meta.dirty) && !remote.has(meta.path) && parseShardPath(meta.path)) {
        this.#checkGeneration(ctx.generation);
        await this.#store.mergeRemote(meta.path, [], null);
      }
    }
  }

  async #pullShard(ctx, { path, sha, localSha }) {
    await this.#gate(ctx.generation);
    let text;
    try {
      text = await ctx.client.getBlobText(sha);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.code !== 'invalid') throw err;
      ctx.problems.set(path, unreadableMessage(path));
      return;
    }
    this.#checkGeneration(ctx.generation);
    await this.#mergeRemoteText(ctx, path, text, sha, localSha);
  }

  /**
   * Merge a remote file into the store. Returns false, and records a problem, when the
   * file can't be read completely: such a file must not be overwritten.
   */
  async #mergeRemoteText(ctx, path, text, sha, localSha) {
    let parsed;
    try {
      parsed = parseShard(text, path);
    } catch (err) {
      ctx.problems.set(path, err instanceof NewerFormatError ? err.message : unreadableMessage(path));
      return false;
    }
    if (parsed.dropped > 0) {
      // Keep the readable solves but leave the file alone: an upload would delete the entries
      // this version can't read, which may matter to a newer version of the timer. Keeping
      // the old sha makes the next run look at the file again.
      await this.#store.mergeRemote(path, parsed.solves, localSha ?? null);
      ctx.problems.set(path, droppedMessage(path, parsed.dropped));
      return false;
    }
    await this.#store.mergeRemote(path, parsed.solves, sha);
    return true;
  }

  async #push(ctx) {
    const metas = await this.#store.shardMetas();
    const paths = metas
      .filter((meta) => meta.dirty && parseShardPath(meta.path) && !ctx.problems.has(meta.path))
      .map((meta) => meta.path)
      .sort();
    for (const path of paths) await this.#pushShard(ctx, path);
  }

  async #pushShard(ctx, path) {
    const { event, month } = parseShardPath(path);
    for (let attempt = 0; ; attempt++) {
      this.#checkGeneration(ctx.generation);
      const shard = await this.#store.readShard(path);
      if (!shard?.dirty) return;
      const text = serializeShard(event, month, shard.solves);
      await this.#waitForWriteSlot(ctx.generation);
      let saved;
      try {
        saved = await ctx.client.putFile(path, text, {
          sha: shard.sha ?? undefined,
          branch: ctx.branch,
          message: commitMessage(event, month, shard.solves),
        });
      } catch (err) {
        this.#lastWriteAt = this.#now();
        if (!(err instanceof GitHubError)) throw err;
        if (err.code === 'invalid') {
          // This file only (e.g. too large); the other shards can still be uploaded.
          ctx.problems.set(path, rejectedMessage(path, err));
          ctx.retrySoon = true;
          return;
        }
        if (err.code !== 'conflict') throw err;
        if (attempt >= MAX_CONFLICT_RETRIES) {
          ctx.problems.set(path, conflictMessage(path));
          ctx.retrySoon = true;
          return;
        }
        if (!(await this.#refetch(ctx, path, shard.sha))) return;
        continue;
      }
      this.#lastWriteAt = this.#now();
      // Recorded even when the run was cancelled meanwhile: the upload did happen.
      await this.#store.markPushed(path, saved.sha, shard.rev);
      return;
    }
  }

  /** After a conflict: merge the file as it is on GitHub now. False if it can't be read. */
  async #refetch(ctx, path, localSha) {
    await this.#gate(ctx.generation);
    let remote;
    try {
      remote = await ctx.client.getFile(path, ctx.branch);
    } catch (err) {
      if (!(err instanceof GitHubError) || err.code !== 'invalid') throw err;
      ctx.problems.set(path, unreadableMessage(path));
      return false;
    }
    this.#checkGeneration(ctx.generation);
    if (!remote) {
      await this.#store.mergeRemote(path, [], null);
      return true;
    }
    return this.#mergeRemoteText(ctx, path, remote.text, remote.sha, localSha);
  }

  /** GitHub asks for at least a second between writes from one user. */
  async #waitForWriteSlot(generation) {
    for (;;) {
      await this.#gate(generation);
      const wait = this.#lastWriteAt + this.#writeGap - this.#now();
      if (wait <= 0) return;
      await this.#sleep(wait);
    }
  }

  /** Before every request: wait while the timer is busy, and stop if the run was cancelled. */
  async #gate(generation) {
    while (this.#busy() && generation === this.#generation) {
      await new Promise((resolve) => this.#idleWaiters.push(resolve));
    }
    this.#checkGeneration(generation);
  }

  #checkGeneration(generation) {
    if (generation !== this.#generation) throw new Cancelled();
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      const sleep = { id: null, resolve };
      sleep.id = this.#timers.setTimeout(() => {
        this.#sleeps.delete(sleep);
        resolve();
      }, ms);
      this.#sleeps.add(sleep);
    });
  }

  /** Run `fn` over `items`, `concurrency` at a time; after a failure no new item starts. */
  async #forEachLimited(items, fn) {
    let next = 0;
    let failure = null;
    const worker = async () => {
      while (!failure && next < items.length) {
        const item = items[next++];
        try {
          await fn(item);
        } catch (err) {
          failure ??= { err };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#concurrency, items.length) }, worker));
    if (failure) throw failure.err;
  }

  async #onRunSucceeded(ctx) {
    const metas = await this.#refreshPending();
    if (ctx.generation !== this.#generation) return;
    const lastSyncAt = this.#now();
    if (ctx.problems.size) {
      // Unreadable files are looked at again on every pull; conflicts deserve an earlier retry.
      if (ctx.retrySoon) this.#backOff();
      else this.#failures = 0;
      this.#setStatus({ state: 'error', message: summarize(ctx.problems), lastSyncAt });
    } else {
      this.#failures = 0;
      const pending = this.#status.pending > 0;
      this.#setStatus({
        state: pending ? 'pending' : 'idle',
        message: pending ? MESSAGES.pending : MESSAGES.idle,
        lastSyncAt,
      });
    }
    const pushable = metas?.some((m) => m.dirty && parseShardPath(m.path) && !ctx.problems.has(m.path));
    if (pushable) this.#schedulePush();
  }

  async #onRunFailed(err) {
    const code = err instanceof GitHubError ? err.code : null;
    if (err instanceof NeedsUserError || code === 'auth' || code === 'forbidden' || code === 'not_found') {
      this.#needsUser = true;
      this.#branch = null;
      this.#clearRetryTimer();
      this.#setStatus({ state: 'auth', message: err instanceof NeedsUserError ? err.message : MESSAGES[code] });
    } else if (code === 'network') {
      const wait = this.#hiddenDuringRun && this.#visible() ? RESUME_RETRY : OFFLINE_RETRY;
      this.#backoffUntil = this.#now() + wait;
      this.#setRetryTimer(wait);
      this.#setStatus({ state: 'offline', message: MESSAGES.offline });
    } else if (code === 'rate_limit') {
      // Honour GitHub's retry time; repeated limits back off further (1, 2, 4 ... 10 min).
      this.#failures++;
      const backoff = this.#failures > 1 ? Math.min(RATE_LIMIT_MIN * 2 ** (this.#failures - 1), BACKOFF_MAX) : 0;
      const told = Number.isFinite(err.retryAt) ? err.retryAt - this.#now() : RATE_LIMIT_MIN;
      const wait = Math.max(told, backoff, SECOND);
      this.#blockedUntil = this.#now() + wait;
      this.#setRetryTimer(wait);
      this.#setStatus({ state: 'error', message: `GitHub asked the timer to slow down. Sync will try again ${inAbout(wait)}.` });
    } else {
      if (!(err instanceof GitHubError)) console.error('Sync failed', err);
      const wait = this.#backOff();
      this.#setStatus({ state: 'error', message: failureMessage(err, wait) });
    }
    await this.#refreshPending();
  }

  /** Exponential backoff for failures that may go away by themselves. Returns the delay. */
  #backOff() {
    this.#failures++;
    const wait = Math.min(BACKOFF_MIN * 2 ** (this.#failures - 1), BACKOFF_MAX);
    this.#backoffUntil = this.#now() + wait;
    this.#setRetryTimer(wait);
    return wait;
  }

  // ---- status and environment -----------------------------------------------------------

  /**
   * Count dirty shards into status.pending (switching 'idle' <-> 'pending' to match).
   * Returns the shard metas, or null when a newer count superseded this one.
   */
  async #refreshPending() {
    const seq = ++this.#pendingSeq;
    let metas;
    try {
      metas = await this.#store.shardMetas();
    } catch (err) {
      console.error('Sync could not read the local shards', err);
      return null;
    }
    if (seq !== this.#pendingSeq) return null;
    const pending = metas.filter((meta) => meta.dirty && parseShardPath(meta.path)).length;
    const patch = { pending };
    if (this.#status.state === 'idle' && pending > 0) Object.assign(patch, { state: 'pending', message: MESSAGES.pending });
    if (this.#status.state === 'pending' && pending === 0) Object.assign(patch, { state: 'idle', message: MESSAGES.idle });
    this.#setStatus(patch);
    return metas;
  }

  #setStatus(patch) {
    const next = { ...this.#status, ...patch };
    if (STATUS_KEYS.every((key) => Object.is(next[key], this.#status[key]))) return;
    this.#status = Object.freeze({
      state: next.state,
      message: next.message,
      lastSyncAt: next.lastSyncAt,
      repo: next.repo,
      pending: next.pending,
    });
    this.emit('status', this.#status);
  }

  /** The stored configuration, trimmed, or null when sync is not set up. */
  #config() {
    let cfg;
    try {
      cfg = this.#loadConfig();
    } catch {
      return null;
    }
    if (!cfg || typeof cfg.repo !== 'string' || typeof cfg.token !== 'string') return null;
    const repo = cfg.repo.trim();
    const token = cfg.token.trim();
    return repo && token ? { repo, token } : null;
  }

  #subscribe(target, type, fn) {
    if (typeof target?.addEventListener === 'function') {
      target.addEventListener(type, fn);
      this.#unsubscribers.push(() => target.removeEventListener(type, fn));
    } else if (typeof target?.on === 'function') {
      const off = target.on(type, fn);
      this.#unsubscribers.push(typeof off === 'function' ? off : () => target.off?.(type, fn));
    }
  }

  #busy() {
    try {
      return Boolean(this.#isBusy());
    } catch {
      return false;
    }
  }

  #visible() {
    return this.#env.document?.visibilityState !== 'hidden';
  }

  #online() {
    return this.#env.navigator?.onLine !== false;
  }
}

function connectFailure(code) {
  return { ok: false, code, message: CONNECT_MESSAGES[code] ?? CONNECT_MESSAGES.other };
}
