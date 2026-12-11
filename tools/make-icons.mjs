// Draws the Cube Timer app icon and writes every icon file the site uses into icons/:
//
//   icon.svg               vector original (also works as a favicon in modern browsers)
//   favicon-32.png         browser tab icon
//   apple-touch-icon.png   iPhone / iPad home screen: 180 px and opaque, because iOS
//                          rounds the corners itself and does not support transparency
//   icon-192.png           install icon (manifest, purpose "any")
//   icon-512.png           install icon (manifest, purpose "any")
//   icon-maskable-512.png  Android home screen (manifest, purpose "maskable"): the
//                          background fills the square and the stickers stay inside the
//                          central safe zone, because launchers crop it to their own shape
//
// Usage: node tools/make-icons.mjs
//
// No dependencies: the rounded rectangles are rasterized here with 4x4 supersampling for
// smooth edges, and the PNG files are encoded by hand (deflate from node:zlib, CRC32 below).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT_DIR = fileURLToPath(new URL('../icons/', import.meta.url));

// The official WCA color scheme.
const COLORS = Object.freeze({
  white: '#ffffff',
  yellow: '#ffd500',
  red: '#c41e3a',
  orange: '#ff5800',
  blue: '#0051ba',
  green: '#009e60',
});
const BACKGROUND = '#000000';

// A scrambled face, top row first. The bright stickers (white, yellow, orange) sit on the
// corners and in the center and the darker ones (red, blue, green) on the edges, so every
// pair of neighbours differs strongly in brightness and the face stays readable at 32 px.
const FACE = [
  ['yellow', 'red', 'white'],
  ['blue', 'white', 'green'],
  ['orange', 'blue', 'yellow'],
];

// Proportions. They put every edge of the 32, 192 and 512 px icons on a whole pixel
// (at 32 px: a 2 px border, 8 px stickers and 2 px gaps), which keeps small sizes crisp.
const CORNER = 3 / 16; // background corner radius / icon size
const GRID = 14 / 16; // width of the sticker grid / icon size
const GAP = 1 / 4; // gap between stickers / sticker size
const STICKER_CORNER = 3 / 16; // sticker corner radius / sticker size

const SAMPLES = 4; // supersampling per axis: 16 samples per pixel
const SAFE_ZONE = 0.4; // maskable icons: visible content within 40% of the size from the center

const VARIANTS = [
  { file: 'favicon-32.png', size: 32, background: 'rounded' },
  { file: 'icon-192.png', size: 192, background: 'rounded' },
  { file: 'icon-512.png', size: 512, background: 'rounded' },
  // A smaller grid: iOS cuts its own, larger rounded corners into the square.
  { file: 'apple-touch-icon.png', size: 180, background: 'square', grid: 140 / 180 },
  { file: 'icon-maskable-512.png', size: 512, background: 'square', grid: 280 / 512, safeZone: true },
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const variant of VARIANTS) {
    const shapes = iconShapes(variant);
    if (variant.safeZone) assertInsideSafeZone(shapes, variant.size);
    // Rounded icons need transparent corners; square ones are opaque by design.
    const alpha = variant.background === 'rounded';
    save(variant.file, encodePng(rasterize(shapes, variant.size, alpha), variant.size, alpha));
  }
  save('icon.svg', toSvg(iconShapes({ size: 512, background: 'rounded' }), 512));
}

function save(name, data) {
  writeFileSync(join(OUT_DIR, name), data);
  console.log(`icons/${name.padEnd(22)} ${String(data.length).padStart(6)} bytes`);
}

// ---- design -------------------------------------------------------------------------

/**
 * The icon as rounded rectangles in pixel units, bottom to top: { x, y, w, h, r, color }.
 * A 'rounded' background is a rounded square filling the canvas (transparent corners);
 * a 'square' background fills the whole canvas for platforms that apply their own mask.
 */
function iconShapes({ size, background, grid = GRID }) {
  const shapes = [
    { x: 0, y: 0, w: size, h: size, r: background === 'rounded' ? size * CORNER : 0, color: BACKGROUND },
  ];
  const gridSize = size * grid;
  const sticker = gridSize / (3 + 2 * GAP);
  const step = sticker * (1 + GAP);
  const origin = (size - gridSize) / 2;
  FACE.forEach((row, i) => {
    row.forEach((name, j) => {
      shapes.push({
        x: origin + j * step,
        y: origin + i * step,
        w: sticker,
        h: sticker,
        r: sticker * STICKER_CORNER,
        color: COLORS[name],
      });
    });
  });
  return shapes;
}

/**
 * Maskable icons may be cropped to any shape that contains the central circle with a
 * diameter of 80% of the icon (the W3C "safe zone"), so every sticker must lie inside it.
 */
function assertInsideSafeZone(shapes, size) {
  const center = size / 2;
  const limit = size * SAFE_ZONE;
  for (const { x, y, w, h, r } of shapes.slice(1)) {
    // The farthest point of a rounded rectangle lies on its farthest corner arc.
    const dx = Math.max(Math.abs(x + r - center), Math.abs(x + w - r - center));
    const dy = Math.max(Math.abs(y + r - center), Math.abs(y + h - r - center));
    const reach = Math.hypot(dx, dy) + r;
    if (reach > limit) {
      throw new Error(`A sticker reaches ${reach.toFixed(1)} px from the center; the safe zone ends at ${limit} px.`);
    }
  }
}

