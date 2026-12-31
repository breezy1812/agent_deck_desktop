"""Run from the worktree with python -I -B preview/test_server.py."""
import json
import subprocess
import sys
import unittest
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlsplit


class FixtureTest(unittest.TestCase):
    def setUp(self):
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", str(Path(__file__).with_name("server.py"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self.addCleanup(self.stop, child)
        url = urlsplit(child.stdout.readline().decode().strip())
        self.assertEqual((url.scheme, url.hostname, url.path), ("http", "127.0.0.1", "/"))
        self.assertGreater(url.port, 0)
        self.port = url.port

    def stop(self, child):
        try:
            rest, _ = child.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.communicate()
            self.fail("fixture did not exit on stdin EOF")
        self.assertEqual((child.returncode, rest), (0, b""))

    def request(self, path, status=200, method="GET"):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request(method, path)
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            return response.read()
        finally:
            conn.close()

    def test_injected_assets(self):
        page = self.request("/")
        for name in ["desktop.js", "desktop.css", "appearance.js"]:
            route = "/__adk/" + name + "?v=preview"
            self.assertIn(route.encode(), page)
            source = Path(__file__).resolve().parents[1] / "wsl" / "static" / name
            self.assertEqual(self.request(route), source.read_bytes())

    def test_mock_sessions(self):
        self.assertTrue(json.loads(self.request("/__adk/health"))["fixture"])
        self.assertEqual(json.loads(self.request("/__adk/poll?since=0"))["cmds"], [])
        sessions = json.loads(self.request("/api/sessions"))
        self.assertEqual({s["status"] for s in sessions}, {"waiting", "running"})
        self.assertEqual([it["session"] for it in json.loads(self.request("/api/menu"))["items"]], sessions)
        for session in sessions:
            self.assertEqual(self.request("/s/" + session["id"]), self.request("/"))
        self.request("/__adk/bye?cid=test", 204, "POST")

    def test_no_passthrough_or_mutation(self):
        for path in ["/../VERSION", "/__adk/fs/raw/test", "/__adk/term", "/s/unknown"]:
            self.request(path, 404)
        for path in ["/api/sessions/review/stop", "/__adk/reload", "/__adk/remote/create"]:
            self.request(path, 405, "POST")


if __name__ == "__main__":
    unittest.main()
