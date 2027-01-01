#!/usr/bin/env python3
"""Agent Deck Desktop proxy (runs inside WSL, Python 3.8+, standard library only).

    Edge app window  ->  127.0.0.1:<listen>  (this proxy)  ->  127.0.0.1:<upstream>  (agent-deck web)

* Every request is passed through unchanged (HTTP, SSE and WebSocket), one request per
  connection, so agent-deck keeps doing its own auth, host and origin checks.
* HTML pages (/, /s/..., /g/...) get two tags injected before </head>:
  /__adk/appearance.js (saved theme/fonts, runs at once), /__adk/desktop.css and
  /__adk/desktop.js (the split view and other desktop extras).
* /__adk/* is answered here:
    GET  /__adk/desktop.js|desktop.css|appearance.js   static files from --static
    GET  /__adk/poll?cid=..&since=..     commands for open windows (polled by desktop.js)
    POST /__adk/bye?cid=..               a window is closing
    POST /__adk/open  {"id": "<session>"} ask open windows to show a session
    POST /__adk/reload                   ask open windows to reload (after an update)
                                          (both need header X-ADK-Token = the web token)
    GET  /__adk/health                   liveness + version for the Windows side
    GET  /__adk/term?remote=..&session=..&cols=..&rows=..   (WebSocket)
                                          interactive terminal of a REMOTE session: runs
                                          `agent-deck remote attach <remote> <session>` in a PTY
                                          (the same SSH path the TUI uses) and relays it.
                                          Needs agent-deck's own login cookie + a same-origin Origin.
    GET  /__adk/fs/stat?loc=..&path=..&cwd=..
                                          the 成品 panel: resolve a file or folder the agent
                                          mentioned (loc = _local or a remote name), on this
                                          machine or over SSH; folders come with their entries.
                                          Needs the login cookie. Answers with raw URLs:
    GET  /__adk/recall?locs=a,b&q=..      conversation search, one NDJSON line per machine as it finishes:
                                          `agent-deck recall search` plus, for CJK words, a literal search
                                          of the transcript files
    GET  /sw.js                           agent-deck's service worker, told to leave /__adk/* alone
    POST /__adk/remote/restart?remote=..  {"ids": [..]}   restart sessions of a remote (NDJSON, one line each)
    GET  /__adk/usage[?refresh=1]        Claude / Codex quota windows of this machine and every remote
    GET  /__adk/fs/raw/<key>/<loc>/<abs path>[?dl=1]
                                          the file's bytes (Range supported). <key> is an HMAC of
                                          the file's folder, so a previewed HTML page can load the
                                          images next to it without the cookie (it runs sandboxed).
"""
import argparse
import asyncio
import base64
import fcntl
import hashlib
import hmac
import json
import os
import posixpath
import pty
import re
import shlex
import signal
import stat as st_mod
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from urllib.parse import parse_qs, quote, unquote, urlsplit

VERSION = "dev"   # replaced by --app-version (the VERSION file of the Windows package)
HEAD_LIMIT = 64 * 1024
CMD_TTL = 15.0          # seconds a queued command stays deliverable
CLIENT_TTL = 90.0       # a window that polled within this many seconds counts as open


def inject_tags():
    # versioned URLs: after an update the browser can never reuse an old copy
    v = VERSION.replace('"', '').replace('<', '').replace('&', '')
    # appearance.js runs right away (no defer) so the saved theme/fonts apply before the first paint
    return ('<script src="/__adk/appearance.js?v=%s"></script>'
            '<link rel="stylesheet" href="/__adk/desktop.css?v=%s">'
            '<script src="/__adk/desktop.js?v=%s" defer></script>' % (v, v, v)).encode("utf-8")
STATIC_TYPES = {
    "desktop.js": "text/javascript; charset=utf-8",
    "desktop.css": "text/css; charset=utf-8",
    "appearance.js": "text/javascript; charset=utf-8",
}


class State:
    ad = "agent-deck"   # agent-deck command (--ad) and global args such as -p <profile> (--ad-arg)
    ad_args = []
    terminals = 0
    upstream = ("127.0.0.1", 8441)
    static_dir = "."
    token = ""
    seq = 0
    cmds = []        # [{"seq", "type", "id", "ts"}]
    clients = {}     # cid -> last seen (monotonic)


def log(msg):
    sys.stderr.write(time.strftime("%H:%M:%S ") + msg + "\n")
    sys.stderr.flush()


# ---------------------------------------------------------------- HTTP helpers
class Head:
    """A parsed HTTP request or response head (headers kept in order)."""

    def __init__(self, raw):
        text = raw.decode("latin-1")
        lines = text.split("\r\n")
        self.first = lines[0]
        self.headers = []
        for line in lines[1:]:
            if not line:
                continue
            name, sep, value = line.partition(":")
            if not sep:
                raise ValueError("bad header line")
            self.headers.append([name.strip(), value.strip()])

    def get(self, name):
        name = name.lower()
        for k, v in self.headers:
            if k.lower() == name:
                return v
        return None

    def remove(self, *names):
        names = {n.lower() for n in names}
        self.headers = [h for h in self.headers if h[0].lower() not in names]

    def set(self, name, value):
        self.remove(name)
        self.headers.append([name, value])

    def encode(self):
        out = self.first + "\r\n" + "".join("%s: %s\r\n" % (k, v) for k, v in self.headers) + "\r\n"
        return out.encode("latin-1")


class Request(Head):
    def __init__(self, raw):
        super().__init__(raw)
        parts = self.first.split(" ")
        if len(parts) != 3 or not parts[2].startswith("HTTP/"):
            raise ValueError("bad request line")
        self.method, self.target, self.version = parts
        split = urlsplit(self.target)
        self.path = split.path or "/"
        self.query = parse_qs(split.query)

    def rebuild_first(self):
        self.first = "%s %s %s" % (self.method, self.target, self.version)

    @property
    def is_upgrade(self):
        return self.get("upgrade") is not None


def is_page(path):
    return path == "/" or path.startswith("/s/") or path.startswith("/g/")


async def respond(writer, status, body, ctype="application/json; charset=utf-8", extra=None):
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode("utf-8")
    elif isinstance(body, str):
        body = body.encode("utf-8")
    reason = {200: "OK", 204: "No Content", 206: "Partial Content", 400: "Bad Request", 401: "Unauthorized",
              403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large",
              416: "Range Not Satisfiable", 429: "Too Many Requests", 502: "Bad Gateway",
              504: "Gateway Timeout"}.get(status, "OK")
    headers = [
        ("Content-Type", ctype),
        ("Content-Length", str(len(body))),
        ("Cache-Control", "no-store"),
        ("X-Content-Type-Options", "nosniff"),
        ("Connection", "close"),
    ] + list(extra or [])
    head = "HTTP/1.1 %d %s\r\n%s\r\n" % (status, reason, "".join("%s: %s\r\n" % h for h in headers))
    writer.write(head.encode("latin-1") + body)
    await writer.drain()


async def close(writer):
    try:
        writer.close()
        await writer.wait_closed()
    except Exception:
        pass


