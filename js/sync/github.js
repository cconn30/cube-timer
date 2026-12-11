// GitHub REST API client for the private data repository (DESIGN.md section 10.1).
//
// Pure: fetch, the clock and the API base URL are injected (the defaults are read from
// globalThis only when a request is made), so Node tests run it against an in-memory fake.
// Only the endpoints that sync needs are implemented.
//
// The token is sent only in the Authorization header of requests to the API base. It never
// appears in a URL or an error message.

import { isValidRepo, isPlausibleToken } from '../pairing.js';

const API_VERSION = '2022-11-28';
// GitHub's advice for a rate-limit response without a reset time: wait at least a minute.
const RATE_LIMIT_FALLBACK_MS = 60_000;
// Bytes per String.fromCharCode call, far below every engine's argument limit.
const BYTE_CHUNK = 0x2000;
const MAX_API_MESSAGE = 300;
// A request whose answer doesn't start, or stops arriving, for this long is given up (as a
// 'network' error): a dead connection after the phone slept, or a captive portal, would
// otherwise hold up sync until the page reloads. A slow answer that keeps coming is never cut off.
const REQUEST_TIMEOUT_MS = 60_000;
// fetch can't tell how an upload is going, so a request body adds 1 s per this many bytes to
// the wait for the answer: a big month file still uploads over a very slow mobile link.
const SLOWEST_UPLOAD = 2000; // bytes per second

/**
 * A failed GitHub request. `code` tells callers what to do about it:
 *   'auth'        401: the token is wrong, expired or revoked
 *   'forbidden'   403: the token may not do this (e.g. no Contents write permission)
 *   'not_found'   404: no such repository/file, or the token can't see the repository
 *   'conflict'    409, or 422 about a stale/missing sha: the file changed meanwhile
 *   'rate_limit'  403/429 caused by a rate limit; `retryAt` (epoch ms) says when to retry
 *   'network'     no response at all (offline, DNS, CORS, connection reset)
 *   'server'      5xx, or a response that can't be read
 *   'invalid'     any other 4xx, or content GitHub returned that can't be used
 */
export class GitHubError extends Error {
  /**
   * @param {string} message  human-readable details (never contains the token)
   * @param {object} details
   * @param {'auth'|'forbidden'|'not_found'|'conflict'|'rate_limit'|'network'|'server'|'invalid'} details.code
   * @param {number} [details.status]   HTTP status; 0 when no response arrived
   * @param {number} [details.retryAt]  rate limits only: no request before this time (epoch ms)
   */
  constructor(message, { code, status = 0, retryAt } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.status = status;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

/** Base64 of the UTF-8 bytes of `text`. */
export function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += BYTE_CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + BYTE_CHUNK));
  }
  return btoa(binary);
}

/**
 * UTF-8 text from base64. Whitespace (GitHub wraps base64 every 60 characters) is ignored.
 * Throws on malformed base64 and on bytes that are not valid UTF-8.
 */
