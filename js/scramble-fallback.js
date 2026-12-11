// Offline fallback scrambles (DESIGN.md 7.2).
//
// When cubing.js cannot produce a scramble (its files are not cached yet and the device is
// offline, its worker fails, or it is too slow), the timer still needs one. These are
// random-MOVE scrambles: good for practice, not competition quality. They use exactly the
// notation cubing.js 0.66.1 produces, so the scramble picture can still draw them.
//
// Pure module: no DOM or storage access. Randomness comes from `rng` (Math.random by
// default), so tests can make the output deterministic.

const CUBE_FACES = ['U', 'D', 'L', 'R', 'F', 'B'];
const CUBE_AXIS = { U: 0, D: 0, L: 1, R: 1, F: 2, B: 2 };
const CUBE_AMOUNTS = ['', "'", '2'];
// Pyraminx, Skewb and FTO turns are a third of a full turn, so "X2" would equal "X'".
const THIRD_TURN_AMOUNTS = ['', "'"];

const FMC_PADDING = ["R'", "U'", 'F'];

// Blindfolded scrambles end with a random orientation (one choice from each list, null = none),
// in the same style cubing.js uses: wide moves for 3x3x3 and 5x5x5, rotations for 4x4x4.
const BLD_ORIENTATION = {
  3: [[null, 'Rw', 'Rw2', "Rw'", 'Fw', "Fw'"], [null, 'Dw', 'Dw2', "Dw'"]],
  4: [[null, 'x', 'x2', "x'", 'z', "z'"], [null, 'y', 'y2', "y'"]],
  5: [[null, '3Rw', '3Rw2', "3Rw'", '3Fw', "3Fw'"], [null, '3Uw', '3Uw2', "3Uw'"]],
};

// Turnable layers are { face, axis, text }: `text` is the move without its amount ('R', 'Rw',
// '3Rw', 'BL'). Consecutive moves never share a face, and three in a row never share an axis
// (turns on one axis commute, so "R L R" is just "R2 L").
// Pyraminx and Skewb: four corner axes, none parallel, so no two of these turns commute.
const PYRAMINX_SKEWB_LAYERS = ['U', 'L', 'R', 'B'].map((face, axis) => ({ face, axis, text: face }));
// Face Turning Octahedron faces as cubing.js names them. Parallel faces (same axis, commuting
// turns): U/D, F/B, L/BR, R/BL.
const FTO_LAYERS = [['U', 0], ['D', 0], ['F', 1], ['B', 1], ['L', 2], ['BR', 2], ['R', 3], ['BL', 3]].map(
  ([face, axis]) => ({ face, axis, text: face }),
);

const PYRAMINX_TIPS = ['b', 'r', 'l', 'u']; // cubing.js lists the tips in this order
const CLOCK_SEQUENCE = ['U', 'R', 'D', 'L', 'ALL', 'UR', 'DR', 'DL', 'UL', 'y2', 'U', 'R', 'D', 'L', 'ALL'];
const MEGAMINX_LINES = 7;
const SQ1_SLICES = 16;
const SQ1_AMOUNTS = [-5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6];

const GENERATORS = {
  333: cube(3, 25),
  222: cube(2, 11),
  444: cube(4, 40),
  555: cube(5, 60),
  666: cube(6, 80),
  777: cube(7, 100),
  '333bf': blindfolded(3, 25),
  '333fm': fewestMoves,
  '333oh': cube(3, 25),
  clock,
  minx: megaminx,
  pyram: pyraminx,
  skewb,
  sq1: square1,
  '444bf': blindfolded(4, 40),
  '555bf': blindfolded(5, 60),
  '333mbf': blindfolded(3, 25), // ONE cube; the scramble service joins several for an attempt
  fto,
};

/**
 * A random-move scramble for `eventId`, in the notation cubing.js uses.
 * Multi-Blind ('333mbf') returns one blindfolded 3x3x3 scramble, like cubing.js does.
 *
 * @param {string} eventId  an id from js/events.js
 * @param {() => number} [rng]  random numbers in [0, 1)
 * @returns {string} Megaminx scrambles have one line per row, separated by '\n'
 * @throws {RangeError} for an unknown event id
 */