# ---------------------------------------------------------------- pass-through
async def pump(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass


async def handle_pipe(req, client_r, client_w):
    if not req.is_upgrade:
        # one request per connection keeps the stream easy to follow
        req.remove("Connection", "Keep-Alive")
        req.set("Connection", "close")
    try:
        up_r, up_w = await asyncio.open_connection(*State.upstream, limit=HEAD_LIMIT)
    except OSError:
        await respond(client_w, 502, {"error": "agent-deck web is not reachable"})
        return
    try:
        up_w.write(req.encode())
        await up_w.drain()
        a = asyncio.ensure_future(pump(client_r, up_w))
        b = asyncio.ensure_future(pump(up_r, client_w))
        # Browsers never half-close, so either side ending means the exchange is over
        # (response finished, SSE/WebSocket closed, or the tab went away).
        await asyncio.wait({a, b}, return_when=asyncio.FIRST_COMPLETED)
        for t in (a, b):
            if not t.done():
                t.cancel()
    finally:
        await close(up_w)


# ---------------------------------------------------------------- HTML injection
def defer_fonts(body):
    """Without internet access, or behind a firewall, agent-deck's Google Fonts stylesheet keeps the whole
    page blank until the connection times out. A print stylesheet does not block; appearance.js turns it on
    once it is there. The page's CSP does not allow an inline onload."""
    def change(m):
        tag = m.group(0)
        if (re.search(rb"""\srel=["']?stylesheet\b""", tag, re.I) and not re.search(rb"\smedia=", tag, re.I)
                and re.search(rb"""\shref=["']?https://fonts\.googleapis\.com/""", tag, re.I)):
            return tag[:5] + b' media="print" data-adk-font' + tag[5:]
        return tag
    return re.sub(rb"<link\b[^>]*>", change, body, flags=re.I)


async def handle_page(req, client_w):
    req.version = "HTTP/1.0"          # no chunking, server closes when done
    req.rebuild_first()
    req.remove("Accept-Encoding", "Connection", "Keep-Alive", "Upgrade")
    try:
        up_r, up_w = await asyncio.open_connection(*State.upstream, limit=HEAD_LIMIT)
    except OSError:
        await respond(client_w, 502, "<h1>agent-deck web is not running</h1>", "text/html; charset=utf-8")
        return
    try:
        up_w.write(req.encode())
        await up_w.drain()
        data = await asyncio.wait_for(up_r.read(), 60)
    finally:
        await close(up_w)

    sep = data.find(b"\r\n\r\n")
    if sep < 0:
        client_w.write(data)
        await client_w.drain()
        return
    head = Head(data[:sep])
    body = data[sep + 4:]
    status = head.first.split(" ", 2)
    ctype = (head.get("content-type") or "").lower()
    if len(status) >= 2 and status[1] == "200" and "text/html" in ctype and not head.get("content-encoding"):
        body = defer_fonts(body)
        i = body.lower().find(b"</head>")
        tags = inject_tags()
        body = body[:i] + tags + body[i:] if i >= 0 else tags + body
        head.set("Cache-Control", "no-store")
    head.first = "HTTP/1.1 " + (status[1] if len(status) > 1 else "200") + (" " + status[2] if len(status) > 2 else "")
    head.remove("Content-Length", "Transfer-Encoding", "Connection", "Keep-Alive")
    head.set("Content-Length", str(len(body)))
    head.set("Connection", "close")
    client_w.write(head.encode() + body)
    await client_w.drain()


# agent-deck's service worker answers every other GET from its cache first ("shell assets"); the desktop
# extras' live data (/__adk/poll, files, searches, quota) must always reach this proxy.
SW_PREFIX = ("/* Agent Deck Desktop %s: /__adk/* is live data, never from the cache */\n"
             "self.addEventListener('fetch', function (e) { try { if (new URL(e.request.url).pathname.indexOf('/__adk/') === 0)"
             " e.stopImmediatePropagation() } catch (_) {} });\n")


async def handle_sw(req, client_w):
    req.version = "HTTP/1.0"
    req.rebuild_first()
    req.remove("Accept-Encoding", "Connection", "Keep-Alive", "Upgrade", "If-None-Match", "If-Modified-Since")
    try:
        up_r, up_w = await asyncio.open_connection(*State.upstream, limit=HEAD_LIMIT)
    except OSError:
        await respond(client_w, 502, {"error": "agent-deck web is not reachable"})
        return
    try:
        up_w.write(req.encode())
        await up_w.drain()
        data = await asyncio.wait_for(up_r.read(), 60)
    finally:
        await close(up_w)
    sep = data.find(b"\r\n\r\n")
    if sep < 0:
        client_w.write(data)
        await client_w.drain()
        return
    head = Head(data[:sep])
    body = data[sep + 4:]
    status = head.first.split(" ", 2)
    if len(status) >= 2 and status[1] == "200" and not head.get("content-encoding"):
        body = (SW_PREFIX % VERSION.replace("*/", "")).encode("utf-8") + body
        head.set("Cache-Control", "no-cache")
    head.first = "HTTP/1.1 " + (status[1] if len(status) > 1 else "200") + (" " + status[2] if len(status) > 2 else "")
    head.remove("Content-Length", "Transfer-Encoding", "Connection", "Keep-Alive", "ETag", "Last-Modified")
    head.set("Content-Length", str(len(body)))
    head.set("Connection", "close")
    client_w.write(head.encode() + body)
    await client_w.drain()


# ---------------------------------------------------------------- /__adk/*
def active_clients(now):
    for cid, seen in list(State.clients.items()):
        if now - seen > CLIENT_TTL:
            del State.clients[cid]
    return len(State.clients)


async def handle_internal(req, reader, writer):
    path = req.path
    q = lambda k: (req.query.get(k) or [""])[0]
    now = time.monotonic()

    if path in ("/__adk/desktop.js", "/__adk/desktop.css", "/__adk/appearance.js") and req.method == "GET":
        name = path.rsplit("/", 1)[1]
        try:
            with open(os.path.join(State.static_dir, name), "rb") as f:
                body = f.read()
        except OSError:
            await respond(writer, 404, {"error": "missing " + name})
            return
        await respond(writer, 200, body, STATIC_TYPES[name])
        return

    if path == "/__adk/health":
        await respond(writer, 200, {"ok": True, "version": VERSION, "clients": active_clients(now)})
        return

    if path == "/__adk/poll" and req.method == "GET":
        cid = q("cid")[:64]
        if cid:
            State.clients[cid] = now
        try:
            since = int(q("since") or "-1")
        except ValueError:
            since = -1
        wall = time.time()
        State.cmds = [c for c in State.cmds if wall - c["ts"] <= CMD_TTL]
        cmds = [] if since < 0 else [c for c in State.cmds if c["seq"] > since]
        await respond(writer, 200, {"seq": State.seq, "cmds": cmds, "version": VERSION})
        return

    if path == "/__adk/bye" and req.method == "POST":
        State.clients.pop(q("cid"), None)
        await respond(writer, 204, b"")
        return

    if path in ("/__adk/open", "/__adk/reload") and req.method == "POST":
        given = req.get("x-adk-token") or ""
        if not State.token or not hmac.compare_digest(given.encode(), State.token.encode()):
            await respond(writer, 401, {"error": "bad token"})
            return

    if path == "/__adk/reload" and req.method == "POST":
        State.seq += 1
        State.cmds.append({"seq": State.seq, "type": "reload", "id": "", "ts": time.time()})
        n = active_clients(now)
        log("reload -> %d window(s)" % n)
        await respond(writer, 200, {"ok": True, "clients": n})
        return

    if path == "/__adk/open" and req.method == "POST":
        length = int(req.get("content-length") or "0")
        raw = await reader.readexactly(length) if 0 < length <= 4096 else b""
        sid = q("id")
        if raw:
            try:
                sid = str(json.loads(raw.decode("utf-8")).get("id") or sid)
            except (ValueError, AttributeError):
                pass
        if not sid:
            await respond(writer, 400, {"error": "id is required"})
            return
        State.seq += 1
        State.cmds.append({"seq": State.seq, "type": "open", "id": sid, "ts": time.time()})
        n = active_clients(now)
        log("open %s -> %d window(s)" % (sid, n))
        await respond(writer, 200, {"ok": True, "clients": n})
        return

    await respond(writer, 404, {"error": "not found"})


# ---------------------------------------------------------------- 成品 panel: files the agent produced
# The same small POSIX sh script runs here (loc = _local) or on a remote over SSH, riding on
# agent-deck's own SSH master connection when it has one. Paths are passed as arguments
# (shell-quoted for the remote login shell), never pasted into the script.
FS_LOCAL = "_local"
FS_TIMEOUT = 25.0
FS_MAX_ENTRIES = 2000
FS_SLOTS = {}                                   # loc -> Semaphore (sshd allows ~10 channels per connection)
FS_REMOTES = {"at": 0.0, "map": {}, "lock": None}
FS_DENY_DIRS = {".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".agent-deck"}
FS_DENY_FILE = re.compile(r"^(id_(rsa|dsa|ecdsa|ed25519)(_sk)?|\.netrc|\.git-credentials|\.pgpass|\.pypirc|\.npmrc|web-token|"
                          r"\.credentials\.json|credentials\.json|\.env|\.env\.(?!(example|sample|template|dist)$).+|"
                          r".+\.(pem|key|p12|pfx|jks|keystore|kdbx))$", re.I)
# folder sequences that hold sign-in tokens: ~/.codex/auth.json, ~/.config/gh/hosts.yml, gcloud, huggingface …
FS_DENY_SEQ = ("/.codex/auth.json", "/.config/gh/", "/.config/gcloud/", "/.config/agent-deck/", "/.cache/huggingface/token",
               "/.huggingface/token", "/.config/op/", "/.local/share/keyrings/", "/.mozilla/", "/.config/google-chrome/",
               "/.config/chromium/", "/.config/microsoft-edge/")
FS_SANDBOX = "sandbox allow-scripts allow-popups allow-forms allow-modals allow-downloads"
FS_TYPES = {
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp",
    "bmp": "image/bmp", "ico": "image/x-icon", "avif": "image/avif", "svg": "image/svg+xml",
    "mp4": "video/mp4", "m4v": "video/mp4", "webm": "video/webm", "mov": "video/quicktime", "ogv": "video/ogg",
    "mkv": "video/x-matroska", "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg", "oga": "audio/ogg",
    "flac": "audio/flac", "m4a": "audio/mp4", "aac": "audio/aac", "pdf": "application/pdf",
    "html": "text/html; charset=utf-8", "htm": "text/html; charset=utf-8",
    "css": "text/css; charset=utf-8", "js": "text/javascript; charset=utf-8", "mjs": "text/javascript; charset=utf-8",
    "json": "application/json; charset=utf-8", "wasm": "application/wasm",
    "woff": "font/woff", "woff2": "font/woff2", "ttf": "font/ttf", "otf": "font/otf",
}
FS_TEXT = set("""txt log md markdown rst csv tsv jsonl ndjson yaml yml toml ini cfg conf env xml py pyi ipynb sh bash zsh
fish ps1 bat cmd ts tsx jsx go rs java kt kts c h cc cpp cxx hpp cs rb php pl lua r swift scala dart vue svelte scss sass
less sql graphql proto gradle makefile mk cmake dockerfile tf hcl patch diff tex bib srt vtt glsl hlsl wgsl usda obj mtl
ply urdf sdf launch lock gitignore""".split())

FS_SCRIPT = r'''
op=$1; shift
expand() { case "$1" in "~") printf '%s' "$HOME" ;; "~/"*) printf '%s/%s' "$HOME" "${1#"~/"}" ;; *) printf '%s' "$1" ;; esac; }
sizetime() { stat -L -c '%s %Y' -- "$1" 2>/dev/null || stat -L -f '%z %m' -- "$1" 2>/dev/null || echo "0 0"; }
real() { readlink -f -- "$1" 2>/dev/null || printf '%s' "$1"; }
TO=; command -v timeout >/dev/null 2>&1 && TO="timeout 8"
if [ "$op" = stat ]; then
  p=$(expand "$1"); c=$(expand "$2"); rel=
  case "$p" in /*) ;; *) rel=$p; p="${c:-$HOME}"; p="${p%/}/$rel" ;; esac
  printf 'P %s\n' "$p"
  if [ -d "$p" ]; then t=d; elif [ -f "$p" ]; then t=f; elif [ -e "$p" ]; then t=o; else t=n; fi
  echo "T $t"
  if [ "$t" = n ]; then
    if [ -n "$rel" ] && [ -d "${c:-$HOME}" ]; then
      $TO find "${c:-$HOME}" -maxdepth 12 \( -name .git -o -name node_modules -o -name .venv -o -name venv \
        -o -name __pycache__ -o -name .cache \) -prune -o -path "*/${rel%/}" -print 2>/dev/null | head -n 20 | sed 's/^/C /'
    fi
    exit 0
  fi
  printf 'R %s\n' "$(real "$p")"
  st=$(sizetime "$p"); echo "S ${st% *}"; echo "M ${st#* }"
  [ -r "$p" ] || echo "X denied"
  if [ "$t" = d ]; then
    if find "$p" -maxdepth 0 -printf '' >/dev/null 2>&1; then
      $TO find "$p" -mindepth 1 -maxdepth 1 -printf 'E %Y\t%s\t%T@\t%f\n' 2>/dev/null | head -n 2001
    else
      ls -1A -- "$p" 2>/dev/null | head -n 2001 | while IFS= read -r n; do
        if [ -d "$p/$n" ]; then y=d; else y=f; fi
        st=$(sizetime "$p/$n"); printf 'E %s\t%s\t%s\t%s\n' "$y" "${st% *}" "${st#* }" "$n"
      done
    fi
  fi
  exit 0
fi
if [ "$op" = read ]; then
  p=$1; off=$2; len=$3
  [ -f "$p" ] || { echo "ERR notfound"; exit 0; }
  [ -r "$p" ] || { echo "ERR denied"; exit 0; }
  st=$(sizetime "$p"); size=${st% *}
  case "$off" in -*) n=${off#-}; if [ "$size" -gt "$n" ]; then off=$((size - n)); else off=0; fi; len=-1 ;; esac
  printf 'OK %s %s %s\n' "$size" "$off" "$(real "$p")"
  [ "$len" = 0 ] && exit 0
  if [ "$off" -gt 0 ]; then tail -c +$((off + 1)) -- "$p"; else cat -- "$p"; fi |
    if [ "$len" -gt 0 ]; then head -c "$len"; else cat; fi
  exit 0
fi
# conversation search, exact text (CJK words that the recall index cannot split): transcript files
if [ "$op" = grep ]; then
  # $1 = the term to look for (snippet around it); $2.. = more terms every file must also contain (AND).
  # LC_ALL=C: byte matching is ~10x faster than UTF-8 and finds the same literal text.
  q=$1; shift
  cx="${CODEX_HOME:-$HOME/.codex}"
  dirs=
  for d in "$HOME/.claude/projects" "$cx/sessions" "$cx/archived_sessions"; do [ -d "$d" ] && dirs="$dirs$d
"; done
  [ -n "$dirs" ] || exit 0
  qre=$(printf '%s' "$q" | sed 's/[][\.*^$+?(){}|/]/\\&/g')
  GT=; command -v timeout >/dev/null 2>&1 && GT="timeout 20"
  t0=$(date +%s)
  printf '%s' "$dirs" | while IFS= read -r d; do LC_ALL=C $GT grep -rlF --include='*.jsonl' -- "$q" "$d" 2>/dev/null; done |
  head -n 301 | {
    n=0
    while IFS= read -r f; do
      n=$((n + 1))
      if [ "$n" -gt 300 ] || [ $(( $(date +%s) - t0 )) -gt 25 ]; then echo "P partial"; break; fi
      for t in "$@"; do LC_ALL=C grep -qF -- "$t" "$f" 2>/dev/null || continue 2; done
      st=$(sizetime "$f")
      sn=$(LC_ALL=C grep -m1 -oE ".{0,240}$qre.{0,240}" -- "$f" 2>/dev/null | head -n 1 | tr '\t\r\n' '   ' | head -c 1600)
      printf 'G %s\t%s\t%s\n' "${st#* }" "$f" "$sn"
    done
    [ $(( $(date +%s) - t0 )) -ge 20 ] && echo "P partial"
  }
  exit 0
fi
# quota: `agent-deck usage --json` (Claude via its statusLine feed) + Codex's own rate limits from its session logs
if [ "$op" = usage ]; then
  ad=$1; shift
  export PATH="$HOME/.local/bin:$HOME/bin:$HOME/go/bin:/usr/local/go/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:$PATH"
  if [ -n "$ad" ] && command -v "$ad" >/dev/null 2>&1; then
    out=$($TO "$ad" "$@" usage --json 2>/dev/null | tr -d '\r\n')
    [ -n "$out" ] && printf 'U %s\n' "$out"
  fi
  cx="${CODEX_HOME:-$HOME/.codex}/sessions"
  if [ -d "$cx" ]; then
    $TO find "$cx" -name 'rollout-*.jsonl' -mtime -8 -exec ls -t {} + 2>/dev/null | head -n 6 | while IFS= read -r f; do
      line=$(grep -F '"rate_limits"' -- "$f" 2>/dev/null | tail -n 1 | head -c 20000)
      if [ -n "$line" ]; then printf 'X %s\n' "$line"; break; fi
    done
  fi
  exit 0
fi
echo "ERR op"
'''


class FsError(Exception):
    def __init__(self, status, code, detail=""):
        super().__init__(code)
        self.status, self.code, self.detail = status, code, detail


def fs_bad_text(s, limit=4096):
    return not s or len(s) > limit or any(c in s for c in "\0\r\n")


def fs_denied(loc, path):
    p = posixpath.normpath(path)
    if p in ("/proc", "/sys", "/dev") or p.startswith(("/proc/", "/sys/", "/dev/")):
        return True
    parts = [x for x in p.split("/") if x]
    if any(x in FS_DENY_DIRS for x in parts) or (parts and FS_DENY_FILE.match(parts[-1])):
        return True
    pp = p + "/"
    if any(seq in pp for seq in FS_DENY_SEQ):
        return True
    if loc == FS_LOCAL:            # our own folder holds the web token
        own = os.path.dirname(os.path.realpath(State.static_dir))
        if p == own or p.startswith(own + "/"):
            return True
    return False


def fs_key(loc, folder):
    msg = ("adk-fs\0%s\0%s" % (loc, folder)).encode("utf-8", "surrogateescape")
    return hmac.new(State.token.encode(), msg, hashlib.sha256).hexdigest()[:32]


def fs_key_ok(loc, path, key):
    """The key must belong to one of the file's folders (never to /)."""
    if not State.token or len(key) != 32:
        return False
    d = posixpath.dirname(path)
    for _ in range(64):
        if d in ("/", ""):
            return False
        if hmac.compare_digest(key, fs_key(loc, d)):
            return True
        d = posixpath.dirname(d)
    return False


def fs_raw_url(loc, path, folder):
    return "/__adk/fs/raw/%s/%s%s" % (fs_key(loc, folder), quote(loc, safe=""),
                                     quote(path, safe="/", errors="surrogateescape"))


def fs_ctype(path):
    name = posixpath.basename(path).lower()
    ext = name.rsplit(".", 1)[1] if "." in name else name
    if ext in FS_TYPES:
        return FS_TYPES[ext]
    if ext in FS_TEXT or name.startswith("."):
        return "text/plain; charset=utf-8"
    return "application/octet-stream"


def cross_site(req):
    """True unless the request came from this window's own pages (or the address bar). Another local page
    (a dev server on 127.0.0.1:<other port> counts as same-site) must not reach the files and searches."""
    site = (req.get("sec-fetch-site") or "").lower()
    return bool(site) and site not in ("same-origin", "none")


def ssh_control_path(cfg):
    """agent-deck's own master sockets (/tmp/agent-deck-ssh-<uid>/%C), checked like agent-deck does."""
    if cfg:
        return "none"
    d = "/tmp/agent-deck-ssh-%d" % os.getuid()
    try:
        os.mkdir(d, 0o700)
    except FileExistsError:
        pass
    except OSError:
        return "none"
    try:
        info = os.lstat(d)
        if not st_mod.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            return "none"
        if info.st_mode & 0o077:
            os.chmod(d, 0o700)
    except OSError:
        return "none"
    return d + "/%C"


async def remote_target(name):
    if FS_REMOTES["lock"] is None:
        FS_REMOTES["lock"] = asyncio.Lock()
    async with FS_REMOTES["lock"]:
        now = time.monotonic()
        if name not in FS_REMOTES["map"] or now - FS_REMOTES["at"] > 60:
            out = b""
            try:
                proc = await asyncio.create_subprocess_exec(
                    State.ad, *(State.ad_args + ["remote", "list", "--json"]),
                    stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL)
                try:
                    out, _ = await asyncio.wait_for(proc.communicate(), 30)
                except asyncio.TimeoutError:
                    proc.kill()
            except OSError:
                pass
            try:
                rows = json.loads(out.decode("utf-8", "replace") or "[]")
            except ValueError:
                rows = []
            if isinstance(rows, dict):
                rows = rows.get("remotes") or []
            found = {}
            for r in rows if isinstance(rows, list) else []:
                if not isinstance(r, dict):
                    continue
                n, host, cfg = str(r.get("name") or ""), str(r.get("host") or "").strip(), str(r.get("ssh_config") or "")
                if n and host and not host.startswith("-") and not any(c.isspace() for c in host):
                    found[n] = (host, cfg)
            if found or not FS_REMOTES["map"]:
                FS_REMOTES["map"], FS_REMOTES["at"] = found, now
        return FS_REMOTES["map"].get(name)


def fs_slot(loc):
    if loc not in FS_SLOTS:
        FS_SLOTS[loc] = asyncio.Semaphore(12 if loc == FS_LOCAL else 5)
    return FS_SLOTS[loc]


async def fs_start(loc, args):
    """Start the helper script; stdout is a pipe, stderr a temp file (an SSH master started by
    ControlPersist keeps stderr open for minutes, so it must never be a pipe we wait on)."""
    if loc == FS_LOCAL:
        argv, cwd = ["sh", "-c", FS_SCRIPT, "adk"] + args, os.path.expanduser("~")
    else:
        target = await remote_target(loc)
        if not target:
            raise FsError(404, "unknown-remote", "agent-deck remote list 找不到 " + loc)
        host, cfg = target
        cmd = "sh -c %s adk %s" % (shlex.quote(FS_SCRIPT), " ".join(shlex.quote(a) for a in args))
        argv = ["ssh"] + (["-F", cfg] if cfg else []) + [
            "-o", "ControlMaster=auto", "-o", "ControlPath=" + ssh_control_path(cfg), "-o", "ControlPersist=600",
            "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", "-T", "--", host, cmd]
        cwd = None
    err = tempfile.TemporaryFile()
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=err,
            cwd=cwd, start_new_session=True, limit=1 << 20)
    except OSError as e:
        err.close()
        raise FsError(502, "exec", str(e))
    proc.adk_err = err
    return proc


def fs_errtext(proc):
    try:
        proc.adk_err.seek(0)
        return proc.adk_err.read()[-400:].decode("utf-8", "replace").strip()
    except Exception:
        return ""


async def fs_finish(proc):
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            await asyncio.wait_for(proc.wait(), 3)
        except asyncio.TimeoutError:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    try:
        proc.adk_err.close()
    except Exception:
        pass


async def fs_stat(loc, path, cwd, depth=0):
    async with fs_slot(loc):
        proc = await fs_start(loc, ["stat", path, cwd])
        try:
            async def read_all():
                buf = b""
                while len(buf) < (8 << 20):
                    chunk = await proc.stdout.read(65536)
                    if not chunk:
                        break
                    buf += chunk
                return buf
            try:
                out = await asyncio.wait_for(read_all(), FS_TIMEOUT)
                await asyncio.wait_for(proc.wait(), 5)
            except asyncio.TimeoutError:
                raise FsError(504, "timeout", "逾時（%d 秒）" % FS_TIMEOUT)
            errtext = fs_errtext(proc)
        finally:
            await fs_finish(proc)
    info = {"P": "", "T": "", "R": "", "S": "0", "M": "0", "X": ""}
    cands, entries, more = [], [], False
    for line in out.decode("utf-8", "surrogateescape").split("\n"):
        tag, _, rest = line.partition(" ")
        if tag == "E":
            if len(entries) >= FS_MAX_ENTRIES:
                more = True
                continue
            f = rest.split("\t", 3)
            if len(f) == 4 and f[3] not in (".", ".."):
                entries.append(f)
        elif tag == "C":
            cands.append(posixpath.normpath(rest))
        elif tag in info and not info[tag]:
            info[tag] = rest
        elif tag in ("S", "M"):
            info[tag] = rest
    if not info["P"]:
        raise FsError(502, "ssh" if loc != FS_LOCAL else "exec", errtext or "沒有回應")
    p = posixpath.normpath(info["P"])
    if info["T"] == "n":
        cands = [c for c in dict.fromkeys(cands) if not fs_denied(loc, c)]
        if len(cands) == 1 and depth == 0:
            return await fs_stat(loc, cands[0], "", 1)
        return {"ok": False, "error": "notfound", "loc": loc, "path": p, "candidates": cands}
    real = posixpath.normpath(info["R"] or p)
    if fs_denied(loc, p) or fs_denied(loc, real):
        return {"ok": False, "error": "private", "loc": loc, "path": p}
    if info["X"]:
        return {"ok": False, "error": "denied", "loc": loc, "path": p}
    kind = {"f": "file", "d": "dir"}.get(info["T"], "other")
    res = {"ok": True, "loc": loc, "path": p, "real": real, "type": kind, "name": posixpath.basename(p) or p,
           "size": int_arg(info["S"], 0, 0, 1 << 62), "mtime": int_arg(info["M"].split(".")[0], 0, 0, 1 << 40)}
    if kind == "dir":
        items = []
        for y, size, mtime, name in entries:
            if fs_denied(loc, p.rstrip("/") + "/" + name):
                continue
            items.append({"name": name, "type": "dir" if y == "d" else "file",
                          "size": int_arg(size, 0, 0, 1 << 62), "mtime": int_arg(mtime.split(".")[0], 0, 0, 1 << 40)})
        res["entries"] = items
        res["truncated"] = more
        res["base"] = fs_raw_url(loc, p.rstrip("/") + "/", p) if p != "/" else ""
    else:
        folder = posixpath.dirname(p)
        res["url"] = fs_raw_url(loc, p, folder) if folder != "/" else "/__adk/fs/raw/_/%s%s" % (
            quote(loc, safe=""), quote(p, safe="/", errors="surrogateescape"))
        res["ctype"] = fs_ctype(p)
    return res


def parse_range(value):
    m = re.match(r"^\s*bytes=(\d*)-(\d*)\s*$", value or "")
    if not m or (not m.group(1) and not m.group(2)):
        return None
    a, b = m.group(1), m.group(2)
    if not a:
        return "-" + str(int(b)), -1                 # the last N bytes
    if not b:
        return str(int(a)), -1
    if int(b) < int(a):
        return None
    return str(int(a)), int(b) - int(a) + 1


async def slot_or_gone(slot, reader):
    """Take a slot, unless the client disconnects first (scrubbing a video or flipping images fast
    abandons requests; they must not queue up SSH runs). True = got it (caller releases)."""
    acq = asyncio.ensure_future(slot.acquire())
    gone = asyncio.ensure_future(reader.read(1))
    try:
        await asyncio.wait({acq, gone}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        if not gone.done():
            gone.cancel()
    if acq.done() and not acq.cancelled():
        if gone.done() and not gone.cancelled() and not gone.result():
            slot.release()
            return False
        return True
    acq.cancel()
    try:
        await acq
        slot.release()                               # acquired while being cancelled
    except asyncio.CancelledError:
        pass
    return False


# Previewed HTML runs sandboxed in an iframe and would swallow the window's shortcuts: pass them up.
FS_KEY_FORWARD = (b'<script>(function(){if(window.parent===window)return;function f(e){var k=e.key;'
                  b'if(k==="Escape"||k==="F1"||k==="Alt"||e.altKey||((e.ctrlKey||e.metaKey)&&e.shiftKey&&e.code==="KeyF")){'
                  b'try{parent.postMessage({adkKey:{type:e.type,key:k,code:e.code,altKey:e.altKey,ctrlKey:e.ctrlKey,'
                  b'shiftKey:e.shiftKey,metaKey:e.metaKey}},"*")}catch(_){}}}'
                  b'document.addEventListener("keydown",f,true);document.addEventListener("keyup",f,true)})()</script>')


def inject_key_forward(body):
    m = re.search(rb"<head[^>]*>", body[:8192], re.I) or re.search(rb"<!doctype[^>]*>", body[:8192], re.I)
    at = m.end() if m else 0
    return body[:at] + FS_KEY_FORWARD + body[at:]


async def fs_raw(req, reader, writer):
    parts = req.path.split("/", 6)                   # '', '__adk', 'fs', 'raw', key, loc, rest
    if len(parts) < 7 or req.method not in ("GET", "HEAD"):
        await respond(writer, 404, {"error": "not found"})
        return
    key, loc = parts[4], unquote(parts[5])
    path = posixpath.normpath("/" + unquote(parts[6], errors="surrogateescape"))
    if (loc != FS_LOCAL and not REMOTE_RE.match(loc)) or fs_bad_text(path):
        await respond(writer, 400, {"error": "bad path"})
        return
    if key == "_":                                  # cookie form: only for files right under /
        ok = has_login_cookie(req) and not cross_site(req) and posixpath.dirname(path) == "/"
    else:
        ok = fs_key_ok(loc, path, key)
    if not ok:
        await respond(writer, 401, {"error": "not signed in"})
        return
    if fs_denied(loc, path):
        await respond(writer, 403, {"error": "private file"})
        return
    want = parse_range(req.get("range")) if req.get("range") else None
    head_only = req.method == "HEAD"
    off, length = want if want else ("0", -1)
    if head_only:
        off, length = "0", 0
    slot = fs_slot(loc)
    if not await slot_or_gone(slot, reader):
        return
    try:
        try:
            proc = await fs_start(loc, ["read", path, off, str(length)])
        except FsError as e:
            await respond(writer, e.status, {"error": e.code, "detail": e.detail})
            return
        try:
            try:
                first = await asyncio.wait_for(proc.stdout.readline(), FS_TIMEOUT)
            except (asyncio.TimeoutError, ValueError):
                await respond(writer, 504, {"error": "timeout"})
                return
            word = first.decode("utf-8", "surrogateescape").rstrip("\n").split(" ", 3)
            if word[0] != "OK" or len(word) < 4:
                if word[0] == "ERR" and len(word) > 1:
                    await respond(writer, 404 if word[1] == "notfound" else 403, {"error": word[1]})
                else:
                    await proc.wait()
                    await respond(writer, 502, {"error": "read failed", "detail": fs_errtext(proc)})
                return
            size, start, real = int_arg(word[1], 0, 0, 1 << 62), int_arg(word[2], 0, 0, 1 << 62), word[3]
            if fs_denied(loc, posixpath.normpath(real)):
                await respond(writer, 403, {"error": "private file"})
                return
            if want and size and start >= size:
                await respond(writer, 416, b"", "text/plain", [("Content-Range", "bytes */%d" % size)])
                return
            count = size - start if (length < 0 or head_only) else min(length, size - start)
            status = 206 if (want and size and not head_only) else 200
            name = posixpath.basename(path)
            ctype = fs_ctype(path)
            disp = "attachment" if (req.query.get("dl") or [""])[0] == "1" else "inline"
            headers = [("Content-Type", ctype), ("Content-Length", str(count if not head_only else size)),
                       ("Accept-Ranges", "bytes"), ("Cache-Control", "no-store"),
                       ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "no-referrer"),
                       ("Content-Disposition", "%s; filename*=UTF-8''%s" % (disp, quote(name, safe="", errors="surrogateescape"))),
                       ("Connection", "close")]
            if status == 206:
                headers.append(("Content-Range", "bytes %d-%d/%d" % (start, start + count - 1, size)))
            if ctype.startswith(("text/html", "image/svg")):
                headers.append(("Content-Security-Policy", FS_SANDBOX))
            body = None
            if ctype.startswith("text/html") and status == 200 and not head_only and disp == "inline" and count <= (8 << 20):
                body = b""
                while len(body) < count:
                    chunk = await proc.stdout.read(min(262144, count - len(body)))
                    if not chunk:
                        break
                    body += chunk
                body = inject_key_forward(body)
                headers = [h for h in headers if h[0] != "Content-Length"] + [("Content-Length", str(len(body)))]
            writer.write(("HTTP/1.1 %d %s\r\n%s\r\n" % (status, "Partial Content" if status == 206 else "OK",
                          "".join("%s: %s\r\n" % h for h in headers))).encode("latin-1"))
            await writer.drain()
            if body is not None:
                writer.write(body)
                await writer.drain()
                return
            sent = 0
            while not head_only and sent < count:
                chunk = await proc.stdout.read(min(262144, count - sent))
                if not chunk:
                    break
                writer.write(chunk)
                sent += len(chunk)
                await writer.drain()
        finally:
            await fs_finish(proc)
    finally:
        slot.release()


async def handle_fs(req, reader, writer):
    if req.path.startswith("/__adk/fs/raw/"):
        await fs_raw(req, reader, writer)
        return
    if req.path != "/__adk/fs/stat" or req.method != "GET":
        await respond(writer, 404, {"error": "not found"})
        return
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"error": "not signed in"})
        return
    q = lambda k: (req.query.get(k) or [""])[0]
    loc, path, cwd = q("loc") or FS_LOCAL, q("path").strip(), q("cwd").strip()
    if (loc != FS_LOCAL and not REMOTE_RE.match(loc)) or fs_bad_text(path) or (cwd and fs_bad_text(cwd)):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    if cwd and not cwd.startswith(("/", "~")):
        cwd = ""
    try:
        res = await fs_stat(loc, path, cwd)
    except FsError as e:
        res = {"ok": False, "error": e.code, "detail": e.detail, "loc": loc, "path": path}
    await respond(writer, 200, res)


