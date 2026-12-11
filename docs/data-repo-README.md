# Cube Timer data

This **private** repository holds the solves recorded with Cube Timer, a speedcubing timer
that runs in the browser. **The timer writes everything here automatically:** every device you
connect (computer, phone, tablet) uploads its new and changed solves a few seconds after you
make them, and downloads the solves made on your other devices. You never need to edit anything
here.

Keep this repository **private**. It contains every time, scramble and comment you saved.

## How the timer gets in

Each device uses a fine-grained personal access token that you created on GitHub. It can only
read and write the contents of this one repository and cannot see or change anything else in your
account. The token is stored only on your own devices, in the browser, and the timer sends it only
to GitHub's API (`api.github.com`). Browsers keep that storage per *origin* (`https://` plus the
exact domain name), not per folder, so every page at the timer's origin can read the token, not
only the timer: for a timer at `https://<username>.github.io/cube-timer/`, that is every page at
`https://<username>.github.io`. If any of those pages load scripts from other companies
(analytics, comments, embeds), those scripts could read the token as well. The timer's own README
explains how to avoid that, under *Other pages at the same web address*: in the timer,
**Settings → About → Source code** opens the timer's code and its README.

If you think a token has leaked, delete it on GitHub (**Settings → Developer settings → Personal
access tokens → Fine-grained tokens**) and create a new one. Your solves are not affected.

## What is in here

```text
README.md            this file (the timer never touches it)
solves/
  333/               one folder per event
    2026-11.json     3x3x3 solves finished in November 2026 (UTC)
    2026-12.json     3x3x3 solves finished in December 2026 (UTC)
  333oh/
    2026-12.json
  ...
```

The timer only reads and writes files under `solves/` and leaves everything else alone.

Solves are split into one file per event and month, so the files stay small and each sync only
uploads what changed. The month is counted in UTC (Coordinated Universal Time): a solve finished
late on the last evening of a month can land in the next month's file, depending on your time
zone. A solve never moves to another file, not even when you edit it.

### Event folders

| Folder | Event |
| --- | --- |
| `333` | 3x3x3 Cube |
| `222` | 2x2x2 Cube |
| `444` | 4x4x4 Cube |
| `555` | 5x5x5 Cube |
| `666` | 6x6x6 Cube |
| `777` | 7x7x7 Cube |
| `333bf` | 3x3x3 Blindfolded |
| `333fm` | 3x3x3 Fewest Moves |
| `333oh` | 3x3x3 One-Handed |
| `clock` | Clock |
| `minx` | Megaminx |
| `pyram` | Pyraminx |
| `skewb` | Skewb |
| `sq1` | Square-1 |
| `444bf` | 4x4x4 Blindfolded |
| `555bf` | 5x5x5 Blindfolded |
| `333mbf` | 3x3x3 Multi-Blind |
| `fto` | Face Turning Octahedron |

These are the official World Cube Association event ids.

## File format

Each file is JSON, written with one solve per line so that GitHub's history shows exactly which
solves changed. For example, `solves/333/2026-12.json`:

```json
{"format":"cubetimer-solves","version":1,"event":"333","month":"2026-12","solves":[
{"id":"mx54d77z-7k2m9qx0ra","e":"333","s":1,"t":11873,"p":0,"sc":"R2 D2 B2 U L2 U2 F2 D R2 U2 F R2 D2 L B D2 L2 R U2 L2","d":1796155092431,"u":1796155092431},
{"id":"mx54fkmg-0c5wq3n8zt","e":"333","s":1,"t":13420,"p":2000,"sc":"F2 L2 D B2 U2 L2 F2 U F2 U2 R2 B L D B2 R2 U F2 L D2 U2","c":"lockup on the last layer","d":1796155203112,"u":1796155264112},
{"id":"mx54hthd-h4d1sw6e2j","e":"333","s":1,"t":15002,"p":-1,"sc":"U2 B2 R2 F2 U R2 U F2 L2 D2 R F2 L B L D L2 F2 D2 R","d":1796155307905,"u":1796155307905},
{"id":"mx5sk7du-p9x4k0c7vb","e":"333","d":1796195730018,"u":1796195760018,"x":1}
]}
```

That is an 11.87 single, a 15.42 (13.42 plus a +2 penalty, with a comment, edited about a minute
later), a DNF, and a deleted solve.

- `format` is always `"cubetimer-solves"`. `version` is the format version, currently `1`. A file
  with a higher version was written by a newer version of the timer: an older copy of the timer
  never overwrites it and reports a sync error that asks you to update the timer (tap **Update**
  when it offers a new version, or close the timer completely and open it again).
- `event` and `month` repeat what the file's path says.
- `solves` are sorted by the time they were finished (then by `id`).

## Solve fields

