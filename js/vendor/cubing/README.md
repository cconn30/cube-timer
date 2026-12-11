# cubing.js (vendored)

This folder is an unmodified copy of the browser build of **cubing.js 0.66.1**, the library
that generates the scrambles and draws the scramble pictures.

- Project and source code: https://github.com/cubing/cubing.js
- Copied from: https://cdn.cubing.net/v0/js/ (the official CDN build, which pins `cubing` 0.66.1)
- License: cubing.js is dual-licensed under the Mozilla Public License 2.0 (MPL-2.0) or the
  GNU General Public License 3.0 or later, at your option. This app uses it under the MPL-2.0.
  Full license texts: https://github.com/cubing/cubing.js/blob/main/LICENSE.md
- Bundled third-party code keeps its own license comments inside the files
  (for example Comlink, Apache-2.0, in `chunks/chunk-ZAI2CRPA.js`; three.js, MIT, in the 3D chunk).

Only the files reachable from four entry modules are included:
`cubing/scramble.js`, `cubing/search.js`, `cubing/puzzles.js` and `cubing/twisty.js`.
The CDN serves those four without a file extension; they are saved here with `.js` so that
GitHub Pages sends them with a JavaScript content type. Nothing else was changed.

Why a copy instead of loading the CDN at runtime: the CDN updates `/v0/` in place (there are no
versioned URLs), so a copy keeps the timer from changing or breaking unexpectedly, and lets the
app work offline after the first visit.

To update to a newer cubing.js build, run `node tools/vendor-cubing.mjs` from the project root,
then test every event's scramble and picture before publishing.
