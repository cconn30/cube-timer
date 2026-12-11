import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient, GitHubError, encodeBase64Utf8, decodeBase64Utf8 } from '../js/sync/github.js';
import { FakeGitHub, FAKE_TOKEN, gitBlobSha } from './helpers/fake-github.mjs';

const NOW = Date.UTC(2026, 11, 1, 12); // whole seconds, so epoch-second headers convert exactly
const PATH = 'solves/333/2026-12.json';
const now = () => NOW;

function setup(opts = {}) {
  const gh = new FakeGitHub({ now, ...opts });
  const client = new GitHubClient({ repo: gh.fullName, token: FAKE_TOKEN, fetch: gh.fetch, now });
  return { gh, client };
}

/** A client whose fetch answers every request with `respond(url, init)`. */
function stubClient(respond) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  return { calls, client: new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch, now }) };
}

function json(status, body, headers = {}) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail('expected the promise to reject');
}

/** The token never shows up; nor do request headers, unless a server echoed them (`echoed`). */
function assertNoSecrets(err, { echoed = false } = {}) {
  for (const text of [err.message, err.stack, JSON.stringify(err), String(err)]) {
    assert.ok(!text.includes(FAKE_TOKEN), `token leaked: ${text}`);
    if (!echoed) assert.ok(!/bearer|authorization/i.test(text), `header leaked: ${text}`);
  }
}

test('constructor validates the repository and token without echoing them', () => {
  const bad = (repo, token) => {
    try {
      new GitHubClient({ repo, token, fetch: async () => json(200, {}) });
    } catch (err) {
      return err;
    }
    return null;
  };
  for (const repo of ['octocat', 'octocat/', 'a/b/c', 'octo cat/x', 'octocat/x.git', FAKE_TOKEN, 'octocat/..', 'octocat/.', undefined]) {
    const err = bad(repo, FAKE_TOKEN);
    assert.ok(err instanceof GitHubError, String(repo));
    assert.equal(err.code, 'invalid');
    assertNoSecrets(err);
  }
  for (const token of ['', 'short', 'has space 0123456789abcdef', undefined]) {
    const err = bad('octocat/cube-times', token);
    assert.ok(err instanceof GitHubError);
    assert.equal(err.code, 'auth');
  }
  assert.ok(new GitHubClient({ repo: 'a/b.c_d-e', token: FAKE_TOKEN }));
});

test('getRepo returns the repository facts', async () => {
  const { client } = setup();
  assert.deepEqual(await client.getRepo(), { fullName: 'octocat/cube-times', private: true, defaultBranch: 'main', canPush: true });
  assert.equal((await setup({ canPush: false }).client.getRepo()).canPush, false);
  assert.equal((await setup({ permissions: null }).client.getRepo()).canPush, true, 'no permissions object: assume push');
  assert.equal((await setup({ private: false }).client.getRepo()).private, false);
  assert.equal((await setup({ branch: 'trunk' }).client.getRepo()).defaultBranch, 'trunk');
});

test('requests carry exactly the allowed headers and the right cache mode', async () => {
  const { gh, client } = setup();
  await client.getRepo();
  await client.getTree('main');
  const { sha } = await client.putFile(PATH, 'hello', { branch: 'main', message: 'm' });
  await client.getFile(PATH, 'main');
  await client.getBlobText(sha);
  const byEndpoint = Object.fromEntries(gh.requests.map((r) => [r.endpoint, r]));
  const base = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${FAKE_TOKEN}`,
    'x-github-api-version': '2022-11-28',
  };
  for (const endpoint of ['repo', 'tree', 'getContents', 'blob']) assert.deepEqual(byEndpoint[endpoint].headers, base, endpoint);
  assert.deepEqual(byEndpoint.putContents.headers, { ...base, 'content-type': 'application/json' });
  assert.equal(byEndpoint.repo.cache, 'no-cache');
  assert.equal(byEndpoint.tree.cache, 'no-cache');
  assert.equal(byEndpoint.getContents.cache, 'no-cache');
  assert.equal(byEndpoint.blob.cache, undefined, 'blobs never change: default caching');
  assert.equal(byEndpoint.putContents.cache, undefined);
  assert.equal(byEndpoint.tree.url, 'https://api.github.com/repos/octocat/cube-times/git/trees/main?recursive=1');
  assert.equal(byEndpoint.getContents.url, `https://api.github.com/repos/octocat/cube-times/contents/${PATH}?ref=main`);
  for (const r of gh.requests) assert.ok(!r.url.includes(FAKE_TOKEN), 'token never in a URL');
});

