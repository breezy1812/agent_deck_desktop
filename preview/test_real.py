"""Optional Linux integration test with installed agent-deck, a disposable HOME and no agents."""
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import urllib.parse

ROOT = Path(__file__).resolve().parents[1]
CLI = shutil.which("agent-deck") or str(Path.home() / ".local/bin/agent-deck")


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        value = sock.getsockname()[1]
        assert value not in (8440, 8441)
        return value


def check(work):
    env = dict(PATH="/usr/local/bin:/usr/bin:/bin", HOME=work, USER="preview",
               TMUX_TMPDIR=work, SHELL="/bin/bash", LANG="C.UTF-8")
    profile = [CLI, "-p", "preview"]

    def run(*args):
        return subprocess.check_output(args, env=env, cwd=work, timeout=12)

    run(CLI, "profile", "create", "preview")
    assert json.loads(run(*profile, "list", "--json")) == []
    run(*profile, "add", work, "-c", "bash", "-t", "Test shell")
    rows = json.loads(run(*profile, "list", "--json"))
    assert len(rows) == 1 and rows[0]["title"] == "Test shell"
    sid = rows[0]["id"]
    # This is a plain local shell in an independent tmux server. Do not send
    # input unless both the profile and the socket belong to this test.
    assert rows[0]["tool"] == "shell" and rows[0]["profile"] == "preview"
    proc = rows[0]["tmux_session"]
    run(*profile, "session", "start", sid)
    try:
        socket_path = run("tmux", "display-message", "-p", "-t", proc, "#{socket_path}").decode().strip()
        assert Path(work) in Path(socket_path).resolve().parents
        run("tmux", "send-keys", "-t", proc, "echo TEST_TERMINAL_OK > terminal.txt", "Enter")
        output = Path(work) / "terminal.txt"
        for _ in range(50):
            if output.exists() and output.read_text().strip() == "TEST_TERMINAL_OK":
                break
            time.sleep(.1)
        else:
            raise TimeoutError("shell input was not received")
    finally:
        run(*profile, "session", "stop", sid)
    token = secrets.token_hex(32)
    key = Path(work) / "key"
    key.write_text(token)
    key.chmod(0o600)
    up = port()
    front = port()
    assert front != up
    base = "http://127.0.0.1:%d" % front
    browser = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                          urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    backend = Path(work) / "adk-backend"
    shutil.copyfile(ROOT / "crates/backend/target/release/adk-backend", backend)
    backend.chmod(0o700)
    proxy = Path(work) / "adk_proxy.py"
    shutil.copyfile(ROOT / "wsl/adk_proxy.py", proxy)
    processes = []
    try:
        for command, endpoint in [
            (profile + ["web", "--no-tui", "--listen", "127.0.0.1:%d" % up, "--token-file", str(key)], up),
            (["python3", str(proxy), "--listen", "127.0.0.1:%d" % front,
              "--upstream", "127.0.0.1:%d" % up, "--static", str(ROOT / "wsl/static"),
              "--token-file", str(key), "--app-version", "test", "--ad", CLI,
              "--ad-arg=-p", "--ad-arg=preview"], front),
        ]:
            child = subprocess.Popen(command, env=dict(env, ADK_RUST_PROXY="1"), cwd=work,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            processes.append(child)
            for _ in range(100):
                if child.poll() is not None:
                    raise RuntimeError("isolated web process exited")
                try:
                    with socket.create_connection(("127.0.0.1", endpoint), 0.3):
                        break
                except OSError:
                    time.sleep(.1)
            else:
                raise TimeoutError("web process startup")
        with browser.open(base + "/?token=" + token, timeout=5) as page:
            html = page.read()
            assert b"/__adk/desktop.js" in html
            # Fails when agent-deck changes the tag, so that the proxy no longer recognizes it.
            assert html.count(b"fonts.googleapis.com/css") == html.count(b"data-adk-font")
        with browser.open(base + "/api/sessions", timeout=5) as page:
            assert sid.encode() in page.read()
        with browser.open(base + "/s/" + sid, timeout=5) as page:
            assert b"/__adk/appearance.js" in page.read()
        report = Path(work) / "check.txt"
        report.write_bytes("桌面 preview\n".encode())
        query = urllib.parse.urlencode({"path": str(report)})
        with browser.open(base + "/__adk/fs/stat?" + query, timeout=5) as page:
            artifact = json.load(page)["url"]
        assert artifact.startswith("/__adk/fs/raw/")
        download = base + artifact + ("&" if "?" in artifact else "?") + "dl=1"
        with browser.open(download, timeout=5) as page:
            assert page.read() == report.read_bytes()
            assert page.headers.get_content_disposition() == "attachment"
        request = urllib.request.Request(base + artifact, headers={"Range": "bytes=0-3"})
        with browser.open(request, timeout=5) as page:
            assert page.status == 206 and page.read() == report.read_bytes()[:4]
        print("Real agent-deck: isolated profile, shell input, login, cookie, API, UI, download and Range passed")
    finally:
        for child in reversed(processes):
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="adk-integration-") as tmp:
        check(tmp)
