// Device pairing links: <page URL>#pair=<base64url(JSON {v: 1, repo, token})>.
// The secret travels only in the URL fragment, which browsers never send to servers;
// js/main.js takes it out of the address bar (takePairHash) before anything else runs, and
// again whenever a link is pasted into a tab that is already open.

import { encodeBase64Url, decodeBase64Url } from './util/base64url.js';

const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;

/**
 * testConnection() failure codes that may pass by themselves, so trying again makes sense.
 * 'other' and 'invalid' (an unexpected answer) come with the message "Couldn't connect to
 * GitHub. Try again."
 */
const TEMPORARY_FAILURES = new Set(['network', 'rate_limit', 'server', 'other', 'invalid']);
const TEST_FAILED = Object.freeze({ ok: false, code: 'other', message: "Couldn't connect to GitHub. Try again." });

/** "owner/name" with GitHub's allowed characters. */
export function isValidRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.endsWith('.git')) return false;
  // "." and ".." would be read as URL path segments, not a repository name.
  const name = repo.slice(repo.indexOf('/') + 1);
  return name !== '.' && name !== '..';
}

/** Plausible GitHub token text (fine-grained "github_pat_..." or classic "ghp_..."). */
export function isPlausibleToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

/** Build the pairing link for this page. */
export function buildPairLink(pageUrl, { repo, token }) {
  const url = new URL(pageUrl);
  url.hash = '';
  url.search = '';
  return `${url.href}#pair=${encodeBase64Url(JSON.stringify({ v: 1, repo, token }))}`;
}

/** True if `hash` (location.hash) carries a pairing payload. */
export function hasPairHash(hash) {
  return typeof hash === 'string' && hash.startsWith('#pair=');
}

/**
 * Parse location.hash. Returns { repo, token } or null when the payload is missing
 * or malformed.
 */
