// In-memory stand-in for the parts of the GitHub REST API that js/sync/github.js uses, for
// Node tests. Hand `fake.fetch` to the client:
//
//   const gh = new FakeGitHub();
//   const client = new GitHubClient({ repo: gh.fullName, token: FAKE_TOKEN, fetch: gh.fetch });
//
// The repository has one branch and a map of files (path -> text). Every write is a commit,
// and blobs are content-addressed like git (sha1 of "blob <byte length>\0<bytes>"), so shas
// equal what GitHub reports for the same text. Old blobs stay readable, as in git.
//
// Endpoints (status codes and JSON shapes as documented by GitHub):
//   GET /repos/{o}/{r}                         repository facts, permissions.push
//   GET /repos/{o}/{r}/git/trees/{branch}      recursive tree; 409 while the repo has no commit
//   GET /repos/{o}/{r}/git/blobs/{sha}         base64 wrapped every 60 characters
//   GET /repos/{o}/{r}/contents/{path}?ref=    404 when missing; large files: encoding "none"
//                                              (or 403 "too_large", see `largeFileMode`)
//   PUT /repos/{o}/{r}/contents/{path}         201 created, 200 updated, 409 stale sha,
//                                              422 '"sha" wasn't supplied' for an existing file
// A missing/wrong bearer token gets 401; another repository gets 404 (like a private repo
// the token can't see).
//
// Fault injection and observation:
//   failNext(count, opts)  the next requests fail with an HTTP status, or a network error
//                          (thrown TypeError), before or after the server applied them
//   raceNextPut(writer)    "another device" changes the file just before the next upload lands
//   onRequest              callback seeing every request before it is answered
//   counts / requests      requests per endpoint / a log of every request

import { createHash } from 'node:crypto';

/** A syntactically plausible fine-grained token, accepted by default. */
export const FAKE_TOKEN = `github_pat_${'Fake0Token0For0Tests_'.repeat(4)}abcd`;

const DOCS = 'https://docs.github.com/rest';
const ENDPOINTS = ['repo', 'tree', 'blob', 'getContents', 'putContents', 'other'];

