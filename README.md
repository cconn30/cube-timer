# Cube Timer

A fast, minimal speedcubing timer in the spirit of qqtimer, for your computer and your phone. It
runs in the browser, keeps a separate log for every WCA event, calculates averages the way the WCA
does, shows a picture of each scramble (which you can hide), lets you pick your own colors (white
on black by default), works offline, and can keep your times in sync between all your devices
through a private GitHub repository that only you can see.

There is nothing to install and no account to create. Open the site and start solving.

## Features

- **Every WCA event**: all 17 current events plus Face Turning Octahedron (official from
  2 January 2027), each with its own log and statistics.
- **Official-style scrambles** for every event, generated on your device by cubing.js, with a
  built-in backup generator if that ever fails.
- **Scramble picture** of the scrambled puzzle, which you can hide with one tap.
- **Timing like a stackmat**: hold, wait for green, release to start, any key or tap to stop.
- **WCA inspection** (optional) with 8 and 12 second alerts (beep or voice) and automatic +2 / DNF.
- **Sessions** for each event, and a view of all sessions together.
- **Penalties** (+2, DNF), **comments**, and deleting, for the last solve or any solve in the list.
- **Statistics**: best and current single, mean of 3, average of 5, 12, 50, 100 and 1000 (every
  event but Multi-Blind), mean, standard deviation, success rate for blindfolded events, and points
  for Multi-Blind. Every average is always listed; until you have enough solves it says how many
  more you need.
- **Choose your two averages** for the times list, the line under the timer and the chart, for
  each event.
- **Sort the times list** by date, by fastest time, or by one of your two averages.
- **Click an average in the list** to see the solves in it, how spread out they are, and where
  they are on the chart.
- **Personal best** messages when you beat your single or one of your averages.
- **Chart** of your singles and averages over time: point at it to see a solve, turn each line on
  or off.
- **Explore view**: a big chart you can zoom into, how your times are spread out, and a list of
  every personal record you set.
- **Typing mode** to enter times from another timer; Fewest Moves results are always typed.
- **Blindfolded extras**: an optional memo split, and Multi-Blind with a numbered scramble for
  each of 2 to 200 cubes.
- **Colors and fonts**: nine color presets, your own colors for everything, five timer fonts,
  adjustable timer and scramble sizes.
- **Focus mode** hides everything but the timer while you solve, and the screen stays on while you
  practice.
- **Export and import** (JSON for backups, CSV for spreadsheets).
- **Works offline** and installs on a phone's home screen like an app.
- **Private sync** between all your devices through your own private GitHub repository.

## Using the timer

### Start and stop

**Keyboard:** hold the space bar. With the default colors the time turns red while you hold, then
green when it is ready (after 0.3 seconds, adjustable). Let go to start. Press any key to stop.

**Phone or tablet:** touch and hold anywhere in the timer area (not on a button) until the time
turns green, then lift your finger to start. Touch anywhere on the screen to stop.

**Mouse:** press and hold the mouse button on the timer area, release to start, click to stop.

A new scramble appears as soon as a solve is saved. The hold time is under **Settings → Timer →
Hold to start** (Instant, 0.3 s, 0.55 s or 1 s).

### Inspection

Turn on **Settings → Timer → WCA inspection** to get the 15-second inspection of WCA competitions:

1. Press and release the space bar (or tap the timer) to start the countdown.
2. Inspect the puzzle. You hear an alert at 8 and at 12 seconds (choose beep, voice or off under
   **Settings → Timer → Inspection alerts**).
3. Hold the space bar (or touch) until the time turns green, then let go to start the solve.

Starting at 15 seconds or later adds a +2 penalty; at 17 seconds or later the solve is a DNF, as in
the WCA regulations. To cancel the inspection, press **Esc**, or tap **Cancel** in the top right
corner of the screen. If you are already holding the timer, tap Cancel with your other hand.
Inspection is never used for blindfolded events, Fewest Moves or Multi-Blind.

No sound on an iPhone? Check that Silent mode is off and the volume is up: the beeps follow the
silent switch.