# ---------------------------------------------------------------- conversation search + quota (status bar)
CJK_RE = re.compile(u"[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]")
USAGE_CACHE = {"at": 0.0, "data": None, "lock": None}
USAGE_TTL = 60.0


async def run_cli(argv, timeout):
    """Run a command; (returncode, stdout bytes, stderr text). stderr goes to a temp file because an
    SSH master started by ControlPersist (agent-deck's remote verbs) would hold a pipe open."""
    err = tempfile.TemporaryFile()
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=err,
            start_new_session=True, limit=1 << 20)
    except OSError as e:
        err.close()
        return 127, b"", str(e)
    out = b""
    try:
        async def read_all():
            buf = b""
            while len(buf) < (16 << 20):
                chunk = await proc.stdout.read(65536)
                if not chunk:
                    break
                buf += chunk
            return buf
        out = await asyncio.wait_for(read_all(), timeout)
        await asyncio.wait_for(proc.wait(), 5)
    except (asyncio.TimeoutError, asyncio.CancelledError) as e:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        err.close()
        if isinstance(e, asyncio.CancelledError):
            raise
        return 124, out, "timeout"
    try:
        err.seek(0)
        etext = err.read()[-600:].decode("utf-8", "replace").strip()
    finally:
        err.close()
    return proc.returncode, out, etext