/** The shapes as an SVG document (the same design as the PNGs, as a vector). */
function toSvg(shapes, size) {
  const rects = shapes.map(
    ({ x, y, w, h, r, color }) =>
      `  <rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" rx="${num(r)}" fill="${color}"/>`,
  );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}">`,
    '  <title>Cube Timer</title>',
    ...rects,
    '</svg>',
    '',
  ].join('\n');
}

/** A number for an SVG attribute: at most 3 decimals, no trailing zeros. */
function num(value) {
  return String(Number(value.toFixed(3)));
}

// ---- rasterizer -----------------------------------------------------------------------

/**
 * Render the shapes into 8-bit pixels: RGBA when `alpha` is true, otherwise RGB where
 * uncovered samples count as black. Each pixel averages SAMPLES x SAMPLES point samples,
 * which anti-aliases the edges.
 */
function rasterize(shapes, size, alpha) {
  const channels = alpha ? 4 : 3;
  const total = SAMPLES * SAMPLES;
  const rgb = shapes.map((shape) => hexToRgb(shape.color));
  const pixels = new Uint8Array(size * size * channels);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const index = topmostShapeAt(shapes, x + (sx + 0.5) / SAMPLES, y + (sy + 0.5) / SAMPLES);
          if (index < 0) continue;
          hits++;
          for (let c = 0; c < 3; c++) sum[c] += rgb[index][c];
        }
      }
      const offset = (y * size + x) * channels;
      // PNG stores straight (not premultiplied) alpha, so a partly covered pixel keeps the
      // full color of what covers it and only its alpha drops.
      const divisor = alpha ? Math.max(hits, 1) : total;
      for (let c = 0; c < 3; c++) pixels[offset + c] = Math.round(sum[c] / divisor);
      if (alpha) pixels[offset + 3] = Math.round((hits / total) * 255);
    }
  }
  return pixels;
}

function topmostShapeAt(shapes, px, py) {
  for (let i = shapes.length - 1; i >= 0; i--) {
    if (containsPoint(shapes[i], px, py)) return i;
  }
  return -1;
}

function containsPoint({ x, y, w, h, r }, px, py) {
  if (px < x || py < y || px > x + w || py > y + h) return false;
  // Distance past the straight part of the edges; non-zero only near a corner.
  const dx = Math.max(x + r - px, px - (x + w - r), 0);
  const dy = Math.max(y + r - py, py - (y + h - r), 0);
  return dx * dx + dy * dy <= r * r;
}

function hexToRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ---- PNG encoder ----------------------------------------------------------------------

/** Encode square 8-bit RGBA (`alpha`) or RGB pixels as a PNG file. */
function encodePng(pixels, size, alpha) {
  const channels = alpha ? 4 : 3;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); // width
  header.writeUInt32BE(size, 4); // height
  header[8] = 8; // bits per channel
  header[9] = alpha ? 6 : 2; // color type: truecolor with alpha, or truecolor
  // Bytes 10-12 stay 0: deflate compression, adaptive filtering, no interlacing.
  const scanlines = filterScanlines(pixels, size * channels, channels);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('sRGB', Buffer.from([0])), // the values are sRGB (perceptual rendering intent)
    pngChunk('IDAT', deflateSync(scanlines, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A PNG chunk: length, type, data, CRC32 of type + data. */
function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/**
 * Prefix every row with the PNG filter that predicts it best (the usual heuristic: the
 * smallest sum of absolute filtered values), which makes the deflated data much smaller.
 */
function filterScanlines(pixels, stride, bpp) {
  const rows = pixels.length / stride;
  const out = Buffer.alloc((stride + 1) * rows);
  const candidates = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  let previous = new Uint8Array(stride); // the row above the first one counts as zeros
  for (let y = 0; y < rows; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    let best = 0;
    let bestScore = Infinity;
    for (let type = 0; type < candidates.length; type++) {
      applyFilter(type, row, previous, bpp, candidates[type]);
      const score = candidates[type].reduce((sum, v) => sum + (v < 128 ? v : 256 - v), 0);
      if (score < bestScore) {
        best = type;
        bestScore = score;
      }
    }
    out[y * (stride + 1)] = best;
    candidates[best].copy(out, y * (stride + 1) + 1);
    previous = row;
  }
  return out;
}

/** PNG filter types: 0 None, 1 Sub, 2 Up, 3 Average, 4 Paeth. */
function applyFilter(type, row, previous, bpp, out) {
  for (let i = 0; i < row.length; i++) {
    const left = i >= bpp ? row[i - bpp] : 0;
    const up = previous[i];
    const upLeft = i >= bpp ? previous[i - bpp] : 0;
    let predicted = 0;
    if (type === 1) predicted = left;
    else if (type === 2) predicted = up;
    else if (type === 3) predicted = (left + up) >> 1;
    else if (type === 4) predicted = paeth(left, up, upLeft);
    out[i] = (row[i] - predicted) & 0xff;
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309, as used by PNG and zlib). */
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Last, so every constant above is initialized before it runs.
main();