export function parsePairHash(hash) {
  if (!hasPairHash(hash)) return null;
  try {
    const data = JSON.parse(decodeBase64Url(hash.slice('#pair='.length)));
    if (data && data.v === 1 && isValidRepo(data.repo) && isPlausibleToken(data.token)) {
      return { repo: data.repo, token: data.token };
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Take a pairing payload out of the address bar. When `loc.hash` is "#pair=...", the current
 * history entry is replaced by the same address without the hash (path and query kept), so
 * the token is neither shown nor kept in history, even when the link is damaged.
 * @param {{hash: string, pathname: string, search: string}} loc  window.location
 * @param {{state?: any, replaceState: Function}} hist  window.history
 * @returns {{cfg: {repo: string, token: string} | null} | null}  null when there is no
 *   pairing hash; cfg is null for a damaged link
 */
export function takePairHash(loc, hist) {
  if (!hasPairHash(loc?.hash)) return null;
  const cfg = parsePairHash(loc.hash);
  try {
    hist.replaceState(hist.state ?? null, '', `${loc.pathname}${loc.search}`);
  } catch (err) {
    console.warn('Could not remove the pairing link from the address bar', err);
  }
  return { cfg };
}

/**
 * Connect this device to a pairing link's repository, if the user agrees (DESIGN.md 10.3).
 *
 * - Asks first, and says plainly what connecting does: every time on this device is uploaded
 *   to that repository, so only a link made on one of the user's own devices should be used.
 * - Checks the token with GitHub. After a temporary failure it offers to try again with the
 *   same payload: the link has already left the address bar.
 * - Warns about a public repository, as Settings > Sync does.
 * - Asks again, as a danger, before replacing a connection to a different repository.
 * - Saves the connection and starts syncing; it resolves without waiting for that first sync.
 *   A save the browser refuses (or silently drops) is reported, never announced as connected.
 *
 * Every effect goes through `io`, so the flow runs in tests without a browser. The caller
 * decides when a question may open (js/main.js waits for an idle timer before each one).
 * @param {{repo: string, token: string} | null} cfg  the link's payload (null: damaged link)
 * @param {object} io
 * @param {(opts: object) => Promise<boolean>} io.confirm  confirmDialog() of js/ui/dialog.js
 * @param {(opts: object) => Promise<void>} io.alert  alertDialog()
 * @param {(message: string, opts?: object) => (() => void)} io.toast  toast() of js/ui/toast.js
 * @param {(cfg: object) => Promise<object>} io.testConnection  SyncEngine#testConnection
 * @param {() => ({repo: string, token: string} | null)} io.loadConfig  loadSyncConfig()
 * @param {(cfg: object) => void} io.saveConfig  saveSyncConfig(); throws when it can't save
 * @param {() => Promise<unknown>} io.reconfigure  SyncEngine#reconfigure (started, not awaited)
 * @returns {Promise<'connected' | 'cancelled' | 'failed'>}
 */
export async function pairThisDevice(cfg, io) {
  if (!cfg) {
    io.toast('That pairing link is incomplete or damaged.', { kind: 'error', timeout: 6000 });
    return 'failed';
  }
  const agreed = await io.confirm({
    title: 'Connect sync?',
    message:
      `This link connects this device to the GitHub repository ${cfg.repo}. All times on this device ` +
      `will be uploaded to ${cfg.repo}, and the times saved there will be added here. Only continue ` +
      'if you made this link on one of your own devices.',
    confirmLabel: 'Connect',
  });
  if (!agreed) return 'cancelled';

  let result = await testLink(cfg, io);
  while (!result.ok) {
    if (!TEMPORARY_FAILURES.has(result.code)) {
      await io.alert({ title: "Couldn't connect", message: result.message });
      return 'failed';
    }
    const again = await io.confirm({ title: "Couldn't connect", message: result.message, confirmLabel: 'Try again' });
    if (!again) return 'cancelled';
    result = await testLink(cfg, io);
  }

  // GitHub's own spelling of the repository name.
  const info = result.repo ?? {};
  const repo = isValidRepo(info.fullName) ? info.fullName : cfg.repo;
  if (info.private === false) {
    const anyway = await io.confirm({
      title: 'This repository is public',
      message:
        `Anyone on the internet can see the times saved in ${repo}. To keep them to yourself, make it ` +
        "private in the repository's settings on GitHub, then open the link again. Connect anyway?",
      confirmLabel: 'Connect anyway',
    });
    if (!anyway) return 'cancelled';
  }

  const current = io.loadConfig();
  if (current && current.repo.toLowerCase() !== repo.toLowerCase()) {
    const replace = await io.confirm({
      title: 'Replace the current connection?',
      message:
        `This device syncs with ${current.repo} now. Connecting it to ${repo} instead stops that sync, ` +
        `forgets its token, and uploads every time on this device to ${repo}. The times already in ` +
        `${current.repo} stay there.`,
      confirmLabel: 'Replace connection',
      danger: true,
    });
    if (!replace) return 'cancelled';
  }

  try {
    io.saveConfig({ repo, token: cfg.token });
    // A browser that blocks site data may drop the write without an error.
    const saved = io.loadConfig();
    if (saved?.repo !== repo || saved?.token !== cfg.token) throw new Error('The sync settings were not saved');
  } catch (err) {
    console.error('Pairing: could not save the connection', err);
    const still = io.loadConfig();
    await io.alert({
      title: "Couldn't save the connection",
      message:
        "This browser didn't let the timer save its settings (private browsing can do this), so " +
        `${still ? `this device still syncs with ${still.repo}` : 'sync stays off on this device'}.`,
    });
    return 'failed';
  }
  io.toast('Sync connected', { kind: 'success' });
  // The first sync can take a while (and waits while the timer runs); the sync indicator in
  // the header shows its progress. Pairing is over once the connection is saved, so the app
  // need not wait for that sync before it reloads or asks about another link.
  Promise.resolve()
    .then(() => io.reconfigure())
    .catch((err) => console.error('Pairing: sync could not restart', err));
  return 'connected';
}

/** io.testConnection() that never throws, with a note on screen while GitHub answers. */
async function testLink(cfg, io) {
  const done = io.toast('Checking the link with GitHub…', { timeout: 0 });
  try {
    const result = await io.testConnection({ repo: cfg.repo, token: cfg.token });
    if (result && typeof result === 'object') return result;
  } catch (err) {
    console.error('Pairing: the connection test failed', err);
  } finally {
    done?.();
  }
  return TEST_FAILED;
}