### Events and sessions

Choose the event in the menu at the top left. Every event has its own times, statistics and
scrambles.

Each event can have several **sessions**, for example one per day or one per goal. The session menu
next to the event shows each session with its number of solves. The **+** button starts a new
session; it appears on your other devices once it has its first solve. Choose **All sessions** to
see the times and statistics of every session together. To delete a session, choose it and use
the **Delete session** button under **Settings → Data** (it shows the session's number), or press
**Shift+Delete** (on a Mac **fn+Shift+delete**; see *Keyboard shortcuts*); the timer asks first.

### Penalties, comments and deleting

Under the timer, the bar for the last solve has **OK**, **+2** and **DNF** buttons, a comment
button, and a delete button. The bar appears when you finish a solve (or type one in) and stays
while that solve is the one on screen. It hides when you switch to another event or session, or
when a newer solve arrives from another device. For a DNF typed without a time, **OK** and **+2**
are turned off, and a short note says why. You can also click any solve in the times list to open
it: there you can change the penalty, write a comment, copy the scramble, or delete the solve.
Deleting always asks first.

### Typing in times

To enter times from another timer (a stackmat, for example), choose **Settings → Timer → Enter
times with → Type in times**, then type each result and press **Enter**:

| You type | Saved as |
| --- | --- |
| `1234` | 12.34 (digits only are read from the right: `10234` is 1:02.34, `12` is 0.12, `5` is 0.05) |
| `12.34`, `1:02.34`, `1:02`, `1:02:03.45` | the time as written (`1:02` is 1:02.00) |
| `14.34+` | 12.34 with a +2 penalty (type the final time, including the +2, then `+`) |
| `DNF` | a DNF without a time (it always stays a DNF, since there is no time to fall back to) |
| `DNF(12.34)` | a DNF that keeps its time |

Fewest Moves is always typed: enter the number of moves (1 to 80) or `DNF`. For Multi-Blind, type
cubes solved, a slash, cubes attempted and the time, for example `8/9 54:12`.

### Blindfolded events and Multi-Blind

Blindfolded solves include memorization in the time, so there is no inspection. Turn on
**Settings → Timer → Memo split for blindfolded events** to record your memorization time: the
first press marks the end of memorization, the second stops the timer.

For **Multi-Blind**, set the number of cubes (2 to 200) with the **Cubes** control next to the
scramble; you get one numbered scramble per cube. Start and stop as usual. When you stop, the timer
asks how many cubes you solved, and shows the result like `8/9 54:12`.

### The scramble and its picture

The scramble is shown above the timer (Megaminx line by line, Multi-Blind as a numbered list). The
buttons next to it give you a **new scramble**, **copy** the scramble, and **show or hide the
picture**.

**Hiding the scramble picture.** Any of these hides it:

- the **eye** button next to the scramble;
- the small **hide** button on the picture itself;
- the **Show scramble picture** switch under **Settings → Appearance**.

The choice is remembered on this device and applies to every event. A hidden picture is not drawn
at all, which also saves battery. Bring it back with the same eye button or switch. Multi-Blind
never shows a picture.

### Times, statistics and the chart

The **times list** shows your solves newest first, with two running averages next to each one
(average of 5 and 12 for most events, mean of 3 and average of 5 for the others). Personal bests
are marked: a solve is marked when it beat all your earlier singles of that event, in any session,
so the marks are the same whichever session you are looking at. Your first result that isn't a
DNF only sets the record, so it is never marked. On a phone, the **Times** and **Stats** tabs at
the bottom show them full screen.

- **Choose the two averages** with the menus at the top of the two columns (mean of 3, or average
  of 5, 12, 50, 100 or 1000). Picking the one the other column shows swaps the two. Your choice is
  remembered for each event on this device, and the line under the timer and the chart use the
  same two.
- **Click an average** in the list to see the solves in it. Click the time to see the solve.
- **Sort the list** with the menu above it (it says **Newest first**): oldest first, fastest
  first, or best average first. DNFs and solves without an average yet go to the end. The list
  goes back to newest first when you reload the page or change the event or session.

The **statistics** table lists the single and every average: mean of 3, average of 5, 12, 50,
100 and 1000. Until you have enough solves for one, it shows how many more you need (for example
**63 more**). Below it are your number of solves, DNFs, mean and standard deviation. **Click any
number** to see the solves in it, with their scrambles. That window also shows the best and worst
result and the standard deviation, says which results don't count, and lets you copy the solves
as text or **Show on chart** (in Explore). Averages follow the WCA rules: an average of 5 drops the
best and worst result (with two DNFs it is a DNF), means of 3 drop nothing (any DNF makes them a
DNF), and longer averages drop 5% (rounded up) at each end. Singles are truncated to hundredths
and averages rounded, as the WCA does.

The **chart** under the statistics shows your singles as dots and your two averages as lines, each
average in its own color. Point at the chart to see the times of a solve; point at a number in the
statistics or the times list and the chart marks the solves it is made of. The buttons under the
chart turn the dots and each line on or off (remembered for each event on this device). Click the
chart to open that solve in Explore.

### Explore

The **Explore** button next to the **Statistics** title, or a click on the chart, opens a big view
of the current event's times. It has three tabs:

- **Progress**: a large chart. Drag across it with the mouse to zoom in on those solves. On a
  trackpad, pinch to zoom and swipe sideways to move along. **Reset zoom** shows everything again.
  The buttons above the chart show all your solves or only the last 1,000, 100 or 50. The line
  under them gives the number of solves, the best, mean, median and standard deviation. Click a
  point to see that solve and its averages next to the chart, and click those to open them.
- **Distribution**: how your times are spread out. Each bar is a time range (for example 14.00 to
  14.49 seconds), and its height is how many solves fell in it. Point at a bar to see its numbers,
  or press **Table** to see them as a table.
- **Records**: every time you set a new personal best, newest first, for your single or any
  average. Pick which with the buttons at the top. Click a record to see its solves.

The switch next to the tabs picks the current session or **All sessions**. Esc closes Explore; if
a solve is picked on the chart, the first Esc only lets go of it. Multi-Blind has no Explore view.

### Colors and display

Under **Settings → Appearance** you find nine color presets (Black is the default), your own colors
for the background, text, accent, timer digits, and the holding, ready and inspection states, five
timer fonts, and sliders for the timer and scramble sizes. Picking a color preset also sets the
timer digits back to that preset's text color. **Reset appearance** brings back the defaults. In
the app on an iPhone or iPad Home Screen, the clock and battery at the top use light text on dark
themes and dark text on light ones. After switching between a dark and a light theme, close and
reopen the app to update them.

Under **Settings → Timer** you can also choose what the timer shows while running (the full time,
whole seconds, or just "solving"), two or three decimals, **Hide everything while solving** (focus
mode) and **Keep screen awake**. Both are on by default. To save battery, Keep screen awake lets the
screen turn off again after a few minutes without a tap or key press. In an app added to an
iPhone's Home Screen it needs iOS 18.4 or later.

Settings belong to each device; only the solves are synced.

### Keyboard shortcuts

Space and Esc control the timer. The other shortcuts work when no dialog is open, you are not
typing in a field, and no inspection or solve is under way. The keys for a solve act on the solve
shown on the timer: the newest one in the current session, or in all sessions when the session
menu shows **All sessions**.

**On a Mac**, Alt is the Option key, and the key labelled **delete** is Backspace: it turns DNF on
or off straight away, with or without Shift, and never deletes anything. Delete is **fn+delete**.

| Keys | Action |
| --- | --- |
| Space | hold to get ready, release to start; any key stops |
| Esc | cancel inspection |
| Alt+1, Alt+2, Alt+3 | solve on screen: OK, +2, DNF |
| Backspace (on a Mac: delete) | solve on screen: DNF on or off |
| = (or +) | solve on screen: +2 on or off |
| - | solve on screen: remove the penalty |
| Delete or Alt+Z (on a Mac: fn+delete or Option+Z) | delete the solve on screen (asks first) |
| Shift+Delete (on a Mac: fn+Shift+delete) | delete the current session (asks first) |
| Alt+N | new scramble |

A DNF typed in without a time stays a DNF: **OK**, **+2** and turning DNF off are refused with a
short note.

The shortcuts and the space bar still work after you click a button, a menu or the chart in the
side panel: like in qqtimer, the space bar always works the timer.

**Charts:** press Tab until the chart has a ring around it. Left and Right then move from solve to
solve (with Shift, 10 at a time), and Home and End go to the first and the last. Enter opens
Explore from the small chart, or opens the solve from the big Explore chart. In Explore, + and -
zoom in and out, 0 shows every solve again, and Esc first lets go of the picked solve. On the small
chart these keys do nothing while it shows its cursor, so they cannot change a penalty by mistake;
after your next solve, or a click somewhere else, they work as shortcuts again.

### One tab at a time

The timer runs in one tab or window at a time, so two copies never overwrite each other's times or
settings. In Chrome and Edge, and on Android, an installed app and a browser tab of the same site
count as one. If the timer is already open somewhere else, a new tab shows **Cube Timer is open in
another tab or window.** Close the other one and this tab starts by itself, or press **Use it
here** to move the timer to this tab. The other one then reloads and shows the same message;
anything it had not saved yet, such as a Multi-Blind result still waiting for **Save**, is lost.

If you tap **Update** in the tab that runs the timer, a tab that shows this message reloads into
the new version too. But if you opened a pairing link in the tab with the message, that tab keeps
the link instead, asks about it once the timer runs there, and reloads afterwards.

On iPhone and iPad the Home Screen app keeps its own storage, apart from Safari, and so does the
app added to the Dock on a Mac. So the app and a Safari tab don't count as one: both can be open
at the same time, each with its own times, settings and sync connection.

### Backups

**Settings → Data** shows how many solves you have per event and lets you **Export all times** (one
JSON file with every solve of every event), export the current event as a CSV file for spreadsheets
(for example **Export 3x3 as CSV**), and **Import times** from a JSON export. Importing merges: new
solves are added and nothing newer is overwritten.

Browsers may clear a website's saved data when the device runs low on space, and Safari clears it
after 7 days without a visit unless the timer is on your Home Screen. **Settings → Data → Ask the
browser to keep them** asks the browser not to (an installed app asks by itself). Turning on sync,
or exporting now and then, keeps a copy that never depends on one browser.

## Sync between your devices

### How it works

Your times are always saved on the device first, so the timer works without a connection. When you
connect sync, each device also uploads its solves to a **private GitHub repository that you own**
and downloads the solves from your other devices, so the same log is on your computer, your phone
and your tablet.

- Uploads happen a few seconds after you finish a solve, never while the timer is running.
- The timer checks for solves from your other devices when you open it or come back to it, and
  every 90 seconds while it is on screen.
- If two devices change the same solve, the most recent change wins, and deleted solves stay
  deleted. Devices that were offline catch up the next time they are online.
- The repository holds one small file per event and month. You never need to look at it, but
  you can: its README explains the format.

### Set it up (once)

You need a free GitHub account.

1. **Create the private data repository.** On github.com, click **+** (top right) → **New
   repository**. Give it a name such as `cube-times`, choose **Private**, turn on **Add a README**,
   and click **Create repository**. Optionally, replace that README's text with
   [docs/data-repo-README.md](docs/data-repo-README.md) from this site so the data explains itself.
2. **Create a token for the timer.** In the timer, open **Settings** (the gear) → **Sync** →
   **Create a token on GitHub**. This opens GitHub's page for a new fine-grained personal access
   token, already filled in with the name "Cube Timer sync", the **Contents: Read and write**
   permission and no expiration date. On that page:
   - **Resource owner**: your account.
   - **Repository access**: choose **Only select repositories** and pick your data repository
     (GitHub cannot pre-select it).
   - **Permissions**: check that **Contents: Read and write** is listed. GitHub adds **Metadata:
     Read-only** by itself; that is required and harmless.
   - **Expiration**: "No expiration" is pre-selected so sync never stops. The token can only touch
     that one repository. You may pick a date instead; see below for what to do when it expires.
   - Click **Generate token** and copy the token (it starts with `github_pat_`). GitHub shows it
     only once.

   Without the button: on github.com click your picture → **Settings** → **Developer settings** →
   **Personal access tokens** → **Fine-grained tokens** → **Generate new token**, and make the same
   choices.
3. **Connect.** Back in **Settings → Sync**, enter the repository as `your-github-name/cube-times`,
   paste the token, and click **Connect**. The timer checks that it can reach the repository (and
   warns you if the repository is public), then uploads your times. If your browser or password
   manager offers to save the token, let it: that makes adding devices easy.

### Add your other devices

Do one of these on each device:

- **Scan the pairing QR code.** On a device that is already connected, open **Settings → Sync →
  Add another device**. Scan the QR code with the new device's camera, open the link, and confirm
  **Connect**. You can also copy the link and open it on the other device. If the timer is already
  open there in a browser tab, you can paste the link into that tab's address bar.

  Before it connects, the timer names the repository and says that every time on this device will
  be uploaded to it, so only open pairing links you made on one of your own devices. It warns you
  if the repository is public, and asks once more, in red, before it replaces a connection to a
  different repository. If GitHub can't be reached, press **Try again**: you don't need to open
  the link again. These questions never interrupt a solve: they wait until it is done. One link at
  a time: if you open another link while one is being set up, the timer asks you to finish the
  first one and then open the new one again. If the link opens in a new tab that says the timer is
  open in another tab or window, press **Use it here** and the timer asks about the link.
- **Type it in.** Open **Settings → Sync** on the new device and enter the repository name and the
  token, for example from your password manager.

The QR code and the link contain your token. Anyone who has them can read and change your times,
so treat them like a password and do not share screenshots of them. The device that opens the link
may keep it in its browser history; see *Where your token is kept*.

**iPhone, iPad and Mac:** the timer on your Home Screen, or in the Dock on a Mac, keeps its own
storage, separate from Safari, and a scanned QR code opens in the browser, so it connects the
browser, not the app. If you use the Home Screen or Dock app, connect inside it: open it, go to
**Settings → Sync** and enter the repository and token there.

### Where your token is kept

The token is stored in the browser storage of each device you connect. The timer sends it only to
GitHub's API (`api.github.com`) and never puts it in exports. A token made as described above is
limited to your data repository and its contents, so it cannot be used for anything else in your
GitHub account.

**Other pages at the same web address.** Browsers keep a website's storage per web address (its
*origin*: `https://` plus the domain name), not per folder, and every page served from that origin
can read it, token included. So if the timer runs at `https://example.com/cube-timer/` and your
main site at `https://example.com/` (or another of your project sites there) loads scripts from
other companies, such as analytics, embeds or comments, those scripts could read the token too.
The same goes for `https://<username>.github.io/cube-timer/`: it shares its origin with every other
page of yours at `https://<username>.github.io`. To keep the token away from such scripts, serve the
timer from its own subdomain, for example `timer.example.com`; see *Custom domain* under
*Publishing and updating the site*.