export function fallbackScramble(eventId, rng = Math.random) {
  if (!Object.hasOwn(GENERATORS, eventId)) throw new RangeError(`No fallback scrambler for event "${eventId}"`);
  return GENERATORS[eventId](rng);
}

// ---- random helpers ----------------------------------------------------------------

function randomInt(rng, n) {
  return Math.min(n - 1, Math.floor(rng() * n)); // min(): tolerate an rng that returns 1
}

function pick(rng, list) {
  return list[randomInt(rng, list.length)];
}

// ---- move sequences -----------------------------------------------------------------

function isWellFormed(layers) {
  return layers.every(
    (layer, i) =>
      i === 0 ||
      (layer.face !== layers[i - 1].face &&
        !(i >= 2 && layer.axis === layers[i - 1].axis && layer.axis === layers[i - 2].axis)),
  );
}

/**
 * `count` random turns of `layers`. The rules of isWellFormed() also hold across the fixed
 * moves that come right `before` and `after` the generated ones (FMC padding, BLD orientation).
 */
function randomTurns(rng, count, layers, amounts, { before = [], after = [] } = {}) {
  const chosen = [];
  for (let i = 0; i < count; i++) {
    const recent = [...before, ...chosen].slice(-2);
    const following = i === count - 1 ? after.slice(0, 2) : [];
    const options = layers.filter((layer) => isWellFormed([...recent, layer, ...following]));
    // Every puzzle here has at least three axes, so some layer always fits.
    if (options.length === 0) throw new Error('No move fits the scramble rules');
    chosen.push(pick(rng, options));
  }
  return chosen.map((layer) => layer.text + pick(rng, amounts));
}

// ---- cubes --------------------------------------------------------------------------

function cubeLayer(face, depth) {
  const text = depth === 1 ? face : depth === 2 ? `${face}w` : `${depth}${face}w`;
  return { face, axis: CUBE_AXIS[face], text };
}

/** The face layer of a cube move such as "Rw'" or "3Fw2"; null for rotations ("x2"). */
function parseCubeLayer(move) {
  const match = /^\d*([UDLRFB])/.exec(move);
  return match ? { face: match[1], axis: CUBE_AXIS[match[1]], text: move } : null;
}

/** Outer and wide layers turned by a random-move scramble of an n x n x n cube. */
function cubeLayers(size) {
  const layers = [];
  const deepest = Math.floor(size / 2);
  for (let depth = 1; depth <= deepest; depth++) {
    // On even cubes, half-cube wide turns of opposite faces add up to a cube rotation
    // (Rw Lw' is x on 4x4x4), so the deepest ones only use U, R and F. 2x2x2 gets <R, U, F>.
    const faces = size % 2 === 0 && depth === deepest ? ['U', 'R', 'F'] : CUBE_FACES;
    for (const face of faces) layers.push(cubeLayer(face, depth));
  }
  return layers;
}

function cubeMoves(rng, size, length, fixed) {
  return randomTurns(rng, length, cubeLayers(size), CUBE_AMOUNTS, fixed);
}

function cube(size, length) {
  return (rng) => cubeMoves(rng, size, length).join(' ');
}

function blindfolded(size, length) {
  return (rng) => {
    const orientation = BLD_ORIENTATION[size].map((options) => pick(rng, options)).filter(Boolean);
    const after = orientation.map(parseCubeLayer).filter(Boolean);
    return [...cubeMoves(rng, size, length, { after }), ...orientation].join(' ');
  };
}

function fewestMoves(rng) {
  const padding = FMC_PADDING.map(parseCubeLayer);
  const moves = cubeMoves(rng, 3, 25, { before: padding, after: padding });
  return [...FMC_PADDING, ...moves, ...FMC_PADDING].join(' ');
}

// ---- other puzzles --------------------------------------------------------------------

function pyraminx(rng) {
  const moves = randomTurns(rng, 11, PYRAMINX_SKEWB_LAYERS, THIRD_TURN_AMOUNTS);
  const tips = PYRAMINX_TIPS.map((tip) => pick(rng, [null, tip, `${tip}'`])).filter(Boolean);
  return [...moves, ...tips].join(' ');
}

