"""Exercise the release executable with local, disposable sockets only."""
import contextlib
import os
import socket
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
STATIC = HERE.parents[1] / "wsl/static"
BIN = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "target/release/adk-backend"


def exact(sock, expected):
    received = bytearray()
    while len(received) < len(expected):
        chunk = sock.recv(len(expected) - len(received))
        assert chunk, "stream ended early"
        received.extend(chunk)
    assert received == expected


def exercise(front, upstream):
    with socket.create_connection(front, 3) as client:
        client.sendall(b"GET /__adk/desktop.js?v=42 HTTP/1.1\r\nHost: local\r\n\r\n")
        with client.makefile("rb") as response:
            head, body = response.read().split(b"\r\n\r\n", 1)
        assert head.startswith(b"HTTP/1.1 200 OK")
        assert body == (STATIC / "desktop.js").read_bytes()

    @contextlib.contextmanager
    def tunnel(request):
        with socket.create_connection(front, 3) as client:
            # Break the header terminator across writes, send body bytes with the last chunk.
            cut = request.index(b"\r\n\r\n") + 3
            client.sendall(request[:cut])
            client.sendall(request[cut:])
            server, _ = upstream.accept()
            with server:
                server.settimeout(3)
                exact(server, request)
                yield client, server

    host = ("127.0.0.1:%d" % front[1]).encode("ascii")
    headers = b" HTTP/1.1\r\nHost: " + host + b"\r\nOrigin: http://" + host
    with tunnel(b"POST /__adk/open" + headers + b"\r\nX-ADK-Token: mock\r\nContent-Length: 2\r\n\r\n{}") as (client, server):
        reply = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"
        server.sendall(reply)
        exact(client, reply)
    with tunnel(b"GET /events" + headers + b"\r\n\r\n") as (client, server):
        for event in (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n",
                      b"data: first\n\n", b"data: next\n\n"):
            server.sendall(event)
            exact(client, event)
    with tunnel(b"GET /__adk/term" + headers + b"\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n") as (client, server):
        reply = b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        server.sendall(reply)
        exact(client, reply)
        frame = b"\x81\x82\x00\x00\x00\x00ok"
        client.sendall(frame)
        exact(server, frame)
        server.sendall(b"\x81\x02ok")
        exact(client, b"\x81\x02ok")
    upstream.close()
    with socket.create_connection(front, 3) as client:
        client.sendall(b"GET /__adk/health" + headers + b"\r\n\r\n")
        exact(client, b"HTTP/1.1 502 Bad Gateway")


with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    listener.settimeout(3)
    command = [str(BIN), "--parent-pid", str(os.getpid()), "--listen", "127.0.0.1:0",
               "--upstream", "127.0.0.1:%d" % listener.getsockname()[1],
               "--static", str(STATIC)]
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as child:
        try:
            line = child.stdout.readline()
            assert line.startswith("LISTEN 127.0.0.1:"), line
            exercise(("127.0.0.1", int(line.split(":")[1])), listener)
        finally:
            child.terminate()
print("PASS static asset, HTTP, SSE, WebSocket relay, missing upstream")

# With the command channel enabled, no Python upstream should be required.
import http.client
import json
import tempfile

with tempfile.TemporaryDirectory() as scratch, socket.socket() as unused:
    unused.bind(("127.0.0.1", 0))
    token = "a9" * 32
    token_file = Path(scratch) / "token"
    token_file.write_text(token)
    command = [str(BIN), "--parent-pid", str(os.getpid()), "--listen", "127.0.0.1:0",
               "--upstream", "127.0.0.1:%d" % unused.getsockname()[1],
               "--static", str(STATIC), "--token-file", str(token_file), "--app-version", "demo"]
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as child:
        try:
            port = int(child.stdout.readline().split(":")[1])

            def request(method, path, body=None, auth=None, expected=200):
                headers = {} if auth is None else {"X-ADK-Token": auth}
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.request(method, "/__adk/" + path, body, headers)
                    response = conn.getresponse()
                    assert response.status == expected, (path, response.status)
                    return json.loads(response.read() or b"null")
                finally:
                    conn.close()

            assert request("GET", "poll?cid=tab&since=-1") == {"version":"demo","seq":0,"cmds":[]}
            assert request("GET", "health")["clients"] == 1
            request("POST", "open", b"{}", expected=401)
            request("POST", "reload", auth="0" * 64, expected=401)
            request("POST", "open", b"{}", token, 400)
            request("POST", "open", b"x"*4097, token, 413)
            assert request("POST", "open", json.dumps({"id": "測試"}), token)["clients"] == 1
            request("POST", "reload", auth=token)
            cmds = request("GET", "poll?cid=tab&since=0")["cmds"]
            assert [(c["seq"], c["type"], c["id"]) for c in cmds] == [(1, "open", "測試"), (2, "reload", "")]
            request("POST", "bye?cid=tab", expected=204)
            assert request("GET", "health")["clients"] == 0
        finally:
            child.terminate()
print("PASS native health, poll, open, reload, bye and token checks")