**Pairing links.** In a pairing link the token sits after the `#`, a part of the address that
browsers never send to any server, and the timer removes it from the address bar as soon as the
page opens, or the moment the link is pasted into a tab where the timer is already open. Until the
connection is saved, the token is kept only in the page's memory. The browser may still keep the
visited link in its history, including history it syncs to your other devices, and **Disconnect**
does not remove it from there. If other people use that browser profile, clear the link from its
history afterwards, or type the token by hand instead of using the link.

### When the token expires or stops working

The sync indicator at the top changes to **Fix sync** and **Settings → Sync** says what is wrong.
This happens when a token with an expiration date expires (GitHub emails you before that), when it
was deleted, or when it no longer has access to the data repository. To fix it:

1. Create a new token as in step 2 above. You can also open the old token on GitHub and choose
   **Regenerate token**.
2. On each device, enter the new token in **Settings → Sync** (press **Use a new token**), or pair
   it again with the QR code from a device that already has the new token.

Nothing is lost in the meantime: every device keeps its times and uploads them as soon as sync works
again.

### The sync indicator

| Shows | Meaning |
| --- | --- |
| Synced | everything is uploaded and up to date |
| Waiting | new changes will be uploaded in a moment |
| Syncing | talking to GitHub right now |
| Offline | no connection; the timer catches up when you are back online |
| Sync error | a problem the timer keeps trying again by itself; **Settings → Sync** says if you need to do something |
| Fix sync | the timer needs you, usually a new token |
| Sync off | sync is not set up on this device |

