import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTime,
  wcaSingle,
  wcaAverage,
  formatValue,
  formatSolve,
  formatSolveLong,
  lacksTime,
  parseTimeInput,
  formatDateTime,
  formatDate,
} from '../js/util/format.js';
import { getEvent } from '../js/events.js';

const DASH = '–';
const TIME = getEvent('333');
const BLD = getEvent('333bf');
const FMC = getEvent('333fm');
const MBLD = getEvent('333mbf');

/** Run assert.equal over [input, expected] rows, naming the failing input. */
function table(fn, rows) {
  for (const [input, expected] of rows) {
    assert.deepEqual(fn(input), expected, `input ${JSON.stringify(input)}`);
  }
}

test('formatTime: documented examples and clock layout', () => {
  table((ms) => formatTime(ms), [
    [9870, '9.87'],
    [62345, '1:02.34'],
    [3723450, '1:02:03.45'],
    [0, '0.00'],
    [3300, '3.30'],
    [50, '0.05'],
    [59999, '59.99'],
    [60000, '1:00.00'],
    [599999, '9:59.99'],
    [600000, '10:00.00'],
    [3599999, '59:59.99'],
    [3600000, '1:00:00.00'],
    [36000000, '10:00:00.00'],
    [86399999, '23:59:59.99'],
  ]);
});

test('formatTime truncates, never rounds, and avoids float artifacts', () => {
  assert.equal(formatTime(9879), '9.87');
  assert.equal(formatTime(9999), '9.99');
  assert.equal(formatTime(4350), '4.35'); // 4.35 * 100 is 434.99999999999994 in floats
  assert.equal(formatTime(1005), '1.00');
  assert.equal(formatTime(12345.999), '12.34');
  assert.equal(formatTime(12345.999, 3), '12.345');
  assert.equal(formatTime(59999.9, 0), '59');
});

test('formatTime decimals 0 and 3', () => {
  assert.equal(formatTime(62345, 0), '1:02');
  assert.equal(formatTime(3723450, 0), '1:02:03');
  assert.equal(formatTime(5999, 0), '5');
  assert.equal(formatTime(0, 0), '0');
  assert.equal(formatTime(12345, 3), '12.345');
  assert.equal(formatTime(62345, 3), '1:02.345');
  assert.equal(formatTime(5, 3), '0.005');
  assert.equal(formatTime(3723456, 3), '1:02:03.456');
  // Unsupported precision falls back to hundredths.
  assert.equal(formatTime(12345, 1), '12.34');
  assert.equal(formatTime(12345, '3'), '12.34');
});

test('formatTime guards against invalid input', () => {
  table((ms) => formatTime(ms), [
    [-1, DASH],
    [-0.5, DASH],
    [NaN, DASH],
    [null, DASH],
    [undefined, DASH],
    ['1234', DASH],
    [-Infinity, DASH],
    [Infinity, 'DNF'],
    [-0, '0.00'],
  ]);
});

test('wcaSingle: truncation to hundredths, whole seconds from 10 minutes', () => {
  table((ms) => wcaSingle(ms), [
    [12345, 12340],
    [12349, 12340],
    [12340, 12340],
    [599999, 599990],
    [600000, 600000],
    [600990, 600000], // 10:00.99 -> 10:00.00
    [612345, 612000],
    [3723450, 3723000],
    [0, 0],
    [12345.9, 12340],
  ]);
  assert.equal(wcaSingle(600990, 3), 600990);
  assert.equal(wcaSingle(12345.7, 3), 12345);
  assert.equal(wcaSingle(599999, 3), 599999);
});

test('wcaSingle / wcaAverage pass DNF and null through and never return NaN', () => {
  for (const fn of [wcaSingle, wcaAverage]) {
    assert.equal(fn(Infinity), Infinity);
    assert.equal(fn(null), null);
    assert.equal(fn(NaN), null);
    assert.equal(fn(undefined), null);
    assert.equal(fn(-10), null);
    assert.equal(fn('12340'), null);
    assert.equal(fn(-Infinity), null);
  }
});

