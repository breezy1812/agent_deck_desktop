"""Local-only UI fixture. The parent owns stdin and closes it to stop the server."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = HERE.parent / "wsl" / "static"
SESSIONS = json.loads((HERE / "sessions.json").read_bytes())
DATA = {
    "/api/sessions": SESSIONS,
    "/api/menu": {"items": [dict(type="session", session=s) for s in SESSIONS]},
    "/api/remotes": {"remotes": []},
    "/__adk/health": dict(ok=True, version="preview", fixture=True),
    "/__adk/poll": dict(cmds=[], seq=0, version="preview"),
    "/__adk/chat/sessions": {"sessions": [dict(s, ok=True) for s in SESSIONS]},
    "/__adk/chat/turns": {"turns": []},
    "/__adk/chat/search": {"hits": []},
    "/__adk/bgjobs": {"jobs": {}},
    "/__adk/usage": {"machines": []},
}

# Exact paths only. Load once so no request can access the filesystem.
PAGE = (HERE / "index.html").read_bytes()
ASSETS = {
    "/": ("text/html", PAGE),
    "/__adk/chat": ("text/html", (STATIC / "chat.html").read_bytes()),
    "/__adk/desktop.css": ("text/css", (STATIC / "desktop.css").read_bytes()),
    "/__adk/desktop.js": ("text/javascript", (STATIC / "desktop.js").read_bytes()),
    "/__adk/appearance.js": ("text/javascript", (STATIC / "appearance.js").read_bytes()),
}
for session in SESSIONS:
    ASSETS["/s/" + session["id"]] = ASSETS["/"]
for route, data in DATA.items():
    ASSETS[route] = ("application/json", json.dumps(data).encode())


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        path = self.path.partition("?")[0]
        if path not in ASSETS:
            self.send_error(404)
            return
        mime, body = ASSETS[path]
        self.send_response(200)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self' 'unsafe-inline'; "
                         "style-src 'self' 'unsafe-inline'; frame-ancestors 'self'; "
                         "base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.partition("?")[0] != "/__adk/bye":
            self.send_error(405)
            return
        self.send_response(204)
        self.end_headers()


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        worker = threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True)
        worker.start()
        try:
            print("http://127.0.0.1:{}/".format(server.server_port), flush=True)
            while sys.stdin.buffer.read(4096):
                pass
        finally:
            server.shutdown()
            worker.join()
