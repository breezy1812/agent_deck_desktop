"""Run in Linux from the worktree with python3 -I -B preview/test_proxy.py."""
import importlib.util
from pathlib import Path
import unittest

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


if __name__ == "__main__":
    unittest.main()