test('wcaAverage: half up to hundredths, nearest second over 10 minutes', () => {
  table((ms) => wcaAverage(ms), [
    [12345, 12350], // 12.345 -> 12.35
    [12344, 12340], // 12.344 -> 12.34
    [12344.9, 12340],
    [12345.0001, 12350],
    [12333.333333333334, 12330],
    [599994, 599990],
    [599995, 600000],
    [600000, 600000],
    [600499, 600000],
    [600500, 601000],
    [612499, 612000],
    [612500, 613000],
  ]);
  assert.equal(wcaAverage(12345.5, 3), 12346);
  assert.equal(wcaAverage(12345.4, 3), 12345);
  assert.equal(wcaAverage(612345.5, 3), 612346);
});

test('formatValue: timed events', () => {
  assert.equal(formatValue(12345, TIME), '12.34');
  assert.equal(formatValue(12345, TIME, { average: true }), '12.35');
  assert.equal(formatValue(12344, TIME, { average: true }), '12.34');
  assert.equal(formatValue(612345, TIME), '10:12.00'); // singles >= 10 min show .00
  assert.equal(formatValue(600990, TIME, { decimals: 2 }), '10:00.00');
  assert.equal(formatValue(600990, TIME, { decimals: 3 }), '10:00.990');
  assert.equal(formatValue(612345, TIME, { average: true }), '10:12.00');
  assert.equal(formatValue(612500, TIME, { average: true }), '10:13.00');
  assert.equal(formatValue(12345.5, TIME, { decimals: 3, average: true }), '12.346');
  assert.equal(formatValue(12345, TIME, { decimals: 3 }), '12.345');
  assert.equal(formatValue(3723450, TIME), '1:02:03.00');
  assert.equal(formatValue(12340, BLD), '12.34');
});

test('formatValue: Fewest Moves and Multi-Blind', () => {
  assert.equal(formatValue(28, FMC), '28');
  assert.equal(formatValue(28, FMC, { average: true }), '28.00');
  assert.equal(formatValue(25.33, FMC, { average: true }), '25.33');
  assert.equal(formatValue(25.67, FMC, { average: true }), '25.67');
  assert.equal(formatValue(25.5, FMC), '25.50'); // a non-integer is never shown as "26"
  assert.equal(formatValue(0.05, FMC, { average: true }), '0.05');
  assert.equal(formatValue(3252340, MBLD), '54:12');
});

test('formatValue: no value and DNF for every kind', () => {
  for (const ev of [TIME, FMC, MBLD]) {
    assert.equal(formatValue(null, ev), DASH);
    assert.equal(formatValue(undefined, ev), DASH);
    assert.equal(formatValue(NaN, ev), DASH);
    assert.equal(formatValue(Infinity, ev), 'DNF');
    assert.equal(formatValue(Infinity, ev, { average: true }), 'DNF');
  }
});

const timed = (t, p = 0) => ({ t, p });
const mbld = (solved, attempted, t, p = 0) => ({ t, p, mb: [solved, attempted] });

test('formatSolve: timed events', () => {
  assert.equal(formatSolve(timed(12340), TIME), '12.34');
  assert.equal(formatSolve(timed(12340, 2000), TIME), '14.34+');
  assert.equal(formatSolve(timed(12340, 4000), TIME), '16.34+');
  assert.equal(formatSolve(timed(12340, -1), TIME), 'DNF');
  assert.equal(formatSolve(timed(0, -1), TIME), 'DNF');
  assert.equal(formatSolve(timed(12345), TIME, 3), '12.345');
  assert.equal(formatSolve(timed(12345, 2000), TIME, 3), '14.345+');
  assert.equal(formatSolve(timed(12349), TIME), '12.34');
  assert.equal(formatSolve(timed(612345), TIME), '10:12.34'); // plain clock, no WCA rule
  assert.equal(formatSolve(timed(65000), BLD), '1:05.00');
  assert.equal(formatSolve(null, TIME), DASH);
});