def json_from(out):
    text = out.decode("utf-8", "replace")
    i = text.find("{")
    if i < 0:
        return None
    try:
        return json.loads(text[i:])
    except ValueError:
        return None


def ad_cmd(loc, *args):
    base = [State.ad] + State.ad_args
    return base + list(args) if loc == FS_LOCAL else base + ["remote", loc] + list(args)


def clean_snippet(s):
    s = s.replace('\\r', ' ').replace('\\n', ' ').replace('\\t', ' ').replace('\\"', '"').replace('\\\\', '\\')
    s = re.sub(r'\\u([0-9a-fA-F]{4})', lambda m: chr(int(m.group(1), 16)), s)
    return re.sub(r"\s+", " ", s).strip()[:400]


def json_text_around(raw, q):
    """The JSON string value (message text) around the match in a raw transcript line."""
    i = raw.find(q)
    if i < 0:
        return clean_snippet(raw)[:240]
    left = i
    while left > 0 and not (raw[left - 1] == '"' and (left < 2 or raw[left - 2] != '\\')):
        left -= 1
    right = i + len(q)
    while right < len(raw) and not (raw[right] == '"' and raw[right - 1] != '\\'):
        right += 1
    text = clean_snippet(raw[left:right])
    j = text.find(q)
    if len(text) > 220 and j >= 0:
        a = max(0, j - 80)
        text = ("…" if a else "") + text[a:a + 220] + ("…" if a + 220 < len(text) else "")
    return text


def slim_hit(h, exact=False):
    return {"title": str(h.get("title") or ""), "deck_id": str(h.get("deck_id") or ""), "cwd": str(h.get("cwd") or ""),
            "harness": str(h.get("harness") or ""), "started_at": h.get("started_at") or 0,
            "ended_at": h.get("ended_at") or h.get("started_at") or 0, "snippet": str(h.get("snippet") or ""),
            "body_hits": h.get("body_hits") or 0, "card_hit": bool(h.get("card_hit")), "exact": exact,
            "native_id": str(h.get("native_id") or ""), "missing": bool(h.get("missing")),
            "sidechain": bool(h.get("sidechain"))}


async def recall_fts(loc, q, limit):
    rc, out, err = await run_cli(ad_cmd(loc, "recall", "search", q, "--json", "--limit", str(limit)), 45)
    d = json_from(out)
    if not isinstance(d, dict):
        return [], (err or "agent-deck recall search 沒有回應")[-300:]
    if d.get("success") is False and not d.get("result"):
        return [], str(d.get("error") or "recall search failed")[:300]
    res = d.get("result") or {}
    return [slim_hit(h) for h in (res.get("hits") or []) if isinstance(h, dict)], ""


def search_terms(q):
    """Words of a query for the literal search: quotes and trailing * dropped, AND / OR / NOT ignored."""
    out = []
    for quoted, word in re.findall(r'"([^"]+)"|(\S+)', q):
        t = (quoted or word).strip().strip('"').rstrip("*")
        if t and t.upper() not in ("AND", "OR", "NOT") and t not in out:
            out.append(t)
    return out[:6]


async def recall_exact(loc, q):
    """Literal search in the transcript files, mapped to sessions through `recall sessions`.
    Returns (hits, error, partial)."""
    terms = search_terms(q) or [q]
    terms.sort(key=lambda t: -len(t.encode("utf-8")))       # the longest word first: fewest files to check
    first = terms[0]
    async def files():
        async with fs_slot(loc):
            proc = await fs_start(loc, ["grep"] + terms)
            try:
                buf = b""
                async def read_all():
                    nonlocal buf
                    while len(buf) < (4 << 20):
                        chunk = await proc.stdout.read(65536)
                        if not chunk:
                            break
                        buf += chunk
                try:
                    await asyncio.wait_for(read_all(), 40)
                    await asyncio.wait_for(proc.wait(), 5)
                except asyncio.TimeoutError:
                    pass
                if not buf and proc.returncode not in (None, 0):
                    raise FsError(502, "ssh" if loc != FS_LOCAL else "exec", fs_errtext(proc) or "沒有回應")
                return buf
            finally:
                await fs_finish(proc)
    try:
        raw, (rc, sout, serr) = await asyncio.gather(
            files(), run_cli(ad_cmd(loc, "recall", "sessions", "--json", "--limit", "5000", "--subagents"), 45))
    except FsError as e:
        return [], e.detail or e.code, False
    rows = {}
    d = json_from(sout)
    if isinstance(d, dict):
        items = d.get("result") if isinstance(d.get("result"), list) else (d.get("sessions") or (d.get("result") or {}).get("sessions") or [])
        for r in items if isinstance(items, list) else []:
            if isinstance(r, dict) and r.get("path"):
                rows[posixpath.normpath(str(r["path"]))] = r
    hits = []
    partial = False
    for line in raw.decode("utf-8", "replace").split("\n"):
        if line.startswith("P "):
            partial = True
            continue
        if not line.startswith("G "):
            continue
        parts = line[2:].split("\t", 2)
        if len(parts) < 2:
            continue
        mtime, path = int_arg(parts[0].split(".")[0], 0, 0, 1 << 40), posixpath.normpath(parts[1])
        r = rows.get(path) or {}
        h = slim_hit(r, True)
        h["snippet"] = json_text_around(parts[2] if len(parts) > 2 else "", first)
        h["ended_at"] = h["ended_at"] or mtime
        h["path"] = path
        if not h["title"]:
            h["title"] = posixpath.basename(path)
        hits.append(h)
    hits.sort(key=lambda h: -(h["ended_at"] or 0))
    return hits[:40], "", partial


