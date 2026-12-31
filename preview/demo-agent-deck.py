#!/usr/bin/env python3
"""Stand-in for agent-deck inside WSL, used by Preview.cmd --wsl. No real sessions.
"Build desktop" switches between running and waiting every 10 seconds."""
import hmac
import json
import sys
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
COOKIE = "agentdeck_token"


def sessions():
    rows = json.loads((HERE / "sessions.json").read_text(encoding="utf-8"))
    for row in rows:
        if row["id"] == "build" and int(time.time()) % 20 >= 10:
            row["status"] = "waiting"
    return rows


def page():
    # The proxy adds these assets itself, as it does for the real agent-deck.
    lines = (HERE / "index.html").read_text(encoding="utf-8").splitlines(True)
    return "".join(line for line in lines if '"/__adk/' not in line).encode("utf-8")


class Web(BaseHTTPRequestHandler):
    token = ""

    def log_message(self, *args):
        pass

    def reply(self, status, body, mime="application/json", cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if cookie:
            self.send_header("Set-Cookie", "%s=%s; Path=/; HttpOnly; SameSite=Lax" % (COOKIE, cookie))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlsplit(self.path)
        given = parse_qs(url.query).get("token", [""])[0]
        cookie = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE)
        if not any(hmac.compare_digest(value.encode(), self.token.encode())
                   for value in (given, cookie.value if cookie else "")):
            self.reply(401, b'{"error":"not signed in"}')
            return
        rows = sessions()
        data = {
            "/api/sessions": rows,
            "/api/menu": {"items": [dict(type="session", session=s) for s in rows]},
            "/api/remotes": {"remotes": []},
        }
        if url.path in data:
            self.reply(200, json.dumps(data[url.path]).encode())
        elif url.path == "/" or url.path in ["/s/" + s["id"] for s in rows]:
            self.reply(200, page(), "text/html", given)
        else:
            self.reply(404, b'{"error":"not found"}')


def main(args):
    if args == ["list", "--json"]:
        print(json.dumps(sessions()))
    elif args == ["remote", "list", "--json"]:
        print("[]")
    elif args[:1] == ["web"]:
        host, port = args[args.index("--listen") + 1].split(":")
        Web.token = Path(args[args.index("--token-file") + 1]).read_text().strip()
        ThreadingHTTPServer((host, int(port)), Web).serve_forever()
    else:
        sys.exit("demo agent-deck: unsupported arguments %r" % args)


if __name__ == "__main__":
    main(sys.argv[1:])
