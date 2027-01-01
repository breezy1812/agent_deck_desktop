"""Run in Linux from the worktree with python3 -I -B preview/test_proxy.py."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

PROXY = Path(__file__).resolve().parents[1] / "wsl" / "adk_proxy.py"
spec = importlib.util.spec_from_file_location("adk_proxy", PROXY)
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)

FONTS = (b'<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500&display=swap"\n'
         b'          rel="stylesheet" />')


class FontTest(unittest.TestCase):
    def test_web_fonts_do_not_block_the_page(self):
        page = b"<head><title>x</title>" + FONTS + b"</head><body></body>"
        result = proxy.defer_fonts(page)
        self.assertEqual(result, page.replace(b"<link ", b'<link media="print" data-adk-font '))
        self.assertEqual(proxy.defer_fonts(result), result)

    def test_everything_else_is_untouched(self):
        for tag in [
            b'<link rel="stylesheet" href="/static/app/app.css" />',
            b'<link rel="preconnect" href="https://fonts.googleapis.com" />',
            b'<link rel="stylesheet" media="screen" href="https://fonts.googleapis.com/css2?family=X">',
            b'<link rel="stylesheet" href="https://example.com/?u=https://fonts.googleapis.com/">',
        ]:
            self.assertEqual(proxy.defer_fonts(tag), tag)

    def test_the_page_script_applies_deferred_fonts(self):
        script = (PROXY.parent / "static" / "appearance.js").read_text(encoding="utf-8")
        self.assertIn("link[data-adk-font]", script)


class BackgroundTest(unittest.TestCase):
    """Real child processes stand in for the jobs of an agent."""
    SERVER = "import socket,time; s=socket.create_server(('127.0.0.1',0)); print(1,flush=True); time.sleep(60)"

    def start(self, *args):
        child = subprocess.Popen(args, stdout=subprocess.PIPE)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        return child

    def mark(self, **row):
        row = {"id": "a", "tmux_session": "deck", "status": "running", "substate": "background-work", **row}
        panes = mock.Mock(stdout=b"deck\t%d\nother\t1\n" % os.getpid())
        with mock.patch.object(proxy.subprocess, "run", return_value=panes):
            return json.loads(proxy.bg_mark(json.dumps([row, {"title": "\u4e2d"}])))[0]["substate"]

    def test_only_a_service_does_not_keep_a_session_waiting(self):
        # Nothing found: a subagent inside the agent's own process.
        self.assertEqual(self.mark(), "background-work")
        server = self.start(sys.executable, "-c", self.SERVER)
        server.stdout.readline()
        self.assertEqual(self.mark(), "background-service")
        self.assertEqual(self.mark(tmux_session="gone"), "background-work")
        self.assertEqual(self.mark(status="waiting"), "background-work")
        # Like a loop that waits for the report of another agent.
        self.start("sleep", "60")
        self.assertEqual(self.mark(), "background-work")
        self.assertEqual(sorted(j["service"] for j in proxy.bg_scan({"a": os.getpid()})["a"]), [False, True])


if __name__ == "__main__":
    unittest.main()
