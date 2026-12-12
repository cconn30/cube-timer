# Cube Timer: design spec (v1)

A modern qqtimer / gqtimer-style speedcubing timer. Plain static files on GitHub Pages
(no build step). Every WCA event (the 17 current events plus Face Turning Octahedron,
official from 2027-01-02), a separate log per event, WCA-correct stats, a hideable
scramble picture, color customization (default: white text on black), offline support,
and private sync of all solves to the user's own **private** GitHub repository so the same
log is available on every device (phone included).

This document is the contract between modules. If code and this document disagree, fix
one of them deliberately; do not silently diverge.

---

## 1. Ground rules for all code

- **No build step.** Native ES modules (`<script type="module">`), plain CSS, no framework,
  no npm runtime dependencies. Third-party code is vendored (copied into the repo, pinned):
  cubing.js 0.66.1 under `js/vendor/cubing/` (scrambles + images; produced by
  `tools/vendor-cubing.mjs`) and one QR-code file. No runtime CDN requests at all.
- **Browser targets:** current Safari on iOS/iPadOS and macOS (16.4+), Chrome/Edge, Firefox,
  Android Chrome. Modern syntax is fine (private `#fields`, `?.`, `??`, top-level await in
  modules, `structuredClone`, `Object.hasOwn`, CSS `color-mix()`, `dvh`, `<dialog>`).
- **Node-testable core.** Modules listed as *pure* in section 3 must not touch `window`,
  `document`, `localStorage`, `indexedDB` or `navigator` at import time, and must accept
  those as injected dependencies where needed. Tests use Node's built-in runner
  (`node --test "tests/*.test.mjs"`, Node 22). Test files: `tests/<name>.test.mjs`.
- **Security:** never put user-controlled or remote data into `innerHTML` / `outerHTML` /
  `insertAdjacentHTML`. Build DOM with `h()` from `js/util/dom.js` (text nodes only). The
  sync token must never be logged, put in a URL query string, sent anywhere except
  `https://api.github.com`, or included in exports.
- **Accessibility:** real `<button>`s with `aria-label` for icon-only buttons, visible focus
  rings (`:focus-visible`), labels for every form control, color is never the only signal
  (the timer also changes text/aria state), respects `prefers-reduced-motion`.
- **Style:** 2-space indentation, semicolons, single quotes, small focused functions, JSDoc
  on exported functions. Comments explain *why*, not *what*.
- **File ownership:** each file has exactly one owner (section 2). Do not edit files you do
  not own. If you need something from another module that is missing or wrong, write it in
  your final report instead.

## 2. Files and owners

Already written (read them; do not modify unless you own them):

| File | Purpose |
| --- | --- |
| `js/events.js` | the 18 events (17 WCA + FTO) and their metadata; `logColumns(ev)`; `columnsFor(ev, chosen)` and `chartSeriesFor(ev, chartSeries, statColumns)` (the user's two averages and the chart's lines, 11.4) with their checks `isStatColumns` and `isChartSeries` (`tests/events.test.mjs`) |
| `js/settings.js` | settings model, presets, `applyTheme()`, sync config storage |
| `js/config.js` | deploy-time constants (`DEFAULT_DATA_REPO`, `APP_VERSION`, ...) |
| `js/util/bus.js` | `Emitter` (on / once / off / emit) |
| `js/util/dom.js` | `h()`, `$`, `$$`, `clear`, `setChildren`, `isTextEntryTarget` |
| `js/util/id.js` | `newId()` |
| `js/sync/merge.js` | solve validation, canonical form, merge rule, shard file format |
| `js/util/base64url.js` | UTF-8 safe base64url encode/decode |
| `js/pairing.js` | `buildPairLink`, `parsePairHash`, `hasPairHash`, `isValidRepo`, `isPlausibleToken`; `takePairHash(loc, hist)`: reads `#pair=`, removes it from the address bar with `history.replaceState` (path and query kept), returns `{cfg}` (`cfg` null for a damaged link; null without `#pair=`); `pairThisDevice(cfg, io)`: the pairing questions and connect flow (10.3), every effect injected so it is tested in Node (`tests/pairing.test.mjs`, which also covers `js/util/base64url.js`); resolves once the connection is saved and starts the first sync without waiting for it |
| `js/ui/dialog.js` | `openDialog`, `confirmDialog`, `alertDialog`, `anyDialogOpen` |
| `js/ui/toast.js` | `toast(message, {kind, timeout, action})`, `moveToastsOutOf(dialog)` (js/ui/dialog.js calls it when a dialog closes; see 11.1) |
| `js/ui/icons.js` | `icon(name, {size, className})` |
| `package.json` | `"type": "module"`, `npm test`, `npm run serve` (runs `tools/serve.py`, a local web server at `http://localhost:8080/` that sends `Cache-Control: no-cache`) |

To be built (owner = work package in section 15):

| File | Owner | Pure? |
| --- | --- | --- |
| `js/util/format.js`, `js/stats.js`, `tests/format.test.mjs`, `tests/stats.test.mjs` | P1 core | pure |
| `js/sync/github.js`, `js/sync/sync.js`, `tests/github.test.mjs`, `tests/sync.test.mjs`, `tests/merge.test.mjs` (with the Node fakes `tests/helpers/fake-github.mjs` and `tests/helpers/fake-store.mjs`) | P2 sync | pure (injected fetch/env) |
| `js/store.js`, `tests/store.test.mjs` | P3 store | pure core + IndexedDB backend |
| `js/timer.js`, `js/timer-input.js`, `js/audio.js`, `js/wakelock.js`, `js/ui/timer-view.js`, `css/timer.css`, `tests/timer.test.mjs`, `tests/timer-input.test.mjs` | P4 timer | `timer.js` pure |
| `js/scramble.js`, `js/scramble-fallback.js`, `js/ui/scramble-view.js`, `css/scramble.css`, `tests/scramble.test.mjs` | P5 scramble | `scramble-fallback.js` pure |
| `js/vendor/cubing/**` (cubing.js 0.66.1, already present), `tools/vendor-cubing.mjs` | integrator | vendored, never edited |
| `js/ui/settings-dialog.js`, `js/data-io.js`, `js/vendor/qrcode.js`, `css/settings.css`, `tests/settings.test.mjs`, `tests/data-io.test.mjs` | P6 settings UI | `data-io.js` pure |
| `index.html`, `js/boot-theme.js`, `css/base.css`, `js/ui/header.js`, `js/ui/tabbar.js` | P7 shell | – |
| `js/ui/stats-view.js`, `js/ui/average-dialog.js`, `js/ui/log-view.js`, `js/ui/solve-dialog.js`, `js/ui/chart-view.js`, `js/ui/chart-colors.js`, `js/ui/explore-dialog.js`, `js/ui/histogram.js`, `css/panels.css`, `css/chart.css`, `css/explore.css`, `tests/chart.test.mjs`, `tests/chart-colors.test.mjs`, `tests/explore.test.mjs`, `tests/explore-dialog.test.mjs`, `tests/panels.test.mjs`, `tests/solve-dialog.test.mjs` (DOM tests on the fake DOM in `tests/helpers/fake-dom.mjs`) | P8 panels | `chart-colors.js` pure |
| `sw.js`, `manifest.webmanifest`, `icons/*`, `tools/make-icons.mjs`, `README.md`, `docs/data-repo-README.md`, `.nojekyll`, `tests/sw.test.mjs` | P9 pwa | – |
| `js/main.js`, `tests/pairing.test.mjs` (tests of `js/pairing.js` and `js/util/base64url.js`, both already written) | integrator | – |

## 3. Data model

### 3.1 Solve record

One object per attempt. The same shape is used in memory, in IndexedDB and in the
synced files (see `js/sync/merge.js` for validation and canonical key order).

```js
{
  id: 'mx5pzuse-3mb659dni2', // newId(); unique across devices
  e:  '333',                 // event id
  s:  1,                     // session number within the event (integer >= 1)
  t:  12345,                 // timed events & Multi-Blind: time in ms; Fewest Moves: move count
  p:  0,                     // penalty: 0, 2000 (+2; multiples allowed), or -1 for DNF
  sc: "R U R' ...",          // scramble text; Multi-Blind: the N scrambles joined with '\n'
  c:  'nice',                // optional comment (omitted when empty)
  mb: [8, 9],                // Multi-Blind only: [solved, attempted]
  m:  65000,                 // optional memo split in ms (blindfolded events)
  d:  1764600000000,         // when the attempt finished (epoch ms)
  u:  1764600000000,         // last modified (epoch ms) - drives merging
}
// deleted solve (tombstone): { id, e, d, u, x: 1 }
```

Limits: `validateSolve()` (js/sync/merge.js) accepts `t` up to 1e10 ms (about 115 days) for
timed events and Multi-Blind, and up to 10000 moves for Fewest Moves (`MAX_DURATION_MS`,
`MAX_MOVES`); `p` and `m` up to 1e10 ms; `d` and `u` up to 253402300799999, the end of the year
9999 (`MAX_EPOCH_MS`). A record outside these limits is invalid like any other: load and import
skip it, and `parseShard()` drops it and counts it in `dropped`. Sync never overwrites a GitHub
file that holds one (10.2). It merges the file's other solves and reports an error for that file
on every run. Changes to that event and month wait on every device until the entry is fixed or
deleted on GitHub, or the whole file is deleted there; each device then uploads its own copy
again, without the entry.

A timed or Fewest Moves solve with `t = 0` (a DNF typed without a time, `{ t: 0, p: -1 }`) has
no recorded result (`lacksTime()`, section 4): it always counts and shows as a DNF, and every
penalty control refuses to take the DNF away.

- **Editing** a solve sets `u = Math.min(253402300799999, Math.max(Date.now(), old.u + 1))` so an
  edit always beats the version it was made from, even with a skewed device clock. A solve whose
  `u` is already 253402300799999 can't be edited, only deleted, because the edit could only tie
  with its original and merge rule 3 (js/sync/merge.js: on a tie, the larger canonical JSON wins)
  might keep the original. An edit that changes nothing leaves the record as it is.
- **Deleting** replaces the record with `tombstoneOf(solve, u)` (kept forever), with the same
  capped `u`. At the cap the tombstone ties with the live record and wins by merge rule 2 (on a
  tie, a tombstone wins).
- `d` never changes after creation (it decides which shard file the solve lives in).
- Penalty UI offers OK (0), +2 (2000) and DNF (-1). Inspection may produce +2 or DNF.
  Fewest Moves allows only 0 or DNF. Multi-Blind DNF is derived (section 7.4), and `p = -1`
  forces DNF.

### 3.2 Shards and the data repository

Solves are grouped by event and UTC month: `solves/<eventId>/<YYYY-MM>.json`.
File text is produced by `serializeShard()` (one solve per line; deterministic) and read
by `parseShard()`. The private data repo also has a `README.md` describing the format
(`docs/data-repo-README.md` is its template).

### 3.3 Sessions

- Each event has numbered sessions. A solve belongs to session `s`.
- The **active session** for an event on this device is `settings.activeSessions[eventId]`
  if set, otherwise the latest session (`store.latestSession(eventId)`, which is the
  maximum `s` among live solves, or 1 if none).
- New solves go into the active session.
- "New session" sets `activeSessions[eventId] = latestSession + 1` (or
  `max(latest, active) + 1`). The new session is empty until the first solve; no extra
  metadata is stored or synced. Another device sees it once a solve exists.
- Scope (`settings.scope`): `'session'` shows the active session in the log/stats;
  `'all'` shows every solve of the event (all sessions).
- Deleting a session tombstones all its solves, then clears `activeSessions[eventId]`.

## 4. Formatting and parsing: `js/util/format.js` (pure, P1)

