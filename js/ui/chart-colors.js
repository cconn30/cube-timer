// Line colors of the statistics on the progress charts. Pure: no DOM, so it is tested in
// Node.
//
// Every statistic keeps its own color, whatever else is drawn: hiding ao12 never changes
// the color of ao5. This module is the only place chart colors come from (the legend
// swatches use the same ones). Single results are not a line: the charts draw them as
// dots in --muted.
//
// Two palettes: one for dark backgrounds and one for light backgrounds. A palette
// validator checked that neighbouring colors stay apart from each other and from the
// background: the dark one on #000000, #0b1020, #1d2126 and #002b36 (Black, Midnight,
// Slate, Solarized), the light one on #ffffff and #f4efe6 (White, Paper). On light
// backgrounds some lines are below 3:1 contrast, so every value must also be readable
// elsewhere (the statistics table, the times list, the dialogs). Keep the hex values.

/** The statistics with a fixed color, in palette order. */
export const SERIES_SLOTS = Object.freeze(['ao5', 'ao12', 'ao50', 'ao100', 'ao1000', 'mo3']);

const LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
const DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'];
const OTHER = { light: '#6a4ce2', dark: '#9887ef' }; // any other stat key

// Below this WCAG relative luminance a background gets the dark palette.
const DARK_BELOW = 0.2;

/**
 * Line color of a stat key for a dark or light background, as '#rrggbb'. Keys outside
 * SERIES_SLOTS share one extra color.
 * @param {string} key  'ao5', 'mo3', ...
 * @param {boolean} dark  true for a dark background (see isDarkBackground)
 * @returns {string}
 */
export function seriesColor(key, dark) {
  const slot = SERIES_SLOTS.indexOf(key);
  if (slot === -1) return dark ? OTHER.dark : OTHER.light;
  return (dark ? DARK : LIGHT)[slot];
}

// A CSS number, optionally a percentage: "255", "0.5", ".5", "50%", "1e-05".
const NUM = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?`;
const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/;
// rgb()/rgba(), with commas or spaces between the channels, and an optional alpha.
const RGB = new RegExp(String.raw`^rgba?\(\s*(${NUM})(?:\s*,\s*|\s+)(${NUM})(?:\s*,\s*|\s+)(${NUM})\s*(?:[,/]\s*${NUM}\s*)?\)$`);
// How browsers write computed color-mix() results: "color(srgb 0.5 0.5 0.5 / 0.8)".
const SRGB = new RegExp(String.raw`^color\(\s*srgb\s+(${NUM})\s+(${NUM})\s+(${NUM})\s*(?:/\s*${NUM}\s*)?\)$`);

/** One channel from 0 to 1: `full` is what 100% is written as (255 in rgb(), 1 in color()). */
function channel(text, full) {
  const value = text.endsWith('%') ? parseFloat(text) / 100 : parseFloat(text) / full;
  return Math.min(1, Math.max(0, value));
}

/** [r, g, b] from 0 to 1 for a color in one of the forms above, or null. Alpha is ignored. */
function parseColor(css) {
  const text = typeof css === 'string' ? css.trim().toLowerCase() : '';
  if (HEX.test(text)) {
    const digits = text.slice(1);
    const short = digits.length <= 4;
    return [0, 1, 2].map((i) =>
      short ? parseInt(digits[i], 16) / 15 : parseInt(digits.slice(2 * i, 2 * i + 2), 16) / 255,
    );
  }
  const rgb = RGB.exec(text);
  if (rgb) return rgb.slice(1, 4).map((c) => channel(c, 255));
  const srgb = SRGB.exec(text);
  if (srgb) return srgb.slice(1, 4).map((c) => channel(c, 1));
  return null;
}

/** WCAG 2 relative luminance of [r, g, b] from 0 to 1 (as luminance() in js/settings.js). */
function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * True when a CSS color (#rgb, #rrggbb, rgb(), rgba(), "color(srgb r g b / a)") is dark:
 * WCAG relative luminance < 0.2. Alpha is ignored. Unparseable input: true (the default
 * theme is black).
 * @param {string} css  e.g. the computed value of --bg
 * @returns {boolean}
 */
export function isDarkBackground(css) {
  const rgb = parseColor(css);
  return rgb === null || relativeLuminance(rgb) < DARK_BELOW;
}