function skewb(rng) {
  return randomTurns(rng, 11, PYRAMINX_SKEWB_LAYERS, THIRD_TURN_AMOUNTS).join(' ');
}

function fto(rng) {
  return randomTurns(rng, 30, FTO_LAYERS, THIRD_TURN_AMOUNTS).join(' ');
}

/** Pochmann notation: rows of ten R/D double turns, each row ending with U or U'. */
function megaminx(rng) {
  const lines = [];
  for (let line = 0; line < MEGAMINX_LINES; line++) {
    const moves = [];
    for (let i = 0; i < 10; i++) moves.push(`${i % 2 === 0 ? 'R' : 'D'}${pick(rng, ['++', '--'])}`);
    // As in WCA (and cubing.js) scrambles, U turns the same way as the row's last D.
    moves.push(moves[9] === 'D++' ? 'U' : "U'");
    lines.push(moves.join(' '));
  }
  return lines.join('\n');
}

/** Pin-order dial turns as cubing.js writes them: "UR3+", "ALL5-", "y2"; amounts -5..6. */
function clock(rng) {
  return CLOCK_SEQUENCE.map((pins) => {
    if (pins === 'y2') return pins;
    const amount = randomInt(rng, 12) - 5;
    return amount >= 0 ? `${pins}${amount}+` : `${pins}${-amount}-`;
  }).join(' ');
}

// ---- Square-1 ---------------------------------------------------------------------------
//
// Each layer is tracked by where its pieces meet: joints[p] is true when two pieces meet at
// position p, counted in twelfths of a turn clockwise (seen from above) from one end of the
// slice. Corners span two twelfths, edges one. The slice "/" flips the half between positions
// 0 and 6 of both layers over, so it is only possible when both layers have joints at 0 and 6.
// In WCA notation "(x, y)" turns the top layer x twelfths clockwise seen from above and the
// bottom layer y twelfths clockwise seen from below (that is, counterclockwise from above).

const SQ1_SOLVED_JOINTS = [0, 2, 3, 5, 6, 8, 9, 11]; // cube shape: corners at 0-2, 3-5, 6-8, 9-11

function solvedLayer() {
  const joints = new Array(12).fill(false);
  for (const p of SQ1_SOLVED_JOINTS) joints[p] = true;
  return joints;
}

function turnLayer(joints, twelfths) {
  const turned = new Array(12);
  for (let p = 0; p < 12; p++) turned[(((p + twelfths) % 12) + 12) % 12] = joints[p];
  return turned;
}

function canSlice(joints) {
  return joints[0] && joints[6];
}

/** The slice turns the right halves over: position p of one layer goes to 6 - p of the other. */
function slice(top, bottom) {
  const newTop = top.slice();
  const newBottom = bottom.slice();
  for (let p = 1; p < 6; p++) {
    newTop[p] = bottom[6 - p];
    newBottom[p] = top[6 - p];
  }
  return [newTop, newBottom];
}

function square1(rng) {
  let top = solvedLayer();
  let bottom = solvedLayer();
  const steps = [];
  for (let i = 0; i < SQ1_SLICES; i++) {
    const tops = SQ1_AMOUNTS.filter((x) => canSlice(turnLayer(top, x)));
    const bottoms = SQ1_AMOUNTS.filter((y) => canSlice(turnLayer(bottom, -y)));
    // (0, 0) would make two slices cancel. Turning either layer by 6 always keeps it
    // sliceable, so this list is never empty.
    const turns = tops.flatMap((x) => bottoms.map((y) => [x, y])).filter(([x, y]) => x !== 0 || y !== 0);
    const [x, y] = pick(rng, turns);
    [top, bottom] = slice(turnLayer(top, x), turnLayer(bottom, -y));
    steps.push(`(${x}, ${y}) /`);
  }
  // A final turn of both layers (no slice follows, so any non-zero turn is fine).
  const finalTurns = SQ1_AMOUNTS.flatMap((x) => SQ1_AMOUNTS.map((y) => [x, y])).filter(([x, y]) => x !== 0 || y !== 0);
  const [x, y] = pick(rng, finalTurns);
  steps.push(`(${x}, ${y})`);
  return steps.join(' ');
}