test('formatSolve: Fewest Moves and Multi-Blind', () => {
  assert.equal(formatSolve(timed(28), FMC), '28');
  assert.equal(formatSolve(timed(28, -1), FMC), 'DNF');
  assert.equal(formatSolve(mbld(8, 9, 3252340), MBLD), '8/9 54:12');
  assert.equal(formatSolve(mbld(2, 5, 2400000), MBLD), 'DNF (2/5 40:00)');
  assert.equal(formatSolve(mbld(1, 2, 600000), MBLD), 'DNF (1/2 10:00)');
  assert.equal(formatSolve(mbld(8, 9, 3252340, -1), MBLD), 'DNF (8/9 54:12)');
  assert.equal(formatSolve(mbld(10, 10, 3600000), MBLD), '10/10 1:00:00');
  assert.equal(formatSolve(mbld(2, 4, 1199999), MBLD), '2/4 19:59');
  assert.equal(formatSolve({ t: 3252340, p: 0 }, MBLD), 'DNF (54:12)');
});

test('formatSolveLong: every kind and penalty', () => {
  assert.equal(formatSolveLong(timed(12340), TIME), '12.34');
  assert.equal(formatSolveLong(timed(12340, 2000), TIME), '14.34 (12.34 + 2)');
  assert.equal(formatSolveLong(timed(12340, 4000), TIME), '16.34 (12.34 + 4)');
  assert.equal(formatSolveLong(timed(12340, -1), TIME), 'DNF(12.34)');
  assert.equal(formatSolveLong(timed(0, -1), TIME), 'DNF');
  assert.equal(formatSolveLong(timed(12345, 2000), TIME, 3), '14.345 (12.345 + 2)');
  assert.equal(formatSolveLong(timed(28), FMC), '28 moves');
  assert.equal(formatSolveLong(timed(1), FMC), '1 move');
  assert.equal(formatSolveLong(timed(28, -1), FMC), 'DNF (28 moves)');
  assert.equal(formatSolveLong(timed(0, -1), FMC), 'DNF');
  assert.equal(formatSolveLong(mbld(8, 9, 3252340), MBLD), '8/9 in 54:12.34 (7 points)');
  assert.equal(formatSolveLong(mbld(2, 3, 1200000), MBLD), '2/3 in 20:00.00 (1 point)');
  assert.equal(formatSolveLong(mbld(2, 4, 1800000), MBLD), '2/4 in 30:00.00 (0 points)');
  assert.equal(formatSolveLong(mbld(2, 5, 2400000), MBLD), 'DNF (2/5 in 40:00.00)');
  assert.equal(formatSolveLong(mbld(8, 9, 3252340, -1), MBLD), 'DNF (8/9 in 54:12.34)');
  assert.equal(formatSolveLong(mbld(8, 9, 3252345), MBLD, 3), '8/9 in 54:12.345 (7 points)');
  assert.equal(formatSolveLong(undefined, TIME), DASH);
});

test('lacksTime: a timed or Fewest Moves solve without a result', () => {
  assert.equal(lacksTime(timed(0, -1), TIME), true); // "DNF" typed without a time
  assert.equal(lacksTime(timed(0, 0), TIME), true);
  assert.equal(lacksTime(timed(0, 2000), BLD), true);
  assert.equal(lacksTime(timed(0, -1), FMC), true);
  assert.equal(lacksTime({ p: 0 }, TIME), true);
  assert.equal(lacksTime(timed(12340, -1), TIME), false);
  assert.equal(lacksTime(timed(28), FMC), false);
  assert.equal(lacksTime(mbld(2, 2, 0), MBLD), false); // Multi-Blind has its own DNF rules
  assert.equal(lacksTime(null, TIME), false);
  assert.equal(lacksTime(timed(0), undefined), false);
});

