import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExportJson, parseImportJson, buildCsv, exportFileName, EXPORT_FORMAT, EXPORT_VERSION } from '../js/data-io.js';
import { canonicalSolve, serializeShard, NewerFormatError } from '../js/sync/merge.js';
import { formatSolve } from '../js/util/format.js';
import { getEvent } from '../js/events.js';
import { APP_NAME, APP_VERSION } from '../js/config.js';

const BASE = Date.UTC(2026, 11, 1, 12, 0, 0); // 2026-12-01T12:00:00.000Z

function solve(fields) {
  return { e: '333', s: 1, t: 12340, p: 0, sc: "R U R' U'", d: BASE, u: BASE, ...fields };
}

const tombstone = (id, e = '333') => ({ id, e, d: BASE, u: BASE + 9000, x: 1 });

/** Strict RFC 4180 reader used to check what spreadsheets will see. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        assert.ok([',', '\r', undefined].includes(text[i + 1]), `text after a closing quote at ${i}`);
      }
    } else if (ch === '"') {
      assert.equal(field, '', `quote inside an unquoted field at ${i}`);
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else {
      assert.ok(ch !== '\r' && ch !== '\n', `bare line break outside quotes at ${i}`);
      field += ch;
    }
  }
  assert.equal(quoted, false, 'unterminated quoted field');
  if (field !== '' || row.length) rows.push([...row, field]);
  return rows;
}

function rejects(text, pattern) {
  assert.throws(
    () => parseImportJson(text),
    (err) => {
      assert.ok(err instanceof Error);
      assert.ok(!(err instanceof NewerFormatError), 'internal error types are translated');
      assert.ok(!(err instanceof SyntaxError), 'JSON errors are translated');
      assert.match(err.message, pattern);
      return true;
    },
  );
}

// ---- JSON export / import ---------------------------------------------------------

test('export -> import round trip keeps every live solve exactly', () => {
  const solves = [
    solve({ id: 'b', d: BASE + 2000, u: BASE + 5000, p: 2000, c: 'nice, "quoted"\nline two' }),
    solve({ id: 'a', d: BASE + 1000, u: BASE + 1000 }),
    solve({ id: 'c', e: '333mbf', t: 3252000, mb: [8, 9], sc: "R U F\nD L' B2", d: BASE + 3000, u: BASE + 3000 }),
    solve({ id: 'd', e: '333bf', t: 95000, p: -1, m: 41000, d: BASE + 4000, u: BASE + 4000 }),
    solve({ id: 'f', e: '333fm', t: 28, sc: "R' U' F D2 R' U' F", d: BASE + 6000, u: BASE + 6000, future: { kept: true } }),
    solve({ id: 'e', e: '222', c: '', d: BASE + 5000, u: BASE + 5000 }),
    tombstone('z'),
  ];
  const text = buildExportJson(solves, { exportedAt: new Date(BASE), appVersion: '9.9.9' });
  const data = JSON.parse(text);
  assert.equal(data.format, EXPORT_FORMAT);
  assert.equal(data.format, 'cubetimer-export');
  assert.equal(data.version, EXPORT_VERSION);
  assert.equal(data.version, 1);
  assert.equal(data.app, APP_NAME);
  assert.equal(data.appVersion, '9.9.9');
  assert.equal(data.exportedAt, '2026-12-01T12:00:00.000Z');
  assert.deepEqual(Object.keys(data), ['format', 'version', 'app', 'appVersion', 'exportedAt', 'solves']);
  assert.deepEqual(
    data.solves.map((s) => s.id),
    ['a', 'b', 'c', 'd', 'e', 'f'],
    'live solves only, oldest first',
  );
  assert.deepEqual(Object.keys(data.solves[1]), ['id', 'e', 's', 't', 'p', 'sc', 'c', 'd', 'u'], 'canonical key order');
  assert.equal(Object.hasOwn(data.solves[4], 'c'), false, 'empty comments are dropped');
  assert.deepEqual(data.solves[5].future, { kept: true }, 'fields from newer versions survive');

  const back = parseImportJson(text);
  assert.equal(back.skipped, 0);
  const expected = solves.filter((s) => s.x !== 1).map(canonicalSolve).sort((x, y) => x.d - y.d);
  assert.deepEqual(back.solves, expected);
});

test('export text is readable: indented header, one solve per line', () => {
  const text = buildExportJson([solve({ id: 'a' }), solve({ id: 'b', d: BASE + 1 })], { exportedAt: BASE });
  const lines = text.split('\n');
  assert.equal(lines[0], '{');
  assert.equal(lines[1], '  "format": "cubetimer-export",');
  assert.equal(lines.filter((l) => l.startsWith('    {"id":')).length, 2);
  assert.ok(text.endsWith('}\n'));
  assert.equal(JSON.parse(text).appVersion, APP_VERSION, 'defaults to the running version');
});

test('an empty export is valid and imports as nothing', () => {
  const text = buildExportJson([tombstone('gone')], { exportedAt: BASE });
  assert.deepEqual(JSON.parse(text).solves, []);
  assert.match(text, /"solves": \[\]\n\}\n$/);
  assert.deepEqual(parseImportJson(text), { solves: [], skipped: 0 });
});

test('exportedAt accepts a Date, epoch ms or ISO text and defaults to now', () => {
  const iso = '2026-12-01T12:00:00.000Z';
  for (const value of [new Date(BASE), BASE, iso]) {
    assert.equal(JSON.parse(buildExportJson([], { exportedAt: value })).exportedAt, iso);
  }
  const before = Date.now();
  const stamp = Date.parse(JSON.parse(buildExportJson([])).exportedAt);
  assert.ok(stamp >= before - 1000 && stamp <= Date.now() + 1000);
  assert.throws(() => buildExportJson([], { exportedAt: 'not a date' }), TypeError);
});

test('import skips invalid records and resolves duplicate ids with the merge rule', () => {
  const text = JSON.stringify({
    format: 'cubetimer-export',
    version: 1,
    solves: [
      solve({ id: 'a', u: BASE }),
      solve({ id: 'a', u: BASE + 10, c: 'edited later' }),
      solve({ id: 'bad-penalty', p: 1000 }),
      solve({ id: 'bad-event', e: 'magic' }),
      solve({ id: 'bad-session', s: 0 }),
      { id: 'no-fields', d: BASE, u: BASE },
      'not an object',
      null,
      [1, 2],
      solve({ id: 'b', d: BASE + 50 }),
    ],
  });
  const { solves, skipped } = parseImportJson(text);
  assert.equal(skipped, 7);
  assert.deepEqual(
    solves.map((s) => [s.id, s.c]),
    [
      ['a', 'edited later'],
      ['b', undefined],
    ],
  );
});

test('a byte order mark at the start of the file is ignored', () => {
  const text = buildExportJson([solve({ id: 'a' })], { exportedAt: BASE });
  assert.equal(parseImportJson(`﻿${text}`).solves.length, 1);
});

test('a single shard file from the sync repository can be imported', () => {
  const live = [solve({ id: 'a' }), solve({ id: 'b', d: BASE + 1, c: 'pb' })];
  const shard = serializeShard('333', '2026-12', [...live, tombstone('c')]);
  const result = parseImportJson(shard);
  assert.equal(result.skipped, 0);
  assert.deepEqual(
    result.solves.map((s) => s.id),
    ['a', 'c', 'b'],
  );
  assert.equal(result.solves.find((s) => s.id === 'c').x, 1, 'deletions travel with the file');

  const data = JSON.parse(shard);
  data.solves.push(solve({ id: 'other-event', e: '222' }), { junk: true });
  const withBad = parseImportJson(JSON.stringify(data));
  assert.equal(withBad.skipped, 2);
  assert.equal(withBad.solves.length, 3);
});

test('files that cannot be imported are rejected with plain-language messages', () => {
  rejects('', /empty/);
  rejects('  \n ', /empty/);
  rejects('not json at all', /isn't a JSON file/);
  rejects('{"format": "cubetimer-export", "solves": [', /isn't a JSON file/);
  rejects('[]', /isn't a .* export/);
  rejects('null', /isn't a .* export/);
  rejects('"text"', /isn't a .* export/);
  rejects('{"format": "something-else", "solves": []}', /isn't a .* export/);
  rejects('{"solves": []}', /isn't a .* export/);
  rejects('{"format": "cubetimer-export", "version": 2, "solves": []}', /newer version/);
  rejects('{"format": "cubetimer-export", "version": 1}', /damaged/);
  rejects('{"format": "cubetimer-export", "version": 1, "solves": {}}', /damaged/);
  rejects('{"format": "cubetimer-solves", "version": 2, "event": "333", "month": "2026-12", "solves": []}', /newer version/);
  rejects('{"format": "cubetimer-solves", "version": 1, "event": "magic", "month": "2026-12", "solves": []}', /doesn't know/);
  rejects('{"format": "cubetimer-solves", "version": 1, "event": "333", "month": "2026-12"}', /damaged/);
  assert.throws(() => parseImportJson(undefined), /empty/);
});

test('a file from a newer version asks for an update the way a new version really arrives', () => {
  const newer = [
    '{"format": "cubetimer-export", "version": 2, "solves": []}',
    '{"format": "cubetimer-solves", "version": 2, "event": "333", "month": "2026-12", "solves": []}',
  ];
  for (const text of newer) {
    assert.throws(
      () => parseImportJson(text),
      (err) => {
        assert.ok(err.message.startsWith(`This file was made by a newer version of ${APP_NAME}. `), err.message);
        // A plain reload shows the same saved version (the service worker serves the app from its
        // cache): an update comes through the Update toast or after the timer is closed completely.
        assert.match(err.message, /Update the timer \(tap Update when it offers a new version, or close it completely and open it again\)/);
        assert.ok(err.message.endsWith(', then import the file again.'), err.message);
        assert.doesNotMatch(err.message, /reload/i);
        return true;
      },
    );
  }
});

// ---- CSV --------------------------------------------------------------------------

test('CSV has the documented columns, CRLF line endings and one row per solve', () => {
  const ev = getEvent('333');
  const solves = [
    solve({ id: 'c', d: BASE + 2000, t: 9000, p: -1, c: 'pop' }),
    solve({ id: 'a', t: 12340 }),
    solve({ id: 'b', d: BASE + 1000, t: 12340, p: 2000, s: 2 }),
    tombstone('gone'),
  ];
  const csv = buildCsv(solves, ev, { decimals: 2 });
  assert.ok(csv.endsWith('\r\n'));
  assert.equal(csv.split('\r\n').length, 5, 'header + 3 rows + final line break');
  assert.ok(!/[^\r]\n/.test(csv), 'every line ends with CRLF');

  const rows = parseCsv(csv);
  assert.deepEqual(rows[0], ['No', 'Result', 'Time (ms)', 'Penalty', 'Session', 'Date', 'Scramble', 'Comment']);
  assert.deepEqual(rows[1], ['1', '12.34', '12340', '', '1', '2026-12-01T12:00:00.000Z', "R U R' U'", '']);
  assert.deepEqual(rows[2], ['2', '14.34+', '12340', '+2', '2', '2026-12-01T12:00:01.000Z', "R U R' U'", '']);
  assert.deepEqual(rows[3], ['3', 'DNF', '9000', 'DNF', '1', '2026-12-01T12:00:02.000Z', "R U R' U'", 'pop']);

  const sorted = [solves[1], solves[2], solves[0]];
  rows.slice(1).forEach((row, i) => assert.equal(row[1], formatSolve(sorted[i], ev, 2)));
});

test('CSV Result column follows the decimals setting; the event may be given by id', () => {
  const s = solve({ id: 'a', t: 12345 });
  const rows = parseCsv(buildCsv([s], '333', { decimals: 3 }));
  assert.equal(rows[1][1], formatSolve(s, getEvent('333'), 3));
  assert.equal(rows[1][1], '12.345');
  assert.equal(rows[1][2], '12345');
});

test('CSV quotes fields with commas, quotes and line breaks (RFC 4180)', () => {
  const comment = 'good, but "lucky"\r\nskip\nlast';
  const scramble = 'R U, F';
  const csv = buildCsv([solve({ id: 'a', c: comment, sc: scramble })], getEvent('333'));
  assert.ok(csv.includes('"good, but ""lucky""\r\nskip\nlast"'));
  assert.ok(csv.includes('"R U, F"'));
  const rows = parseCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[1][7], comment);
  assert.equal(rows[1][6], scramble);
});

test('CSV neutralizes text a spreadsheet would run as a formula', () => {
  const dangerous = ['=1+1', '+SUM(A1:A9)', '-2+3', '@cmd', '\tindent', '\rreturn', '=HYPERLINK("http://x","y")'];
  const solves = dangerous.map((c, i) => solve({ id: `s${i}`, d: BASE + i, c }));
  solves.push(solve({ id: 'scr', d: BASE + 100, sc: "-R U'", c: 'a=b is fine' }));
  const rows = parseCsv(buildCsv(solves, getEvent('333')));
  dangerous.forEach((c, i) => assert.equal(rows[i + 1][7], `'${c}`, JSON.stringify(c)));
  const last = rows.at(-1);
  assert.equal(last[6], "'-R U'", 'scrambles are protected too');
  assert.equal(last[7], 'a=b is fine', 'only a leading character matters');
  assert.equal(parseCsv(buildCsv([solve({ id: 'p', p: 2000 })], '333'))[1][3], '+2', 'the penalty column is not text');
});

test('Multi-Blind CSV adds Solved and Attempted columns', () => {
  const ev = getEvent('333mbf');
  const ok = solve({ id: 'a', e: '333mbf', t: 3252000, mb: [8, 9], sc: "R U F\nD L' B2\nU2 F" });
  const dnf = solve({ id: 'b', e: '333mbf', t: 2400000, mb: [2, 5], d: BASE + 1 });
  const rows = parseCsv(buildCsv([ok, dnf], ev, { decimals: 2 }));
  assert.deepEqual(rows[0], ['No', 'Result', 'Time (ms)', 'Penalty', 'Session', 'Date', 'Scramble', 'Comment', 'Solved', 'Attempted']);
  assert.equal(rows[1][1], '8/9 54:12');
  assert.equal(rows[1][1], formatSolve(ok, ev, 2));
  assert.equal(rows[1][6], ok.sc, 'the scrambles stay together in one quoted cell');
  assert.deepEqual(rows[1].slice(8), ['8', '9']);
  assert.equal(rows[2][1], formatSolve(dnf, ev, 2));
  assert.deepEqual(rows[2].slice(8), ['2', '5']);
});

test('Fewest Moves CSV labels the raw column as moves', () => {
  const ev = getEvent('333fm');
  const rows = parseCsv(buildCsv([solve({ id: 'a', e: '333fm', t: 28 }), solve({ id: 'b', e: '333fm', t: 0, p: -1, d: BASE + 1 })], ev));
  assert.equal(rows[0][2], 'Moves');
  assert.deepEqual(rows[1].slice(1, 4), ['28', '28', '']);
  assert.deepEqual(rows[2].slice(1, 4), ['DNF', '0', 'DNF']);
});

test('an empty CSV still has its header', () => {
  assert.equal(buildCsv([], getEvent('222')), 'No,Result,Time (ms),Penalty,Session,Date,Scramble,Comment\r\n');
});

// ---- file names -------------------------------------------------------------------

test('export file names use the local date and an optional event id', () => {
  assert.equal(exportFileName('json', null, new Date(2026, 11, 1, 23, 59)), 'cube-timer-2026-12-01.json');
  assert.equal(exportFileName('csv', '333', new Date(2026, 11, 1, 0, 0)), 'cube-timer-333-2026-12-01.csv');
  assert.equal(exportFileName('csv', '333mbf', new Date(2026, 0, 5).getTime()), 'cube-timer-333mbf-2026-01-05.csv');
  assert.equal(exportFileName('json', '333', new Date(2026, 6, 9)), 'cube-timer-333-2026-07-09.json');
  assert.equal(exportFileName('csv', '../Weird id', new Date(2026, 11, 1)), 'cube-timer-weirdid-2026-12-01.csv');
  assert.match(exportFileName('json'), /^cube-timer-\d{4}-\d{2}-\d{2}\.json$/);
  assert.throws(() => exportFileName('xlsx', '333'), TypeError);
});