test('getTree lists blobs only, handles an empty repository, and refuses a truncated list', async () => {
  const { gh, client } = setup();
  assert.deepEqual(await client.getTree('main'), { entries: [] }, 'empty repository (409)');
  const shaA = gh.writeFile(PATH, 'a');
  const shaB = gh.writeFile('README.md', 'readme');
  const { entries } = await client.getTree('main');
  assert.deepEqual(
    entries.sort((x, y) => (x.path < y.path ? -1 : 1)),
    [
      { path: 'README.md', sha: shaB, size: 6 },
      { path: PATH, sha: shaA, size: 1 },
    ],
  );
  assert.ok(gh.requests.at(-1).url.endsWith('?recursive=1'));
  const viaDefault = await client.getTree();
  assert.equal(viaDefault.entries.length, 2, 'no branch: the default branch is looked up');
  gh.truncated = true;
  const err = await rejection(client.getTree('main'));
  assert.equal(err.code, 'invalid');
  assert.match(err.message, /too many files/);
});

test('getTree encodes the branch name as one path segment', async () => {
  const { gh, client } = setup({ branch: 'feature/x y' });
  gh.writeFile(PATH, 'a');
  const { entries } = await client.getTree('feature/x y');
  assert.equal(entries.length, 1);
  assert.equal(gh.requests.at(-1).url, 'https://api.github.com/repos/octocat/cube-times/git/trees/feature%2Fx%20y?recursive=1');
  assert.equal((await rejection(client.getTree('other'))).code, 'not_found');
});

test('putFile creates, updates, and reports conflicts', async () => {
  const { gh, client } = setup();
  const created = await client.putFile(PATH, 'v1', { branch: 'main', message: 'Sync 333 2026-12 (1 solve)' });
  assert.equal(created.sha, gitBlobSha('v1'));
  assert.equal(gh.readFile(PATH), 'v1');
  assert.equal(gh.requests.at(-1).status, 201);
  assert.deepEqual(gh.requests.at(-1).body, {
    message: 'Sync 333 2026-12 (1 solve)',
    content: Buffer.from('v1').toString('base64'),
    branch: 'main',
  });

  const updated = await client.putFile(PATH, 'v2', { sha: created.sha, branch: 'main', message: 'm' });
  assert.equal(updated.sha, gitBlobSha('v2'));
  assert.equal(gh.requests.at(-1).status, 200);
  assert.equal(gh.requests.at(-1).body.sha, created.sha);

  const stale = await rejection(client.putFile(PATH, 'v3', { sha: created.sha, branch: 'main', message: 'm' }));
  assert.ok(stale instanceof GitHubError);
  assert.deepEqual([stale.code, stale.status], ['conflict', 409]);

  const missingSha = await rejection(client.putFile(PATH, 'v3', { branch: 'main', message: 'm' }));
  assert.deepEqual([missingSha.code, missingSha.status], ['conflict', 422]);
  assert.equal(gh.readFile(PATH), 'v2', 'nothing was overwritten');

  const readOnly = await rejection(setup({ canPush: false }).client.putFile(PATH, 'x', { message: 'm' }));
  assert.equal(readOnly.code, 'forbidden');
});

test('getFile returns { sha, text }, null when missing, and handles large files', async () => {
  const { gh, client } = setup({ contentsMaxSize: 10 });
  assert.equal(await client.getFile(PATH, 'main'), null, 'empty repository');
  const small = gh.writeFile(PATH, 'tiny');
  assert.deepEqual(await client.getFile(PATH, 'main'), { sha: small, text: 'tiny' });
  assert.equal(await client.getFile('solves/333/2026-11.json', 'main'), null);

  const big = 'x'.repeat(50);
  const bigSha = gh.writeFile(PATH, big);
  gh.resetCounts();
  assert.deepEqual(await client.getFile(PATH, 'main'), { sha: bigSha, text: big }, 'encoding "none": read the blob');
  assert.equal(gh.counts.blob, 1);

  const tooLarge = setup({ contentsMaxSize: 10, largeFileMode: 'too_large' });
  const sha = tooLarge.gh.writeFile(PATH, big);
  assert.deepEqual(await tooLarge.client.getFile(PATH, 'main'), { sha, text: big }, '403 too_large: tree + blob');

  const dir = await rejection(client.getFile('solves', 'main'));
  assert.equal(dir.code, 'invalid');
});