test('a solve without a result shows "DNF" whatever its penalty, like the statistics', () => {
  for (const p of [-1, 0, 2000, 4000]) {
    assert.equal(formatSolve(timed(0, p), TIME), 'DNF', `time, p ${p}`);
    assert.equal(formatSolve(timed(0, p), TIME, 3), 'DNF', `time, 3 decimals, p ${p}`);
    assert.equal(formatSolveLong(timed(0, p), TIME), 'DNF', `time, long, p ${p}`);
    assert.equal(formatSolve(timed(0, p), FMC), 'DNF', `fmc, p ${p}`);
    assert.equal(formatSolveLong(timed(0, p), FMC), 'DNF', `fmc, long, p ${p}`);
  }
  assert.equal(formatSolve({ p: 0 }, TIME), 'DNF');
  // A result that was recorded keeps its usual form.
  assert.equal(formatSolve(timed(10, 0), TIME), '0.01');
  assert.equal(formatSolve(timed(1), FMC), '1');
});

test('parseTimeInput (time): digits-only input is read from the right as cc, ss, mm, h', () => {
  const parse = (text) => parseTimeInput(text, TIME);
  table(parse, [
    ['1234', { t: 12340, p: 0 }],
    ['10234', { t: 62340, p: 0 }],
    ['1000000', { t: 3600000, p: 0 }],
    ['5', { t: 50, p: 0 }],
    ['12', { t: 120, p: 0 }],
    ['0012', { t: 120, p: 0 }],
    ['9999', { t: 99990, p: 0 }],
    ['23595999', { t: 86399990, p: 0 }],
  ]);
});

test('parseTimeInput (time): clock forms', () => {
  const parse = (text) => parseTimeInput(text, TIME);
  table(parse, [
    ['12.34', { t: 12340, p: 0 }],
    ['12.3', { t: 12300, p: 0 }],
    ['12.345', { t: 12345, p: 0 }],
    ['12.3456', { t: 12345, p: 0 }],
    ['12.', { t: 12000, p: 0 }],
    ['.85', { t: 850, p: 0 }],
    ['75.5', { t: 75500, p: 0 }],
    ['1:02.34', { t: 62340, p: 0 }],
    ['1:2.34', { t: 62340, p: 0 }],
    ['1:02', { t: 62000, p: 0 }],
    ['1:02:03.45', { t: 3723450, p: 0 }],
    ['75:00', { t: 4500000, p: 0 }],
    ['23:59:59.99', { t: 86399990, p: 0 }],
    ['  12.34  ', { t: 12340, p: 0 }],
    ['12,34', { t: 12340, p: 0 }],
  ]);
});

test('parseTimeInput (time): "+" means the final time includes +2', () => {
  const parse = (text) => parseTimeInput(text, TIME);
  table(parse, [
    ['14.34+', { t: 12340, p: 2000 }],
    ['1434+', { t: 12340, p: 2000 }],
    ['14.34 +', { t: 12340, p: 2000 }],
    ['1:02.34+', { t: 60340, p: 2000 }],
    ['2.01+', { t: 10, p: 2000 }],
  ]);
  for (const text of ['2.00+', '200+', '1.5+', '+', '14.34++', '0+']) {
    assert.ok(parse(text).error, `"${text}" should be rejected`);
  }
});

test('parseTimeInput (time): DNF forms', () => {
  const parse = (text) => parseTimeInput(text, TIME);
  table(parse, [
    ['DNF', { t: 0, p: -1 }],
    ['dnf', { t: 0, p: -1 }],
    [' Dnf ', { t: 0, p: -1 }],
    ['DNF(12.34)', { t: 12340, p: -1 }],
    ['DNF12.34', { t: 12340, p: -1 }],
    ['dnf (12.34)', { t: 12340, p: -1 }],
    ['DNF( 1234 )', { t: 12340, p: -1 }],
    ['DNF 1:02.34', { t: 62340, p: -1 }],
  ]);
  for (const text of ['DNF(abc)', 'DNF+', 'DNF(0)', 'DNF(12.34', 'DNFDNF', 'DNF(14.34+)']) {
    assert.ok(parse(text).error, `"${text}" should be rejected`);
  }
});