Click it to open **Settings → Sync**, where **Sync now** syncs immediately. **Disconnect** removes
the token from the timer on this device (a pairing link opened there may still be in the browser's
history); your times stay on the device and in the repository.

## Privacy

- No ads, no analytics, no cookies, no tracking, and no account with this site.
- Your times are stored in your browser on each device. If you connect sync, they are also stored
  in your own private GitHub repository. GitHub's API is the only other server the timer ever
  talks to, and only for sync.
- Everything the timer needs, including the scramble program, is served from this site itself.
  The site is hosted on GitHub Pages, which, like any web host, sees ordinary page requests such
  as your IP address.
- Use a token limited to your data repository with only the Contents permission, as described
  above. Then even a leaked token could not touch anything else.
- Clearing your browser's website data deletes the times stored on that device (synced times are
  safe in your repository). Safari can remove the data of websites you have not opened for a
  while. Using the timer from the Home Screen and turning on sync, or exporting a backup now and
  then, keeps your times safe.

## Offline use and installing it as an app

After your first visit, the timer is saved on your device. From then on it always opens from that
saved copy, online or offline, so it starts quickly and all of its files come from the same
version.

When a new version has been published, the timer notices the next time you open it online, saves
the new version in the background and then shows **A new version of the timer is ready.** Tap
**Update** to switch. The page then reloads at the next quiet moment: no inspection or solve under
way, no solve being saved, no window (such as the Multi-Blind result) open, and no pairing link
waiting for your answer or being checked with GitHub. If you leave the message alone, the new
version takes over the next time you open the timer after closing all of its tabs or windows (on a
phone, close the app in the app switcher). A plain reload is not enough: it opens the same saved
version again.