export function decodeBase64Utf8(base64) {
  const binary = atob(String(base64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * One URL path segment. Empty, "." and ".." segments are refused: URL parsing would
 * collapse them and the request (with the token) could reach a different endpoint.
 */
function encodeSegment(segment) {
  const value = String(segment);
  if (value === '' || value === '.' || value === '..') {
    throw new GitHubError('Invalid repository path.', { code: 'invalid' });
  }
  return encodeURIComponent(value);
}

/** A file path, URL-encoded segment by segment ("solves/333/2026-12.json"). */
function encodePath(path) {
  if (typeof path !== 'string') throw new GitHubError('Invalid file path.', { code: 'invalid' });
  return path.split('/').map(encodeSegment).join('/');
}

/** Error code for an HTTP status that is not a rate limit. */
function codeForStatus(status, apiMessage) {
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  // 422 '"sha" wasn't supplied.' means the file exists although we thought it didn't.
  if (status === 422 && /\bsha\b/i.test(apiMessage)) return 'conflict';
  if (status >= 400 && status < 500) return 'invalid';
  return 'server';
}

/** Retry-After: delay in seconds, or an HTTP date. Returns epoch ms or null. */
function parseRetryAfter(value, now) {
  if (value == null) return null;
  const text = value.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return now + Math.ceil(Number(text) * 1000);
  const date = Date.parse(text);
  return Number.isFinite(date) ? date : null;
}

/**
 * When a 403/429 response may be retried, or null when it is not a rate limit.
 * GitHub's rules: retry-after -> wait that long; x-ratelimit-remaining 0 -> wait until
 * x-ratelimit-reset; any other rate-limit response -> wait at least a minute.
 */
function rateLimitRetryAt(headers, status, apiMessage, now) {
  const candidates = [];
  const retryAfter = parseRetryAfter(headers.get('retry-after'), now);
  if (retryAfter !== null) candidates.push(retryAfter);
  if (headers.get('x-ratelimit-remaining')?.trim() === '0') {
    const reset = Number(headers.get('x-ratelimit-reset'));
    candidates.push(Number.isFinite(reset) && reset > 0 ? reset * 1000 : now + RATE_LIMIT_FALLBACK_MS);
  }
  if (candidates.length) return Math.max(...candidates);
  if (status === 429 || /rate limit|abuse/i.test(apiMessage)) return now + RATE_LIMIT_FALLBACK_MS;
  return null;
}

/** GitHub's JSON error body: { message, errors: [{ code }] }. Never throws. */
function parseErrorBody(text) {
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // no body, or an HTML error page from a proxy: the status alone has to do
  }
  const message =
    typeof json?.message === 'string' ? json.message.replace(/\s+/g, ' ').trim().slice(0, MAX_API_MESSAGE) : '';
  const codes = Array.isArray(json?.errors)
    ? json.errors.map((e) => e?.code).filter((c) => typeof c === 'string')
    : [];
  return { message, codes };
}

/** The whole body of `res` as text. `onData` runs whenever part of it arrives. */
async function readText(res, onData) {
  const reader = res.body?.getReader?.();
  if (!reader) return res.text(); // no body at all
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    onData();
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Client for one repository, authenticated with a token. Every method throws GitHubError on
 * failure (see its `code`).
 */
export class GitHubClient {
  #repoPath;
  #token;
  #fetch;
  #apiBase;
  #now;
  #timeoutMs;
  #inflight = new Set(); // AbortControllers of requests not over yet (answer not fully read)

  /**
   * @param {object} opts
   * @param {string} opts.repo    "owner/name"
   * @param {string} opts.token   personal access token with Contents read/write on the repo
   * @param {(url: string, init: object) => Promise<Response>} [opts.fetch]  default: globalThis.fetch
   * @param {string} [opts.apiBase]  default 'https://api.github.com'
   * @param {() => number} [opts.now]  clock (epoch ms) for rate-limit retry times
   * @param {number} [opts.timeoutMs]  give up on a request whose answer doesn't start (after its
   *   body was sent), or stops arriving, for this long
   * @throws {GitHubError} 'invalid' for a malformed repository name, 'auth' for a malformed token
   */
  constructor({
    repo,
    token,
    fetch = (url, init) => globalThis.fetch(url, init),
    apiBase = 'https://api.github.com',
    now = () => Date.now(),
    timeoutMs = REQUEST_TIMEOUT_MS,
  } = {}) {
    // Never echo the input: a token pasted into the repository field would end up in a message.
    if (!isValidRepo(repo)) throw new GitHubError('The repository must be written as owner/name.', { code: 'invalid' });
    if (!isPlausibleToken(token)) throw new GitHubError('The GitHub token is missing or malformed.', { code: 'auth' });
    this.#repoPath = `/repos/${repo.split('/').map(encodeSegment).join('/')}`;
    this.#token = token;
    this.#fetch = fetch;
    this.#apiBase = String(apiBase).replace(/\/+$/, '');
    this.#now = now;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Abort every request still in flight, also while its answer is being read; their callers
   * get a 'network' GitHubError. The sync engine calls this when it cancels a run (stop, new
   * settings, a run the page was hidden during), so it never waits on them.
   */
  abort() {
    for (const controller of this.#inflight) controller.abort();
    this.#inflight.clear();
  }

  /**
   * Repository facts. `canPush` is false only when GitHub says the caller may not push.
   * @returns {Promise<{ fullName: string, private: boolean, defaultBranch: string, canPush: boolean }>}
   */
  async getRepo() {
    const json = await this.#json('GET', this.#repoPath, { cache: 'no-cache' });
    if (!json || typeof json !== 'object') throw this.#unexpected('the repository details');
    return {
      fullName: typeof json.full_name === 'string' ? json.full_name : this.#repoPath.slice('/repos/'.length),
      private: json.private === true,
      defaultBranch: typeof json.default_branch === 'string' && json.default_branch ? json.default_branch : 'main',
      canPush: json.permissions?.push !== false,
    };
  }

  /**
   * Every file of a branch (recursive tree; directories are left out).
   * An empty repository (no commits yet) has no files.
   * @param {string} [branch]  default: the repository's default branch (costs one more request)
   * @returns {Promise<{ entries: { path: string, sha: string, size: number }[] }>}
   * @throws {GitHubError} 'invalid' when GitHub truncated the list (far too many files)
   */
  async getTree(branch) {
    const ref = branch || (await this.getRepo()).defaultBranch;
    const res = await this.#send('GET', `${this.#repoPath}/git/trees/${encodeSegment(ref)}?recursive=1`, {
      cache: 'no-cache',
      expect: [409],
    });
    // "Git Repository is empty." The first upload creates the first commit.
    if (res.status === 409) return { entries: [] };
    const json = this.#parseJson(res);
    if (!Array.isArray(json?.tree)) throw this.#unexpected('the list of files');
    if (json.truncated) {
      throw new GitHubError(
        'The data repository has too many files for GitHub to list them in one request. Remove files that are not solves.',
        { code: 'invalid', status: res.status },
      );
    }
    const entries = json.tree
      .filter((e) => e?.type === 'blob' && typeof e.path === 'string' && typeof e.sha === 'string')
      .map((e) => ({ path: e.path, sha: e.sha, size: Number.isFinite(e.size) ? e.size : 0 }));
    return { entries };
  }

  /**
   * Text of a blob (file contents by git sha; up to 100 MB).
   * @param {string} sha
   * @returns {Promise<string>}
   * @throws {GitHubError} 'invalid' when the content is not UTF-8 text
   */
  async getBlobText(sha) {
    // Blobs never change, so the browser's normal HTTP caching is fine here.
    const json = await this.#json('GET', `${this.#repoPath}/git/blobs/${encodeSegment(sha)}`);
    return this.#decodeContent(json, `File ${sha}`);
  }

  /**
   * Current version of one file, or null when it does not exist.
   * @param {string} path
   * @param {string} [branch]  default: the repository's default branch
   * @returns {Promise<{ sha: string, text: string } | null>}
   */
  async getFile(path, branch) {
    const query = branch ? `?ref=${encodeURIComponent(branch)}` : '';
    const urlPath = `${this.#repoPath}/contents/${encodePath(path)}${query}`;
    const res = await this.#send('GET', urlPath, { cache: 'no-cache', expect: [403, 404] });
    if (res.status === 404) return null;
    if (res.status === 403) {
      // Files over 1 MB may be refused here ("too_large"); the blob API serves up to 100 MB.
      const { message, codes } = parseErrorBody(res.text);
      if (codes.includes('too_large') || /too large/i.test(message)) return this.#getLargeFile(path, branch);
      throw this.#httpError(res, message, 'GET', urlPath);
    }
    const json = this.#parseJson(res);
    if (!json || Array.isArray(json) || json.type !== 'file' || typeof json.sha !== 'string') {
      throw new GitHubError(`${path} is not a file.`, { code: 'invalid', status: res.status });
    }
    // Between 1 and 100 MB the contents API leaves `content` empty (encoding "none").
    if (json.encoding === 'none' || (json.content === '' && json.size > 0)) {
      return { sha: json.sha, text: await this.getBlobText(json.sha) };
    }
    return { sha: json.sha, text: this.#decodeContent(json, path) };
  }

  /**
   * Create or replace a file with one commit.
   * @param {string} path
   * @param {string} text
   * @param {object} opts
   * @param {string} [opts.sha]      sha of the version being replaced; omit to create the file
   * @param {string} [opts.branch]   default: the repository's default branch
   * @param {string} [opts.message]  commit message
   * @returns {Promise<{ sha: string }>} the new blob sha
   * @throws {GitHubError} 'conflict' when the file changed (or appeared) meanwhile
   */
  async putFile(path, text, { sha, branch, message } = {}) {
    const body = { message: message || `Update ${path}`, content: encodeBase64Utf8(text) };
    if (branch) body.branch = branch;
    if (sha) body.sha = sha;
    const json = await this.#json('PUT', `${this.#repoPath}/contents/${encodePath(path)}`, { body });
    const newSha = json?.content?.sha;
    if (typeof newSha !== 'string') throw this.#unexpected('the upload result');
    return { sha: newSha };
  }

  async #getLargeFile(path, branch) {
    const { entries } = await this.getTree(branch);
    const entry = entries.find((e) => e.path === path);
    return entry ? { sha: entry.sha, text: await this.getBlobText(entry.sha) } : null;
  }

  async #json(method, path, opts) {
    return this.#parseJson(await this.#send(method, path, opts));
  }

  /**
   * Make one request and read its whole answer. Resolves with { status, headers, text } when
   * the status is OK or in `expect`; otherwise throws the matching GitHubError.
   */
  async #send(method, path, { body, cache, expect = [] } = {}) {
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.#token}`,
      'X-GitHub-Api-Version': API_VERSION,
    };
    // Only headers that GitHub's CORS preflight allows; cache control goes through `cache`.
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (cache) init.cache = cache;
    const sendTime = Math.ceil(((init.body?.length ?? 0) * 1000) / SLOWEST_UPLOAD);
    const request = this.#track(init, this.#timeoutMs + sendTime);
    try {
      let res;
      try {
        res = await this.#fetch(`${this.#apiBase}${path}`, init);
      } catch (err) {
        // The original error is not kept as `cause`: only redacted text leaves this client.
        const reason = err instanceof Error ? err.message : String(err);
        throw new GitHubError(this.#redact(`Can't reach GitHub (${reason}).`), { code: 'network' });
      }
      // The answer has started: from now on only a pause in it gives the request up.
      request.restart();
      let text = '';
      try {
        text = await readText(res, () => request.restart());
      } catch {
        // A cut-off answer is a network problem, unless its status says enough on its own.
        if (res.ok) throw new GitHubError("GitHub's response could not be read.", { code: 'network', status: res.status });
      }
      const answer = { status: res.status, headers: res.headers, text };
      if (res.ok || expect.includes(res.status)) return answer;
      throw this.#httpError(answer, parseErrorBody(text).message, method, path);
    } finally {
      request.end();
    }
  }

  /**
   * Make a request abortable: abort() reaches it until end(), and a timer gives it up after
   * `firstWait`, or after a pause of timeoutMs once restart() was called (as data arrives).
   */
  #track(init, firstWait) {
    if (typeof AbortController !== 'function') return { restart() {}, end() {} };
    const controller = new AbortController();
    init.signal = controller.signal;
    this.#inflight.add(controller);
    let timer;
    const end = () => {
      clearTimeout(timer);
      this.#inflight.delete(controller);
    };
    const restart = (wait = this.#timeoutMs) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        end();
        controller.abort(new Error(`no answer within ${Math.round(wait / 1000)} seconds`));
      }, wait);
      timer?.unref?.(); // Node (tests): don't keep the process alive for it
    };
    restart(firstWait);
    return { restart, end };
  }

  #httpError(res, apiMessage, method, path) {
    const status = res.status;
    const where = `${method} ${path.split('?')[0]}`;
    const message = this.#redact(`GitHub answered ${status} to ${where}${apiMessage ? `: ${apiMessage}` : '.'}`);
    if (status === 403 || status === 429) {
      const retryAt = rateLimitRetryAt(res.headers, status, apiMessage, this.#now());
      if (retryAt !== null) return new GitHubError(message, { code: 'rate_limit', status, retryAt });
    }
    return new GitHubError(message, { code: codeForStatus(status, apiMessage), status });
  }

  /** The answer's JSON. Text that isn't JSON is a broken response. */
  #parseJson(res) {
    try {
      return JSON.parse(res.text);
    } catch {
      throw new GitHubError("GitHub's response could not be read.", { code: 'server', status: res.status });
    }
  }

  #decodeContent(json, what) {
    if (typeof json?.content === 'string') {
      if (json.encoding === 'utf-8') return json.content;
      if (json.encoding === 'base64') {
        try {
          return decodeBase64Utf8(json.content);
        } catch {
          throw new GitHubError(`${what} is not valid UTF-8 text.`, { code: 'invalid', status: 200 });
        }
      }
    }
    throw new GitHubError(`${what} came back from GitHub in an unexpected form.`, { code: 'invalid', status: 200 });
  }

  #unexpected(what) {
    return new GitHubError(`GitHub sent ${what} in an unexpected form.`, { code: 'server', status: 200 });
  }

  /** Belt and braces: no message may ever carry the token, whatever a server echoes back. */
  #redact(text) {
    return text.split(this.#token).join('[token]');
  }
}
