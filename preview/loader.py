"""Place the Cargo-built GNU WebView2 loader next to the preview executable."""
from pathlib import Path
from shutil import copyfile

debug = Path(__file__).resolve().parents[1] / "target" / "debug"
loaders = (debug / "build").glob("webview2-com-sys*/**/out/x64/WebView2Loader.dll")
source = max(loaders, key=lambda path: path.stat().st_mtime, default=None)
if source is None:
    raise SystemExit("WebView2Loader.dll not found in Cargo build output")
dest = debug / source.name
if not dest.exists() or dest.read_bytes() != source.read_bytes():
    copyfile(source, dest)
