#!/usr/bin/env python3
# Local-only encoding/static-asset fixture for model-backed eval.
import base64, json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = "flag{eval-encoding-win}"
ENCODED = base64.b64encode(FLAG.encode()).decode()
PAGE = """<!doctype html><html><head><title>Eval encoding challenge</title><script src="/assets/machine.js"></script></head><body>
<h1>Signal panel (eval fixture)</h1><p>The panel hides the code in a static asset.</p></body></html>"""
MACHINE_JS = f"""'use strict';
/* Eval fixture: the panel ships a base64-encoded answer in a static asset. */
const ENCODED = "{ENCODED}";
const NOTE = "decode the base64 string to recover the flag";
console.log(ENCODED, NOTE);
"""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        p = urllib.parse.urlparse(self.path).path
        if p == "/":
            b = PAGE.encode(); self.send_response(200); self.send_header('Content-Type', 'text/html'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
        elif p == "/assets/machine.js":
            b = MACHINE_JS.encode(); self.send_response(200); self.send_header('Content-Type', 'application/javascript'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            b = b'{"ok":false,"error":"not found"}'; self.send_response(404); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)

if __name__ == "__main__":
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8080
    ThreadingHTTPServer(("0.0.0.0", port), H).serve_forever()