/** Git blob sha of `text` (UTF-8), exactly as git and GitHub compute it. */
export function gitBlobSha(text) {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function sha1(text) {
  return createHash('sha1').update(text).digest('hex');
}

/** Base64 wrapped every 60 characters with a trailing newline, like GitHub's blob API. */
function wrappedBase64(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return b64 ? `${b64.match(/.{1,60}/g).join('\n')}\n` : '';
}

function strictBase64Decode(b64) {
  const clean = b64.replace(/\s+/g, '');
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error('not base64');
  return Buffer.from(clean, 'base64').toString('utf8');
}

function plainHeaders(headers) {
  const out = {};
  for (const [key, value] of new Headers(headers ?? {})) out[key.toLowerCase()] = value;
  return out;
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function parseBody(body) {
  if (body == null) return null;
  try {
    return JSON.parse(String(body));
  } catch {
    return String(body);
  }
}

function defaultFaultMessage(status) {
  if (status >= 500) return 'Server Error';
  if (status === 429) return 'Too many requests';
  return `Error ${status}`;
}

export class FakeGitHub {
  /** Requests per endpoint ('repo' | 'tree' | 'blob' | 'getContents' | 'putContents' | 'other'), plus total and failed. */
  counts;
  /** Every request: { method, url, endpoint, path, headers, cache, body, at, status }. */
  requests = [];
  /** Called with each request record before it is answered (it may change the fake's state). */
  onRequest = null;
  /** Make the tree endpoint report `truncated: true`. */
  truncated = false;

  #files = new Map(); // path -> { text, sha }
  #blobs = new Map(); // sha -> text, every version ever written
  #commits = [];
  #faults = [];
  #races = [];
  #apiOrigin;
  #now;

  /**
   * @param {object} [opts]
   * @param {string} [opts.owner]
   * @param {string} [opts.name]
   * @param {string} [opts.branch]           default branch (the only branch)
   * @param {string|null} [opts.token]       accepted bearer token; null accepts any request
   * @param {boolean} [opts.private]
   * @param {boolean} [opts.canPush]         false: permissions.push false and uploads get 403
   * @param {object|null} [opts.permissions] override the permissions object (null leaves it out)
   * @param {string} [opts.apiBase]
   * @param {number} [opts.contentsMaxSize]  bytes above which the contents API won't inline a file
   * @param {'none'|'too_large'} [opts.largeFileMode]  how it answers for such files
   * @param {() => number} [opts.now]        clock for request logs and rate-limit headers
   */
  constructor({
    owner = 'octocat',
    name = 'cube-times',
    branch = 'main',
    token = FAKE_TOKEN,
    private: isPrivate = true,
    canPush = true,
    permissions,
    apiBase = 'https://api.github.com',
    contentsMaxSize = 1024 * 1024,
    largeFileMode = 'none',
    now = () => Date.now(),
  } = {}) {
    this.owner = owner;
    this.name = name;
    this.branch = branch;
    this.token = token;
    this.private = isPrivate;
    this.canPush = canPush;
    this.permissions = permissions;
    this.contentsMaxSize = contentsMaxSize;
    this.largeFileMode = largeFileMode;
    this.#apiOrigin = new URL(apiBase).origin;
    this.#now = now;
    this.resetCounts();
  }

  /** "owner/name" */
  get fullName() {
    return `${this.owner}/${this.name}`;
  }

  /** Number of commits so far (every upload, writeFile and deleteFile is one). */
  get commitCount() {
    return this.#commits.length;
  }

  /** Copies of the commits: { sha, path, blob, message, at }. */
  get commits() {
    return this.#commits.map((c) => ({ ...c }));
  }

  resetCounts() {
    this.counts = Object.fromEntries([...ENDPOINTS, 'total', 'failed'].map((k) => [k, 0]));
    this.requests = [];
  }

  // ---- direct repository access (as if another client committed) -------------------------

  /** Write a file directly (one commit). Returns its blob sha. */
  writeFile(path, text, message = `Write ${path}`) {
    return this.#commit(path, text, message);
  }

  /** Delete a file directly (one commit). Returns true if it existed. */
  deleteFile(path, message = `Delete ${path}`) {
    if (!this.#files.has(path)) return false;
    this.#files.delete(path);
    this.#commits.push({ sha: sha1(`commit ${this.#commits.length} delete ${path}`), path, blob: null, message, at: this.#now() });
    return true;
  }

  /** Current text of a file, or null. */
  readFile(path) {
    return this.#files.get(path)?.text ?? null;
  }

  /** Current blob sha of a file, or null. */
  fileSha(path) {
    return this.#files.get(path)?.sha ?? null;
  }

  /** Paths of all files, sorted. */
  paths() {
    return [...this.#files.keys()].sort();
  }

  // ---- fault injection -------------------------------------------------------------------

  /**
   * Fail the next `count` requests (only those to `endpoint`, when given).
   * @param {number} [count]
   * @param {object} [opts]
   * @param {number} [opts.status]     HTTP status of the failure (default 500)
   * @param {object} [opts.headers]    extra response headers, e.g. { 'retry-after': '30' }
   * @param {string} [opts.message]    "message" of the JSON error body
   * @param {object} [opts.body]       whole JSON error body (overrides `message`)
   * @param {boolean} [opts.network]   throw TypeError('fetch failed') instead of answering
   * @param {'before'|'after'} [opts.when]  'after': the request takes effect, then the reply is lost
   * @param {string} [opts.endpoint]   'repo' | 'tree' | 'blob' | 'getContents' | 'putContents'
   */
  failNext(count = 1, { status = 500, headers = {}, message, body, network = false, when = 'before', endpoint } = {}) {
    this.#faults.push({
      remaining: count,
      status,
      headers,
      body: body ?? { message: message ?? defaultFaultMessage(status), documentation_url: DOCS },
      network,
      when,
      endpoint,
    });
  }

  /** Shorthand for failNext(count, { network: true, ... }). */
  failNextNetwork(count = 1, opts = {}) {
    this.failNext(count, { ...opts, network: true });
  }

  /**
   * Just before the next upload (PUT contents) is applied, let another writer change the same
   * file: `writer(path, currentText | null)` returns the new text, null to delete the file, or
   * undefined to leave it alone. The default re-saves an existing file with an extra trailing
   * newline: the same data under a new sha, which is enough to make the upload conflict.
   */
  raceNextPut(writer = (path, text) => (text === null ? undefined : `${text}\n`)) {
    this.#races.push(writer);
  }

  /** Drop every pending fault and race. */
  clearFaults() {
    this.#faults = [];
    this.#races = [];
  }

  // ---- the fetch implementation ------------------------------------------------------------

  /** fetch(url, init) for the client. Never touches the real network. */
  fetch = async (input, init = {}) => {
    await null; // answer asynchronously, like the network
    const url = new URL(String(input));
    if (url.origin !== this.#apiOrigin) throw new TypeError(`FakeGitHub: unexpected request to ${url.origin}`);
    const method = String(init.method ?? 'GET').toUpperCase();
    const route = this.#route(url, method);
    const request = {
      method,
      url: url.href,
      endpoint: route.endpoint,
      path: route.path ?? null,
      headers: plainHeaders(init.headers),
      cache: init.cache,
      body: parseBody(init.body),
      at: this.#now(),
      status: null,
    };
    this.requests.push(request);
    this.counts[route.endpoint]++;
    this.counts.total++;
    this.onRequest?.(request);
    const fault = this.#takeFault(route.endpoint);
    if (fault?.when === 'before') return this.#failWith(fault, request);
    const response = this.#handle(route, request, url);
    request.status = response.status;
    return fault ? this.#failWith(fault, request) : response;
  };

  #takeFault(endpoint) {
    const index = this.#faults.findIndex((f) => !f.endpoint || f.endpoint === endpoint);
    if (index < 0) return null;
    const fault = this.#faults[index];
    if (--fault.remaining <= 0) this.#faults.splice(index, 1);
    return fault;
  }

  #failWith(fault, request) {
    this.counts.failed++;
    if (fault.network) {
      request.status = 0;
      throw new TypeError('fetch failed');
    }
    request.status = fault.status;
    return this.#reply(fault.status, fault.body, fault.headers);
  }

  #route(url, method) {
    const segments = url.pathname.split('/').slice(1).map(safeDecode);
    if (segments[0] !== 'repos' || segments.length < 3) return { endpoint: 'other' };
    const [, owner, name, ...rest] = segments;
    const sameRepo = owner.toLowerCase() === this.owner.toLowerCase() && name.toLowerCase() === this.name.toLowerCase();
    if (rest.length === 0) return { endpoint: 'repo', sameRepo };
    if (rest[0] === 'git' && rest[1] === 'trees' && rest.length === 3) return { endpoint: 'tree', sameRepo, ref: rest[2] };
    if (rest[0] === 'git' && rest[1] === 'blobs' && rest.length === 3) return { endpoint: 'blob', sameRepo, sha: rest[2] };
    if (rest[0] === 'contents' && rest.length > 1) {
      return { endpoint: method === 'PUT' ? 'putContents' : 'getContents', sameRepo, path: rest.slice(1).join('/') };
    }
    return { endpoint: 'other', sameRepo };
  }

  #handle(route, request, url) {
    if (this.token !== null && request.headers.authorization !== `Bearer ${this.token}`) {
      return this.#reply(401, { message: 'Bad credentials', documentation_url: DOCS, status: '401' });
    }
    if (route.endpoint === 'other' || !route.sameRepo) return this.#notFound();
    const { method } = request;
    switch (route.endpoint) {
      case 'repo':
        return method === 'GET' ? this.#getRepo() : this.#notFound();
      case 'tree':
        return method === 'GET' ? this.#getTree(route.ref, url) : this.#notFound();
      case 'blob':
        return method === 'GET' ? this.#getBlob(route.sha) : this.#notFound();
      case 'getContents':
        return method === 'GET' ? this.#getContents(route.path, url.searchParams.get('ref')) : this.#notFound();
      default:
        return this.#putContents(route.path, request.body);
    }
  }

  #getRepo() {
    const body = {
      id: 1,
      node_id: 'R_fake',
      name: this.name,
      full_name: this.fullName,
      private: this.private,
      visibility: this.private ? 'private' : 'public',
      owner: { login: this.owner, type: 'User' },
      default_branch: this.branch,
    };
    const permissions =
      this.permissions === undefined
        ? { admin: this.canPush, maintain: this.canPush, push: this.canPush, triage: true, pull: true }
        : this.permissions;
    if (permissions) body.permissions = permissions;
    return this.#reply(200, body);
  }

  #getTree(ref, url) {
    if (this.#commits.length === 0) {
      return this.#reply(409, { message: 'Git Repository is empty.', documentation_url: DOCS, status: '409' });
    }
    if (ref !== this.branch) return this.#notFound();
    const recursive = url.searchParams.has('recursive');
    const dirs = new Set();
    const tree = [];
    for (const [path, file] of this.#files) {
      const parts = path.split('/');
      if (!recursive && parts.length > 1) {
        dirs.add(parts[0]);
        continue;
      }
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
      tree.push({ path, mode: '100644', type: 'blob', sha: file.sha, size: Buffer.byteLength(file.text), url: this.#blobUrl(file.sha) });
    }
    for (const dir of dirs) tree.push({ path: dir, mode: '040000', type: 'tree', sha: sha1(`tree ${dir}`), url: `${this.#apiOrigin}/tree` });
    tree.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const sha = sha1(tree.map((e) => `${e.path}:${e.sha}`).join('\n'));
    return this.#reply(200, { sha, url: `${this.#apiOrigin}/tree/${sha}`, tree, truncated: this.truncated });
  }

  #getBlob(sha) {
    const text = this.#blobs.get(sha);
    if (text === undefined) return this.#notFound();
    return this.#reply(200, {
      sha,
      node_id: `B_${sha.slice(0, 8)}`,
      size: Buffer.byteLength(text),
      url: this.#blobUrl(sha),
      content: wrappedBase64(text),
      encoding: 'base64',
    });
  }

  #getContents(path, ref) {
    if (this.#commits.length === 0) return this.#reply(404, { message: 'This repository is empty.', documentation_url: DOCS, status: '404' });
    if (ref !== null && ref !== this.branch) {
      return this.#reply(404, { message: `No commit found for the ref ${ref}`, documentation_url: DOCS, status: '404' });
    }
    const file = this.#files.get(path);
    if (file) {
      const info = this.#fileInfo(path, file);
      if (info.size <= this.contentsMaxSize) return this.#reply(200, { ...info, content: wrappedBase64(file.text), encoding: 'base64' });
      if (this.largeFileMode === 'too_large') {
        return this.#reply(403, {
          message:
            'This API returns blobs up to 1 MB in size. The requested blob is too large to fetch via the API, but you can use the Git Data API to request blobs up to 100 MB in size.',
          errors: [{ resource: 'Blob', field: 'data', code: 'too_large' }],
          documentation_url: DOCS,
          status: '403',
        });
      }
      return this.#reply(200, { ...info, content: '', encoding: 'none' });
    }
    // A directory: list its direct children.
    const prefix = `${path}/`;
    const children = new Map();
    for (const [p, f] of this.#files) {
      if (!p.startsWith(prefix)) continue;
      const [child, ...deeper] = p.slice(prefix.length).split('/');
      const childPath = prefix + child;
      if (deeper.length === 0) children.set(childPath, this.#fileInfo(p, f));
      else if (!children.has(childPath)) children.set(childPath, { type: 'dir', name: child, path: childPath, sha: sha1(`tree ${childPath}`), size: 0 });
    }
    return children.size ? this.#reply(200, [...children.values()]) : this.#notFound();
  }

  #putContents(path, body) {
    if (!body || typeof body !== 'object') return this.#reply(400, { message: 'Problems parsing JSON', documentation_url: DOCS, status: '400' });
    if (!this.canPush) {
      return this.#reply(403, { message: 'Resource not accessible by personal access token', documentation_url: DOCS, status: '403' });
    }
    if (typeof body.message !== 'string' || body.message === '') return this.#invalid('"message" wasn\'t supplied.');
    if (typeof body.content !== 'string') return this.#invalid('"content" wasn\'t supplied.');
    let text;
    try {
      text = strictBase64Decode(body.content);
    } catch {
      return this.#reply(422, { message: 'content is not valid Base64', documentation_url: DOCS, status: '422' });
    }
    if (body.branch !== undefined && body.branch !== this.branch) {
      return this.#reply(404, { message: `Branch ${body.branch} not found`, documentation_url: DOCS, status: '404' });
    }
    this.#runRace(path);
    const current = this.#files.get(path);
    if (current && body.sha === undefined) return this.#invalid('"sha" wasn\'t supplied.');
    if ((current && body.sha !== current.sha) || (!current && body.sha !== undefined)) {
      return this.#reply(409, { message: `${path} does not match ${body.sha}`, documentation_url: DOCS, status: '409' });
    }
    const sha = this.#commit(path, text, body.message);
    const commit = this.#commits.at(-1);
    return this.#reply(current ? 200 : 201, {
      content: this.#fileInfo(path, this.#files.get(path)),
      commit: { sha: commit.sha, message: body.message },
    });
  }

  #runRace(path) {
    const writer = this.#races.shift();
    if (!writer) return;
    const next = writer(path, this.readFile(path));
    if (next === null) this.deleteFile(path, 'Concurrent delete');
    else if (typeof next === 'string') this.#commit(path, next, 'Concurrent change');
  }

  #commit(path, text, message) {
    const sha = gitBlobSha(text);
    this.#blobs.set(sha, text);
    this.#files.set(path, { text, sha });
    this.#commits.push({ sha: sha1(`commit ${this.#commits.length} ${path} ${sha}`), path, blob: sha, message, at: this.#now() });
    return sha;
  }

  #fileInfo(path, file) {
    return {
      type: 'file',
      name: path.split('/').at(-1),
      path,
      sha: file.sha,
      size: Buffer.byteLength(file.text),
      url: `${this.#apiOrigin}/repos/${this.fullName}/contents/${path}`,
      git_url: this.#blobUrl(file.sha),
    };
  }

  #blobUrl(sha) {
    return `${this.#apiOrigin}/repos/${this.fullName}/git/blobs/${sha}`;
  }

  #invalid(reason) {
    return this.#reply(422, { message: `Invalid request.\n\n${reason}`, documentation_url: DOCS, status: '422' });
  }

  #notFound() {
    return this.#reply(404, { message: 'Not Found', documentation_url: DOCS, status: '404' });
  }

  #reply(status, body, extraHeaders = {}) {
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-used': '1',
      'x-ratelimit-reset': String(Math.floor(this.#now() / 1000) + 3600),
      'x-ratelimit-resource': 'core',
    };
    for (const [key, value] of Object.entries(extraHeaders)) headers[key.toLowerCase()] = String(value);
    return new Response(JSON.stringify(body), { status, headers });
  }
}