test('non-ASCII text survives base64 both ways, also beyond one encoding chunk', async () => {
  const { gh, client } = setup();
  const text = `{"c":"Ünïcödé 🧊 R U R’ U’ — 你好 — é"}\n`.repeat(400); // > 8 KiB
  const { sha } = await client.putFile(PATH, text, { branch: 'main', message: 'm' });
  assert.equal(sha, gitBlobSha(text));
  assert.equal(gh.readFile(PATH), text);
  assert.equal(await client.getBlobText(sha), text);
  assert.equal((await client.getFile(PATH, 'main')).text, text);
  for (const sample of ['', 'a', '✓', '🧊🧊', 'x'.repeat(20000) + '€']) {
    assert.equal(encodeBase64Utf8(sample), Buffer.from(sample, 'utf8').toString('base64'));
    assert.equal(decodeBase64Utf8(encodeBase64Utf8(sample)), sample);
  }
  assert.equal(decodeBase64Utf8('w5w=\n'), 'Ü', 'line breaks are ignored');
  assert.throws(() => decodeBase64Utf8(Buffer.from([0xff, 0xfe, 0x41]).toString('base64')), TypeError);
});

test('content that is not UTF-8 is reported as invalid', async () => {
  const bad = Buffer.from([0x7b, 0xff, 0x7d]).toString('base64');
  const { client } = stubClient(() => json(200, { sha: 'abc', content: `${bad}\n`, encoding: 'base64' }));
  const err = await rejection(client.getBlobText('abc'));
  assert.deepEqual([err.code, err.name], ['invalid', 'GitHubError']);
  const odd = stubClient(() => json(200, { sha: 'abc', content: 'x', encoding: 'rot13' }));
  assert.equal((await rejection(odd.client.getBlobText('abc'))).code, 'invalid');
});

test('file paths are URL-encoded segment by segment; dot segments are refused', async () => {
  const { gh, client } = setup();
  const odd = 'solves/333/a b#?%&+é.json';
  const { sha } = await client.putFile(odd, 'x', { branch: 'main', message: 'm' });
  assert.equal(
    gh.requests.at(-1).url,
    'https://api.github.com/repos/octocat/cube-times/contents/solves/333/a%20b%23%3F%25%26%2B%C3%A9.json',
  );
  assert.deepEqual(gh.paths(), [odd]);
  assert.deepEqual(await client.getFile(odd, 'main'), { sha, text: 'x' });
  gh.resetCounts();
  for (const path of ['../user', 'solves/../../x', 'solves//x', '', '.', 'solves/.']) {
    const err = await rejection(client.getFile(path, 'main'));
    assert.equal(err.code, 'invalid', path);
  }
  assert.equal(gh.counts.total, 0, 'no request was made');
});

