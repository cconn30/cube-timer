// Tests for js/ui/chart-colors.js: the fixed line color of each statistic, and the
// dark/light decision for a background color as browsers report it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SERIES_SLOTS, seriesColor, isDarkBackground } from '../js/ui/chart-colors.js';
import { PRESETS, luminance } from '../js/settings.js';
import { EVENTS } from '../js/events.js';

// The palettes as validated on the built-in backgrounds (see js/ui/chart-colors.js).
const LIGHT = { ao5: '#257de0', ao12: '#f47230', ao50: '#00b894', ao100: '#f2a600', ao1000: '#ee7fac', mo3: '#008a17' };
const DARK = { ao5: '#338ced', ao12: '#e76624', ao50: '#00a888', ao100: '#d28e05', ao1000: '#e24d8b', mo3: '#0aac23' };
const OTHER = { light: '#6a4ce2', dark: '#9887ef' };

test('SERIES_SLOTS: the six tracked statistics, frozen', () => {
  assert.deepEqual([...SERIES_SLOTS], ['ao5', 'ao12', 'ao50', 'ao100', 'ao1000', 'mo3']);
  assert.ok(Object.isFrozen(SERIES_SLOTS));
  // Every statistic an event tracks has a color of its own.
  for (const ev of EVENTS) for (const key of ev.stats) assert.ok(SERIES_SLOTS.includes(key), `${ev.id} ${key}`);
});

test('seriesColor: one fixed color per statistic, for dark and for light backgrounds', () => {
  for (const key of SERIES_SLOTS) {
    assert.equal(seriesColor(key, true), DARK[key], `${key} dark`);
    assert.equal(seriesColor(key, false), LIGHT[key], `${key} light`);
    assert.notEqual(seriesColor(key, true), seriesColor(key, false), `${key}: each background has its own step`);
  }
  // No two statistics share a color.
  for (const dark of [true, false]) {
    const colors = SERIES_SLOTS.map((key) => seriesColor(key, dark));
    assert.equal(new Set(colors).size, colors.length, `dark ${dark}`);
    assert.ok(!colors.includes(dark ? OTHER.dark : OTHER.light), 'the extra color is not one of them');
  }
});

test('seriesColor never depends on what else is drawn or asked for', () => {
  const before = SERIES_SLOTS.map((key) => seriesColor(key, true));
  // Asking for other keys in any order changes nothing.
  for (const key of [...SERIES_SLOTS].reverse()) seriesColor(key, false);
  seriesColor('ao25', true);
  assert.deepEqual(SERIES_SLOTS.map((key) => seriesColor(key, true)), before);
});

test('seriesColor: any other key gets the one extra color', () => {
  for (const key of ['ao25', 'mo5', 'single', 'AO5', '', undefined, null]) {
    assert.equal(seriesColor(key, true), OTHER.dark, `${key} dark`);
    assert.equal(seriesColor(key, false), OTHER.light, `${key} light`);
  }
});

test('isDarkBackground: hex colors', () => {
  assert.equal(isDarkBackground('#000'), true);
  assert.equal(isDarkBackground('#000000'), true);
  assert.equal(isDarkBackground('#fff'), false);
  assert.equal(isDarkBackground('#ffffff'), false);
  assert.equal(isDarkBackground('#FFFFFF'), false);
  assert.equal(isDarkBackground('  #ffffff  '), false, 'custom property values can carry spaces');
  assert.equal(isDarkBackground('#ffff'), false, '#rgba: the alpha is ignored');
  assert.equal(isDarkBackground('#ffffff00'), false, '#rrggbbaa: the alpha is ignored');
  assert.equal(isDarkBackground('#123'), true);
  assert.equal(isDarkBackground('#f4efe6'), false);
});

test('isDarkBackground: rgb() and rgba() as getComputedStyle() writes them, and the modern forms', () => {
  assert.equal(isDarkBackground('rgb(0, 0, 0)'), true);
  assert.equal(isDarkBackground('rgb(255, 255, 255)'), false);
  assert.equal(isDarkBackground('rgba(255, 255, 255, 0.5)'), false);
  assert.equal(isDarkBackground('rgba(0, 0, 0, 0)'), true);
  assert.equal(isDarkBackground('RGB(255,255,255)'), false);
  assert.equal(isDarkBackground('rgb(255 255 255)'), false);
  assert.equal(isDarkBackground('rgb(255 255 255 / 50%)'), false);
  assert.equal(isDarkBackground('rgb(100%, 100%, 100%)'), false);
  assert.equal(isDarkBackground('rgb(0% 0% 0% / 1)'), true);
  assert.equal(isDarkBackground('rgb(244, 239, 230)'), false);
  assert.equal(isDarkBackground('rgb(11, 16, 32)'), true);
  assert.equal(isDarkBackground('rgb(300, 300, 300)'), false, 'out of range is clamped');
});

test('isDarkBackground: color(srgb ...), how browsers write color-mix() results', () => {
  assert.equal(isDarkBackground('color(srgb 0 0 0)'), true);
  assert.equal(isDarkBackground('color(srgb 1 1 1)'), false);
  assert.equal(isDarkBackground('color(srgb 0.95 0.94 0.9 / 0.8)'), false);
  assert.equal(isDarkBackground('color(srgb 0.0431373 0.0627451 0.12549)'), true);
  assert.equal(isDarkBackground('color(srgb 100% 100% 100%)'), false);
  assert.equal(isDarkBackground('color(srgb 1e-05 0 0)'), true);
});

test('isDarkBackground: the threshold is a relative luminance of 0.2', () => {
  // Grays on either side of 0.2 (#767676 is 0.181, #808080 is 0.216).
  assert.ok(luminance('#767676') < 0.2 && luminance('#808080') > 0.2);
  assert.equal(isDarkBackground('#767676'), true);
  assert.equal(isDarkBackground('#808080'), false);
  assert.equal(isDarkBackground('rgb(118, 118, 118)'), true);
  assert.equal(isDarkBackground('rgb(128, 128, 128)'), false);
  // Every color preset: the dark ones get the dark palette, White and Paper the light one.
  for (const [id, preset] of Object.entries(PRESETS)) {
    assert.equal(isDarkBackground(preset.bg), !['white', 'paper'].includes(id), id);
  }
});

test('isDarkBackground: anything it cannot read counts as dark (the default theme is black)', () => {
  const unreadable = [
    '',
    '   ',
    'white',
    'transparent',
    'not a color',
    '#ggg',
    '#ffff0',
    'ffffff',
    'rgb(255, 255)',
    'rgb(255, 255, 255, 1, 1)',
    'rgb(a, b, c)',
    'rgb(255, 255, 255',
    'color(display-p3 1 1 1)',
    'oklch(1 0 0)',
    'var(--bg)',
    null,
    undefined,
    255,
    {},
    ['#fff'],
  ];
  for (const css of unreadable) assert.equal(isDarkBackground(css), true, JSON.stringify(css) ?? String(css));
});