The scramble program and the pictures for an event are saved the first time you use that event
online, so open the timer once more while online after the first visit and try the events you care
about. Until then, offline scrambles come from the timer's built-in generator: fine for practice,
but random moves rather than the official random-state kind.

To install it like an app:

- **iPhone and iPad (Safari):** tap the **Share** button → **Add to Home Screen** → **Add**.
- **Android (Chrome):** tap the **⋮** menu → **Add to Home screen** or **Install app**.
- **Computer (Chrome or Edge):** click the install icon at the right end of the address bar, or
  use the browser menu's install option.
- **Mac (Safari on macOS Sonoma or later):** **File** → **Add to Dock**.

The installed app opens without the browser's address bar: full screen on a phone or tablet, in
its own window on a computer.

The app you add from Safari (Home Screen on iPhone and iPad, Dock on a Mac) keeps its own storage,
apart from Safari, so it starts without the times and the sync connection you have in Safari.
Connect sync inside the app (see *Add your other devices*), or export your times in Safari and
import them in the app. An app installed on Android, or from Chrome or Edge on a computer, shares
its storage with the browser.

## Publishing and updating the site

The site is plain files that GitHub Pages publishes as they are; there is no build step. The empty
`.nojekyll` file turns off GitHub's Jekyll processing, so every file is published unchanged.