test('HTTP errors map to GitHubError codes', async () => {
  const reset = NOW / 1000 + 600;
  const cases = [
    { status: 401, body: { message: 'Bad credentials' }, code: 'auth' },
    { status: 403, body: { message: 'Resource not accessible by personal access token' }, code: 'forbidden' },
    { status: 403, headers: { 'x-ratelimit-remaining': '4999' }, body: { message: 'Repository access blocked' }, code: 'forbidden' },
    { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, body: { message: 'API rate limit exceeded for user ID 1.' }, code: 'rate_limit', retryAt: reset * 1000 },
    { status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }, body: {}, code: 'rate_limit', retryAt: reset * 1000 },
    { status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: {}, code: 'rate_limit', retryAt: NOW + 60_000 },
    { status: 403, headers: { 'retry-after': '30' }, body: { message: 'You have exceeded a secondary rate limit.' }, code: 'rate_limit', retryAt: NOW + 30_000 },
    { status: 429, headers: { 'retry-after': new Date(NOW + 90_000).toUTCString() }, body: {}, code: 'rate_limit', retryAt: NOW + 90_000 },
    { status: 429, headers: { 'retry-after': '120', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 60) }, body: {}, code: 'rate_limit', retryAt: NOW + 120_000 },
    { status: 403, body: { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, code: 'rate_limit', retryAt: NOW + 60_000 },
    { status: 429, body: undefined, code: 'rate_limit', retryAt: NOW + 60_000 },
    { status: 404, body: { message: 'Not Found' }, code: 'not_found' },
    { status: 409, body: { message: 'solves/333/2026-12.json does not match abc' }, code: 'conflict' },
    { status: 422, body: { message: 'Invalid request.\n\n"sha" wasn\'t supplied.' }, code: 'conflict' },
    { status: 422, body: { message: 'Invalid request.\n\nInvalid property /content' }, code: 'invalid' },
    { status: 400, body: { message: 'Problems parsing JSON' }, code: 'invalid' },
    { status: 410, body: { message: 'Gone' }, code: 'invalid' },
    { status: 500, body: { message: 'Server Error' }, code: 'server' },
    { status: 502, body: undefined, code: 'server' },
    { status: 503, body: { message: 'Service unavailable' }, code: 'server' },
  ];
  for (const c of cases) {
    const { client } = stubClient(() => json(c.status, c.body, c.headers));
    const err = await rejection(client.getRepo());
    const label = `${c.status} ${JSON.stringify(c.headers ?? {})}`;
    assert.ok(err instanceof GitHubError && err instanceof Error, label);
    assert.equal(err.name, 'GitHubError');
    assert.equal(err.code, c.code, label);
    assert.equal(err.status, c.status, label);
    assert.equal(err.retryAt, c.retryAt, label);
    if (c.body?.message) assert.ok(err.message.includes(c.body.message.replace(/\s+/g, ' ')), label);
    assertNoSecrets(err);
  }
});

test('a non-JSON error page still maps by status', async () => {
  const { client } = stubClient(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }));
  const err = await rejection(client.getTree('main'));
  assert.equal(err.code, 'server');
  assert.ok(!err.message.includes('<html>'));
});

test('network failures and unreadable responses', async () => {
  const offline = stubClient(() => {
    throw new TypeError('Failed to fetch');
  });
  const err = await rejection(offline.client.getRepo());
  assert.deepEqual([err.code, err.status], ['network', 0]);
  assert.equal(err.message, "Can't reach GitHub (Failed to fetch).");
  assert.equal(err.cause, undefined, 'the raw error is not kept');
  assertNoSecrets(err);

  const garbage = stubClient(() => new Response('not json', { status: 200 }));
  assert.equal((await rejection(garbage.client.getRepo())).code, 'server');
  const odd = stubClient(() => json(200, { tree: 'nope' }));
  assert.equal((await rejection(odd.client.getTree('main'))).code, 'server');
  const noSha = stubClient(() => json(201, { content: {} }));
  assert.equal((await rejection(noSha.client.putFile(PATH, 'x', { message: 'm' }))).code, 'server');
});

test('the token never appears in an error message, even when a server echoes it', async () => {
  const echo = stubClient((url, init) => json(401, { message: `Bad credentials: ${init.headers.Authorization}` }));
  const err = await rejection(echo.client.getRepo());
  assert.equal(err.code, 'auth');
  assert.match(err.message, /Bad credentials: Bearer \[token\]/);
  assertNoSecrets(err, { echoed: true });
  const thrown = stubClient(() => {
    throw new TypeError(`connection reset while sending ${FAKE_TOKEN}`);
  });
  assertNoSecrets(await rejection(thrown.client.getRepo()));
  const { gh, client } = setup({ token: 'ghp_someOtherToken0000000000000000000000' });
  const real = await rejection(client.getRepo());
  assert.equal(real.code, 'auth');
  assertNoSecrets(real);
  assert.equal(gh.counts.repo, 1);
});

test('a wrong repository is not_found; the default fetch is read lazily from globalThis', async () => {
  const gh = new FakeGitHub({ now });
  const client = new GitHubClient({ repo: 'octocat/other', token: FAKE_TOKEN, fetch: gh.fetch });
  assert.equal((await rejection(client.getRepo())).code, 'not_found');

  const original = globalThis.fetch;
  const lazy = new GitHubClient({ repo: gh.fullName, token: FAKE_TOKEN });
  globalThis.fetch = gh.fetch;
  try {
    assert.equal((await lazy.getRepo()).fullName, gh.fullName);
  } finally {
    globalThis.fetch = original;
  }
});

