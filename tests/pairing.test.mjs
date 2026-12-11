import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeBase64Url, decodeBase64Url } from '../js/util/base64url.js';
import {
  buildPairLink,
  parsePairHash,
  hasPairHash,
  isValidRepo,
  isPlausibleToken,
  takePairHash,
  pairThisDevice,
} from '../js/pairing.js';

const TOKEN = `github_pat_${'A1b2C3d4E5_'.repeat(7)}xyz`;

test('base64url round-trips UTF-8 and uses the URL-safe alphabet', () => {
  for (const text of ['', 'a', 'hello world', '✓ cube ⏱', '{"v":1}', '???>>>~~~']) {
    const encoded = encodeBase64Url(text);
    assert.match(encoded, /^[A-Za-z0-9_-]*$/);
    assert.equal(decodeBase64Url(encoded), text);
  }
  assert.throws(() => decodeBase64Url('abc$'));
});

test('repo and token validation', () => {
  assert.ok(isValidRepo('octocat/cube-timer-data'));
  assert.ok(isValidRepo('a/b.c_d-e'));
  assert.ok(!isValidRepo('octocat'));
  assert.ok(!isValidRepo('-bad/repo'));
  assert.ok(!isValidRepo('octo/cat/extra'));
  assert.ok(!isValidRepo('octocat/repo.git'));
  assert.ok(!isValidRepo('octocat/re po'));
  assert.ok(!isValidRepo('octocat/.'));
  assert.ok(!isValidRepo('octocat/..'));
  assert.ok(isValidRepo('octocat/...'));
  assert.ok(isValidRepo('octocat/.github'));
  assert.ok(isPlausibleToken(TOKEN));
  assert.ok(isPlausibleToken('ghp_0123456789abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!isPlausibleToken('short'));
  assert.ok(!isPlausibleToken('has space in it 0123456789'));
});

test('pairing link round-trip strips query and existing hash', () => {
  const link = buildPairLink('https://example.com/cube-timer/?x=1#old', { repo: 'me/times', token: TOKEN });
  assert.ok(link.startsWith('https://example.com/cube-timer/#pair='));
  const hash = link.slice(link.indexOf('#'));
  assert.ok(hasPairHash(hash));
  assert.deepEqual(parsePairHash(hash), { repo: 'me/times', token: TOKEN });
});

test('malformed pairing hashes are rejected', () => {
  assert.equal(parsePairHash(''), null);
  assert.equal(parsePairHash('#other'), null);
  assert.equal(parsePairHash('#pair='), null);
  assert.equal(parsePairHash('#pair=!!!'), null);
  assert.equal(parsePairHash(`#pair=${encodeBase64Url('not json')}`), null);
  assert.equal(parsePairHash(`#pair=${encodeBase64Url(JSON.stringify({ v: 2, repo: 'a/b', token: TOKEN }))}`), null);
  assert.equal(parsePairHash(`#pair=${encodeBase64Url(JSON.stringify({ v: 1, repo: 'bad', token: TOKEN }))}`), null);
  assert.equal(parsePairHash(`#pair=${encodeBase64Url(JSON.stringify({ v: 1, repo: 'a/b', token: 'x' }))}`), null);
});

// ---- takePairHash ------------------------------------------------------------------------

function fakeHistory(state = null) {
  const calls = [];
  return { calls, state, replaceState: (...args) => calls.push(args) };
}

test('takePairHash removes the link from the address bar, keeping the path and query', () => {
  const hash = `#pair=${encodeBase64Url(JSON.stringify({ v: 1, repo: 'me/times', token: TOKEN }))}`;
  const hist = fakeHistory({ keep: 1 });
  const link = takePairHash({ hash, pathname: '/cube-timer/', search: '?x=1' }, hist);
  assert.deepEqual(link, { cfg: { repo: 'me/times', token: TOKEN } });
  assert.deepEqual(hist.calls, [[{ keep: 1 }, '', '/cube-timer/?x=1']]);
});

test('takePairHash removes a damaged link too, and reports it as damaged', () => {
  const hist = fakeHistory();
  assert.deepEqual(takePairHash({ hash: '#pair=!!!', pathname: '/t/', search: '' }, hist), { cfg: null });
  assert.deepEqual(hist.calls, [[null, '', '/t/']]);
});

test('takePairHash leaves other addresses alone', () => {
  const hist = fakeHistory();
  assert.equal(takePairHash({ hash: '', pathname: '/t/', search: '' }, hist), null);
  assert.equal(takePairHash({ hash: '#other', pathname: '/t/', search: '' }, hist), null);
  assert.equal(takePairHash(undefined, hist), null);
  assert.deepEqual(hist.calls, []);
});

test('takePairHash still returns the payload when the address bar cannot be changed', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const hash = `#pair=${encodeBase64Url(JSON.stringify({ v: 1, repo: 'me/times', token: TOKEN }))}`;
  const hist = {
    replaceState() {
      throw new Error('SecurityError');
    },
  };
  assert.deepEqual(takePairHash({ hash, pathname: '/', search: '' }, hist), { cfg: { repo: 'me/times', token: TOKEN } });
  assert.equal(warn.mock.callCount(), 1);
});

// ---- pairThisDevice ----------------------------------------------------------------------

const CFG = Object.freeze({ repo: 'me/times', token: TOKEN });
const ok = (fullName = 'me/times', isPrivate = true) => ({
  ok: true,
  repo: { fullName, private: isPrivate, defaultBranch: 'main', canPush: true },
});
const fail = (code) => ({ ok: false, code, message: `${code} message` });

/**
 * Stand-ins for the dialogs, toasts, storage and sync engine. `answers` are the confirm
 * results in order (false once they run out), `results` the testConnection results (an Error
 * is thrown). save: 'ok' stores, 'throw' throws, 'drop' does nothing without an error.
 */
function fakeIo({ answers = [], results = [], stored = null, save = 'ok', reconfigure } = {}) {
  const log = [];
  const io = {
    log,
    stored,
    confirm: async (opts) => {
      log.push({ confirm: opts });
      return answers.length ? answers.shift() : false;
    },
    alert: async (opts) => {
      log.push({ alert: opts });
    },
    toast: (message, opts) => {
      log.push({ toast: message, opts });
      return () => log.push({ toastClosed: message });
    },
    testConnection: async (cfg) => {
      log.push({ test: cfg });
      const next = results.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    loadConfig: () => io.stored,
    saveConfig: (cfg) => {
      log.push({ save: cfg });
      if (save === 'throw') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      if (save === 'ok') io.stored = { ...cfg };
    },
    reconfigure:
      reconfigure ??
      (async () => {
        log.push({ reconfigure: true });
      }),
  };
  return io;
}

const pick = (io, key) => io.log.filter((entry) => key in entry).map((entry) => entry[key]);

test('pairing: a damaged link only says so', async () => {
  const io = fakeIo();
  assert.equal(await pairThisDevice(null, io), 'failed');
  assert.deepEqual(pick(io, 'toast'), ['That pairing link is incomplete or damaged.']);
  assert.equal(pick(io, 'confirm').length, 0);
  assert.equal(pick(io, 'test').length, 0);
});

test('pairing asks first, says what connecting does, and does nothing when declined', async () => {
  const io = fakeIo({ answers: [false] });
  assert.equal(await pairThisDevice(CFG, io), 'cancelled');
  const [question] = pick(io, 'confirm');
  assert.equal(question.title, 'Connect sync?');
  assert.equal(question.confirmLabel, 'Connect');
  assert.match(question.message, /All times on this device will be uploaded to me\/times/);
  assert.match(question.message, /Only continue if you made this link on one of your own devices/);
  assert.equal(pick(io, 'test').length, 0, 'nothing is sent to GitHub before the user agrees');
  assert.equal(io.stored, null);
});

test("pairing connects a private repository under GitHub's spelling of its name", async () => {
  const io = fakeIo({ answers: [true], results: [ok('Me/Times')] });
  assert.equal(await pairThisDevice(CFG, io), 'connected');
  assert.deepEqual(pick(io, 'test'), [{ repo: 'me/times', token: TOKEN }]);
  assert.deepEqual(io.stored, { repo: 'Me/Times', token: TOKEN });
  assert.equal(pick(io, 'confirm').length, 1);
  assert.ok(pick(io, 'toast').includes('Sync connected'));
  assert.deepEqual(pick(io, 'toastClosed'), ['Checking the link with GitHub…']);
  assert.equal(pick(io, 'reconfigure').length, 1);
  assert.equal(pick(io, 'alert').length, 0);
});

test('pairing offers to try again after a temporary failure, with the same link', async () => {
  // 'invalid': an answer from GitHub that couldn't be understood (shown as "Try again.").
  for (const code of ['network', 'rate_limit', 'server', 'invalid']) {
    const io = fakeIo({ answers: [true, true], results: [fail(code), ok()] });
    assert.equal(await pairThisDevice(CFG, io), 'connected', code);
    const retry = pick(io, 'confirm')[1];
    assert.equal(retry.title, "Couldn't connect");
    assert.equal(retry.message, `${code} message`);
    assert.equal(retry.confirmLabel, 'Try again');
    assert.deepEqual(pick(io, 'test'), [CFG, CFG].map((c) => ({ ...c })));
    assert.deepEqual(io.stored, { repo: 'me/times', token: TOKEN });
  }
});

test('pairing leaves sync alone when the user stops trying', async () => {
  const io = fakeIo({ answers: [true, true, false], results: [fail('network'), fail('server')] });
  assert.equal(await pairThisDevice(CFG, io), 'cancelled');
  assert.equal(pick(io, 'test').length, 2);
  assert.equal(io.stored, null);
  assert.equal(pick(io, 'reconfigure').length, 0);
});

test('pairing treats an unexpected test error as temporary', async (t) => {
  t.mock.method(console, 'error', () => {});
  const io = fakeIo({ answers: [true, false], results: [new Error('boom')] });
  assert.equal(await pairThisDevice(CFG, io), 'cancelled');
  const retry = pick(io, 'confirm')[1];
  assert.equal(retry.confirmLabel, 'Try again');
  assert.equal(retry.message, "Couldn't connect to GitHub. Try again.");
  assert.deepEqual(pick(io, 'toastClosed'), ['Checking the link with GitHub…']);
});

test('pairing reports a failure only the other device can fix, without a retry', async () => {
  for (const code of ['auth', 'not_found', 'forbidden', 'read_only', 'invalid_repo', 'invalid_token']) {
    const io = fakeIo({ answers: [true, true], results: [fail(code)] });
    assert.equal(await pairThisDevice(CFG, io), 'failed', code);
    assert.deepEqual(pick(io, 'alert'), [{ title: "Couldn't connect", message: `${code} message` }]);
    assert.equal(pick(io, 'confirm').length, 1);
    assert.equal(io.stored, null);
  }
});

test('pairing warns about a public repository and needs a second yes', async () => {
  const declined = fakeIo({ answers: [true, false], results: [ok('me/times', false)] });
  assert.equal(await pairThisDevice(CFG, declined), 'cancelled');
  const warning = pick(declined, 'confirm')[1];
  assert.equal(warning.title, 'This repository is public');
  assert.equal(warning.confirmLabel, 'Connect anyway');
  assert.match(warning.message, /Anyone on the internet can see the times saved in me\/times/);
  assert.equal(declined.stored, null);

  const accepted = fakeIo({ answers: [true, true], results: [ok('me/times', false)] });
  assert.equal(await pairThisDevice(CFG, accepted), 'connected');
  assert.deepEqual(accepted.stored, { repo: 'me/times', token: TOKEN });
});

test('pairing asks again, as a danger, before replacing a connection to another repository', async () => {
  const old = { repo: 'old/times', token: 'ghp_0123456789abcdefghijklmnopqrstuvwxyz' };
  const declined = fakeIo({ answers: [true, false], results: [ok()], stored: old });
  assert.equal(await pairThisDevice(CFG, declined), 'cancelled');
  const question = pick(declined, 'confirm')[1];
  assert.equal(question.danger, true);
  assert.equal(question.confirmLabel, 'Replace connection');
  assert.match(question.message, /old\/times/);
  assert.match(question.message, /me\/times/);
  assert.equal(declined.stored, old, 'the old connection stays');
  assert.equal(pick(declined, 'save').length, 0);

  const accepted = fakeIo({ answers: [true, true], results: [ok()], stored: old });
  assert.equal(await pairThisDevice(CFG, accepted), 'connected');
  assert.deepEqual(accepted.stored, { repo: 'me/times', token: TOKEN });
});

test('pairing asks about a public repository before the replacement', async () => {
  const io = fakeIo({ answers: [true, true, true], results: [ok('me/times', false)], stored: { repo: 'old/times', token: 'x' } });
  assert.equal(await pairThisDevice(CFG, io), 'connected');
  assert.deepEqual(
    pick(io, 'confirm').map((q) => q.title),
    ['Connect sync?', 'This repository is public', 'Replace the current connection?'],
  );
});

test('pairing the repository already connected (in any letter case) replaces only the token', async () => {
  const io = fakeIo({ answers: [true], results: [ok('me/times')], stored: { repo: 'ME/Times', token: 'old' } });
  assert.equal(await pairThisDevice(CFG, io), 'connected');
  assert.equal(pick(io, 'confirm').length, 1);
  assert.deepEqual(io.stored, { repo: 'me/times', token: TOKEN });
});

test('pairing never announces a connection the browser refused to save', async (t) => {
  t.mock.method(console, 'error', () => {});
  const io = fakeIo({ answers: [true], results: [ok()], save: 'throw' });
  assert.equal(await pairThisDevice(CFG, io), 'failed');
  const [alert] = pick(io, 'alert');
  assert.equal(alert.title, "Couldn't save the connection");
  assert.match(alert.message, /sync stays off on this device\.$/);
  assert.ok(!pick(io, 'toast').includes('Sync connected'));
  assert.equal(pick(io, 'reconfigure').length, 0);
});

test('pairing catches a save the browser drops without an error', async (t) => {
  t.mock.method(console, 'error', () => {});
  const io = fakeIo({ answers: [true], results: [ok()], save: 'drop' });
  assert.equal(await pairThisDevice(CFG, io), 'failed');
  assert.equal(pick(io, 'alert')[0].title, "Couldn't save the connection");
  assert.ok(!pick(io, 'toast').includes('Sync connected'));
  assert.equal(pick(io, 'reconfigure').length, 0);
});

test('a failed save says which connection this device keeps', async (t) => {
  t.mock.method(console, 'error', () => {});
  const io = fakeIo({ answers: [true, true], results: [ok()], save: 'throw', stored: { repo: 'old/times', token: 'x' } });
  assert.equal(await pairThisDevice(CFG, io), 'failed');
  assert.match(pick(io, 'alert')[0].message, /this device still syncs with old\/times\.$/);
});

test('pairing stays connected when the first sync cannot start', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const io = fakeIo({
    answers: [true],
    results: [ok()],
    reconfigure: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(await pairThisDevice(CFG, io), 'connected');
  assert.deepEqual(io.stored, { repo: 'me/times', token: TOKEN });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(error.mock.callCount(), 1, 'the failure is logged, not thrown');
});

test('pairing is over once the connection is saved: it does not wait for the first sync', async () => {
  // The first sync after pairing a new repository uploads every time, which can take minutes.
  let calls = 0;
  const io = fakeIo({
    answers: [true],
    results: [ok()],
    reconfigure: () => {
      calls += 1;
      return new Promise(() => {}); // never ends
    },
  });
  assert.equal(await pairThisDevice(CFG, io), 'connected');
  assert.deepEqual(io.stored, { repo: 'me/times', token: TOKEN });
  assert.equal(calls, 1, 'the first sync was started');
});