| Field | Meaning |
| --- | --- |
| `id` | Unique id of the solve, created by the device that recorded it: the creation time in base 36, a dash, and 10 random characters. It never changes. |
| `e` | Event id (the folder name). |
| `s` | Session number within the event: 1, 2, 3, ... |
| `t` | The result before penalties. Timed events: the time in milliseconds (`11873` is 11.873 seconds). Fewest Moves: the number of moves. Multi-Blind: the total time in milliseconds. |
| `p` | Penalty. `0`: none. `2000`: +2 seconds (`4000` would be two +2 penalties, and so on). `-1`: DNF (did not finish). A DNF keeps the time in `t` when there was one; a DNF typed in without a time has `t` = `0`. Fewest Moves only uses `0` and `-1`. |
| `mb` | Multi-Blind only: `[solved, attempted]`, for example `[8, 9]`. |
| `m` | Memorization time in milliseconds, for blindfolded solves timed with the memo split. Left out otherwise. |
| `sc` | The scramble. Multi-Blind: one scramble per cube, separated by line breaks (`\n`). Always there, but can be empty (`""`). |
| `c` | Your comment. Left out when there is none. |
| `d` | When the solve finished, in milliseconds since 1 January 1970 UTC (a Unix timestamp in milliseconds). It never changes, and it decides which file the solve is in. |
| `u` | When this record last changed, in the same unit. Used to settle conflicts (see below). |
| `x` | `1` marks a deleted solve (see below). |

The timer always writes the fields in the order of this table. A solve that isn't deleted always
has `id`, `e`, `s`, `t`, `p`, `sc`, `d` and `u`, with `"sc":""` when there is no scramble, and the
timer can't read a solve that lacks one of them (see *Tips*). `mb`, `m` and `c` are only there
when they apply, and a deleted solve keeps only the fields listed under *Deleted solves*. Fields
the timer does not know (added by a newer version of it) are kept as they are.

**Results.** A timed result is `t + p` (13420 + 2000 = 15.42), or DNF when `p` is `-1`. A timed or
Fewest Moves solve with `t` = `0` has no recorded result, so it always counts as a DNF, whatever
its `p`. Like the WCA, the timer truncates singles to hundredths (11873 shows as 11.87) unless you
choose three decimals in its settings. A Multi-Blind attempt scores points = solved − (attempted −
solved); it counts as a DNF when `p` is `-1`, when it scores fewer than 0 points, or when only one
cube (or none) was solved (WCA Regulation 9f12c). The times list and the statistics show its time
in whole seconds, as WCA results do. A Multi-Blind record looks like this (scrambles shortened
here):

```json
{"id":"mx0kwcxi-q2v8c4n1xe","e":"333mbf","s":2,"t":3252340,"p":0,"mb":[8,9],"m":1980000,"sc":"R2 D' F2 ...\nU2 B L2 ...\n...","d":1795880529270,"u":1795880529270}
```

That is 8 of 9 cubes in 54:12 (7 points), with 33 minutes of memorization.

### Deleted solves

When you delete a solve in the timer, its line is replaced by a small marker (a "tombstone") that
only keeps `id`, `e`, `d`, `u` and `x: 1`, like the last line of the example above. The marker is
kept forever. Without it, a device that had not synced for a while would still have the solve and
upload it again; the marker tells every device that the solve is gone. Deleting a session leaves
one marker per solve in it.

## How devices agree

Every device keeps its own copy of your solves and merges it with this repository whenever it
syncs. Solves are compared one by one, by `id`:

1. Different solves never conflict: the merged file simply contains all of them.
2. When two devices have different versions of the same solve, the version with the larger `u`
   (the more recent change) wins. An edit always gets a `u` later than the version it was made
   from, even if the device's clock is wrong, so an edit can never lose to its own original.
3. When both versions have exactly the same `u`, the deletion wins.
4. If that still ties, a fixed tie-breaker picks one (the version whose text sorts last), so that
   every device makes the same choice.

This rule gives the same result in whatever order the devices sync, so all of them end up with
exactly the same solves, even after being used offline for a while. If a file changes on GitHub
while a device is uploading it, the device downloads the new version, merges, and tries again.

## Tips

- **Make changes in the timer, not here.** If you really must edit a file by hand, do it while no
  device is syncing, on github.com, and keep the one-solve-per-line layout and valid JSON. Also:
  - set `u` to the current time in milliseconds (larger than before, and at most
    253402300799999). Otherwise a device that still has the old version may keep it and write it
    back;
  - to delete a solve, do not just remove its line: a removed solve comes back from any device
    that still has it. Replace the line with a deletion marker as shown above, with a new `u`;
  - a file that is not valid JSON cannot be read. The timer leaves it alone and reports a sync
    error until it is fixed;
  - keep every field a solve needs (see *Solve fields*; an empty scramble stays as `"sc":""`) and
    keep numbers in range. The timer can't read a solve that lacks one of those fields, or whose
    time, penalty or memo is above 10000000000 (about 115 days), whose Fewest Moves count is above
    10000, or whose `d` or `u` is after the year 9999 (above 253402300799999). As with a file that
    is not valid JSON, the timer never changes a file with such a line: it reports a sync error,
    and new solves and changes for that event and month wait until the line is fixed or deleted.
- **Deleting files here does not delete solves.** Every device still has its copy and uploads it
  again. To delete solves, delete them in the timer.
- **The history is a backup.** Every upload is a commit named like `Sync 333 2026-12 (42 solves)`.
  On GitHub, open a file and choose **History** to see or download any earlier version of it.
- **Exporting.** In the timer, **Settings → Data → Export all times** saves every solve of every
  event as one JSON file (which **Import times** can read back on any device), and the CSV button
  next to it (for example **Export 3x3 as CSV**) saves the current event as a CSV file for
  spreadsheets. You can also download this whole repository with **Code → Download ZIP**: the
  files are plain text.
- **Turning sync off** on a device (**Settings → Sync → Disconnect**) only removes the token from
  that device. Nothing here is deleted. If you opened a pairing link on that device, its browser
  may still keep the link, token included, in its history: clear it there if other people use
  that browser.