test('a request with no answer ends after the timeout; abort() ends requests in flight', async () => {
  const hang = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  // The client's timer is unref'd so it never keeps Node alive; this one keeps the test running.
  const keepAlive = setTimeout(() => {}, 5000);
  const slow = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: hang, now, timeoutMs: 20 });
  await assert.rejects(slow.getRepo(), (err) => err instanceof GitHubError && err.code === 'network' && /no answer within/.test(err.message));
  const client = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: hang, now });
  const pending = client.getRepo();
  client.abort();
  await assert.rejects(pending, (err) => err instanceof GitHubError && err.code === 'network');
  clearTimeout(keepAlive);
});

const REPO_JSON = JSON.stringify({ full_name: 'octocat/cube-times', private: true, default_branch: 'main', permissions: { push: true } });

/** A fetch whose answer starts at once; its body arrives in `parts`, `gap` ms apart, and then ends or `stall`s. */
function streamingFetch(parts, { gap = 0, stall = false } = {}) {
  return async (url, init) => {
    const queue = parts.map((part) => new TextEncoder().encode(part));
    const body = new ReadableStream({
      start(controller) {
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason), { once: true });
      },
      async pull(controller) {
        if (!queue.length) {
          if (stall) return new Promise(() => {}); // a dead connection: nothing more ever arrives
          return controller.close();
        }
        if (gap) await new Promise((resolve) => setTimeout(resolve, gap));
        controller.enqueue(queue.shift());
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('an answer that stops arriving is given up after the timeout; abort() ends it too', async () => {
  const parts = [REPO_JSON.slice(0, 20)];
  const keepAlive = setTimeout(() => {}, 5000);
  const slow = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: streamingFetch(parts, { stall: true }), now, timeoutMs: 20 });
  await assert.rejects(slow.getRepo(), (err) => err instanceof GitHubError && err.code === 'network');
  const client = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: streamingFetch(parts, { stall: true }), now });
  const pending = client.getRepo();
  await new Promise((resolve) => setImmediate(resolve)); // the answer has started; its body is being read
  client.abort();
  await assert.rejects(pending, (err) => err instanceof GitHubError && err.code === 'network');
  clearTimeout(keepAlive);
});

test('a slow answer that keeps arriving is never cut off, however long it takes in all', async () => {
  const parts = REPO_JSON.match(/.{1,10}/g); // about 10 parts, 30 ms apart: longer than the timeout
  const client = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: streamingFetch(parts, { gap: 30 }), now, timeoutMs: 250 });
  const started = Date.now();
  assert.deepEqual(await client.getRepo(), { fullName: 'octocat/cube-times', private: true, defaultBranch: 'main', canPush: true });
  assert.ok(Date.now() - started > 250, `took ${Date.now() - started} ms`);
});

test('an upload has time to send its body before its answer must start', async () => {
  const answerAfter = (ms) => (url, init) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(init.method === 'PUT' ? json(201, { content: { sha: 'abc' } }) : json(200, {})), ms);
      const abort = () => {
        clearTimeout(timer);
        reject(init.signal.reason);
      };
      init.signal.addEventListener('abort', abort, { once: true });
    });
  const client = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch: answerAfter(150), now, timeoutMs: 50 });
  // About 2 KB to send adds about a second.
  assert.deepEqual(await client.putFile(PATH, 'x'.repeat(1500), { message: 'm' }), { sha: 'abc' });
  await assert.rejects(client.getRepo(), (err) => err.code === 'network' && /no answer within/.test(err.message), 'nothing to send: no extra time');
});

test('a request that is over is let go: no timer is left behind, and abort() leaves it alone', async () => {
  const signals = [];
  const fetch = async (url, init) => {
    signals.push(init.signal);
    return json(200, { full_name: 'octocat/cube-times' });
  };
  const client = new GitHubClient({ repo: 'octocat/cube-times', token: FAKE_TOKEN, fetch, now, timeoutMs: 20 });
  await client.getRepo();
  await new Promise((resolve) => setTimeout(resolve, 60)); // well past the timeout
  client.abort();
  assert.equal(signals[0].aborted, false);
});