**Publishing.** In this repository on GitHub: **Settings → Pages → Build and deployment → Source:
Deploy from a branch**, branch **main**, folder **/ (root)**, **Save**. On free GitHub plans the
site's repository must be public; your times live in the separate private data repository.

**Custom domain.** Enter your domain under **Settings → Pages → Custom domain**, follow GitHub's DNS
instructions, and tick **Enforce HTTPS**: offline use and sync only work over HTTPS. GitHub keeps
the domain in a file named `CNAME` in this repository, so do not delete that file. A domain set on
your `<username>.github.io` repository also applies to your other repositories' sites, which then
appear as `https://your-domain/<repository-name>/`. The timer works both at the root of a domain
and in such a folder.

In such a folder the timer shares its browser storage, sync token included, with every other page
of that domain (see *Where your token is kept*). If those pages load scripts from other companies,
give the timer its own subdomain instead, best before you start using it: in this repository,
enter for example `timer.example.com` under **Settings → Pages → Custom domain**, and at your DNS
provider add a `CNAME` record for `timer` that points to `<username>.github.io`. The timer then
runs at `https://timer.example.com/`.

**Moving a timer you already use.** The new address starts with empty browser storage. The old
address keeps the token, and on every device that used it, the copy saved there keeps opening at
the old address without ever updating again. So before you switch, do this on each device that
used the old address:

