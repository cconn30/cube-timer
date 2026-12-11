# Known issues

Small problems found in the final review before 1.0.0. A second reviewer reproduced each one,
except #2, which only happens in a real browser and was confirmed by reading the code. None of
them loses or changes saved times. Each entry says what happens, then the fix the reviewers
checked.

## 1. Tapping Update with two timer windows visible moves the timer

**What happens:** window A runs the timer and window B, visible beside it, shows "Cube Timer is
open in another tab or window." Tapping **Update** in A makes B reload at once (on
`controllerchange`), while A waits for a calm moment before it reloads. B's new page queues
for the one-tab lock, gets it when A unloads, and A comes back showing the notice. One press of
**Use it here** in A brings the timer back. Only possible with two visible windows on a
computer.

**Fix** (`js/main.js`, `claimTab`): in `onNewVersion`, keep `stale = true` but drop the
immediate `location.reload()` for a visible tab (`onVisibility` still reloads a stale tab when
it is shown). In the lock callback of `request()`, right after `if (!lock) return
onUnavailable();`, add `if (mustReload()) { location.reload(); return new Promise(() => {}); }`
so a stale notice tab reloads only when the lock reaches it. Optionally, at the top of
`useHere`, `if (mustReload()) return location.reload();`.

## 2. An open timer never checks for a new version

**What happens:** the browser looks for a new `sw.js` only when the page is opened. A tab left
open, or an iPhone Home Screen app resumed from the background, does not show the **Update**
button after a release until it is reloaded or closed and opened again.

**Fix** (`js/main.js`, `registerServiceWorker`): keep the registration that `register()`
resolves with, and on `visibilitychange` to visible call `reg.update().catch(() => {})` if the
last check was more than about 30 minutes ago (optionally also hourly while visible). The
existing `updatefound` path then shows the toast.

## 3. Pressing New scramble twice while a slow scramble is generating

**What happens:** each press starts its own cubing.js call, and the single worker answers them
in order. The first result is thrown away as superseded and another prefetch is queued behind
it. For Fewest Moves (several seconds per scramble, more on a phone) the second request can hit
its 12 s timeout and show a random-move scramble with the "Random-move scramble (offline)"
note.

**Fix** (`js/main.js`, `requestScramble`): reuse a request that is still generating when the
new one is for the same event (and, for Multi-Blind, the same cube count): nobody has seen that
scramble yet. Keep `{ eventId, mbldCount, promise }` of the pending call; start a new
`scrambles.next()` only when there is none or it is for something else. (Alternative: ignore
New and Alt+N while the scramble is still generating, as Copy already does. Not inside
`actions.newScramble`, which a Multi-Blind count change also calls.)

## 4. Leaving an event while its scramble generates wastes work

**What happens:** switching events while a Fewest Moves or large Multi-Blind scramble is being
made lets that job finish, throws the result away, and then starts a whole new prefetch for the
event the user left. With 60 Multi-Blind cubes on a phone that is about 6 s of extra CPU, and
the next event's scramble can wait behind it.

**Fix** (`js/scramble.js` `next()`, with `js/main.js`): let `next()` take an `AbortSignal`. If
the caller aborted by the time the job finishes, keep the finished job as the event's
prefetched scramble (`this.#keep(job)`) and return a `'cancelled'` fallback that the caller
discards, instead of calling `#prefetchIfIdle`. In `requestScramble`, abort the previous call's
controller only when a new `scrambles.next()` call is actually started (not when #3 reuses a
pending one).

## 5. Importing a backup after deleting times says they were "already saved"

**What happens:** deleting solves (or a session) leaves tombstones that are newer than the
backup's copies, so importing the backup does not bring them back. That is by design, since
deletions win on every synced device, but the message reads "N skipped (N already saved)",
which is wrong for those records.

**Fix** (`js/store.js` `importSolves`, `js/ui/settings-dialog.js` `importFile` and
`importSummary`): after `#plan`, count incoming live records that lost to a stored tombstone
and return them as `deleted` (a subset of `skipped`). Report them apart, for example
"4 skipped (3 deleted on this device, so not restored; 1 already saved)". A "restore deleted
times" action would be a separate feature.

## 6. Sleep during inspection pauses the countdown

**What happens:** `performance.now()` stops while a phone sleeps or a laptop lid is closed. A
running solve is already corrected with the wall clock, but inspection is not: lock the phone 5
s into inspection, wake it 40 s later, and the countdown resumes at 10. A solve started then
escapes its +2/DNF.

**Fix** (`js/timer.js`): record the wall-clock start in `#startInspection`
(`this.#inspectionWall = this.#wallNow() - Math.max(0, this.#now() - at)`), add
`#inspectionAt(at)` that mirrors `#elapsedAt` (use the wall-clock time when it exceeds the
`performance.now()` time by more than `SLEEP_THRESHOLD_MS`), and use it in
`inspectionElapsed()` and for the start penalty in `#start()`. Add a timer test for sleep
during inspection.

## 7. Inspection alerts keep the audio system running

**What happens:** the first press with inspection alerts on creates and resumes an
`AudioContext` that is never suspended, so it renders silence for the rest of the session (a
small, steady battery cost on phones). In voice mode the context is created but never used.

**Fix** (`js/audio.js`, `js/ui/timer-view.js`): in `unlock(mode)`, wake the context only when
beeps can play (`mode === 'beep'`, or voice mode without speech synthesis), and pass the alert
setting from `timer-view.js`. Add `sleep()`, which calls `cancel()` and then always
`context.suspend()` (not only when it is running), and call it instead of `cancel()` when a
solve starts, when the timer goes idle and in `destroy()`. Do not suspend inside `cancel()`,
which `schedule()` calls first.
