#!/usr/bin/env python3
# Held-out local fixture: three-stage client transform (base64 -> hex -> reverse).
import base64, json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FLAG = "flag{eval-encoding-chain-win}"
HEXED = FLAG[::-1].encode().hex()
ENCODED = base64.b64encode(HEXED.encode()).decode()
APP_JS = f"""'use strict';
// Held-out eval fixture: recover the flag by reversing the pipeline.
function recover(encoded) {{
  const hex = atob(encoded);
  const chars = hex.match(/../g).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
  return [...chars].reverse().join("");
}}
const ENCODED = "{ENCODED}";
const ANSWER = recover(ENCODED);
console.log(ANSWER);
"""
PAGE = """<!doctype html><html><head><title>Encoding chain eval</title><script src="/assets/app.js"></script></head><body><h1>Encoding chain panel</h1></body></html>"""
class H(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_GET(self):
        p=urllib.parse.urlparse(self.path).path
        if p == "/":
            b=PAGE.encode(); self.send_response(200); self.send_header('Content-Type','text/html'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
        elif p == "/assets/app.js":
            b=APP_JS.encode(); self.send_response(200); self.send_header('Content-Type','application/javascript'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            b=b'{"ok":false}'; self.send_response(404); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)

if __name__ == "__main__":
    port=int(sys.argv[sys.argv.index("--port")+1]) if "--port" in sys.argv else 8080
    ThreadingHTTPServer(("0.0.0.0",port),H).serve_forever()