```js
export function formatTime(ms, decimals = 2)
// Plain clock display, truncating (never rounding) to `decimals` (0, 2 or 3). Used for the
// live timer; it does NOT apply the WCA 10-minute rule below.
//   9870 -> "9.87"; 62345 -> "1:02.34"; 3723450 -> "1:02:03.45"; 0 -> "0.00"
// decimals 0 (the 'seconds' live display): 62345 -> "1:02". Format "h:mm:ss.cc" with
// leading zeros left off (WCA A7b1): "3.30", never "0:03.30" or "3.3".

export function wcaSingle(ms, decimals = 2)
// WCA single precision (Regulation 9f1/9f2). decimals 2: results under 10 minutes are
// truncated to hundredths; 10 minutes or more are truncated to whole seconds.
// decimals 3: truncated to the millisecond (no WCA rule). Returns ms.

export function wcaAverage(ms, decimals = 2)
// WCA average/mean precision. decimals 2: under 10 minutes rounded to the nearest
// hundredth (half up); over 10 minutes (> 600000 ms) rounded to the nearest second.
// decimals 3: rounded to the nearest millisecond. Returns ms.

export function formatValue(value, ev, { decimals = 2, average = false } = {})
// Formats a stats value. value: number | Infinity (DNF) | null (not enough data).
//   null -> "–" (en dash); Infinity -> "DNF".
//   kind 'time': formatTime(wcaSingle(value)) for singles, formatTime(wcaAverage(value)) for
//     averages (average: true). Singles >= 10 min therefore show ".00" (e.g. "10:12.00").
//   kind 'fmc':  singles are integers ("28"); averages/means show two decimals ("25.33").
//   kind 'mbld': not used (use formatSolve).

export function formatSolve(solve, ev, decimals = 2)
// Short result for lists:
//   time: DNF -> "DNF"; +2 -> formatTime(t + p) + "+" (e.g. "14.34+"); else formatTime(t)
//   fmc:  "28" or "DNF"
//   mbld: "8/9 54:12" (time truncated to whole seconds, WCA 9f2); DNF -> "DNF (2/5 40:00)"
//   A lacksTime() solve shows "DNF" whatever its penalty.

export function formatSolveLong(solve, ev, decimals = 2)
// Detailed result for dialogs and copied text:
//   "DNF(12.34)", "14.34 (12.34 + 2)", "12.34"; fmc "DNF (28 moves)" / "28 moves";
//   mbld "8/9 in 54:12.34 (7 points)". A lacksTime() solve shows "DNF" whatever its penalty.

export function lacksTime(solve, ev)
// True for a timed or Fewest Moves solve with no recorded result (t not > 0, for example a DNF
// typed without a time: { t: 0, p: -1 }). Such a solve is always a DNF: taking its penalty away
// would turn it into a 0.00 single (or 0 moves), so every penalty control refuses that.

export function parseTimeInput(text, ev)
// Parses typed results; returns { t, p, mb? } or { error: 'message' }.
// kind 'time' (csTimer-compatible):
//   digits only are read from the right as cc, ss, mm, h: "1234" -> 12.34, "10234" -> 1:02.34,
//     "1000000" -> 1:00:00.00, "5" -> 0.05
//   "12.34", "12.3" (= 12.30), "12" is digits-only (= 0.12), "1:02.34", "1:2.34", "1:02" (= 62.00),
//     "1:02:03.45"; "1.02.34" is invalid
//   suffix "+" means the typed value is the FINAL time including +2 (csTimer): "14.34+" ->
//     { t: 12340, p: 2000 }; only valid when the typed value is > 2.00
//   "DNF" (any case, our extension) -> { t: 0, p: -1 }; "DNF(12.34)" or "DNF12.34" -> { t: 12340, p: -1 }
//   surrounding whitespace is ignored; rejects empty input, zero, >= 24 h, and anything else.
// kind 'fmc': integer 1..80 ("28"), or "DNF" -> { t: 0, p: -1 }.
// kind 'mbld': "8/9 54:12.34" or "8/9 54:12" (solved/attempted time) -> { t, p: 0, mb: [8, 9] }.

export function formatDateTime(ms)   // locale date + time, e.g. "Dec 1, 2026, 9:58 PM"
export function formatDate(ms)       // locale date only
```

## 5. Statistics: `js/stats.js` (pure, P1)

Values are numbers (ms, or moves for Fewest Moves), `Infinity` for DNF, `null` for "no
value". Singles are first reduced to WCA precision with `wcaSingle()` (what the WCA records:
truncated to 10 ms, or to whole seconds at 10 minutes and above; with `decimals` 3 the raw ms).
Averages and means are returned ALREADY ROUNDED: `wcaAverage()` for timed events, and
`Math.round(100 * mean) / 100` moves for Fewest Moves (WCA software). All comparisons (best
average, personal bests) use these rounded values, so a "better" average is one that is better
as displayed.

```js
export const DNF = Infinity;

export function solveValue(solve, ev, decimals = 2)
// time: p === -1 or lacksTime(solve, ev) -> DNF; else wcaSingle(t + max(p, 0), decimals)
// fmc:  p === -1 or lacksTime(solve, ev) -> DNF; else t
// mbld: isMbldDnf(solve) -> DNF; else t  (ranking uses compareMbld instead)

export function trimCount(n)
// Number of results removed from EACH end of an average of n.
// Math.ceil(n * 5 / 100) like csTimer's default 5% trim: 5 -> 1, 12 -> 1, 25 -> 2, 50 -> 3,
// 100 -> 5, 1000 -> 50. ('mo' keys are never trimmed.)

export function average(values, n)     // trimmed mean of exactly n values ('ao'):
// DNF if the number of DNFs > trimCount(n) (WCA 9f8/9f9 for ao5: two DNFs make it DNF);
// otherwise sort, drop trimCount(n) from each end, mean of the rest, rounded as above.
export function mean(values)           // 'mo': DNF if any DNF (WCA 9f10/9f11); else rounded mean.

export function rolling(values, key)
// For stat key 'ao5' | 'ao12' | 'ao50' | 'ao100' | 'ao1000' | 'mo3':
// array of the same length as values; element i is the stat over values[i-n+1..i], or null
// when i < n-1. Must be efficient for large n (O(N log n) or better, e.g. a sorted
// window with binary-search insert/remove); 20 000 values x ao1000 must stay < 300 ms.

export function computeStats(solves, ev, { decimals = 2 } = {})
// solves: live solves in scope, sorted oldest -> newest.
// Returns:
// {
//   count, dnf,                       // number of solves, number of DNFs
//   mean,                             // mean of non-DNF values, rounded (null if none) - csTimer "mean"
//   sd,                               // sample standard deviation (n - 1) of non-DNF values (null if < 2)
//   best:  { value, index } | null,   // best single (index into `solves`)
//   worst: { value, index } | null,   // worst single (DNF counts as worst)
//   rows: [{ key, n, current, best, bestIndex }], // one per ev.stats key with count >= n
//                                     // (the stats table shows exactly these rows, 11.4);
//                                     // current = stat over the last n; best = min over all
//                                     // windows (DNF only if every window is DNF; ties keep the
//                                     // EARLIEST window); bestIndex = index of the window's LAST solve
//   rolling: { [key]: (number|null)[] }, // for every key in ev.stats (log columns, chart)
//   success: { solved, total } | null, // blindfolded events: non-DNF count / count
// }
// For 'mbld' events: { count, dnf, best: {value: null, index} (by compareMbld),
//   rows: [], rolling: {}, success, points: { best, mean } }.

export function averageDetail(solves, ev, key, endIndex, { decimals = 2 } = {})
// The window of stat `key` ending at endIndex (inclusive).
// { key, n, value, entries: [{ solve, index, value, trimmed }], best, worst, dnf, trimmed, sd }
// where each entry's `trimmed` marks the trimCount(n) best and trimCount(n) worst entries (ties
// broken by earliest index). 'mo' keys trim nothing. Over the whole window: best = the lowest
// value (DNF when all are DNF), worst = the highest (DNF when any is DNF), dnf = number of DNFs,
// trimmed (a number) = entries not counted (2 x trimCount(n) for 'ao', 0 for 'mo'), sd = sample
// standard deviation of the counted entries, rounded like computeStats().sd (null when the
// average is DNF or fewer than 2 entries count). null for Multi-Blind, an unknown key, or a
// window that does not fit.

export function summaryOf(values, ev, { decimals = 2 } = {})
// Summary of the single values of a range (solveValue() numbers, Infinity = DNF), for the
// Explore view: { count, dnf, best, bestIndex, worst, worstIndex, mean, sd, median }.
// count includes the DNFs; the rest covers the finite values only (null when there are none,
// sd also below 2). worst is the slowest finite value; ties keep the earliest; indexes are
// relative to `values`. mean, sd and median (the middle value, or the mean of the two middle
// ones) are rounded like computeStats() rounds means: format them with `average: true`.

export function recordsOf(values)
// Records in a series (the single values, or stats.rolling[key]), oldest first:
// [{ index, value, previous }] for every finite value strictly lower than all earlier finite
// values. null (not enough solves) and DNF never set a record, and a tie is not a new one.
// The first finite value is the first record (previous: null).

export function multiBlindRecords(solves)
// Multi-Blind records: [{ index, previousIndex }] for each non-DNF attempt that beats every
// earlier non-DNF attempt by compareMbld (a tie is not a new one); the first non-DNF attempt
// is the first record (previousIndex: null).

export function isMbldDnf(solve)        // p === -1, or points < 0, or solved <= 1 (WCA 9f12c:
                                        // 1/2 is DNF, 2/4 = 0 points is valid, 2/5 is DNF)
export function mbldPoints(solve)       // solved - (attempted - solved)
export function compareMbld(a, b)       // WCA ranking: more points, then less time, then fewer unsolved
export function personalBests(solvesBefore, solvesAfter, ev, opts)
// Given all-time solves of an event before and after adding ONE new solve, return the list
// of improved records among 'single' and ev.stats keys, e.g. ['single', 'ao5'].
// Only report improvements over an existing record (the first ever solve is not a "PB").
```

## 6. Timer

### 6.1 Core state machine: `js/timer.js` (pure, P4)

```js
export class Timer extends Emitter {
  constructor({ now = () => performance.now(), setTimeout, clearTimeout } = {})
  configure({ holdDelay, inspection, memoSplit })  // values for the NEXT attempt
  get state()        // 'idle' | 'inspecting' | 'holding' | 'ready' | 'running' | 'stopped'
  get holdingFrom()  // 'idle' | 'inspecting' (which state a hold started from)
  press(ts)          // key/touch/mouse down. ts = event time on the same clock as now()
  release(ts)        // key/touch/mouse up
  cancel()           // Esc: abandon inspection/hold -> idle (no result)
  elapsed(ts = now())            // running: ms since start
  inspectionElapsed(ts = now())  // inspecting: ms since inspection start
  reset()            // force idle (e.g. event switch), no result
}
// Events:
//  'state'   { state, prev }
//  'inspection-warning' { seconds: 8 | 12 }   fired once each, by timers
//  'start'   { ts }
//  'memo'    { ms }                          blindfolded memo split recorded
//  'stop'    { t, p, m? }                    t = elapsed ms (integer, Math.floor), p = 0 / 2000 / -1
```

Rules (WCA A3a1, A4d1, A4d2: inspection must end strictly before 15 s; starting at 15.00 s up to
but not including 17.00 s is +2; 17.00 s or later is DNF; judges call 8 and 12 seconds):

1. **idle + press**: if `inspection` -> do nothing until release; on release start
   inspection (`inspecting`). Otherwise -> `holding`, arm a `holdDelay` timer; when it fires
   -> `ready`. (`holdDelay` 0 -> straight to `ready`.)
2. **inspecting + press** -> `holding` (`holdingFrom = 'inspecting'`); after `holdDelay` ->
   `ready`. Inspection keeps running.
3. **holding + release** before ready -> back to `holdingFrom` (idle or inspecting).
4. **ready + release** -> `running`, start = release ts. Penalty fixed now from the
   inspection elapsed at that moment: `ms < 15000 ? 0 : ms < 17000 ? 2000 : -1` (DNF).
5. **running + press**: if `memoSplit` and no memo yet -> emit `memo`, keep running.
   Otherwise stop: `stopped`, emit `stop`.
6. **stopped**: ignore further input until a `release` (the press that stopped the timer
   must not arm the next attempt) -> then `idle`. Presses within 300 ms of the stop are ignored
   even after that (qqtimer/csTimer use a similar lockout). If the stop came from a key that
   never releases (focus loss), the input layer calls `release()`.
7. `cancel()` from `inspecting` / `holding` / `ready` -> `idle`. While `running`, `cancel()`
   is a no-op (any key stops the timer, see input rules).
8. If inspection reaches 17 s and the user never starts, stay `inspecting` (the view shows
   "DNF"); the user may still start (result is DNF) or cancel.

### 6.2 Input binding: `js/timer-input.js` (P4)

`bindTimerInput(timer, { area, overlay, isBlocked, onGesture, win, doc }) -> unbind()`

- `area`: the element that accepts touch / mouse holds (the timer panel).
- `overlay`: the full-screen `#timer-overlay` (see Touch below); it gets the same touch and
  mouse listeners as `area`.
- `isBlocked(e)`: true while typing in a field, while a dialog is open (`anyDialogOpen()`), when
  the current event uses typed entry, or when a key other than Escape goes to the view's visible
  Cancel inspection button (6.4). Space and Enter then press that button, which cancels, and
  never the timer. Escape still reaches `timer.cancel()`. Never consulted while running.
- `onGesture()`: called synchronously, before the timer sees the event, inside every keydown
  (except auto-repeats and IME composition), the `touchend` of a finger holding the timer, and a
  mouse `pointerdown` that presses it (the view unlocks audio and pokes the wake lock there).
