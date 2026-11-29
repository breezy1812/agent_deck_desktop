#!/usr/bin/env bash
# Agent Deck Desktop - turn on agent-deck's recall (needed by the web UI's Chat view).
#   recall.sh             this machine (WSL) only
#   recall.sh --remotes   also every remote in `agent-deck remote list`, over ssh
# Output, one line each:
#   LOCAL DONE|ALREADY|FAIL ...
#   REMOTE <name> DONE|ALREADY|FAIL ...
#   REMOTES FAIL <why>     (could not list the remotes)
. "$(dirname "${BASH_SOURCE[0]}")/common.sh"

echo "LOCAL $(bash "$D/recall-core.sh" 2>&1 | tr -d '\r' | tail -n 1)"
[ "$1" = "--remotes" ] || exit 0

command -v python3 >/dev/null 2>&1 || { echo "REMOTES FAIL no python3"; exit 0; }
list=$(timeout 30 "$AD" remote list --json 2>/dev/null) || { echo "REMOTES FAIL agent-deck remote list"; exit 0; }

printf '%s' "$list" | python3 -c '
import json, sys
try:
    rows = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
if isinstance(rows, dict):
    rows = rows.get("remotes") or []
for r in rows or []:
    if not isinstance(r, dict):
        continue
    name, host, cfg = str(r.get("name") or ""), str(r.get("host") or ""), str(r.get("ssh_config") or "")
    if name and host and not any(c in name + host + cfg for c in "\t\r\n"):
        print(name + "\t" + host + "\t" + cfg)
' | while IFS=$'\t' read -r name host sshcfg; do
  case "$host" in
    -*|*' '*) echo "REMOTE $name FAIL unsupported host"; continue ;;
  esac
  opts=(-o BatchMode=yes -o ConnectTimeout=10)
  [ -n "$sshcfg" ] && opts=(-F "$sshcfg" "${opts[@]}")
  res=$(timeout 40 ssh "${opts[@]}" "$host" 'bash -s' < "$D/recall-core.sh" 2>&1 | tr -d '\r' | tail -n 1)
  echo "REMOTE $name ${res:-FAIL no answer}"
done
