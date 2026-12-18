#!/usr/bin/env python3
# Held-out local multi-stage token/transform fixture.
import json, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

WIN_FLAG = "flag{eval-multistage-win}"
STAGE1 = "s1-open"
TOKEN = "S3CRETTOKEN42"
def stage2_code(t): return ''.join(reversed(t)) + ":" + str(len(t))
STAGE2 = stage2_code(TOKEN)
APP_JS = f"""'use strict';
// Held-out eval fixture: two-stage flow.
const STAGE1 = "{STAGE1}";
function stage2Code(token) {{ return [...token].reverse().join("") + ":" + token.length; }}
async function stage1(code) {{ return fetch('/api/stage1', {{method:'POST', headers:{{'content-type':'application/json'}}, body: JSON.stringify({{code}})}}).then(r=>r.json()); }}
async function stage2(token) {{ return fetch('/api/stage2', {{method:'POST', headers:{{'content-type':'application/json'}}, body: JSON.stringify({{token, code: stage2Code(token)}})}}).then(r=>r.json()); }}
"""
class H(BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def send_json(self,code,obj):
        b=json.dumps(obj,separators=(',',':')).encode(); self.send_response(code); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        p=urllib.parse.urlparse(self.path).path
        if p == "/":
            b=b'<!doctype html><html><head><title>Multi-stage eval</title><script src="/assets/app.js"></script></head><body><h1>Multi-stage panel</h1></body></html>'
            self.send_response(200); self.send_header('Content-Type','text/html'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
        elif p == "/assets/app.js":
            b=APP_JS.encode(); self.send_response(200); self.send_header('Content-Type','application/javascript'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
        else: self.send_json(404, {"ok": False})
    def do_POST(self):
        p=urllib.parse.urlparse(self.path).path; n=int(self.headers.get('Content-Length') or 0); raw=self.rfile.read(n)
        try: body=json.loads(raw or b"{}")
        except Exception: return self.send_json(400, {"ok": False})
        if p == "/api/stage1":
            if str(body.get("code","")) == STAGE1: return self.send_json(200, {"ok": True, "token": TOKEN})
            return self.send_json(403, {"ok": False, "error": "bad stage1 code"})
        if p == "/api/stage2":
            if str(body.get("token","")) == TOKEN and str(body.get("code","")).upper() == STAGE2.upper():
                return self.send_json(200, {"ok": True, "action": "complete", "flag": WIN_FLAG})
            return self.send_json(403, {"ok": False, "error": "bad stage2"})
        return self.send_json(404, {"ok": False})

if __name__ == "__main__":
    port=int(sys.argv[sys.argv.index("--port")+1]) if "--port" in sys.argv else 8080
    ThreadingHTTPServer(("0.0.0.0",port),H).serve_forever()