1. Open the timer and wait until the sync indicator shows **Synced**. Without sync, use
   **Settings → Data → Export all times** instead.
2. In **Settings → Sync**, click **Disconnect**, so the old address no longer holds the token.
3. Remove the timer from the Home Screen (or uninstall the app), then delete the old domain's
   website data (`example.com` here) in the browser's settings. That removes the saved copy, and
   the token too if it is still there.

Then set up the subdomain as above, open it on each device and connect sync again: your times come
back from your data repository. Without sync, import your export there.

**Your settings.** In `js/config.js`, `DEFAULT_DATA_REPO` pre-fills the Sync form with your data
repository (for example `"your-github-name/cube-times"`), and `SOURCE_REPO_URL` adds a link to this
repository under **Settings → About**.

**Releasing a change.** Edit the files, then increase `VERSION` near the top of `sw.js` (for example
from `1.0.0` to `1.0.1`) and `APP_VERSION` in `js/config.js` the same way, and push to **main**.
GitHub Pages publishes within a minute or two. The next time a device opens the timer online, it
downloads the new version in the background and offers the **Update** button described under
*Offline use* above.

**Every release must bump `VERSION` in `sw.js`** (and `APP_VERSION` with it), even when only
`js/vendor/cubing/` changed. Devices only look for new files when `sw.js` changes; without a new
`VERSION` they keep opening the copy they already saved and never see your change.

If you add a file that the page loads, also add it to the `APP_SHELL` list in `sw.js` (except in
`js/vendor/cubing/`: the timer saves each of those files the first time it is used). A file
missing from that list isn't part of the saved copy, so it is downloaded on every visit: without a
connection the timer may not start at all (one missing module stops the whole app), and after a
later release that file can be newer than the rest of the timer. `npm test` checks that
`APP_SHELL` lists every file that `index.html` and the manifest link to and every module the
JavaScript imports. It doesn't read the CSS or look for other ways of loading a file, such as
`fetch()`: add those files yourself, for example a font or an image used from a stylesheet.

**Icons.** `node tools/make-icons.mjs` redraws every file in `icons/`.

## Running it on your computer

From this folder, start a small web server:

```sh
python3 -m http.server 8080
```

and open <http://localhost:8080> (`npm run serve` does the same). Opening `index.html` straight
from the disk does not work, because browsers only run the app's modules from a web server.

On `localhost` the timer loads its own files from the server first (except `js/vendor/cubing/`,
see below), so a normal reload shows your latest edits, and another project you serve at the same
address later gets its own files. The copy the timer saved is then only used when the server isn't
running, which is how you can try offline mode here. (The published site works the other way
round: it always opens from the saved copy and updates through **Update**.) Two things work like
on the published site, here too:

- **`sw.js` itself.** After you change it, the next reload installs it in the background, and the
  timer then offers **Update**.
