#!/usr/bin/env python3
"""Stand-in for agent-deck. Behaviour is controlled by files next to this script."""
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent


def mode():
    return (HERE / "mode").read_text().strip()


class Web(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        body = b"fake agent-deck"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


args = sys.argv[1:]
if args == ["list", "--json"]:
    while mode() == "hang":
        time.sleep(0.1)
    if mode() == "fail":
        sys.exit("fake failure")
    print((HERE / "sessions.json").read_text())
elif args[:1] == ["web"]:
    host, port = args[args.index("--listen") + 1].split(":")
    HTTPServer((host, int(port)), Web).serve_forever()
else:
    sys.exit("fake agent-deck: unexpected arguments %r" % args)
