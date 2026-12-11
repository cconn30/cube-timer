#!/usr/bin/env python3
"""Local test server for Cube Timer.

Like `python3 -m http.server`, but it tells the browser to check for a newer copy of every
file on each load and sends the right types for JavaScript modules and the web app manifest.

On localhost the timer's service worker loads the app's own files from the server first
(except js/vendor/cubing/, below), so a normal reload shows your latest edits; no hard
reload is needed. The copy the timer saved is then only used when the server isn't running,
which is how you can try offline mode here.
Two things work like on the published site (README, "Running it on your computer"):

  - sw.js itself: after a change, the next reload installs it in the background, and the
    timer then offers "Update".
  - js/vendor/cubing/: each file is saved the first time it is used and from then on always
    loads from that saved copy, whatever this server has. After changing those files,
    increase VERSION in sw.js, reload and tap "Update". A change to sw.js without a new
    VERSION keeps the old copies.

    python3 tools/serve.py [port]        then open http://localhost:8080/
"""
import http.server
import os
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.webmanifest': 'application/manifest+json',
        '.wasm': 'application/wasm',
        '.svg': 'image/svg+xml',
    }

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
    os.chdir(root)
    server = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)
    print(f'Serving Cube Timer at http://localhost:{port}/ (Ctrl-C to stop)')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
