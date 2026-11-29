#!/usr/bin/env bash
# Agent Deck Desktop - environment check used by the installer. One fact per line.
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

if command -v "$AD" >/dev/null 2>&1; then
  echo "FOUND $(command -v "$AD")"
  echo "VERSION $(timeout 15 "$AD" version 2>&1 | head -n 1 | tr -d '\r')"
  if out=$(timeout 60 "$AD" "${PROFILE_ARGS[@]}" list --json 2>&1); then
    echo "LIST OK"
  else
    echo "LIST FAIL $(printf '%s' "$out" | head -c 300 | tr '\r\n' '  ')"
  fi
  if timeout 15 "$AD" web --help 2>&1 | grep -q -- '--token-file'; then echo "WEB OK"; else echo "WEB OLD"; fi
else
  echo "MISSING $AD"
fi
if command -v tmux >/dev/null 2>&1; then echo "TMUX OK"; else echo "TMUX MISSING"; fi
if command -v python3 >/dev/null 2>&1; then echo "PYTHON OK $(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)"; else echo "PYTHON MISSING"; fi
echo "RECALL $(bash "$D/recall-core.sh" --check)"
if command -v "$AD" >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
  n=$(timeout 30 "$AD" remote list --json 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except ValueError:
    d = []
print(len(d) if isinstance(d, list) else len((d or {}).get("remotes") or []))' 2>/dev/null)
  echo "REMOTES ${n:-0}"
fi