async def search_loc(loc, text, limit, force_exact):
    t0 = time.monotonic()
    jobs = [recall_fts(loc, text, limit)]
    exact = bool(CJK_RE.search(text)) or force_exact
    if exact:
        jobs.append(recall_exact(loc, text))
    results = await asyncio.gather(*jobs)
    hits, errors, seen, partial = [], [], set(), False
    for r in results:
        found, err = r[0], r[1]
        if len(r) > 2 and r[2]:
            partial = True
        if err:
            errors.append(err)
        for h in found:
            key = h["native_id"] or h.get("path") or (h["deck_id"] + h["title"])
            if key in seen:
                continue
            seen.add(key)
            hits.append(h)
    return {"ok": bool(hits) or not errors, "loc": loc, "hits": hits, "exact": exact, "partial": partial,
            "error": "；".join(dict.fromkeys(errors))[:400] if errors else "",
            "elapsed_ms": int((time.monotonic() - t0) * 1000)}


async def handle_recall(req, reader, writer):
    """GET /__adk/recall?q=..&locs=_local,liz_server,..  ->  one JSON line per machine as each finishes.
    One connection for all machines (the window only gets 6 per host), and closing it stops the work."""
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    q = lambda k: (req.query.get(k) or [""])[0]
    text = q("q").strip().lstrip("-").strip()
    limit = int_arg(q("limit"), 20, 1, 60)
    locs = [x for x in dict.fromkeys((q("locs") or q("loc") or FS_LOCAL).split(",")) if x][:16]
    if not text or fs_bad_text(text, 300) or any(x != FS_LOCAL and not REMOTE_RE.match(x) for x in locs):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nCache-Control: no-store\r\n"
                 b"X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n")
    await writer.drain()
    tasks = {asyncio.ensure_future(search_loc(x, text, limit, q("exact") == "1")): x for x in locs}
    gone = asyncio.ensure_future(reader.read(1))
    pending = set(tasks)
    try:
        while pending:
            done, _ = await asyncio.wait(pending | {gone}, return_when=asyncio.FIRST_COMPLETED)
            if gone in done:
                return
            pending -= done
            for t in done:
                try:
                    res = t.result()
                except Exception as e:  # noqa: BLE001 - one machine failing must not end the others
                    res = {"ok": False, "loc": tasks[t], "hits": [], "error": str(e)[:200]}
                writer.write((json.dumps(res) + "\n").encode("utf-8"))
                await writer.drain()
    finally:
        for t in list(pending) + [gone]:
            if not t.done():
                t.cancel()


# ---------------------------------------------------------------- chat history
# A read-only, notebook-style view of a local Claude session's transcript (the .jsonl Claude Code keeps).
# The terminal only shows what is left in its scrollback; the transcript has every turn.
CHAT_CAP = 20000          # characters of one message sent to the page
CHAT_RES_CAP = 6000       # characters of one tool result
CHAT_CACHE_MAX = 3
CHAT_FRESH = 5.0          # a live session's file changes all the time: a parse this young is good enough
CHAT_LINE_MAX = 64 << 20  # a single transcript line (a pasted image) bigger than this is skipped, not loaded
CHAT_CACHE = {}           # real path -> (checked_at, mtime_ns, size, turns)
CHAT_LOCK = threading.Lock()   # one parse at a time; a second request for the same file then finds it cached
CHAT_LIST = {"t": 0.0, "rows": []}
CHAT_ROOTS = []
CHAT_EDIT_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")
CHAT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


def chat_roots():
    if not CHAT_ROOTS:
        roots = [os.path.join(os.path.expanduser("~"), ".claude", "projects")]
        if os.environ.get("CLAUDE_CONFIG_DIR"):
            roots.append(os.path.join(os.environ["CLAUDE_CONFIG_DIR"], "projects"))
        CHAT_ROOTS.extend(os.path.realpath(r) for r in roots)
    return CHAT_ROOTS


def chat_transcript(path):
    """The real path of a Claude transcript, or None. Only ever a .jsonl under Claude's own projects folder."""
    try:
        real = os.path.realpath(str(path or ""))
    except (OSError, ValueError):
        return None
    if not real.endswith(".jsonl") or not os.path.isfile(real):
        return None
    return real if any(real.startswith(r + os.sep) for r in chat_roots()) else None


def chat_cap(s, n):
    s = s if isinstance(s, str) else ""
    return s if len(s) <= n else s[:n] + "\n…（太長，已截斷）"


def chat_text(content):
    if isinstance(content, str):
        return content
    out = []
    for b in content if isinstance(content, list) else []:
        if isinstance(b, dict):
            if b.get("type") == "text":
                out.append(str(b.get("text") or ""))
            elif b.get("type") == "image":
                out.append("[圖片]")
    return "\n".join(out)


def chat_tool_sum(inp):
    for k in ("command", "file_path", "path", "pattern", "url", "query", "description", "prompt", "notebook_path"):
        v = inp.get(k)
        if isinstance(v, str) and v.strip():
            return re.sub(r"\s+", " ", v).strip()[:240]
    return re.sub(r"\s+", " ", json.dumps(inp, ensure_ascii=False))[:240]