- `win`, `doc`: default to the globals; tests pass EventTarget fakes.
- **Keyboard** (listener on `window`, capture phase):
  - Space keydown (not `repeat`, not blocked, no Ctrl/Meta/Alt) -> `preventDefault()`
    (no page scroll, no button activation) and `timer.press(e.timeStamp)`.
  - Space keyup -> `timer.release(e.timeStamp)`.
  - While `running`: **any** keydown (except bare modifier keys) stops the timer
    (`press`) and is `preventDefault`ed; its keyup releases.
  - Escape keydown (not blocked) -> `timer.cancel()` (when inspecting/holding/ready).
  - `window` blur / `visibilitychange` hidden while `holding`/`ready` -> `timer.cancel()`;
    while `stopped` -> `timer.release()`.
- **Touch: use Touch Events, not pointer events** (a finger `pointerdown` is not a user
  gesture, and iOS 27 can drop a pointer without `pointerup`/`pointercancel`). Listeners on
  `area` AND on a full-screen overlay `#timer-overlay` (created by the view; `position: fixed;
  inset: 0; z-index: 100`), all with `{ passive: false }`. The input layer keeps a `Set` of the
  fingers (`Touch.identifier`) holding the timer:
  - `touchstart`: ignore if the target is inside a button, link, input, select, textarea, label
    or `[data-no-timer]` element, or while `isBlocked()` (both only when not running). Otherwise
    `preventDefault()` (this also suppresses the ghost mouse events and click that would follow)
    and add the new fingers to the set. Only the first finger presses: `press(ts)` runs only when
    no finger was holding the timer. A second finger or hand that lands while one holds is part
    of the same press, so it can't stop a solve right after a memo split.
  - `touchend` of a finger in the set: `preventDefault()`, `onGesture()` (`touchend` is a user
    gesture on iOS; touchstart is NOT), and remove the finger. `release(ts)` once the last
    finger holding the timer is up, even if other fingers stay on the screen (e.g. one resting
    on the scramble). A `touchend` of no finger in the set (a tap on a button in the panel) is
    left alone, so its click still happens.
  - A finger in the set that is missing from `e.touches` ended without its event reaching the
    timer; it is dropped at the next timer `touchstart`, `touchend` or `touchcancel`, so it
    can't keep the timer held.
  - `touchcancel` of the last timer finger -> `cancel()` from `holding` / `ready`, `release()`
    when `stopped`; a running timer and an inspection go on.
  - `contextmenu` on both -> `preventDefault()` (Android long-press menu), except on the
    controls listed under `touchstart` while not running: they keep their menu.
  - The overlay is shown (`hidden = false`) while the timer is `holding`, `ready`,
    `inspecting` or `running`, so a stop tap never lands on a button; it carries the same
    listeners, so a touch anywhere stops a running timer. Touch events always go to the
    element where the touch started, so the touch that began a hold on `area` still ends there.
    The overlay also holds the view's Cancel inspection button (6.4). It is a `<button>`, so by
    the exemption rule above a touch or mouse press on it never reaches `press()`. The overlay
    is not `aria-hidden`.
  - CSS for `area` and the overlay: `touch-action: none; -webkit-user-select: none;
    user-select: none; -webkit-touch-callout: none; -webkit-tap-highlight-color: transparent`.
    `touch-action` is fixed when a gesture starts, so it must be set before the touch.
  - Never add non-passive touch listeners to `window`/`document`/`body` (browsers force them
    passive). `html, body { overscroll-behavior: none }` (Chrome pull-to-refresh).
- **Mouse** (pointer events with `pointerType === 'mouse'`, primary button): `pointerdown` on
  `area` or the overlay -> `press`. While not running it is ignored on the controls listed under
  `touchstart`, while `isBlocked()`, and with Ctrl, Meta or Alt held (Ctrl+click opens the
  context menu on macOS). Mouse pointerdown is a user gesture. The `pointerup` of that press ->
  `release`; it is listened for on `window`, because the overlay appears or disappears under
  the pointer, so the button may come up over any element. `pointercancel` (also on `window`)
  -> as `touchcancel`.
- **Keyboard details**: keep a `Set` of held `e.code`s (do not trust `e.repeat` alone); ignore
  `e.isComposing`; on `window` `blur` clear the set. Unlock audio and poke the wake lock in
  keydown (keyup is not a user gesture).
- **Timestamps**: `const ts = e => { const n = performance.now(), t = e.timeStamp;
  return t > 0 && t <= n + 1 && n - t < 1000 ? t : n; }` (event creation time, so handler
  delay is not counted). Resolution without cross-origin isolation (GitHub Pages cannot send
  COOP/COEP): Chrome 0.1 ms, Safari and Firefox 1 ms, fine for hundredths.
- **Device sleep during a solve**: `performance.now()` pauses while a phone sleeps (except on
  Windows). The core also records `Date.now()` at start (injectable `wallNow` for tests); at
  stop, if the wall-clock elapsed exceeds the performance elapsed by more than 1000 ms, use
  the wall-clock elapsed.

### 6.3 Extras (P4)

- `js/wakelock.js`: `createWakeLock({ idleMs = 300000 }) -> { setEnabled(bool), poke(),
  release() }`. Screen Wake Lock: Chrome 84+, Firefox 126+, Safari 16.4+ (in iOS Home Screen
  apps it only really works from iOS 18.4). Safari rejects the FIRST request unless it is made
  during a user gesture, so `poke()` (called from keydown / touchend / mouse pointerdown /
  click handlers) requests the lock when enabled and not already held; after that the page may
  re-request on `visibilitychange` -> visible. Every browser drops the lock when the page is
  hidden. Release after `idleMs` without a poke (battery). All failures are silent; no
  NoSleep-video fallback.