test('parseTimeInput (time): invalid input gets a short, friendly error', () => {
  const invalid = [
    '', '   ', '1.02.34', 'abc', '0', '00', '0.00', '0:00', '24:00:00', '24000000', '999999999',
    '1:60', '1:75:00', '1:02:03:04', ':30', '1:', '12:345', '-5', '12.34.5', '1e3', '12 34', '.',
    '1:02:3.5.', 'Infinity', '0x10',
  ];
  for (const text of invalid) {
    const result = parseTimeInput(text, TIME);
    assert.equal(typeof result.error, 'string', `"${text}" should be rejected`);
    assert.ok(result.error.length > 0 && result.error.length < 80);
    assert.equal(result.t, undefined);
  }
  assert.match(parseTimeInput('0', TIME).error, /zero/);
  assert.match(parseTimeInput('24:00:00', TIME).error, /24 hours/);
  assert.equal(parseTimeInput(null, TIME).error, parseTimeInput('', TIME).error);
  assert.equal(parseTimeInput(1234, TIME).error, parseTimeInput('', TIME).error);
});

test('parseTimeInput uses the time rules for other timed events too', () => {
  assert.deepEqual(parseTimeInput('1:05.23', BLD), { t: 65230, p: 0 });
  assert.deepEqual(parseTimeInput('DNF(1:05.23)', BLD), { t: 65230, p: -1 });
});

test('parseTimeInput (fmc): move counts 1..80 and DNF', () => {
  const parse = (text) => parseTimeInput(text, FMC);
  table(parse, [
    ['28', { t: 28, p: 0 }],
    [' 28 ', { t: 28, p: 0 }],
    ['1', { t: 1, p: 0 }],
    ['80', { t: 80, p: 0 }],
    ['DNF', { t: 0, p: -1 }],
    ['dnf', { t: 0, p: -1 }],
    ['DNF(28)', { t: 28, p: -1 }],
    ['DNF 28', { t: 28, p: -1 }],
  ]);
  for (const text of ['', '0', '81', '28.5', 'abc', '-3', '2 8', 'DNF(81)', 'DNF(x)', '28+']) {
    assert.ok(parse(text).error, `"${text}" should be rejected`);
  }
  assert.match(parse('81').error, /80/);
});

test('parseTimeInput (mbld): solved/attempted and the time', () => {
  const parse = (text) => parseTimeInput(text, MBLD);
  table(parse, [
    ['8/9 54:12.34', { t: 3252340, p: 0, mb: [8, 9] }],
    ['8/9 54:12', { t: 3252000, p: 0, mb: [8, 9] }],
    [' 8 / 9   54:12 ', { t: 3252000, p: 0, mb: [8, 9] }],
    ['2/2 5:00', { t: 300000, p: 0, mb: [2, 2] }],
    ['0/2 10:00', { t: 600000, p: 0, mb: [0, 2] }],
    ['8/9 1:00:00', { t: 3600000, p: 0, mb: [8, 9] }],
  ]);
  const invalid = [
    '', '8/9', '54:12', '8/1 10:00', '9/8 10:00', '8/9 abc', '8/9 0', '8/9 24:00:00', 'DNF', '8/954:12', '8-9 54:12',
  ];
  for (const text of invalid) {
    assert.ok(parse(text).error, `"${text}" should be rejected`);
  }
  assert.match(parse('8/1 10:00').error, /2 cubes/);
});

test('formatDateTime / formatDate use the default locale', () => {
  const ms = Date.UTC(2026, 11, 1, 21, 58);
  const expectedDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(ms);
  const expectedDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(ms);
  assert.equal(formatDateTime(ms), expectedDateTime);
  assert.equal(formatDate(ms), expectedDate);
  assert.ok(formatDateTime(ms).length > formatDate(ms).length);
  for (const bad of [NaN, Infinity, null, undefined, '2026-12-01', 1e20]) {
    assert.equal(formatDateTime(bad), DASH);
    assert.equal(formatDate(bad), DASH);
  }
});