def chat_parse(path):
    """The transcript as turns: one per thing you typed, with what Claude said and did after it."""
    turns, cur, pend = [], None, {}
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            # the big bookkeeping lines ("api-request…") start with their type; skip them unread
            if len(line) > CHAT_LINE_MAX or (line.startswith('{"type":"') and not line.startswith(('{"type":"user"', '{"type":"assistant"'))):
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict) or d.get("isSidechain") or not isinstance(d.get("message"), dict):
                continue
            kind, ts, content = d.get("type"), str(d.get("timestamp") or ""), d["message"].get("content")
            if kind == "user":
                if isinstance(content, list) and content and all(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
                    for b in content:
                        it = pend.pop(b.get("tool_use_id"), None)
                        if it is not None:
                            r = b.get("content")
                            it["res"] = chat_cap(chat_text(r) if not isinstance(r, str) else r, CHAT_RES_CAP)
                            it["err"] = bool(b.get("is_error"))
                    if cur:
                        cur["end"] = ts
                    continue
                text = chat_text(content)
                s = text.strip()
                if d.get("isMeta") or not s or s.startswith(("<local-command-stdout>", "<local-command-caveat>", "<system-reminder>")):
                    continue
                if s.startswith("[Request interrupted"):
                    if cur:
                        cur["interrupted"], cur["end"] = True, ts
                    continue
                if s.startswith("<task-notification>"):
                    # a background task finished: Claude's own plumbing, not something you typed; keep it inside the turn
                    if cur is not None:
                        m2 = re.search(r"<summary>(.*?)</summary>", s, re.S)
                        cur["items"].append({"k": "note", "t": chat_head(m2.group(1) if m2 else s, 300)})
                        cur["end"] = ts
                    continue
                compact = bool(d.get("isCompactSummary")) or s.startswith("This session is being continued from a previous conversation")
                if "<command-name>" in s[:300]:
                    a = re.search(r"<command-name>(.*?)</command-name>", s, re.S)
                    b = re.search(r"<command-args>(.*?)</command-args>", s, re.S)
                    text = ((a.group(1) if a else "") + " " + (b.group(1) if b else "")).strip()
                cur = {"n": len(turns), "ts": ts, "end": ts, "text": chat_cap(text, CHAT_CAP), "compact": compact,
                       "interrupted": False, "items": [], "files": []}
                turns.append(cur)
            elif kind == "assistant" and cur is not None:
                cur["end"] = ts
                for b in content if isinstance(content, list) else []:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "text" and str(b.get("text") or "").strip():
                        cur["items"].append({"k": "text", "t": chat_cap(b["text"], CHAT_CAP)})
                    elif b.get("type") == "tool_use":
                        inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                        it = {"k": "tool", "name": str(b.get("name") or "")[:60], "sum": chat_tool_sum(inp),
                              "inp": chat_cap(json.dumps(inp, ensure_ascii=False, indent=1), 3000), "res": None, "err": False}
                        pend[b.get("id")] = it
                        cur["items"].append(it)
                        fp = inp.get("file_path") or inp.get("notebook_path")
                        if it["name"] in CHAT_EDIT_TOOLS and isinstance(fp, str):
                            base = posixpath.basename(fp)
                            if base and base not in cur["files"]:
                                cur["files"].append(base)
    return turns


def chat_load(path):
    """Parsed turns, cached until the file changes (a long transcript takes a moment to read)."""
    with CHAT_LOCK:
        now = time.monotonic()
        hit = CHAT_CACHE.get(path)
        if hit and now - hit[0] < CHAT_FRESH:
            return hit[3]
        try:
            s = os.stat(path)
        except OSError:
            return None
        if hit and hit[1] == s.st_mtime_ns and hit[2] == s.st_size:
            CHAT_CACHE[path] = (now, hit[1], hit[2], hit[3])
            return hit[3]
        turns = chat_parse(path)
        CHAT_CACHE.pop(path, None)
        while len(CHAT_CACHE) >= CHAT_CACHE_MAX:
            CHAT_CACHE.pop(next(iter(CHAT_CACHE)))
        CHAT_CACHE[path] = (time.monotonic(), s.st_mtime_ns, s.st_size, turns)
        return turns


def chat_head(s, n):
    s = re.sub(r"\s+", " ", s or "").strip()
    return s if len(s) <= n else s[:n] + "…"


def chat_plain(s):
    """Markdown noise out of a one-line preview (the full message is shown as written)."""
    s = re.sub(r"```[^\n]*\n?", " ", s)
    s = re.sub(r"^[\s|:-]*-{3,}[\s|:-]*$", " ", s, flags=re.M)                       # table rule rows
    s = re.sub(r"^\s*\|(.*)\|\s*$", lambda m: m.group(1).replace("|", " · "), s, flags=re.M)
    s = re.sub(r"^\s{0,3}#{1,6}\s*", "", s, flags=re.M)
    return s.replace("**", "").replace("`", "")


def chat_result_idx(items):
    """Which items are the answer rather than the work: everything Claude said after its last tool call, and the
    longest piece of text (the report is often in the middle, followed by a short "memory updated" line)."""
    texts = [i for i, it in enumerate(items) if it["k"] == "text"]
    if not texts:
        return []
    last_tool = max([i for i, it in enumerate(items) if it["k"] == "tool"] or [-1])
    keep = {i for i in texts if i > last_tool}
    keep.add(max(texts, key=lambda i: len(items[i]["t"])))
    return sorted(keep)


def chat_row(t):
    texts = [it["t"] for it in t["items"] if it["k"] == "text"]
    return {"n": t["n"], "ts": t["ts"], "end": t["end"], "q": chat_head(t["text"], 200),
            "a": chat_head(chat_plain(max(texts, key=len)), 240) if texts else "", "tools": sum(1 for it in t["items"] if it["k"] == "tool"),
            "files": t["files"][:6], "compact": t["compact"], "interrupted": t["interrupted"]}


def chat_search(turns, q):
    pat, hits = re.compile(re.escape(q), re.I), []      # on the original text, so offsets stay right
    for t in turns:
        found, count = None, 0
        parts = [("你", t["text"])] + [("Claude", it["t"]) for it in t["items"] if it["k"] == "text"] + \
                [("工具", it["sum"]) for it in t["items"] if it["k"] == "tool"]
        for who, text in parts:
            for mm in pat.finditer(text):
                count += 1
                if found is None:
                    a = max(0, mm.start() - 60)
                    found = {"who": who, "snip": ("…" if a else "") + chat_head(chat_plain(text[a:mm.end() + 120]), 220)}
        if found:
            hits.append(dict(chat_row(t), who=found["who"], snip=found["snip"], count=count))
            if len(hits) >= 200:
                break
    return hits


async def chat_sessions(fresh=False):
    """Local sessions that have a Claude transcript: {id, title, path, status, last, ok}."""
    now = time.monotonic()
    if not fresh and now - CHAT_LIST["t"] < 5 and CHAT_LIST["rows"]:
        return CHAT_LIST["rows"]
    rc, out, err = await run_cli(ad_cmd(FS_LOCAL, "list", "--json"), 30)
    text = out.decode("utf-8", "replace")
    i = min([x for x in (text.find("["), text.find("{")) if x >= 0] or [-1])
    try:
        data = json.loads(text[i:]) if i >= 0 else None
    except ValueError:
        data = None
    data = data.get("sessions") if isinstance(data, dict) else data

    def resolve():      # file-system calls: off the event loop (it also carries every terminal)
        rows = []
        for s in data if isinstance(data, list) else []:
            if not isinstance(s, dict) or not CHAT_ID_RE.match(str(s.get("id") or "")):
                continue
            real = chat_transcript(s.get("transcript_path"))
            rows.append({"id": s["id"], "title": str(s.get("title") or "")[:120], "path": str(s.get("path") or "")[:300],
                         "status": str(s.get("status") or ""), "last": str(s.get("last_activity_at") or ""),
                         "archived": bool(s.get("archived")), "tool": str(s.get("tool") or ""), "ok": bool(real), "_real": real})
        return rows
    rows = await asyncio.get_event_loop().run_in_executor(None, resolve)
    CHAT_LIST["t"], CHAT_LIST["rows"] = now, rows
    return rows


# ---------------------------------------------------------------- background jobs of local sessions
# agent-deck only sees the agent's prompt, so a session whose agent started a background process (dev server, build,
# watcher) looks idle. Look at the process tree under each session's tmux pane instead. Every agent keeps a few
# long-lived helper children (MCP servers, agent-deck recall, qmd), which are not jobs.
BG_HELPER_RE = re.compile(r"mcp|npm exec|npx\b|agent-deck\s+recall|\bqmd\b|codex-code-mode-host|/\.codex/packages/", re.I)
# Only tools whose helper processes have been checked. Any other tool is left alone (agent-deck's own status),
# because an untested CLI's resident helpers would be mistaken for background jobs.
BG_TOOLS = ("claude", "codex")
BG_CACHE = {"t": 0.0, "data": {}, "lock": None}


def listening_inodes():
    found = set()
    for name in ("tcp", "tcp6"):
        try:
            with open("/proc/net/" + name) as f:
                found.update(p[9] for p in (line.split() for line in f) if len(p) > 9 and p[3] == "0A")
        except OSError:
            pass
    return found


def is_service(pid, kids, inodes):
    """Whether this job listens on a TCP port, such as a dev server. It does not end by itself, so nobody waits for it."""
    todo = [pid]
    while todo:
        p = todo.pop()
        todo += kids.get(p, [])
        try:
            fds = os.listdir("/proc/%d/fd" % p)
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink("/proc/%d/fd/%s" % (p, fd))
            except OSError:
                continue
            if target.startswith("socket:[") and target[8:-1] in inodes:
                return True
    return False


def bg_mark(text):
    """Filter for desktop.sh: `agent-deck list --json`, where sessions whose only background work is a service get the
    substate background-service. agent-deck calls both kinds running, but these will never go on by themselves."""
    data = json.loads(text)
    rows = data.get("sessions") if isinstance(data, dict) else data
    rows = [s for s in rows or [] if isinstance(s, dict) and s.get("status") == "running"
            and s.get("substate") == "background-work" and s.get("tmux_session")]
    if rows:
        out = subprocess.run(["tmux", "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10).stdout
        panes = {}
        for line in out.decode("utf-8", "replace").splitlines():
            name, _, pid = line.partition("\t")
            if pid.isdigit():
                panes.setdefault(name, int(pid))
        jobs = bg_scan({s["tmux_session"]: panes[s["tmux_session"]] for s in rows if s["tmux_session"] in panes})
        for s in rows:
            mine = jobs.get(s["tmux_session"])
            if mine and all(j["service"] for j in mine):
                s["substate"] = "background-service"
    return json.dumps(data, ensure_ascii=False)


def bg_scan(panes):
    """panes: {session_id: pane_pid} -> {session_id: [{pid, age, cmd, service}]} from /proc (blocking; run in an executor)."""
    procs = {}
    try:
        hz = os.sysconf("SC_CLK_TCK") or 100
        with open("/proc/uptime") as f:
            up = float(f.read().split()[0])
    except (OSError, ValueError):
        return {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/%s/stat" % name, "rb") as f:
                raw = f.read().decode("utf-8", "replace")
            rest = raw[raw.rindex(")") + 2:].split()
            state, ppid, start = rest[0], int(rest[1]), int(rest[19])
            with open("/proc/%s/cmdline" % name, "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode("utf-8", "replace").strip()
        except (OSError, ValueError, IndexError):
            continue
        if state in ("Z", "X"):
            continue
        procs[int(name)] = (ppid, cmd, max(0, int(up - start / hz)))
    kids = {}
    for pid, (ppid, _, _) in procs.items():
        kids.setdefault(ppid, []).append(pid)
    inodes = listening_inodes()
    out = {}
    for sid, root in panes.items():
        jobs = []
        for pid in kids.get(root, []):
            cmd = procs[pid][1]
            if BG_HELPER_RE.search(cmd):
                continue
            # claude runs a background command as `bash -c '... eval <command>'`: show the command part
            m = re.search(r"eval\s+(.*)$", cmd)
            shown = (m.group(1) if m else cmd).replace("'\"'\"'", "'").strip().strip("'\"")
            jobs.append({"pid": pid, "age": procs[pid][2], "cmd": shown[:200],
                         "service": is_service(pid, kids, inodes)})
        if jobs:
            out[sid] = jobs
    return out


async def bg_jobs():
    if BG_CACHE["lock"] is None:
        BG_CACHE["lock"] = asyncio.Lock()
    async with BG_CACHE["lock"]:
        now = time.monotonic()
        if now - BG_CACHE["t"] < 4:
            return BG_CACHE["data"]
        rc, out, _ = await run_cli(ad_cmd(FS_LOCAL, "list", "--json"), 30)
        text = out.decode("utf-8", "replace")
        i = min([x for x in (text.find("["), text.find("{")) if x >= 0] or [-1])
        try:
            data = json.loads(text[i:]) if i >= 0 else None
        except ValueError:
            data = None
        data = data.get("sessions") if isinstance(data, dict) else data
        by_tmux = {str(s.get("tmux_session")): str(s.get("id")) for s in (data if isinstance(data, list) else [])
                   if isinstance(s, dict) and s.get("tmux_session") and s.get("id") and s.get("tool") in BG_TOOLS}
        rc, out, _ = await run_cli(["tmux", "list-panes", "-a", "-F", "#{session_name}\t#{pane_pid}"], 10)
        panes = {}
        for line in out.decode("utf-8", "replace").splitlines():
            n, _, p = line.partition("\t")
            if n in by_tmux and p.isdigit() and by_tmux[n] not in panes:
                panes[by_tmux[n]] = int(p)
        result = await asyncio.get_event_loop().run_in_executor(None, bg_scan, panes) if panes else {}
        BG_CACHE["t"], BG_CACHE["data"] = now, result
        return result


async def handle_bg(req, writer):
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    await respond(writer, 200, {"ok": True, "jobs": await bg_jobs()})


async def handle_chat_page(req, writer):
    try:
        with open(os.path.join(State.static_dir, "chat.html"), "rb") as f:
            body = f.read()
    except OSError:
        await respond(writer, 404, {"error": "missing chat.html"})
        return
    # Only the page's own inline script may run (pinned by its hash), so injected markup could not add another,
    # and it can only talk to this proxy. Transcript text is still shown through textContent only.
    m = re.search(rb"<script>(.*?)</script>", body, re.S)
    digest = base64.b64encode(hashlib.sha256(m.group(1)).digest()).decode() if m else ""
    csp = ("default-src 'none'; script-src 'sha256-%s'; style-src 'unsafe-inline'; connect-src 'self'; "
           "base-uri 'none'; form-action 'none'; frame-ancestors 'self'" % digest)
    await respond(writer, 200, body, "text/html; charset=utf-8",
                  [("Referrer-Policy", "no-referrer"), ("Content-Security-Policy", csp)])


async def handle_chat(req, writer):
    """GET /__adk/chat/sessions | turns?id= | turn?id=&n= | search?id=&q=   (read-only, this machine only)"""
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    q = lambda k: (req.query.get(k) or [""])[0]
    what = req.path.rsplit("/", 1)[1]
    if what == "sessions":
        rows = await chat_sessions(q("fresh") == "1")
        await respond(writer, 200, {"ok": True, "sessions": [{k: v for k, v in r.items() if k != "_real"} for r in rows]})
        return
    if what not in ("turns", "turn", "search") or not CHAT_ID_RE.match(q("id")):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    row = next((r for r in await chat_sessions() if r["id"] == q("id")), None)
    if row is None or not row["_real"]:
        await respond(writer, 404, {"ok": False, "error": "no-transcript"})
        return
    try:
        turns = await asyncio.get_event_loop().run_in_executor(None, chat_load, row["_real"])
    except Exception as e:  # noqa: BLE001 - an unreadable file is an answer, not a crash
        await respond(writer, 502, {"ok": False, "error": "read-failed: %s" % str(e)[:120]})
        return
    if turns is None:
        await respond(writer, 404, {"ok": False, "error": "no-transcript"})
        return
    if what == "turns":
        await respond(writer, 200, {"ok": True, "title": row["title"], "path": row["path"], "turns": [chat_row(t) for t in turns]})
    elif what == "search":
        text = q("q").strip()
        if not text or len(text) > 200:
            await respond(writer, 400, {"ok": False, "error": "bad-request"})
            return
        await respond(writer, 200, {"ok": True, "hits": chat_search(turns, text)})
    else:
        try:
            n = int(q("n"))
        except ValueError:
            n = -1
        if not 0 <= n < len(turns):
            await respond(writer, 404, {"ok": False, "error": "no-such-turn"})
            return
        t = turns[n]
        await respond(writer, 200, {"ok": True, "n": n, "ts": t["ts"], "end": t["end"], "text": t["text"], "compact": t["compact"],
                                    "interrupted": t["interrupted"], "items": t["items"],
                                    "result": chat_result_idx(t["items"])})


def iso_epoch(s):
    m = re.match(r"^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)", str(s or ""))
    if not m:
        return 0
    import calendar
    return calendar.timegm(tuple(int(x) for x in m.groups()) + (0, 0, 0))


def win_label(minutes, fallback):
    try:
        m = int(minutes)
    except (TypeError, ValueError):
        return fallback
    if m % 1440 == 0:
        return "%dd" % (m // 1440)
    if m % 60 == 0:
        return "%dh" % (m // 60)
    return "%dm" % m


def parse_codex(line):
    try:
        d = json.loads(line)
    except ValueError:
        return None
    if not isinstance(d, dict):
        return None
    payload = d.get("payload") if isinstance(d.get("payload"), dict) else d
    rl = payload.get("rate_limits") or (payload.get("info") or {}).get("rate_limits") if isinstance(payload, dict) else None
    if not isinstance(rl, dict):
        return None
    at = iso_epoch(d.get("timestamp")) or int(time.time())
    windows = []
    for key, kind, fallback in (("primary", "five_hour", "5h"), ("secondary", "seven_day", "7d")):
        w = rl.get(key)
        if not isinstance(w, dict) or w.get("used_percent") is None:
            continue
        resets = w.get("resets_at")
        if resets is None and w.get("resets_in_seconds") is not None:
            resets = at + int(w.get("resets_in_seconds") or 0)
        label = win_label(w.get("window_minutes"), fallback)
        windows.append({"kind": kind if label in ("5h", "7d") else "other", "label": label,
                        "used_percentage": float(w.get("used_percent") or 0), "resets_at": int(resets) if resets else None})
    if not windows:
        return None
    return {"id": "codex", "label": "Codex", "windows": windows, "updated_at": at, "stale": time.time() - at > 3 * 3600}


async def usage_for(loc, remote_info):
    if loc == FS_LOCAL:
        args = ["usage", State.ad] + State.ad_args
    else:
        ad, prof = remote_info
        args = ["usage", ad or "agent-deck"] + (["-p", prof] if prof and prof != "default" else [])
    try:
        async with fs_slot(loc):
            proc = await fs_start(loc, args)
            try:
                buf = b""
                async def read_all():
                    nonlocal buf
                    while len(buf) < (2 << 20):
                        chunk = await proc.stdout.read(65536)
                        if not chunk:
                            break
                        buf += chunk
                try:
                    await asyncio.wait_for(read_all(), 30)
                except asyncio.TimeoutError:
                    pass
                errtext = fs_errtext(proc) if not buf else ""
            finally:
                await fs_finish(proc)
    except FsError as e:
        return {"loc": loc, "providers": [], "error": e.detail or e.code}
    providers = []
    for line in buf.decode("utf-8", "replace").split("\n"):
        if line.startswith("U "):
            try:
                rep = json.loads(line[2:])
            except ValueError:
                continue
            for p in (rep.get("providers") or []) if isinstance(rep, dict) else []:
                if isinstance(p, dict) and p.get("windows"):
                    providers.append({"id": p.get("id"), "label": p.get("label") or p.get("id"), "plan": p.get("plan") or "",
                                      "windows": p.get("windows"), "updated_at": p.get("updated_at") or 0,
                                      "stale": bool(p.get("stale")), "error": p.get("error") or ""})
        elif line.startswith("X "):
            c = parse_codex(line[2:])
            if c:
                providers.append(c)
    return {"loc": loc, "providers": providers, "error": "" if (providers or buf) else (errtext or "")[:200]}


async def remote_infos():
    """name -> (agent_deck_path, profile) for every configured remote."""
    rc, out, err = await run_cli([State.ad] + State.ad_args + ["remote", "list", "--json"], 30)
    try:
        rows = json.loads(out.decode("utf-8", "replace") or "[]")
    except ValueError:
        rows = []
    if isinstance(rows, dict):
        rows = rows.get("remotes") or []
    info = {}
    for r in rows if isinstance(rows, list) else []:
        if isinstance(r, dict) and r.get("name") and REMOTE_RE.match(str(r["name"])):
            info[str(r["name"])] = (str(r.get("agent_deck_path") or "agent-deck"), str(r.get("profile") or ""))
    return info


async def handle_usage(req, writer):
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    if USAGE_CACHE["lock"] is None:
        USAGE_CACHE["lock"] = asyncio.Lock()
    fresh = (req.query.get("refresh") or [""])[0] == "1"
    async with USAGE_CACHE["lock"]:
        if fresh or not USAGE_CACHE["data"] or time.monotonic() - USAGE_CACHE["at"] > USAGE_TTL:
            infos = await remote_infos()
            jobs = [usage_for(FS_LOCAL, None)] + [usage_for(n, infos[n]) for n in sorted(infos)]
            machines = await asyncio.gather(*jobs)
            USAGE_CACHE["data"] = {"ok": True, "now": int(time.time()), "machines": machines}
            USAGE_CACHE["at"] = time.monotonic()
        data = dict(USAGE_CACHE["data"], now=int(time.time()))
    await respond(writer, 200, data)


# ---------------------------------------------------------------- restart a remote's sessions
RESTART_MAX = 64
RESTART_PARALLEL = 3
RESTART_TIMEOUT = 90


async def handle_remote_action(req, reader, writer):
    """Run a single explicitly selected remote session action."""
    if req.method != "POST":
        await respond(writer, 405, {"ok": False, "error": "POST only"})
        return
    if cross_site(req) or not same_origin(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    try:
        length = int(req.get("content-length") or "0")
        if not 0 < length <= 4096:
            raise ValueError("bad length")
        data = json.loads((await reader.readexactly(length)).decode("utf-8"))
        remote, sid, action = data.get("remote"), data.get("id"), data.get("action")
        title = data.get("title", "")
        if isinstance(title, str):
            title = title.strip()
        if (not isinstance(remote, str) or not REMOTE_RE.fullmatch(remote)
                or not isinstance(sid, str) or not SESSION_RE.fullmatch(sid)
                or action not in ("start", "stop", "restart", "fork")
                or not isinstance(title, str) or len(title) > 100
                or (title and (action != "fork" or re.search(r"[\x00-\x1f\x7f]", title)))):
            raise ValueError("bad action")
    except (ValueError, AttributeError, UnicodeError, asyncio.IncompleteReadError):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    argv = [State.ad] + State.ad_args + ["remote", remote, "session", action, sid]
    if title:
        argv += ["-t", title]
    rc, out, err = await run_cli(argv, RESTART_TIMEOUT)
    output = out.decode("utf-8", "replace")
    message = ((err or output) if rc else output).strip().replace("\r", "")
    if rc and not message:
        message = "exit %s" % rc
    await respond(writer, 200, {"ok": rc == 0, "message": message[-1000:]})


async def restart_one(remote, sid):
    return await session_verb(remote, sid, "restart")


async def session_verb(remote, sid, verb):
    """agent-deck remote <name> session <verb> <id> -> {"id", "ok"[, "error"]}"""
    argv = [State.ad] + State.ad_args + ["remote", remote, "session", verb, sid]
    rc, out, err = await run_cli(argv, RESTART_TIMEOUT)
    if rc == 0:
        return {"id": sid, "ok": True}
    text = (err or out.decode("utf-8", "replace") or "").strip().replace("\r", "")
    return {"id": sid, "ok": False, "error": (text.splitlines() or ["exit %s" % rc])[-1][:300]}


async def handle_restart(req, reader, writer):
    """POST /__adk/remote/restart?remote=NAME  body {"ids": [...]}
    -> one JSON line per session as it finishes: agent-deck remote NAME session restart <id>."""
    length = int(req.get("content-length") or "0")
    raw = await reader.readexactly(length) if 0 < length <= 65536 else b""
    if req.method != "POST":
        await respond(writer, 405, {"ok": False, "error": "POST only"})
        return
    if cross_site(req) or not same_origin(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    remote = (req.query.get("remote") or [""])[0]
    try:
        ids = json.loads(raw.decode("utf-8") or "{}").get("ids")
    except (ValueError, AttributeError):
        ids = None
    ids = [x for x in dict.fromkeys(ids)] if isinstance(ids, list) else []
    if (not REMOTE_RE.match(remote) or not ids or len(ids) > RESTART_MAX
            or not all(isinstance(x, str) and SESSION_RE.match(x) for x in ids)):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    log("restart %d session(s) on %s" % (len(ids), remote))
    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nCache-Control: no-store\r\n"
                 b"X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n")
    await writer.drain()
    sem = asyncio.Semaphore(RESTART_PARALLEL)

    async def job(sid):
        async with sem:
            return await restart_one(remote, sid)

    tasks = {asyncio.ensure_future(job(x)): x for x in ids}
    pending = set(tasks)
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                try:
                    res = t.result()
                except Exception as e:  # noqa: BLE001 - one session failing must not end the others
                    res = {"id": tasks[t], "ok": False, "error": str(e)[:200]}
                writer.write((json.dumps(res) + "\n").encode("utf-8"))
                await writer.drain()
    finally:
        # a window that went away does not cancel a restart already started on the server
        for t in pending:
            if not t.done():
                t.cancel()


# ---------------------------------------------------------------- create a session on a remote
# agent-deck remote <name> add <path> -t .. -c .. [-g ..] -json   (forwarded to that server; flags go AFTER the path)
# The path must be one an existing session of that server already uses.
TOOL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$")
CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


async def remote_session_paths(remote):
    """{normalised path: path as the server reports it} of the sessions of one remote; (None, reason) when the list could
    not be read (unreachable, timeout, not JSON) so the caller can say so instead of blaming the path."""
    rc, out, err = await run_cli([State.ad] + State.ad_args + ["remote", "sessions", remote, "--json"], 60)
    try:
        rows = json.loads(out.decode("utf-8", "replace") or "null")
    except ValueError:
        rows = None
    if isinstance(rows, dict):
        rows = rows.get("sessions")
    if rc != 0 or not isinstance(rows, list):
        return None, ((err or "").strip().splitlines() or ["無法讀取 %s 的 session 清單" % remote])[-1][:300]
    found = {}
    for s in rows:
        p = s.get("path") if isinstance(s, dict) else None
        if isinstance(p, str) and p.startswith("/"):
            found[posixpath.normpath(p)] = p
    return found, ""


async def handle_remote_capabilities(req, writer):
    """GET /__adk/remote/capabilities?remote=NAME -> {"ok", "tools": [..], "default": ".."} (read-only)."""
    if cross_site(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    remote = (req.query.get("remote") or [""])[0]
    if not REMOTE_RE.match(remote):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    rc, out, err = await run_cli([State.ad] + State.ad_args + ["remote", remote, "add", "--capabilities", "--json"], 60)
    try:
        data = json.loads(out.decode("utf-8", "replace"))
    except ValueError:
        data = None
    if rc != 0 or not isinstance(data, dict):
        await respond(writer, 200, {"ok": False, "error": ((err or "").strip().splitlines() or ["no answer"])[-1][:300]})
        return
    tools = [str(t.get("name")) for t in (data.get("tools") or []) if isinstance(t, dict) and TOOL_RE.match(str(t.get("name") or ""))]
    await respond(writer, 200, {"ok": True, "tools": tools, "default": str(data.get("default_tool") or "")})


async def handle_remote_create(req, reader, writer):
    """POST /__adk/remote/create {"remote","path","title","tool","group","start"} -> {"ok","id","started","message"}"""
    if req.method != "POST":
        await respond(writer, 405, {"ok": False, "error": "POST only"})
        return
    if cross_site(req) or not same_origin(req) or not has_login_cookie(req):
        await respond(writer, 401, {"ok": False, "error": "not signed in"})
        return
    try:
        length = int(req.get("content-length") or "0")
        if not 0 < length <= 8192:
            raise ValueError("bad length")
        data = json.loads((await reader.readexactly(length)).decode("utf-8"))
        remote, path, tool = data.get("remote"), data.get("path"), data.get("tool")
        title, group, start = data.get("title") or "", data.get("group") or "", bool(data.get("start"))
        if (not isinstance(remote, str) or not REMOTE_RE.fullmatch(remote)
                or not isinstance(path, str) or not path.startswith("/") or len(path) > 1024 or CTRL_RE.search(path)
                or not isinstance(tool, str) or not TOOL_RE.fullmatch(tool)
                or not isinstance(title, str) or len(title.strip()) > 100 or CTRL_RE.search(title)
                or not isinstance(group, str) or len(group.strip()) > 200 or CTRL_RE.search(group)):
            raise ValueError("bad request")
        title, group = title.strip(), group.strip()
    except (ValueError, AttributeError, UnicodeError, asyncio.IncompleteReadError):
        await respond(writer, 400, {"ok": False, "error": "bad-request"})
        return
    # A path is not limited to those of existing sessions (the dialog's 自訂路徑…): it only has to be a plain
    # absolute path. A folder that does not exist is reported by agent-deck itself.
    if ".." in path.split("/"):
        await respond(writer, 200, {"ok": False, "message": "路徑不可包含 .."})
        return
    path = posixpath.normpath(path)
    if path.startswith("//"):
        path = "/" + path.lstrip("/")
    # -t=<value> so a title or group that starts with '-' is never taken for a flag
    argv = [State.ad] + State.ad_args + ["remote", remote, "add", path, "-c", tool, "-json"]
    if title:
        argv.append("-t=" + title)
    if group:
        argv.append("-g=" + group)
    log("create session on %s (%s, %s)" % (remote, tool, path))
    rc, out, err = await run_cli(argv, RESTART_TIMEOUT)
    text = out.decode("utf-8", "replace")
    try:
        made = json.loads(text)
    except ValueError:
        made = None
    if rc != 0 or not isinstance(made, dict) or not made.get("success") or not made.get("id"):
        msg = (err or text or "").strip().replace("\r", "")
        await respond(writer, 200, {"ok": False, "message": ((msg.splitlines() or ["exit %s" % rc])[-1])[:300]})
        return
    sid = str(made["id"])
    started, warn = False, ""
    if start and SESSION_RE.match(sid):
        res = await session_verb(remote, sid, "start")
        started = res["ok"]
        if not started:
            warn = "已建立，但啟動失敗：" + res.get("error", "")
    await respond(writer, 200, {"ok": True, "id": sid, "started": started, "warn": warn})


# ---------------------------------------------------------------- remote terminal (WebSocket <-> PTY)
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
REMOTE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,63}$")
SESSION_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
MAX_TERMINALS = 12
MAX_FRAME = 4 * 1024 * 1024


def has_login_cookie(req):
    """agent-deck's own HttpOnly login cookie (set by the ?token= visit) must match the token."""
    if not State.token:
        return False
    for part in (req.get("cookie") or "").split(";"):
        k, _, v = part.strip().partition("=")
        if k == "agentdeck_token" and v and hmac.compare_digest(v.encode(), State.token.encode()):
            return True
    return False


def same_origin(req):
    origin = req.get("origin") or ""
    host = (req.get("host") or "").lower()
    return bool(origin) and urlsplit(origin).netloc.lower() == host


def ws_frame(payload, opcode):
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return head + payload


def unmask(data, mask):
    if not data:
        return data
    m = (mask * (len(data) // 4 + 1))[:len(data)]
    return (int.from_bytes(data, "big") ^ int.from_bytes(m, "big")).to_bytes(len(data), "big")


async def ws_read(reader):
    """One complete message: (opcode, payload). Handles fragmentation."""
    parts, first_op = [], None
    while True:
        h = await reader.readexactly(2)
        fin, op, masked, n = h[0] & 0x80, h[0] & 0x0F, h[1] & 0x80, h[1] & 0x7F
        if n == 126:
            n = struct.unpack("!H", await reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", await reader.readexactly(8))[0]
        if n > MAX_FRAME:
            raise ValueError("frame too large")
        mask = await reader.readexactly(4) if masked else None
        data = await reader.readexactly(n) if n else b""
        if mask:
            data = unmask(data, mask)
        if op >= 0x8:                       # control frames are never fragmented
            return op, data
        if first_op is None:
            first_op = op
        parts.append(data)
        if fin:
            return first_op, b"".join(parts)


def set_winsize(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass


def int_arg(text, default, lo, hi):
    try:
        return max(lo, min(hi, int(text)))
    except (TypeError, ValueError):
        return default


async def stop_child(pid):
    """SIGHUP like a closed terminal (ssh exits; the remote tmux session keeps running)."""
    for sig, wait in ((signal.SIGHUP, 0.5), (signal.SIGTERM, 0.5), (signal.SIGKILL, 1.0)):
        try:
            os.killpg(pid, sig)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            try:
                done, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                return None
            if done:
                return os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else status
            await asyncio.sleep(0.1)
    return None


async def handle_term(req, reader, writer):
    q = lambda k: (req.query.get(k) or [""])[0]
    if (req.get("upgrade") or "").lower() != "websocket" or not req.get("sec-websocket-key"):
        await respond(writer, 400, {"error": "websocket upgrade required"})
        return
    if not same_origin(req):
        await respond(writer, 403, {"error": "cross-origin request refused"})
        return
    if not has_login_cookie(req):
        await respond(writer, 401, {"error": "not signed in (reopen the window from the tray icon)"})
        return
    remote, session = q("remote"), q("session")
    if not REMOTE_RE.match(remote) or not SESSION_RE.match(session):
        await respond(writer, 400, {"error": "bad remote or session"})
        return
    if State.terminals >= MAX_TERMINALS:
        await respond(writer, 429, {"error": "too many terminals"})
        return
    cols, rows = int_arg(q("cols"), 120, 20, 500), int_arg(q("rows"), 32, 5, 300)

    accept = base64.b64encode(hashlib.sha1((req.get("sec-websocket-key") + WS_GUID).encode()).digest()).decode()
    writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  "Sec-WebSocket-Accept: %s\r\n\r\n" % accept).encode())
    await writer.drain()

    argv = [State.ad] + State.ad_args + ["remote", "attach", remote, session]
    env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor")
    pid, fd = pty.fork()
    if pid == 0:                             # child: the PTY is already our controlling terminal
        try:
            set_winsize(0, cols, rows)
            # this process was started in the background by a script (SIGINT / SIGQUIT ignored) and Python
            # ignores SIGPIPE: give the terminal's programs normal signals, so Ctrl+C works in them
            for sig in (signal.SIGINT, signal.SIGQUIT, signal.SIGPIPE, signal.SIGTERM, signal.SIGHUP, signal.SIGTSTP):
                signal.signal(sig, signal.SIG_DFL)
            os.execvpe(argv[0], argv, env)
        except Exception as e:               # noqa: BLE001 - report and leave
            os.write(2, ("agent-deck remote attach failed: %s\r\n" % e).encode())
        os._exit(127)

    State.terminals += 1
    log("term open %s/%s pid=%d (%dx%d)" % (remote, session, pid, cols, rows))
    set_winsize(fd, cols, rows)
    os.set_blocking(fd, False)
    loop = asyncio.get_running_loop()
    out_q = asyncio.Queue()
    # Flow control: when the browser can't keep up (the queue here is full, or the page says its terminal
    # has too much left to draw), stop reading the PTY. ssh and the remote tmux then block / skip ahead
    # like with a slow terminal, instead of output piling up here or in the page, and Ctrl+C stays quick.
    flow = {"reading": True, "eof": False, "full": False, "client": False}
    HIGH, LOW = 32, 8                        # chunks of up to 64 KB queued for the browser

    def sync_reader():
        if out_q.qsize() >= HIGH:
            flow["full"] = True
        elif out_q.qsize() <= LOW:
            flow["full"] = False
        want = not (flow["eof"] or flow["full"] or flow["client"])
        if want != flow["reading"]:
            flow["reading"] = want
            if want:
                loop.add_reader(fd, on_readable)
            else:
                loop.remove_reader(fd)

    def on_readable():
        try:
            data = os.read(fd, 65536)
        except BlockingIOError:
            return
        except OSError:                      # EIO: the child closed the PTY (exited)
            data = b""
        if not data:
            flow["eof"] = True
        out_q.put_nowait(data)
        sync_reader()

    loop.add_reader(fd, on_readable)
    writer.write(ws_frame(json.dumps({"type": "status", "event": "started"}).encode(), 0x1))

    async def pty_to_ws():
        while True:
            data = await out_q.get()
            if not data:
                return
            writer.write(ws_frame(data, 0x2))
            await writer.drain()
            sync_reader()

    async def pty_write(data):
        while data:
            try:
                n = os.write(fd, data)
                data = data[n:]
            except BlockingIOError:
                await asyncio.sleep(0.01)

    async def ws_to_pty():
        while True:
            op, data = await ws_read(reader)
            if op == 0x8:                        # close
                return
            if op == 0x9:                        # ping
                writer.write(ws_frame(data, 0xA))
                continue
            if op == 0x2:                        # binary = keystrokes
                await pty_write(data)
            elif op == 0x1:                      # text = control message
                try:
                    msg = json.loads(data.decode("utf-8"))
                except ValueError:
                    continue
                if msg.get("type") == "resize":
                    set_winsize(fd, int_arg(msg.get("cols"), cols, 20, 500), int_arg(msg.get("rows"), rows, 5, 300))
                elif msg.get("type") in ("pause", "resume"):     # the page's terminal is behind / caught up
                    flow["client"] = msg.get("type") == "pause"
                    sync_reader()

    out_task = asyncio.ensure_future(pty_to_ws())
    in_task = asyncio.ensure_future(ws_to_pty())
    code = None
    try:
        await asyncio.wait({out_task, in_task}, return_when=asyncio.FIRST_COMPLETED)
    except Exception:
        pass
    finally:
        for t in (out_task, in_task):
            if not t.done():
                t.cancel()
        try:
            loop.remove_reader(fd)
        except Exception:
            pass
        code = await stop_child(pid)
        try:
            os.close(fd)
        except OSError:
            pass
        State.terminals -= 1
        log("term closed %s/%s exit=%s" % (remote, session, code))
        try:
            writer.write(ws_frame(json.dumps({"type": "exit", "code": code}).encode(), 0x1))
            writer.write(ws_frame(struct.pack("!H", 1000), 0x8))
            await writer.drain()
        except Exception:
            pass


# ---------------------------------------------------------------- server
async def handle(reader, writer):
    try:
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ConnectionError):
            return
        try:
            req = Request(raw[:-4])
        except ValueError:
            await respond(writer, 400, {"error": "bad request"})
            return
        if req.path == "/__adk/term":
            await handle_term(req, reader, writer)
        elif req.path.startswith("/__adk/fs/"):
            await handle_fs(req, reader, writer)
        elif req.path == "/__adk/recall" and req.method == "GET":
            await handle_recall(req, reader, writer)
        elif req.path == "/__adk/bgjobs" and req.method == "GET":
            await handle_bg(req, writer)
        elif req.path == "/__adk/chat" and req.method == "GET":
            await handle_chat_page(req, writer)
        elif req.path.startswith("/__adk/chat/") and req.method == "GET":
            await handle_chat(req, writer)
        elif req.path == "/__adk/remote/restart":
            await handle_restart(req, reader, writer)
        elif req.path == "/__adk/remote/create":
            await handle_remote_create(req, reader, writer)
        elif req.path == "/__adk/remote/capabilities" and req.method == "GET":
            await handle_remote_capabilities(req, writer)
        elif req.path == "/__adk/remote/action":
            await handle_remote_action(req, reader, writer)
        elif req.path == "/__adk/usage" and req.method == "GET":
            await handle_usage(req, writer)
        elif req.path.startswith("/__adk/"):
            await handle_internal(req, reader, writer)
        elif req.method == "GET" and req.path == "/sw.js":
            await handle_sw(req, writer)
        elif req.method == "GET" and not req.is_upgrade and is_page(req.path):
            await handle_page(req, writer)
        else:
            await handle_pipe(req, reader, writer)
    except Exception as e:  # keep serving whatever happens to one connection
        log("connection error: %r" % (e,))
    finally:
        await close(writer)


def split_hostport(value, default_host="127.0.0.1"):
    host, _, port = value.rpartition(":")
    return (host or default_host), int(port)


async def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--listen", default="127.0.0.1:8440")
    ap.add_argument("--upstream", default="127.0.0.1:8441")
    ap.add_argument("--static", default=os.path.dirname(os.path.abspath(__file__)))
    ap.add_argument("--token-file", default="")
    ap.add_argument("--app-version", default="")
    ap.add_argument("--ad", default="agent-deck", help="agent-deck command used for remote attach")
    ap.add_argument("--ad-arg", action="append", default=[], help="extra global agent-deck argument (repeatable)")
    args = ap.parse_args()
    State.ad = args.ad
    State.ad_args = list(args.ad_arg)

    global VERSION
    if args.app_version:
        VERSION = args.app_version

    State.upstream = split_hostport(args.upstream)
    State.static_dir = args.static
    if args.token_file:
        with open(args.token_file, "r", encoding="utf-8") as f:
            State.token = f.read().strip()
    host, port = split_hostport(args.listen)
    # The compatibility server binds its own ephemeral loopback socket first.
    # The frontend owns the public preview port and preserves Host / Origin.
    rust = os.environ.get("ADK_RUST_PROXY") == "1"
    server = await asyncio.start_server(handle, host, 0 if rust else port, limit=HEAD_LIMIT)
    async with server:
        if not rust:
            log("adk_proxy %s listening on %s:%d -> %s:%d" % ((VERSION, host, port) + State.upstream))
            await server.serve_forever()
            return
        upstream = server.sockets[0].getsockname()[1]
        child = await asyncio.create_subprocess_exec(
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "adk-backend"),
            "--listen", args.listen, "--upstream", "127.0.0.1:%d" % upstream,
            "--static", State.static_dir, "--parent-pid", str(os.getpid()),
            "--token-file", args.token_file, "--app-version", VERSION)
        loop = asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGTERM, child.terminate)
        try:
            status = await child.wait()
            log("Rust frontend exited (%s)" % status)
        finally:
            loop.remove_signal_handler(signal.SIGTERM)
            if child.returncode is None:
                child.terminate()
                await child.wait()


if __name__ == "__main__":
    if sys.argv[1:] == ["--mark-background"]:
        sys.stdout.buffer.write(bg_mark(sys.stdin.buffer.read().decode("utf-8", "replace")).encode())
        sys.exit()
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