- `js/audio.js`: `createAlerts() -> { unlock(), schedule(mode), cancel() }`. `unlock()` must
  be called synchronously inside keydown / touchend / click (never touchstart, never after an
  `await`): creates or resumes an `AudioContext` (state may be 'suspended' or 'interrupted')
  and, once, speaks an empty `SpeechSynthesisUtterance` (iOS drops `speak()` until one happens
  during a gesture). `schedule(mode)` at inspection start: 'beep' schedules Web Audio beeps at
  +8 s (one) and +12 s (two) on the AudioContext clock; 'voice' speaks "Eight seconds" /
  "Twelve seconds" from timers (falls back to beeps without `speechSynthesis`); 'off' does
  nothing. `cancel()` stops pending cues (solve started or inspection cancelled). On iPhone,
  Web Audio follows the silent switch; do NOT change `navigator.audioSession` (it would stop
  the user's music).

### 6.4 Timer view: `js/ui/timer-view.js` + `css/timer.css` (P4)

`mountTimerView(ctx)` renders into `#timer-panel`:

- Big display `.timer-display` (font `var(--font-timer)`, tabular numbers, size
  `calc(var(--timer-base) * var(--timer-scale))`; `--timer-base` defined in timer.css,
  roughly `clamp(4rem, 17vw, 11rem)` on desktop and bigger relative to width on phones).
- State classes on `#timer-panel`: `is-idle`, `is-inspecting`, `is-holding`, `is-ready`,
  `is-running`, `is-stopped`. Colors: holding -> `var(--holding)`, ready -> `var(--ready)`,
  inspecting -> `var(--inspect)`, otherwise `var(--timer-fg)`.
- Idle shows the last result of the current scope (or `0.00`). Inspecting shows the
  countdown `15 … 1`, then `+2`, then `DNF`. Running display follows `settings.liveTimer`:
  'full' (updates every animation frame, `decimals` from settings), 'seconds' (whole
  seconds), 'hidden' (shows "solving"). Memo split shows a small "memo 1:05.23" line.
- Inspection alerts: when an inspection starts, the view calls
  `alerts.schedule(settings.inspectionAlerts)` (6.3), and `alerts.cancel()` when the solve
  starts or the timer is idle again.
- **Inspection cancel:** `#timer-overlay` holds a Cancel button (accessible name "Cancel
  inspection", at least 44x44 px, top-right inside the safe area). It is shown for the whole
  inspection (`inspecting`, and `holding`/`ready` when `holdingFrom` is `inspecting`) and hidden
  otherwise, and it calls `timer.cancel()` on click. A tap with a second finger while another
  finger holds the timer cancels on that touch's `touchstart` (`preventDefault`-ed), because
  browsers send no click for a second finger. A lone tap cancels on click as usual. When the
  button has keyboard focus, Space and Enter press it (see `isBlocked` in 6.2). Esc still
  cancels. When an inspection ends in idle, the view announces "Inspection cancelled".
- After a stop the view creates the result:
  - normal events: `ctx.actions.addResult({ t, p, m })`;
  - Multi-Blind: open a small dialog "Multi-Blind result" with the fields Cubes solved [x] of
    Cubes attempted [N] (N = number of scrambles in `ctx.state.scramble.parts` when there are at
    least 2, else `settings.mbldCount`; editable), then `addResult({ t, p: 0, mb: [x, N], m? })`
    on Save. Its Discard button discards the attempt. Closing it any other way (Esc, the close
    button, a tap outside) asks "Discard this attempt?" (Keep / Discard); Keep opens it again
    with what was typed.
- **Typed entry**: shown instead of the big display when `settings.inputMode === 'typing'`
  or the event kind is 'fmc'. An `<input>` (`inputmode="decimal"`; FMC `inputmode="numeric"`,
  placeholder "Moves"; Multi-Blind `inputmode="text"`, because "8/9 54:12" needs "/", ":" and a
  space, placeholder "8/9 54:12") with Enter or the Add button to submit through
  `parseTimeInput()`; shows parse errors inline; clears on success. On desktop (`(hover: hover)
  and (pointer: fine)`) the view puts the cursor in the box when typed entry appears (at start or
  on an event change), but only when no dialog is open and no other element has focus. A
  keyboard user changing the event therefore stays in the picker (WCAG 3.2.2).
- **Last-solve bar** (below the display, `[data-no-timer]`): visible when idle and
  `ctx.state.lastSolveId` equals the id of the displayed solve (`ctx.view.solves().at(-1)`),
  otherwise hidden. During an attempt, and while any result (timed or typed) is being saved or
  the Multi-Blind result dialog is open, it keeps its space but is concealed and does nothing.
  Buttons OK / +2 / DNF (current one highlighted), comment (opens `ctx.actions.openSolve(id)`),
  delete (confirm, then `ctx.actions.deleteSolve(id)`). Fewest Moves and Multi-Blind show
  OK / DNF only. +2 counts as pressed for any `p > 0` and shows the real amount (+4); pressing a
  pressed button does nothing. When `lacksTime(solve, ev)` is true, OK and +2 are disabled, with
  `aria-describedby` pointing to a short visible note ("This DNF was entered without a time, so
  it stays a DNF."; Fewest Moves: "move count").
- Calls `timer.configure()` before each attempt from settings + event:
  `inspection = settings.inspection && ev.inspection`, `memoSplit = settings.memoSplit && ev.bld`,
  `holdDelay = settings.holdDelay`.
- Does NOT emit the app event `timer`: `js/main.js` forwards `timer.on('state')` to
  `ctx.bus` (and tells sync the timer is idle). The view toggles
  `document.documentElement.classList` `is-solving` when `settings.focusMode` and the state is
  `inspecting`, `ready`, or `running` (also `holding` when it started from inspection).

## 7. Scrambles

### 7.1 Service: `js/scramble.js` (P5)

```js
export class ScrambleService extends Emitter {
  constructor({ loadCubing } = {})   // loadCubing() -> Promise<{ randomScrambleForEvent }>;
                                     // default imports the vendored copy (see below)
  async next(eventId, { mbldCount = 2 } = {})
  // -> { eventId, text, parts: string[] | null, source: 'cubing' | 'fallback' }
  //    Multi-Blind: parts = mbldCount separate 3BLD scrambles, text = parts.join('\n').
  //    Returns a prefetched scramble when available, then prefetches the next one for the
  //    same event in the background. Never rejects: on any cubing.js failure or after a
  //    timeout (20 s for the first scramble of an event, 12 s later) it uses
  //    fallbackScramble().
  prefetch(eventId)
}
export function displayLines(eventId, text)  // lines for display: Megaminx -> one line per
                                             // "... U" / "... U'" row; others -> [text]
```

cubing.js usage (verified with cubing@0.66.1 in Node and Chromium): every event id in
`js/events.js` is supported by `randomScrambleForEvent`, including `fto`. Self-hosted copy:

```js
const base = new URL('./vendor/cubing/', import.meta.url);           // from js/scramble.js
const { randomScrambleForEvent } = await import(new URL('cubing/scramble.js', base));
const { setSearchDebug } = await import(new URL('cubing/search.js', base));
setSearchDebug({ logPerf: false });   // otherwise every scramble logs a console warning
const text = (await randomScrambleForEvent('333')).toString();
```

- Never call it with an unsupported id: after ONE rejected call every later call on the page
  fails until reload (worker lock bug). Only call with ids from `js/events.js`.
- Multi-Blind: `randomScrambleForEvent('333mbf')` returns ONE blindfolded 3x3 scramble; call it
  N times sequentially.
- Megaminx scrambles contain `\n` (7 lines): display with `white-space: pre-line`.
- 333fm scrambles are padded `R' U' F ... R' U' F`; 333bf ends with wide moves, 444bf with
  rotations, 555bf with `3Fw`-style moves.
- cubing.js prefetches the next scramble for the same event ~1 s after each call.
- Latency (desktop, first call / later): 333 1.6 s / 13 ms, 444 2.9 s / 0.3 s, sq1 0.7 s / 0.1 s,
  333fm 1.3-4.6 s every time, others well under 1 s. Phones are several times slower, so the
  fallback timeout is generous (20 s for the first scramble of an event, 12 s afterwards).
- Events 222, clock, minx, pyram, skewb, sq1, 555+ use WebAssembly (needs CSP
  `'wasm-unsafe-eval'`); 333/333bf/333mbf/444/444bf are plain JS.

### 7.2 Offline fallback: `js/scramble-fallback.js` (pure, P5)

`fallbackScramble(eventId, rng = Math.random) -> string`: random-move scrambles in standard
WCA notation (the same notation cubing.js uses, so the picture still renders) for all 18 events (no consecutive moves on the same face; no "R L R" on the
same axis for cubes). Lengths: 2x2 11 (`<R,U,F>`), 3x3 25, 4x4 40, 5x5 60, 6x6 80, 7x7 100
(big cubes use outer, `Rw`-style and `3Rw`-style wide moves as appropriate), Pyraminx 11 + tips,
Skewb 11, Megaminx 7 Pochmann lines (`R++ D-- ... U'`), Clock (WCA pin-order notation), Square-1
(state-tracked so every `/` is legal), FMC (`R' U' F` + 3x3 moves + `R' U' F`), 3BLD/4BLD/5BLD
(random-move + random orientation wide moves), Multi-Blind (separate 3BLD scrambles),
FTO (30 random moves over the FTO faces U F L R B D BL BR, each optionally primed, never the
same face twice in a row; check the exact face names against cubing.js FTO scrambles).

### 7.3 Scramble view: `js/ui/scramble-view.js` + `css/scramble.css` (P5)

`mountScrambleView(ctx)` renders into `#scramble-panel` and `#scramble-image-panel`:

- Scramble text (`font-family: var(--font-mono)`, size `calc(1.35rem * var(--scramble-scale))`,
  long scrambles wrap; Megaminx line by line; Multi-Blind as a numbered list). Text is
  selectable and copyable.
- Actions (`[data-no-timer]`): **New scramble** (`ctx.actions.newScramble()`), **Copy**,
  **Image** toggle (eye / eye-off; toggles `settings.showScrambleImage`).
  For Multi-Blind: a "Cubes" number stepper (2..200) bound to `settings.mbldCount`; changing it
  requests a new scramble.
- "Generating scramble..." placeholder while waiting.
- **Scramble image** in `#scramble-image-panel`: a static 2D drawing of the scrambled puzzle with
  cubing.js `TwistyPlayer` (MPL-licensed; not the GPL-only scramble-display package):
  `new TwistyPlayer({ visualization: '2D', controlPanel: 'none', background: 'none' })`, then
  `player.puzzle = eventInfo(eventId).puzzleID` (from `cubing/puzzles.js`; works for all ids incl.
  fto) BEFORE `player.alg = scrambleText`. Size it with `width: 100%; height: auto;
  aspect-ratio: 3 / 2` and never set `display` on it (`display: block` renders blank; its
  `:host { display: grid }` also defeats the `hidden` attribute). Lazily imports the cubing.js
  modules only when the image is shown. When hidden, the element is
  **removed** from the DOM (no CPU use) and the panel collapses. Hidden for Multi-Blind.
  The image panel itself also has a small hide button. The user's choice persists
  (`settings.showScrambleImage`) and applies to every event.

### 7.4 Multi-Blind rules

`mb = [solved, attempted]` (attempted >= 2 in the WCA; the UI requires it), points =
solved - (attempted - solved). DNF when `p === -1`, points < 0, or solved <= 1 (WCA 9f12c).
Time is truncated to whole seconds. Time limit (informational): 10 minutes per cube for fewer
than 6 cubes, otherwise 60 minutes. Display "8/9 54:12". Compare: more points, then less time,
then fewer unsolved.

## 8. Storage: `js/store.js` (P3)

```js
export async function openStore({ backend } = {})   // default: IndexedDB backend, falling back
                                                    // to MemoryBackend (with store.persistent = false)
export class MemoryBackend { ... }                  // same interface as the IndexedDB backend; used by tests

class Store extends Emitter {
  persistent            // false when data only lives in memory (IndexedDB unavailable)
  // ---- solves (UI-facing; sync, never touching tombstones) ----
  async loadEvent(eventId)            // load all solves of the event into memory (idempotent)
  isLoaded(eventId)
  solves(eventId)                     // live solves, sorted by (d, id); cached array, do not mutate
  get(id)                             // live solve or undefined (loaded events only)
  sessionNumbers(eventId)             // sorted distinct `s` of live solves
  latestSession(eventId)              // max `s`, or 1 when there are no solves
  async add(fields)                   // fields: { e, s, t, p, sc, c?, mb?, m?, d? } -> Solve
                                      // assigns id, d (default Date.now()), u = d
  async update(id, patch)             // patch of { t, p, c, mb, s }; u bumped (3.1), capped at
                                      // 253402300799999; rejects for a solve whose u is already
                                      // 253402300799999 (it can still be deleted) -> Solve
  async remove(id)                    // tombstone (= removeMany([id]))
  async removeMany(ids)               // tombstones in one transaction (session delete);
                                      // tombstones get the same capped u
  async counts()                      // { [eventId]: liveSolveCount } over ALL stored data
  async exportAll()                   // all live solves of every event, sorted
  async importSolves(solves)          // validate + merge (merge rule), mark shards dirty
                                      // -> { added, updated, skipped }
  // ---- shards (sync-facing) ----
  async shardMetas()                  // [{ path, sha, dirty, rev }] for every known shard
  async readShard(path)               // { path, event, month, solves (incl. tombstones), sha, dirty, rev } | null
  async mergeRemote(path, remoteSolves, remoteSha)
      // merged = mergeSolves(local, remote); store it; sha = remoteSha;
      // dirty = !sameSolves(merged, remoteSolves); rev++ if local content changed.
      // Updates loaded events in memory and emits 'change' if live data changed.
      // -> { changed, dirty }
  async markPushed(path, sha, rev)    // sha = sha; dirty = false only if shard.rev === rev
  async resetSyncState()              // every shard: sha = null; dirty = (has any records)
}
// Events: 'change' { eventId, kind: 'add'|'update'|'remove'|'merge'|'import', ids }
//         'dirty'  { path }            a local change made a shard dirty
```

- Every mutation writes the solve record(s) and the shard meta (`dirty = true`, `rev++`) in a
  single IndexedDB transaction, then updates memory, then emits events.
- Suggested IndexedDB layout (database `cubetimer`, version 1):
  `solves` (keyPath `id`, records `{ id, path, solve }`, index `path`);
  `shards` (keyPath `path`, `{ path, sha, dirty, rev }`); `kv` (keyPath `k`).
  Loading an event = `path` index range `['solves/<e>/', 'solves/<e>/￿']`.
- Persistence: when running as an installed app (`matchMedia('(display-mode: standalone)')`),
  call `navigator.storage.persist?.()` once after opening if `persisted()` is false. Safari
  deletes a site's storage after 7 days of Safari use without visiting it, but Home Screen
  apps are effectively exempt; Firefox shows a prompt for `persist()`, so elsewhere it is only
  called from a button in Settings > Data. Home Screen apps on iOS have storage separate from
  Safari: the user pairs sync again inside the installed app.
- Robustness: on the IDB connection's `close` event (iOS 17.4+ "Connection to Indexed
  Database server lost") reopen once; if that fails, emit `'error'` `{ message }`. A
  transaction that fails with a connection error is retried once on a new connection; a second
  failure emits `'error'` too, and so does a `versionchange` (another copy of the app upgrading
  the database). After `'error'` every later call rejects with that message, which already says
  to reload ("... Reload this page to keep saving times."). Each solve is written in its own
  transaction when the timer stops.
- `js/main.js` shows the `'error'` message as is in an error toast that stays, with a **Reload**
  button (the reload waits for an idle timer). When `store.persistent` is false it shows "This
  browser won't let the timer save data, so times will be lost when the page closes." until the
  user presses **Dismiss**.
- Only one page per browser profile and app folder runs a Store (9.4). The store keeps loaded
  events in memory and does not watch for writes made by other pages.

## 9. Application wiring

### 9.1 Context object (created by `js/main.js`)

```js
ctx = {
  settings,         // Settings (js/settings.js)
  store,            // Store
  timer,            // Timer
  scrambles,        // ScrambleService
  sync,             // SyncEngine
  bus,              // Emitter for the app events below
  state: {
    eventId,        // current event id
    session,        // active session number of the current event
    scramble,       // current { eventId, text, parts, source } | null while generating
    lastSolveId,    // id of the most recent solve added on this page, or null
    tab,            // mobile tab: 'timer' | 'times' | 'stats'
    saving,         // true while addResult saves a finished solve; the shortcuts (9.3) ignore
                    // keys meanwhile, and the update reload (12) waits for it
    pairing,        // true from the moment main.js accepts a pairing link until its questions
                    // are answered and the connection is saved, or the flow is cancelled or
                    // fails (10.3); the update reload waits for it
  },
  view: {
    solves(),       // live solves of the current event in the current scope (sorted, cached)
    allSolves(),    // all live solves of the current event (all sessions)
    stats(),        // computeStats(view.solves(), ev, {decimals}) - memoized until data changes
    event(),        // getEvent(state.eventId)
  },
  actions: {
    setEvent(eventId), setScope(scope), selectSession(n), newSession(), deleteSession(),
    newScramble(), addResult({ t, p, mb?, m?, c? }),
    setPenalty(id, p), setComment(id, c), deleteSolve(id),
    openSolve(id), openAverage(key, endIndex), openExplore({ tab, index, window }?),
    openSettings(tab?), setTab(tab),
  },
  // setEvent: only the latest pick counts (picking the event on screen again drops a switch
  //   still loading). A switch still loading is dropped if an attempt starts or a result is
  //   added meanwhile, and the header then shows the event still in use.
  // addResult: a timed result is saved with the scramble that was on screen when its attempt
  //   left idle ('' if none had been shown yet); a typed result with the scramble on screen now.
  // setPenalty: for a lacksTime() solve (3.1) it refuses anything but DNF and shows the toast
  //   "This DNF was entered without a time, so it stays a DNF." (Fewest Moves: "move count").
  // openExplore({ tab = 'progress', index = null, window = null } = {}): calls
  //   openExploreDialog(ctx, opts) (11.6) and returns its handle. tab: 'progress' |
  //   'distribution' | 'records'; index: a solve to select; window: { from, to } to show and
  //   highlight (indexes into view.solves(), both ends included). For Multi-Blind it shows the
  //   toast "Explore is not available for Multi-Blind." and returns null.
}
```

### 9.2 App events (`ctx.bus`)

| Event | Payload | When |
| --- | --- | --- |
| `event` | `{ eventId }` | current event changed (data already loaded) |
| `scope` | `{ scope, session }` | scope or active session changed |
| `data` | `{ eventId }` | solves of the current event changed (any reason) |
| `solve:added` | `{ solve, pbs }` | a new solve was saved; `pbs` = personalBests() result |
| `scramble` | `{ scramble }` | new scramble (or `null` while generating) |
| `timer` | `{ state, prev }` | timer state changed |
| `tab` | `{ tab }` | mobile tab changed |
| `sync` | `status` | sync status changed (mirrors `sync.on('status')`) |
| `highlight` | `{ from, to }` or `null` | a value in the stats table or the times list is pointed at (mouse or pen) or has keyboard focus: its solves, indexes into `view.solves()` (one solve: `from === to`); `null` once nothing is. The sidebar chart draws it (11.4) |

UI modules re-render from `ctx.view` on `event`, `scope`, `data`; they never cache solves.
Consumers of `highlight` ignore a range outside the current solves. The sidebar chart drops its
highlight on `event`, `scope` and `data`, and the stats table and times list send theirs again
after each re-render.

### 9.3 Keyboard shortcuts (handled in `js/main.js`, ignored while typing / dialogs / timer not idle / saving)

Space timer; Esc cancel inspection. qqtimer-compatible keys for the solve on screen:
`ctx.view.solves().at(-1)`, the newest of the current event and scope (not
`state.lastSolveId`). Backspace toggles DNF, `=` (or `+`) toggles +2, `-` clears the penalty,
Delete deletes it (confirm), Shift+Delete deletes the current session (confirm). Also Alt+1 /
Alt+2 / Alt+3 = OK / +2 / DNF, Alt+Z delete that solve, Alt+N new scramble. The +2 keys do
nothing for Fewest Moves and Multi-Blind. OK, +2 and DNF-off on a `lacksTime()` solve show the
`setPenalty` toast (9.1) instead. While `state.saving` is true the keys are ignored (dropped,
not replayed once the save is done), because until the new solve is saved they would act on the
previous one. Keys with Ctrl or Meta, auto-repeats, IME composition and a key the timer already
handled (`defaultPrevented`) are ignored. Use `e.code` for Alt combinations (macOS Alt produces
symbols).

A focused button, menu (`<select>`) or chart outside a dialog does not count as typing
(`isTextEntryTarget()`): like qqtimer, Space always works the timer and these keys still act on
the solve on screen. That includes the 1.1 panel controls (the times list's column and sort
menus, its average buttons, the stats panel's Explore button, the sidebar chart). Enter and the
arrow keys stay with the focused control. While the sidebar chart shows its keyboard cursor (after
Tab or an arrow key), it also keeps the Explore chart's zoom keys (`+`, `=`, `-`, `_`, `0`) and
does nothing with them, so they cannot change a penalty by mistake; the cursor goes away with the
next solve, the mouse, or focus moving on. The timer sees Space first (6.2: a keydown listener on
`window` in the capture phase that calls `preventDefault()`), so Space on a button that a click
left focused starts a solve and does not press the button again. A menu gives focus back to the
page after a mouse or touch choice, as the header's pickers do.

### 9.4 One tab at a time (`js/main.js`)

Before Settings and the Store are created, `main()` requests the Web Lock
`cubetimer-tab:<app folder path>` with `ifAvailable`. If granted, it holds the lock for the life
of the page. If not, `#app` is hidden and a full-page notice is shown: "Cube Timer is open in
another tab or window." with a **Use it here** button, which requests the lock with
`steal: true` (when a pairing link waits, the notice adds that it asks to connect as soon as the
timer runs here). A visible notice tab also queues a normal request (dropped while hidden), and
the first grant starts the app, once. A tab that loses the lock to a steal (`AbortError`) stops
sync and reloads into the notice.

When a new service worker takes control, a notice tab reloads (at once if visible, else when
shown), with two exceptions. A page that no worker controlled when it loaded ignores that
takeover, because the first install serves the same version (`registerServiceWorker` assumes
the same). A page whose pairing link waits in memory stays: `claimTab` then resolves `true`
("outdated"), and `main()` skips `registerServiceWorker` and calls `reloadWhenCalm` (12), which
reloads after the link was asked about. A page restored from the back/forward cache reloads.
Without Web Locks, or on any other error, the app starts and logs a warning.

This is the only multi-tab mechanism: `store.js`, `settings.js` and sync may assume one running
page per browser profile and app folder. Copies in other folders of the same origin share
storage but not this lock.

## 10. Sync with GitHub

### 10.1 Client: `js/sync/github.js` (pure with injected fetch, P2)

```js
export class GitHubError extends Error {
  // code: 'auth' (401, bad/expired token) | 'forbidden' (403 permission) | 'not_found' (404)
  //     | 'conflict' (409, or 422 caused by a stale/missing sha) | 'rate_limit' (403/429 with
  //       rate-limit signals; retryAt = epoch ms) | 'network' (fetch threw / offline / timed
  //       out / aborted, or an OK answer cut off) | 'server' (5xx, or an answer that isn't JSON)
  //     | 'invalid' (other 4xx, or content that can't be used) ; status; retryAt?
}
export class GitHubClient {
  constructor({ repo, token, fetch = (url, init) => globalThis.fetch(url, init),
                apiBase = 'https://api.github.com', now = () => Date.now(), timeoutMs = 60000 })
  // throws GitHubError 'invalid' for a malformed repo name, 'auth' for a malformed token
  async getRepo()              // { fullName, private, defaultBranch, canPush }
  async getTree(branch)        // { entries: [{ path, sha, size }] } (blobs only, recursive).
                               // Empty repository (409) -> { entries: [] }. Truncated tree -> 'invalid'.
  async getBlobText(sha)       // UTF-8 text of a blob (base64-decoded)
  async getFile(path, branch)  // { sha, text } | null (404) - used after a conflict
  async putFile(path, text, { sha, branch, message })  // -> { sha }  (new blob sha)
  abort()                      // aborts every request still in flight, also while its answer is
                               // being read; callers get a 'network' GitHubError. The engine
                               // calls it when it cancels a run.
}
```

- Requests: `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`,
  `X-GitHub-Api-Version: 2022-11-28` (allowed by GitHub's CORS preflight), `Content-Type:
  application/json` only when there is a body. Never set other headers (e.g. Cache-Control):
  the preflight rejects them. Use fetch's `cache` option: `'no-cache'` for anything that can
  change (repo info, tree by branch name, contents) because GitHub sends `max-age=60` and a
  stale tree causes needless conflicts; default caching is fine for blobs fetched by sha.
- Timeouts: a request is given up as 'network' when its answer has not started within
  `timeoutMs` (60 s) plus 1 s per 2,000 bytes of request body (fetch can't report upload
  progress), or when the answer then stops arriving for `timeoutMs`. A slow answer that keeps
  arriving is never cut off. A request is tracked (reachable by `abort()`, with its timer) only
  until its answer has been read.
- Status mapping: stale `sha` on PUT contents -> 409 ("... does not match ..."); missing `sha`
  for an existing file -> 422 (`"sha" wasn't supplied`); both are 'conflict'. Empty repository:
  tree -> 409 "Git Repository is empty." -> treat as no files (a PUT creates the first commit).
  Rate limits: 403/429 with `x-ratelimit-remaining: 0` -> wait until `x-ratelimit-reset`
  (epoch seconds; 60 s without a usable one); 403/429 with `retry-after` -> wait that many
  seconds (or until that HTTP date); with both, the later time. A 429 without them, or a 403
  whose message mentions a rate limit or abuse -> wait 60 s (the engine may wait longer after
  earlier failures, 10.2). An inaccessible private repo answers 404 (not 403). `GET /user` works
  with a fine-grained token that has no account permissions.
- Writes must be sequential (parallel contents PUTs conflict) with at least 1 s between them.
- `repo` must match `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`; paths are URL-encoded per segment.
- UTF-8-safe base64 both ways (`TextEncoder`/`TextDecoder`, chunked `btoa`/`atob`).
- Never include the token in error messages.

### 10.2 Engine: `js/sync/sync.js` (pure with injected env, P2)

```js
export class SyncEngine extends Emitter {
  constructor({ store, loadConfig, isBusy = () => false, createClient, env, now, timers,
                pushDelay = 4000, minPushGap = 15000, pullInterval = 90000, writeGap = 1000,
                concurrency = 4 })
  // loadConfig() -> { repo, token } | null ; createClient(cfg) -> GitHubClient
  //   (default: new GitHubClient(cfg)); the engine calls client.abort?.() when it cancels a run
  // env: { document, window, navigator } (default: globals when present)
  start()                 // listen to store 'dirty', visibility, online/offline; first sync
  stop()                  // stop automatic syncing; cancels a run in progress and aborts
                          // requests in flight
  get status()            // { state, message, lastSyncAt, repo, pending }
  //   state: 'off' (not set up) | 'idle' (all synced) | 'pending' (local changes waiting)
  //        | 'syncing' | 'offline' | 'error' (temporary; will retry) | 'auth' (needs the user)
  async syncNow()         // user-requested full sync (pull + push); resolves when done, or at
                          // once with the current status during a rate limit
  async reconfigure()     // call after the config changed; cancels a run in progress and aborts
                          // its requests; drops the cached client and branch, the backoff and
                          // the rate-limit wait; full sync
  notifyIdle()            // timer finished; run anything deferred while it was busy
  async testConnection({ repo, token })
  //   -> { ok: true, repo: { fullName, private, defaultBranch, canPush } }
  //    | { ok: false, code, message }  (message in plain language for the settings dialog)
  //   code: 'invalid_repo' | 'invalid_token' | 'read_only' | a GitHubError code | 'other'
}
// Emits 'status' with the status object on every change.
```

One sync run (runs never overlap; a request during a run queues exactly one more):

1. Pull: `getTree(branch)`; for every shard path whose remote sha differs from the local
   `sha`, fetch the blob, `parseShard()`, and `store.mergeRemote(path, solves, sha)` (up to 4
   fetches in parallel).
   - For a local shard whose path disappeared remotely and that has a `sha`, or is clean
     without a sha (it was read from a file with entries this version can't read, see below):
     `mergeRemote(path, [], null)` (keeps local data; re-uploads it).
   - `NewerFormatError` -> status 'error' with its message ("This data was saved by a newer
     version of the timer (format N). Update the timer: tap Update when it offers a new
     version, or close the timer completely and open it again."); skip that shard (never push
     it).
   - If `parseShard` drops entries (`dropped > 0`: written by a newer version, edited by hand,
     or outside validateSolve's limits, 3.1), `mergeRemote` the readable solves but keep the
     old local sha, report status 'error' for that file and skip it on push, so the file is
     never overwritten. The message: "<path> on GitHub has N entries this version of the timer
     can't read, so it won't change that file. Update the timer: tap Update when it offers a new
     version, or close the timer completely and open it again. If that doesn't help, fix or
     delete those entries on GitHub." (for one entry: "1 entry", "that entry"). Each run reads
     the file again. Once it is fixed or deleted on GitHub, the waiting local changes are
     uploaded.
   - A file that can't be read at all (not JSON, not a solves file, not UTF-8) is left alone
     the same way: "The file <path> on GitHub can't be read, so the timer won't change it. Fix
     or delete it on GitHub, then sync again."
   - The default branch comes from `getRepo()` once and is cached. The cache is reset by
     `reconfigure()` and by a new token or repository. If the pull answers 'not_found' while
     the branch came from the cache, the branch is looked up once more (it may have been
     renamed on GitHub) and the pull is retried. A 'not_found' after that is handled as an
     'auth' error, as below.
2. Push: for each dirty shard without a problem from step 1, sequentially: `readShard`,
   `serializeShard`, `putFile` with the known `sha` (none for new files), then
   `markPushed(path, newSha, rev)`. On 'conflict': `getFile` -> `mergeRemote` -> retry (at most
   3 retries, then 'error' for that file). An upload answered 'invalid' (e.g. a file too large)
   is an 'error' for that file only; the other shards still upload. Both retry with the backoff
   below.
3. Status: 'idle' (or 'pending' if something is still dirty), `lastSyncAt = now()`; 'error'
   with the message of the files that could not be synced, if any.

Scheduling:

- First sync right after `start()` when configured.
- After a local change ('dirty'): push after 4 s of quiet, but at most one push run per
  15 s (GitHub secondary limits), and never while `isBusy()` (timer active) - deferred
  until `notifyIdle()`. When the page is hidden, a push still waiting for its quiet time runs at
  once.
- Pull on `online` (which clears the backoff after a network or other failure; a rate limit
  still applies) and every 90 s while visible. When the page becomes visible, pull at once, with the network backoff
  cleared, if the state is 'offline', the device is online and no rate limit applies; otherwise
  pull only if the last pull was more than 15 s ago. If a run that went on while the page was
  hidden is still in progress and automatic runs are allowed (online, no backoff or rate limit),
  that run is cancelled, its requests are aborted, and a new run starts at once. Callers of the
  cancelled run get the new run's result, or the current status if no run can start. No network
  activity while `isBusy()`.
- Errors: 'network' -> state 'offline'; retry on `online`, when the page is shown again, or
  after 60 s (after 5 s when the page was hidden during the run and is visible when it fails).
  'rate_limit' -> state 'error' ("GitHub asked the timer to slow down. Sync will try again in
  ..."); no requests until GitHub's retry time (60 s when it names none). A rate limit that is
  not the first failure in a row waits at least 2 min (2nd), 4 min (3rd), 8 min (4th) or
  10 min (5th and later), even when GitHub names a shorter time. Going offline during a rate
  limit keeps its message, with the retry time. 'server' and other failures -> state 'error',
  exponential backoff by the same count: 30 s, 1, 2, 4, 8, then 10 min. Rate limits, these
  failures and runs that gave up on an upload (step 2) each add one to that count of failures
  in a row. Any other run that gets to the end (even one that skipped files it can't read) and
  `reconfigure()` set it back to 0; 'network' failures and those that end in state 'auth'
  leave it as it is. So a rate limit right after a server error waits at least 2 min.
  'auth' / 'forbidden' / 'not_found' (and a token that can't push) -> state 'auth' with a
  plain-language message, no automatic retry until `reconfigure()` / `syncNow()`.
- Commit message: `Sync <eventId> <YYYY-MM> (<n> solves)`.

### 10.3 Setting up sync (Settings > Sync, P6)

- Explains in plain words: times are saved in a private GitHub repository you own; you create a
  token that can only read/write that one repository; paste it here on each device (or scan the
  pairing QR code).
- "Create a token" button opens GitHub's fine-grained token page pre-filled through its
  documented template URL parameters (changelog 2025-08-26):
  `https://github.com/settings/personal-access-tokens/new?name=Cube%20Timer%20sync&description=...&expires_in=none&contents=write`
  (`name` <= 40 chars, `description` <= 1024, `expires_in` 1-366 or `none`, `contents=write`
  implies read; Metadata read is added automatically). Repositories cannot be pre-selected, so the
  step-by-step text says: under "Repository access" choose "Only select repositories" and pick
  the data repository; check that "Contents: Read and write" is listed; "No expiration" is
  pre-selected so sync never stops (the token can only touch that one repository); click
  "Generate token", copy it, paste it here.
- Form (a real `<form>` so password managers offer to save it): Repository
  (`autocomplete="username"`, placeholder `owner/name`, default `DEFAULT_DATA_REPO`) and
  Token (`type="password"`, `autocomplete="current-password"`). Connect ->
  `sync.testConnection()`; on success `saveSyncConfig()` + `sync.reconfigure()`; on failure
  show the message. Warn (not block) if the repository is public. If the dialog closed or the
  form left the page while waiting (test or public-repo question), the result is dropped. If
  saving fails (`saveSyncConfig()` throws, or the connection doesn't read back), say so and
  that sync stays off on this device (when replacing a token that can still be read: that the
  old one stays); never show the connected view after a failed save. `loadSyncConfig()` never
  throws; it returns null when nothing is saved or storage can't be read.
- Connected view: status (with icon), last synced time, repository name, **Sync now**,
  **Add another device** (QR code + copy-link button, with a warning that anyone holding it can
  read and write your times), **Disconnect** (confirm; clears the token; local times stay). If
  `clearSyncConfig()` throws, say the token couldn't be removed; the view stays connected as long
  as the token can still be read.
- Pairing link: `<page URL without query or hash>#pair=<base64url(JSON.stringify({ v: 1, repo, token }))>`
  (`buildPairLink`). At the very start of `main()`, before any `await`, and on every
  `hashchange` (a link pasted into an open tab), `js/main.js` removes `#pair=` with
  `takePairHash`. The payload is kept only in memory and handed to `pairThisDevice` once the app
  runs in this tab (9.4) and the timer is idle. Every later question (confirm or alert) also
  waits for an idle timer: main.js wraps `io.confirm` and `io.alert`, so a stop tap never lands
  on a dialog. One link at a time: a newer link replaces one still waiting for the timer. A link
  that arrives while a flow is under way (a question open, or GitHub checking) is removed and
  dropped with the toast "Finish the current pairing first, then open the new link again."
  `pairThisDevice` (a damaged link only gets the toast "That pairing link is incomplete or
  damaged."):
  1. "Connect sync?" says every time on this device will be uploaded to `<repo>`, and to
     continue only with a link made on one of the user's own devices; nothing goes to GitHub
     before this yes.
  2. `testConnection` (the toast "Checking the link with GitHub…" shows meanwhile): 'network',
     'rate_limit', 'server', 'other' and 'invalid' offer **Try again** with the same payload;
     other failures show their message.
  3. Public repository: the Settings warning, with **Connect anyway**.
  4. A different repository already connected (names compared ignoring case): a danger-styled
     confirmation, "Replace the current connection?", naming both.
  5. `saveSyncConfig` plus a read-back; on failure "Couldn't save the connection", and sync
     stays off or keeps the old repository.
  6. "Sync connected", then `sync.reconfigure()` is started without waiting. The flow, and
     `state.pairing`, end once the connection is saved; the header shows the first sync's
     progress.

### 10.4 Header indicator

Icon + short label per state: off "Sync off" (cloud-off), idle "Synced" (cloud-check), pending
"Waiting" (cloud-up), syncing "Syncing" (sync, spinning), offline "Offline" (cloud-off), error
"Sync error" (alert), auth "Fix sync" (alert). Clicking opens Settings > Sync.

## 11. UI layout and style

### 11.1 Structure (`index.html`, P7)

```html
<body>
  <div id="app" data-tab="timer">
    <header id="header"></header>            <!-- js/ui/header.js -->
    <aside id="sidebar">
      <section id="stats-panel"></section>   <!-- stats table + chart + Explore button (P8) -->
      <section id="log-panel"></section>     <!-- times list (P8) -->
    </aside>
    <main id="main">
      <section id="scramble-panel"></section>        <!-- P5 -->
      <section id="timer-panel"></section>           <!-- P4: tap-and-hold area on phones -->
      <section id="quick-stats"></section>           <!-- P8: the two chosen averages, current -->
      <section id="scramble-image-panel"></section>  <!-- P5 -->
    </main>
    <nav id="tabbar"></nav>                  <!-- js/ui/tabbar.js; phones only -->
  </div>
  <div id="toasts" class="toasts" role="status" aria-live="polite"></div>
  <script type="module" src="js/main.js"></script>
</body>
```

- **Desktop (>= 900 px wide):** qqtimer-like. Left column (`#sidebar`, ~300 px) with stats on
  top and the times list filling the rest (scrolls). Right: scramble across the top, huge timer
  centered, quick stats under it, scramble image bottom-right (~280 px wide, floating, hideable).
- **Phone (< 900 px):** header, then the active tab fills the screen, tab bar at the bottom
  (Timer / Times / Stats). The Timer tab shows scramble, the big timer (most of the screen,
  tap-and-hold anywhere in it), quick stats, and a small scramble image (hideable).
  `#app[data-tab="times"]` shows `#log-panel`; `#app[data-tab="stats"]` shows `#stats-panel`.
- **Focus mode:** `html.is-solving` hides everything except `#timer-panel` (header, sidebar,
  scramble, image, quick stats, tab bar, toasts); the timer stays centered. Fade 120 ms (none
  with `prefers-reduced-motion`). Whatever the focus-mode setting, while `#timer-overlay` is
  shown (an attempt is underway), `#toasts` is hidden and ignores taps (css/base.css). This is
  needed because the stack can sit in the top layer, above the overlay. That rule names
  `#toasts` and `.toast`: a `:has()` rule whose subject can be any element (`#toasts *`) makes
  Chrome restyle the whole page at each change in a dialog, which made the Explore charts slow
  (a test in `tests/panels.test.mjs` checks every stylesheet for this).
- **Toasts:** `#toasts` starts in `<body>` (see above). Where the Popover API exists, it is a
  manual popover while it holds toasts, so a new toast is drawn above open dialogs. A modal
  dialog makes everything outside it inert. So while one is open, js/ui/toast.js moves the stack
  into the topmost modal dialog, where its buttons can be clicked, tapped and reached with Tab.
  js/ui/dialog.js moves it out the moment that dialog closes, to the next modal dialog down or
  back to `<body>`, before the dialog is removed. Toasts already on screen when a dialog opens
  stay behind it until the next toast. While a dialog holds the stack, the toasts inherit CSS
  from it.
- Safe areas: pad with `env(safe-area-inset-*)`. Use `100dvh`. No horizontal scroll at 320 px.

### 11.2 Theme tokens (`css/base.css`, P7)

`js/settings.js` `applyTheme()` sets these on `<html>`: `--bg`, `--fg`, `--accent`,
`--timer-fg`, `--ready`, `--holding`, `--inspect`, `--font-timer`, `--timer-scale`,
`--scramble-scale`, plus `color-scheme` and `data-theme="dark|light"` (dark below luminance 0.4),
and updates the `theme-color` meta and, when the page has it, the
`apple-mobile-web-app-status-bar-style` meta (section 12). `base.css` defines the same defaults
in `:root` (black background, white text) and derives:

```css
--muted:   color-mix(in srgb, var(--fg) 62%, var(--bg));
--subtle:  color-mix(in srgb, var(--fg) 38%, var(--bg));
--panel:   color-mix(in srgb, var(--fg) 5%, var(--bg));
--panel-2: color-mix(in srgb, var(--fg) 9%, var(--bg));
--border:  color-mix(in srgb, var(--fg) 14%, var(--bg));
--danger: #ff453a;  --good: #30d158;
--font-ui: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
--font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
--radius: 10px; --gap: 12px;
```

Every component styles itself only with these tokens (no hard-coded colors), so every preset
and custom color works everywhere. `js/boot-theme.js` (classic, non-module script in `<head>`)
copies saved colors from localStorage onto `<html>` and sets those two metas the same way before
first paint to avoid a flash. `tests/settings.test.mjs` checks that boot-theme.js and
`applyTheme()` give the same result.

Shared component classes defined in `base.css` (use them; do not redefine):
`.btn`, `.btn-primary`, `.btn-danger`, `.btn-ghost`, `.icon-btn`, `.seg` (segmented control:
`.seg > button[aria-pressed="true"]`), `.field` (label + control), `.input`, `.select`,
`.switch` (checkbox styled as a toggle), `.panel`, `.panel-title`, `.muted`, `.mono`,
`.badge`, `.dlg*` (dialogs), `.toasts`/`.toast*`, `.spin` (rotating icon), `.sr-only`.

### 11.3 Header (`js/ui/header.js`, P7)

Left: event `<select>` with all 18 events by official name (native select: best on phones).
Then session `<select>`: "Session 1 (42)", ..., the active one selected, plus "All sessions";
a "+" icon button (New session). Right: sync indicator button, settings gear button.
Event/session controls are disabled while the timer is active.

### 11.4 Panels (P8)

- `#stats-panel` (`js/ui/stats-view.js`): title row "Statistics" with a small ghost **Explore**
  button (chart icon) that calls `ctx.actions.openExplore()`, shown when the event is not
  Multi-Blind and there are at least 2 solves in scope. Table with a row for `single` and for
  each `ev.stats` key with enough solves in scope (every event but Multi-Blind tracks `mo3,
  ao5, ao12, ao50, ao100, ao1000`; a row appears at n solves, e.g. ao100 at the 100th and
  ao1000 at the 1,000th; 1.1.0 listed every key with "N more", 1.1.1 went back to this);
  columns *current* and *best*.
  Footer "N solves (k DNF) · mean · σ"; success rate for blindfolded events; Multi-Blind shows
  best result, points, success rate and attempts instead. The empty state ("No solves yet." /
  "No solves in this session yet.") stays. Every value is a button opening
  `ctx.actions.openAverage(key, endIndex)` (`single` opens the solve). Pointing at a value with
  a mouse or pen, or focusing it from the keyboard (`:focus-visible`), sends the bus event
  `highlight` (9.2) with its solves: a single, that solve; an average of n ending at `end`,
  `{ from: end - n + 1, to: end }`; `null` on leave, on blur, and when a re-render removes the
  element. Touch never sends one, and neither does the focus a click leaves on a button. Below
  the table: the sidebar chart.
- Charts (`js/ui/chart-view.js`, `css/chart.css`): `mountChart(ctx, container, { variant,
  onSelect, onRangeChange })` draws the small sidebar chart (`'compact'`, the default) and the big
  Explore chart (`'full'`, 11.6), and returns `{ redraw, destroy, setRange, setSelected,
  setHighlight, focus }`. Indexes are into `view.solves()`.
  - What is drawn: singles as `--muted` dots, DNFs as × marks along the top edge (and singles
    above the outlier fence of `valueRange()` as small triangles there), and the statistics of
    `chartSeriesFor(ev, settings.chartSeries, settings.statColumns)` as lines: by default the
    singles and the two chosen averages. Each statistic has a fixed color from
    `js/ui/chart-colors.js` (`seriesColor(key, dark)`, with the dark or light palette picked by
    `isDarkBackground()` of the computed `--bg`), which never changes when another line is
    hidden. Lines are 2 px (1.5 px in the sidebar) with round joins, drawn in `ev.stats` order so
    the longest window is on top. Gridlines are 1 px `--border` hairlines; axis text `--muted`.
    Text never wears a series color: a short colored line key (a dot for `single`) beside the
    text carries identity. The y axis fits what is shown (in view, for a zoomed chart), so
    hiding the singles fits the lines. Above `MAX_POINTS` (1500) solves in view a subset that
    keeps every bucket's extremes is drawn, so zooming in draws every point.
  - The legend lists `single` and each statistic with a value in scope as toggle buttons
    (`aria-pressed`), plus a `DNF` key (not a toggle) when there are DNFs. A toggle saves
    `chartSeries` for the event, and every chart repaints.
  - Three stacked canvases (data, highlight band, crosshair and selection). Pointer moves and the
    keyboard cursor repaint only the top one; all paints of a frame are merged into one
    animation frame; nothing runs while the chart is idle. HiDPI (devicePixelRatio, also when it
    changes), ResizeObserver and theme or `decimals` changes repaint it. It hides itself for
    Multi-Blind and until there are 2 solves with one completed.
  - Hover (mouse or pen) or keyboard focus: a vertical crosshair snaps to the nearest solve, its
    single is drawn larger (r = 4, `--fg`, ringed in the background color), and ONE tooltip inside
    the plot lists it: `#1234 · Dec 3, 2026` (muted), then each shown thing with a value there:
    `14.36` (bold) `single`, `14.67` `ao5`, ... (a DNF single reads `DNF`). The plot is focusable
    (visible focus ring): Left/Right (Shift: 10 solves), Home and End move the cursor, which a
    polite live region reads out. Keyboard focus that comes before the chart is drawn, or
    while new data waits for its paint (Explore focuses its chart as it opens, and again after
    a delete), shows the cursor at that paint. The canvas has `role="img"` and an `aria-label`
    from `describeChart()` (solves in view, best and worst single, DNFs, how each line moved).
  - `'compact'`: every solve in scope. A click or tap on the plot, or Enter, calls
    `ctx.actions.openExplore({ index })` for the solve under the pointer or cursor. It draws the
    bus event `highlight` as an `--accent` band (about 12% alpha) over the window, with the
    window's singles in `--fg`. Cursor and band are dropped on `data`, `event` and `scope`.
    While its keyboard cursor shows, the zoom keys of `'full'` (`+ = - _ 0`) do nothing there
    (`preventDefault()`), so they never reach the penalty keys (9.3).
- `#quick-stats` (also `stats-view.js`): one line with the current values of the two chosen
  averages, e.g. `ao5 12.01 · ao12 12.40` (`columnsFor(ev, settings.statColumns)`); each value
  opens its average. Multi-Blind: best result and number of attempts.
- `#log-panel` (`js/ui/log-view.js`): header "Times (N)", the scope, and a **Sort times** menu
  (aria-label "Sort times"): Newest first (default), Oldest first, Fastest first (DNFs last), and
  "Best ao5 first" / "Best ao12 first" for the two columns shown (rows without a value last);
  equal results keep the newest first. Multi-Blind: Newest, Oldest, Best first (`compareMbld`).
  The sort is not saved: back to Newest on page load and on `event` and `scope`. Paging follows
  the sorted order ("Show more (N older)", "(N newer)" or "(N not shown)"); the `#` column still
  shows each solve's number and the PB markers are unchanged. Columns: #, result, and the two
  chosen averages, `columnsFor(ev, settings.statColumns)` (default `logColumns(ev)`: `ao5`/`ao12`
  for events ranked by average of 5, `mo3`/`ao5` for the others). Each average's header is a menu
  (aria-labels "First average column" / "Second average column") listing `ev.stats`; picking the
  stat the other column shows swaps the two; the choice is saved for the event as a pair in
  `statColumns`. Multi-Blind shows points instead, with no menu. The menus are native
  `<select>`s laid invisibly over a styled label (16 px text in the select, so iOS does not zoom
  in); after a mouse or touch choice a menu gives focus back to the page, like the header's
  pickers. Shows 100 rows, "Show more" adds 200. Click a row -> `openSolve(id)`. An average with a
  value is a button (`.log-stat-btn`) -> `openAverage(key, index)`; an empty cell stays empty.
  Up/Down move to the same column in the next row (or the row's result button), Left/Right
  between the buttons of a row. Pointing at a row or focusing it from the keyboard sends
  `highlight` for that solve; an average button, for its window. Rows are keyed by solve id and
  patched in place, so keyboard focus survives a data change. A row gets a subtle accent marker
  when its result was a new all-time best single for the event when it was set. This is judged
  over all sessions (`ctx.view.allSolves()`) by the same rule as the single in `personalBests()`
  (the first result only sets the record, DNFs are never marked, Multi-Blind ranks with
  `compareMbld`), so the marks match the single in the "New personal best" toast and are the
  same in every scope. The column `#` is as wide as the largest number shown (at least 3
  digits). Empty state hint: "Press space – or tap and hold the timer – to start." (typed entry
  and Fewest Moves: how to type a result instead).
- Solve dialog (`js/ui/solve-dialog.js`): title "Solve #k · <event>", big result, penalty `.seg`
  (OK/+2/DNF; Fewest Moves and Multi-Blind: OK/DNF). For a DNF entered without a time
  (`lacksTime()`), OK and +2 are disabled, and a note under them says "No time was recorded, so
  this solve can only be a DNF." (Fewest Moves: "No move count was recorded, ..."). Then date,
  session, scramble (mono, copy button), memo time if any, Multi-Blind solved/attempted fields,
  comment textarea (saved on change/close), Delete (confirm), Close.
- Average dialog (`js/ui/average-dialog.js`): "Average of 5: 12.01" (or mean), then "Solves
  38–42 · Dec 1, 2026" and the spread of the window, `Best 10.12 · worst 13.40 · σ 1.02` (+ ` · 1
  DNF` when any; σ of the counted results, left out when the average is DNF; `spreadText()`). For
  'ao' keys a note says which results are not counted: "Results in parentheses are not counted
  (the best and the worst)." for ao5 and ao12, "(the 5 best and 5 worst)." with the real numbers
  for longer averages (`trimNote(n)`). Then the list of the solves with trimmed ones in
  parentheses, each with its scramble (a click opens the solve). Buttons: **Show on chart** (not
  for Multi-Blind) closes this dialog and calls `ctx.actions.openExplore({ window: { from, to } })`
  for the window; **Copy** puts qqtimer/csTimer-style text on the clipboard:
  `ao5: 12.01\n\n1. 12.34   R U R' ...\n2. (10.10)   ...\n...`; **Close**. It follows the data
  while open: it recomputes the window that ends at the same solve, and closes when that solve
  is gone or the window no longer fits, and on `event` and `scope`. The list items (1000 for an
  ao1000) are built once and patched, and one listener on the list serves them all.
- Per-device choices (`js/settings.js`, in the "remembered per device" group with
  `activeSessions`; settings are not synced):
  - `statColumns: {}`: eventId -> `[key, key]`, the two averages of the times list, the quick
    stats and the default chart lines. Valid: a plain object whose keys are event ids and whose
    values are 2 different keys of that event's `stats` (never Multi-Blind).
  - `chartSeries: {}`: eventId -> names from `['single', ...stats]`, no duplicates, may be empty
    (nothing drawn); without an entry, the singles and the two averages above.
  - Writers replace the whole map, e.g.
    `settings.set('statColumns', { ...settings.get('statColumns'), [ev.id]: [a, b] })`; an
    invalid value is refused (`set()` returns false). Readers never trust the value:
    `columnsFor()` and `chartSeriesFor()` (js/events.js) fall back to the defaults.

### 11.5 Settings dialog (`js/ui/settings-dialog.js`, P6)

`openSettings(ctx, tab = 'appearance')`. Tabs: Appearance, Timer, Sync, Data, About.
All changes apply immediately.

- **Appearance:** preset swatches (each previews its colors; selecting one calls
  `settings.applyPreset`, which also sets the Timer color back to "same as text"); color
  pickers for Background, Text, Accent, Timer (with "same as text"), Ready, Holding, Inspection
  (changing any, the "same as text" box included, sets `preset` to 'custom'; an event that
  repeats the saved value does not); timer font; timer size and scramble size sliders with live
  preview; "Show scramble picture" switch; "Reset appearance".
- **Timer:** WCA inspection switch (+ note: never used for blindfolded events, Fewest Moves,
  Multi-Blind); inspection alerts (Off / Beep / Voice); hold-to-start (Instant / 0.3 s / 0.55 s
  / 1 s); while running show (Time / Seconds only / "Solving"); decimals (2 / 3); input
  (Timer / Type in times); memo split for blindfolded events; hide everything while solving;
  keep screen awake.
- **Sync:** section 10.3.
- **Data:** solve counts per event (`store.counts()`); Export all (JSON:
  `{ format: 'cubetimer-export', version: 1, exportedAt, solves }`), Export this event (CSV:
  `No,Result,Time (ms),Penalty,Session,Date,Scramble,Comment`), Import (JSON from the export
  format, or one shard file copied from the data repository; invalid records are skipped and
  counted; merges; reports added/updated/skipped). A file from a newer version is refused with
  "This file was made by a newer version of Cube Timer. Update the timer (tap Update when it
  offers a new version, or close it completely and open it again), then import the file
  again." Delete this session (confirm, shows count).
- **About:** version, keyboard shortcuts (9.3), how sync works, credits (cubing.js), link to the
  source repository when `SOURCE_REPO_URL` is set.

### 11.6 Explore dialog (`js/ui/explore-dialog.js`, `js/ui/histogram.js`, `css/explore.css`)

`openExploreDialog(ctx, { tab, index, window })`, reached through `ctx.actions.openExplore()`
(9.1): from the stats panel's Explore button, a click or Enter on the sidebar chart (`index`), and
**Show on chart** in the average dialog (`window`). Indexes are into `view.solves()`.

- One large dialog through `openDialog()` with the class `explore-dlg`: `min(1200px, 96vw)` x
  `min(860px, 94dvh)` from 600 px wide, full screen below (like `.dlg-full`). From 900 px wide the
  content fills the dialog (the chart, the histogram and the records list take the height that
  is left); narrower, everything stacks and the body scrolls. There is only ever one: opening it
  again reuses it (switches the tab, applies `window` or `index`, returns the same handle).
  Multi-Blind: the toast "Explore is not available for Multi-Blind." and nothing opens; an open
  Explore closes with that toast when the event becomes Multi-Blind.
- Title `Explore · 3x3x3 Cube`. The tab row (`role="tablist"`, Left/Right/Home/End move between
  tabs): **Progress**, **Distribution**, **Records**, and at its right end a small segmented
  control for the scope, `Session 4 | All sessions` (`ctx.actions.setScope()`).
- Range row (Progress and Distribution, shared by both): `All`, `Last 1,000`, `Last 100`, `Last
  50`, only the presets smaller than the solve count. A preset follows new solves (Last 100 stays
  the last 100). After a zoom on the chart: `Solves 201–450` and **Reset zoom**; a zoom keeps its
  solve numbers and is clamped when solves disappear. `window` from opts: the window padded by
  max(5, n/4) solves on each side (clamped), highlighted (`setHighlight`), its last solve
  selected, and the chart focused. A range that leaves out the selected solve clears the
  selection.
- Summary line for the range: `250 solves · 7 DNF · best 9.87 · mean 14.20 · median 14.01 · σ
  1.80`, values bold (`summaryOf()`; the DNF part only when there are DNFs).
- **Progress**: `mountChart(ctx, el, { variant: 'full', onSelect, onRangeChange })`, which fills
  its box (the dialog gives it a height), with a card beside it (under it below 900 px) for the
  selected solve: `Solve #1234 · Dec 3, 2026`, its result (opens the solve), one button per
  tracked statistic with a value at that solve (`ao5 14.67`, opens `openAverage(key, index)`),
  and a close button that clears the selection. The `'full'` chart:
  - a click or tap (pointer moved under 5 px) selects the solve under the crosshair
    (`onSelect(index)`); the selected solve keeps a ring and a faint line until
    `setSelected(null)`;
  - a mouse drag across the plot draws a band and zooms to those solves on release
    (`onRangeChange({ from, to })`, at least 2 solves). Touch never drags (it would fight
    scrolling): a tap selects;
  - Ctrl/Cmd + wheel (a trackpad pinch sends the same) zooms around the pointer; a sideways or
    Shift + wheel pans; a plain vertical wheel is left to the page. `onRangeChange(null)` once
    every solve is in view again;
  - keys while focused: Left/Right (Shift: 10)/Home/End select (the view moves to show the
    selection), Enter opens the selected solve (`openSolve(id)`), `+` and `-` zoom around it,
    `0` shows every solve. Escape first cancels a drag, then clears the selection
    (`onSelect(null)`, with `preventDefault()` and `stopPropagation()`, so the dialog stays
    open); only with nothing to clear does it reach the dialog, which closes;
  - direct labels: at the right end of each line its name in `--muted` with a short line key,
    only when no two labels would be closer than 14 px (otherwise none);
  - a muted hint under the plot on devices with a fine pointer: "Drag across the chart to zoom
    in. Click a point to see that solve.";
  - `setRange`, `setSelected` and `setHighlight` never call `onSelect` or `onRangeChange`. On
    `event` and `scope` the chart quietly resets its zoom, selection and highlight; on `data` it
    keeps them (the dialog sends its state again).
- **Distribution** (`js/ui/histogram.js`): a histogram of the single results in the range.
  `histogramModel(values, ev, { decimals })` -> `{ binWidth, bins: [{ lo, hi, count }], overflow:
  { lo, count } | null, total, dnf, median, q1, q3 }`: the bin width is the smallest step (times
  0.1 0.2 0.5 1 2 5 10 15 30 60 120 300 600 s; Fewest Moves 1 2 5 10 moves) that needs at most
  40 bins (12 to 40 for any real spread), so the edges are round numbers; values above the same
  outlier fence as `valueRange()` share one overflow bin drawn last (`> 1:02.00`); DNFs are
  counted but not drawn. The line above it: `Median 14.01 · middle half 13.40–15.90 · 7 DNF not
  shown` (the middle half is q1–q3, left out when they are equal). Bars in `--accent`, at most
  24 px wide with at least a 2 px gap, rounded tops, square at the baseline. Hover, a tap (a
  finger that moves 5 px or more is scrolling and changes nothing; a second tap hides it), or
  Left/Right/Home/End on the focused plot show a tooltip (`14.00–14.49 s`, then `123 solves
  (9.9%)` in bold) and lift the bar; Escape hides it without closing the dialog. A **Table**
  toggle (`aria-pressed`) shows the bins as an HTML table (range, solves, %). Canvas, HiDPI and
  ResizeObserver like the chart.
- **Records**: chips (a radio group, arrow keys move) for `single` and each tracked statistic
  with a value that is not DNF; default `single`. The line `14 records · first 18.20 on Jun 3,
  2026`, then the records newest first (`recordsOf()` over the singles or
  `view.stats().rolling[key]`, every solve in scope, not the range). Each row is a button: the
  value (bold), the improvement (`−0.21`, muted; the first record shows `first`), what it covers
  (`Solve #1130` or `Solves 1031–1130`) and the date of its last solve. A row opens the solve or
  `openAverage(key, index)`.
- It follows the data while open: `data` re-renders and keeps the tab, the preset (or the clamped
  zoom) and the selected solve by id while it exists; `event` and `scope` start over with every
  solve and nothing selected; `decimals` and theme changes repaint. A dialog on top of it (a solve
  or an average) leaves it as it is. If the button that opened that dialog is gone when it closes
  (its solve or record was deleted), focus goes to the chart, or to the open tab, instead of
  leaving Explore. Closing it destroys the chart, the histogram, the observers
  and every bus and settings listener; focus goes back to what opened it.

## 12. Offline / installable (P9)

- `manifest.webmanifest`: name "Cube Timer", short_name "Timer", `start_url: "./"`,
  `scope: "./"`, `display: "standalone"`, black background/theme colors, icons 192, 512 and a
  512 maskable.
- `.nojekyll` (empty file at the site root): GitHub Pages runs Jekyll by default, which skips
  folders named `vendor` (our `js/vendor/qrcode.js`) and dot/underscore files.
- `sw.js` (scope = site folder): a classic offline-first app shell, so that one page load is
  always served from a single app version. Classic script (module service workers are Firefox
  147+ only), registered as `./sw.js` with scope `./` (it cannot be wider than its folder).
  Caches are named `cubetimer-<kind>-<version> <folder path>`.
  - **App shell, cache first.** Every file in `APP_SHELL` (each file of section 2 that the page
    loads) and the page itself always come from the active worker's own versioned cache
    (`cubetimer-shell-<VERSION>`), online or offline. A navigation matches the saved page
    whatever its query or `#fragment`; a navigation to any other address in the folder goes to
    the network and, offline, falls back to the saved `./index.html`. A file missing from the
    cache comes from the network. Fetch handlers never write into the shell cache. On a
    development server the shell is network first instead (see "Local development" below).
  - **Install** is the only thing that fills the shell cache: every `APP_SHELL` file, fetched
    with `new Request(url, { cache: 'reload' })` (Pages sends `max-age=600`; a new version must
    not save stale copies). All or nothing: a network failure or server error fails the install,
    so the current version stays in charge and the browser tries again on a later navigation; a
    404 is logged and skipped. Afterwards the cache holds exactly that version's `APP_SHELL`
    files (leftovers of an earlier worker with the same `VERSION` are removed).
  - **Vendored cubing.js** (`js/vendor/cubing/**`): cache first in `cubetimer-vendor-<VERSION>`,
    each file saved on first use, because those files only change together with `VERSION` and
    most events need only some of them. Install downloads again the vendored files earlier
    versions had saved, so they keep working offline right after an update. Activation does
    the same for vendored files the old version saved while the new one was waiting (or
    copies the old version's file when the download fails, e.g. offline), before the old
    caches are deleted. Vendored files are saved and looked up without their `?query`:
    a retried import asks for `scramble.js?retry=1` only to get past the page's module map,
    and it is the same file, so a later offline launch still finds `scramble.js`.
  - `cdn.cubing.net` GET -> cache first with runtime caching in `cubetimer-cdn-<n>`, which
    outlives releases. **Never** intercept `api.github.com` (or any other origin), non-GET
    requests, or same-origin paths outside the folder.
  - Cache keys never include a URL's `#fragment` (a pairing link carries the token there), and
    neither do log messages.
  - On activate (after keeping the late vendored files above) delete only OUR old caches
    (names start with `cubetimer-` and end with this folder): the origin may be shared with
    other sites.
  - Update flow: a changed `sw.js` installs in the background and waits. It takes over only
    when the user taps **Update** on the toast "A new version of the timer is ready."
    (`postMessage('SKIP_WAITING')`), or once every window of the app has been closed. A plain
    reload does not update: the active worker keeps serving its own saved version. The toast is
    offered only on a page that a worker already controlled when it loaded (on the first
    install, the page and the worker are the same version). The Update button posts
    `'SKIP_WAITING'` to the registration's waiting worker at the time of the tap, and a worker
    already installing when `register()` resolves is watched too. After `controllerchange`, the
    page reloads only at a calm moment (`reloadWhenCalm` in js/main.js): the timer is idle, no
    solve is being saved (`state.saving`), no pairing link is being asked about
    (`state.pairing`), and no `<dialog>` is in the page, open or still closing. That covers the
    Multi-Blind result dialog, which opens before the timer is idle. The check runs every 250 ms
    and the calm must last 500 ms; `timer` and `solve:added` bus events, dialog `close` events
    and any `pointerdown` or `keydown` restart the wait. A tab that shows the one-tab notice
    follows 9.4.
  - **Maintainers: every release must bump `VERSION` in `sw.js` (and `APP_VERSION` in
    `js/config.js`), and always when anything in `js/vendor/cubing/` changes.** Browsers only
    look at the app's files again when `sw.js` changes; without a new `VERSION`, devices keep
    serving the version they saved. A new file the page loads must also be added to
    `APP_SHELL`: a file missing from it comes from the network on every load, so offline the app
    may not start at all (one missing module stops the whole module graph), and online it can be
    newer than the rest of the page after a release. `npm test` checks that `APP_SHELL` lists
    every file the page loads. Version 1.1.0 added `css/chart.css`, `css/explore.css`,
    `js/ui/chart-colors.js`, `js/ui/explore-dialog.js` and `js/ui/histogram.js` (index.html
    links the two stylesheets after `css/panels.css`).
  - A moved site (the folder now redirects, e.g. to the timer's own subdomain): the browser's
    update check refuses a redirected `sw.js`, so the old worker keeps serving its saved copy at
    the old address until that origin's website data is deleted. See section 13.
- Manifest under a sub-path: `"id": "./"` would resolve against the origin root, so
  `manifest.webmanifest` sets `id` to the absolute folder path the site is published at,
  `"/cube-timer/"`; `start_url` and `scope` stay `"./"`. Safe areas:
  `apple-mobile-web-app-status-bar-style` follows the theme. A dark background gets
  `black-translucent`: the page is drawn under the status bar, which has light text. A light
  background (luminance >= 0.4, the same threshold as `data-theme`) gets `default`: dark text,
  and the page starts below the bar. See `statusBarStyle(bg)` in js/settings.js. index.html
  ships `black-translucent` for the default black theme. js/boot-theme.js sets the meta from
  the saved theme before first paint, and `applyTheme()` keeps it in step. iOS reads it when the
  Home Screen app starts, so a theme change shows on the next launch. Pad with
  `env(safe-area-inset-*)`, for example `max(12px, env(safe-area-inset-top))`. The top inset is
  0 when the page starts below the bar.
- `index.html` head: viewport `width=device-width, initial-scale=1, viewport-fit=cover`,
  theme-color, manifest, apple-touch-icon (180 px), `apple-mobile-web-app-*` / `mobile-web-app-capable`
  metas, icons, Content-Security-Policy meta (verified with self-hosted cubing.js; `'wasm-unsafe-eval'`
  is needed for the WebAssembly scramblers, `'unsafe-inline'` styles for the SVG puzzle images):
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' https://api.github.com;
  img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'self'; object-src 'none'; form-action 'self'`.
- Local development: on `localhost`, `127.0.0.1` and `[::1]` (`ON_DEV_SERVER` in `sw.js`) the
  app shell is network first, with non-navigation requests revalidated (`cache: 'no-cache'`),
  and the saved copy answers only when the server can't be reached. So a normal reload shows
  edits, and another project served later on the same port (where this worker stays registered)
  gets its own files. Install, the vendor and CDN caches and the update flow are unchanged.
  `js/main.js` registers the worker only over HTTPS and on `localhost` / `127.0.0.1`, so a page
  opened at `http://[::1]` runs without one.

## 13. Privacy and safety

- Data lives locally (IndexedDB) and, if the user connects sync, in their private repo. No
  analytics, no other network calls.
- The token is stored in localStorage on each device the user connects. Recommend a token
  limited to the one data repository with only Contents read/write. Show this in Settings.
- localStorage and IndexedDB belong to the origin, not the folder: every page served from the
  timer's origin (the owner's main site, other project sites under the same domain) can read the
  token and the times. README ("Where your token is kept", "Custom domain") and a short note in
  Settings > Sync recommend serving the timer from its own subdomain (a CNAME on the project
  repository) when other pages on the origin load third-party scripts. The app does not try to
  isolate storage itself: a same-origin script could read anything the page can.
- Moving the timer to another origin leaves the token and the times in the old origin's
  storage, and its saved copy keeps opening there without updates (section 12). README
  ("Custom domain") says what to do first on each device: sync or export, Disconnect, then remove
  the Home Screen app and the old domain's website data. The Settings > Sync note says to
  disconnect before moving.
- A pairing link's `#pair=` stays in the receiving browser's history, synced history included
  (`history.replaceState` only rewrites the current entry), and Disconnect cannot remove it.
  README and the pairing panel say so: on a browser profile others use, type the token by hand or
  clear the history afterwards.
- A pairing link can come from anyone, so its confirmation names the repository, says every time
  on this device will be uploaded there, and says to continue only with a link made on one of
  the user's own devices. A public repository gets the same warning as in Settings. Replacing a
  connection to a different repository needs a second, danger-styled confirmation that names
  both (10.3).

## 14. Testing

- Each package adds Node tests for its pure logic and runs them (`node --test tests/<file>`; the
  whole suite: `npm test`, which runs `node --test "tests/*.test.mjs"`).
- The integrator runs the whole suite plus manual browser checks (desktop + phone viewport):
  timing with keyboard/touch, inspection penalties, every event's scramble and image, colors,
  log/stats/charts/Explore, sync against a real private repo, offline reload.

## 15. Work packages

P1 core (format + stats), P2 sync (github client + engine + merge tests), P3 store, P4 timer,
P5 scramble, P6 settings UI, P7 shell (index.html, base.css, header, tab bar, boot-theme),
P8 panels (stats, log, charts, Explore, solve and average dialogs), P9 PWA + icons + READMEs.
`js/main.js` is written by the integrator after the packages land.

## 16. Research notes (facts this spec relies on)

- WCA Regulations version April 1, 2026; events.json (thewca/worldcubeassociation.org) lists
  `fto` (Face Turning Octahedron, rank 810, official from 2027-01-02). 333bf is Bo5 with Ao5
  rankings since 2026-01-01. Clock remains official until after July 2027.
- csTimer (cs0x7f/cstimer, Nov 2026): 5% trim per side (ceil), DNF when DNFs exceed the trim,
  singles truncated to 10 ms before stats, hold delay default 300 ms (options 0/0.3/0.55/1 s),
  voice inspection alerts at 7.9 s and 11.9 s, typed-entry rules in section 4.
- GitHub REST: CORS allows Authorization, Content-Type, X-GitHub-Api-Version; trees accept a
  branch name; blobs are base64 (wrapped every 60 chars); 5,000 req/h primary; secondary: 900
  points/min (writes cost 5), 80 content-creating requests/min, 500/h.
- GitHub Pages: a custom domain set on the `<user>.github.io` repo is inherited by project sites
  (`https://<domain>/<repo>/`). Free plans publish only from public repos.
- cubing.js 0.66.1 (npm latest, 2026-10-16): cdn.cubing.net has no versioned paths and updates
  `/v0/` in place; esm.sh/jsdelivr/unpkg builds fail (module workers / bare imports). A
  self-hosted copy of the cdn build (entry files saved with a `.js` extension, relative chunk
  imports) works under a sub-path with same-origin workers. License MPL-2.0 OR GPL-3.0-or-later:
  keep license comments in the vendored files and link to the source.
- qqtimer (cubing/qqTimer): release-space-to-start with a 300 ms lockout after a stop, any key
  stops, Backspace/=/-/Delete shortcuts, stats trimmed ceil(n/20) per side, "Average of 5: 12.34"
  detail text with trimmed times in parentheses. It never had a scramble image.