- **`js/vendor/cubing/`.** Each of these files is saved the first time it is used, and from then on
  it always loads from that saved copy, whatever the server has. After you change them (for
  example with `tools/vendor-cubing.mjs`), increase `VERSION` in `sw.js`, reload, and tap
  **Update**: the new version downloads them again. A change to `sw.js` without a new `VERSION`
  keeps the old copies. Deleting the browser's website data for `localhost` works too, but it also
  deletes the times and settings saved there.

## Running the tests

The tests need [Node.js](https://nodejs.org/) 22 or newer and nothing else:

```sh
npm test
```

This runs every file in `tests/` with Node's built-in test runner. To run one file:
`node --test tests/stats.test.mjs`.

## Files

| Path | What it is |
| --- | --- |
| `index.html` | the page: layout, app metadata and security policy |
| `manifest.webmanifest` | app name, colors and icons for installing |
| `sw.js` | service worker: the offline copy of the app |
| `.nojekyll` | tells GitHub Pages to publish the files unchanged |
| `css/` | styles: `base.css` (colors, layout, shared parts), `timer.css`, `scramble.css`, `panels.css`, `chart.css`, `explore.css`, `settings.css` |
| `js/main.js` | starts the app and connects all the parts |
| `js/boot-theme.js` | applies your colors before the page appears, so there is no flash |
| `js/config.js` | settings for publishing: your data repository, version, source link |
| `js/events.js` | the events and their rules |
| `js/settings.js` | settings, color presets and themes |
| `js/store.js` | saves solves in the browser (IndexedDB) |
| `js/stats.js` | averages and statistics, following the WCA rules |
| `js/timer.js`, `js/timer-input.js` | the timer and its keyboard, touch and mouse controls |
| `js/audio.js`, `js/wakelock.js` | inspection alerts and keeping the screen awake |
| `js/scramble.js`, `js/scramble-fallback.js` | scrambles from cubing.js, and the built-in backup generator |
| `js/pairing.js` | pairing links for adding devices |
| `js/data-io.js` | export and import |
| `js/sync/` | sync: `merge.js` (file format and merge rule), `github.js` (talks to GitHub), `sync.js` (when and what to sync) |
| `js/ui/` | the screens and dialogs: header, tab bar, timer, scramble, statistics, charts and their colors, times list, the Explore view and its histogram, solve and average dialogs, settings, plus shared dialogs, messages and icons |
| `js/util/` | small helpers: time formatting, page elements, events, ids, base64url |
| `js/vendor/cubing/` | a copy of cubing.js 0.66.1 (scrambles and scramble pictures), made by `tools/vendor-cubing.mjs` |
| `js/vendor/qrcode.js` | QR code generator for pairing devices |
| `icons/` | app icons, made by `tools/make-icons.mjs` |
| `tools/` | `make-icons.mjs` draws the icons; `vendor-cubing.mjs` copies cubing.js into `js/vendor/cubing/`; `serve.py` is the local web server of `npm run serve` |
| `tests/` | automated tests (`npm test`) |
| `docs/DESIGN.md` | the technical design |
| `docs/data-repo-README.md` | README for your private data repository |
| `docs/known-issues.md` | small known problems and their planned fixes |
| `package.json` | project information and the `npm test` command |

## Credits

- **cubing.js** by Lucas Garron and contributors generates the scrambles and draws the scramble
  pictures. A copy of version 0.66.1, originally published at cdn.cubing.net, is included in
  `js/vendor/cubing/` under its own license (MPL-2.0 or GPL-3.0-or-later).
  Source: <https://github.com/cubing/cubing.js>
- **qrcode-generator** by Kazuhiko Arase (MIT License) draws the pairing QR codes
  (`js/vendor/qrcode.js`). Source: <https://github.com/kazuhikoarase/qrcode-generator>
- The settings icon comes from **Feather Icons** by Cole Bemis (MIT License).
- Inspired by qqtimer and csTimer. Event names and rules are those of the World Cube Association;
  this project is not affiliated with the WCA.

## License

Cube Timer is released under the MIT License (see [LICENSE](LICENSE)). The third-party code
listed above keeps its own license.

<details>
<summary>MIT License</summary>

Copyright (c) 2026 Cube Timer contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

</details>
