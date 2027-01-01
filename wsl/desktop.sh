#!/usr/bin/env bash
# Agent Deck Desktop - WSL side.
# AgentDeckDesktop.ps1 copies this folder to ~/.cache/agent-deck-desktop and runs this
# script through wsl.exe. It talks back on stdout, one line per message:
#   HELLO <path>                agent-deck found
#   VERSION <x.y.z>             version of the files that were sent (VERSION file on Windows)
#   OK <json>                   output of `agent-deck list --json` (newlines removed)
#   ERR <text> / ERR NOTFOUND   list failed / agent-deck not found
#   WEB READY <port> <mode>     web UI reachable on 127.0.0.1:<port> (mode: proxy|direct)
#   WEB FAIL <code> <detail>    web UI could not start; WEB DOWN <detail> when it died
#   LOG <text>                  informational
# When the Windows side goes away, the next write fails and everything started here is stopped.

. "$(dirname "${BASH_SOURCE[0]}")/common.sh"   # D, RUN, AD, PROFILE_ARGS, ADK_* settings, PATH

# ---- messaging + cleanup
WEB_PID=""
PROXY_PID=""
say() { printf '%s\n' "$*" 2>/dev/null || exit 0; }
# remove a pid file only if it still names our process (a newer run may own it by now)
drop_pidfile() { [ "$(cat "$1" 2>/dev/null)" = "$2" ] && rm -f "$1"; }
cleanup() {
  [ -n "$PROXY_PID" ] && kill "$PROXY_PID" 2>/dev/null && drop_pidfile "$RUN/proxy.pid" "$PROXY_PID"
  [ -n "$WEB_PID" ] && kill "$WEB_PID" 2>/dev/null && drop_pidfile "$RUN/web.pid" "$WEB_PID"
  drop_pidfile "$RUN/desktop.pid" "$$"
}
trap cleanup EXIT
trap 'exit 0' HUP INT TERM PIPE

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
oneline() { tail -c "${2:-300}" "$1" 2>/dev/null | tr '\r\n\t' '   '; }

stop_pid() {   # stop a process from a pid file if it is still one of ours
  local f="$1" pattern="$2" pid i
  [ -f "$f" ] || return 0
  pid=$(cat "$f" 2>/dev/null)
  if [ -n "$pid" ] && [ "$pid" != "$$" ] && kill -0 "$pid" 2>/dev/null &&
     tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q -e "$pattern"; then
    kill "$pid" 2>/dev/null
    for i in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
  fi
  rm -f "$f"
}

kill_stale() {   # leftovers of an earlier run whose Windows side vanished
  stop_pid "$RUN/desktop.pid" 'desktop.sh'
  stop_pid "$RUN/proxy.pid" 'adk_proxy'
  stop_pid "$RUN/web.pid" 'agent-deck'
  echo "$$" > "$RUN/desktop.pid"
}

start_web() {
  WEB_PID=""
  if port_open "$ADK_UP_PORT"; then
    say "WEB FAIL PORT_IN_USE $ADK_UP_PORT"
    return 1
  fi
  ( umask 077; printf '%s' "$ADK_TOKEN" > "$RUN/web-token" )
  chmod 600 "$RUN/web-token"
  "$AD" "${PROFILE_ARGS[@]}" web --no-tui --listen "127.0.0.1:$ADK_UP_PORT" --token-file "$RUN/web-token" \
    </dev/null >"$RUN/web.log" 2>&1 &
  WEB_PID=$!
  echo "$WEB_PID" > "$RUN/web.pid"
  local i
  for i in $(seq 1 40); do
    if port_open "$ADK_UP_PORT"; then return 0; fi
    kill -0 "$WEB_PID" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$WEB_PID" 2>/dev/null; then
    say "WEB FAIL TIMEOUT $(oneline "$RUN/web.log")"
    kill "$WEB_PID" 2>/dev/null
  else
    say "WEB FAIL EXITED $(oneline "$RUN/web.log")"
  fi
  WEB_PID=""
  return 1
}

start_proxy() {
  PROXY_PID=""
  local py
  py=$(command -v python3 2>/dev/null)
  if [ -z "$py" ]; then
    say "LOG PROXY_FAIL NO_PYTHON"
    return 1
  fi
  if port_open "$ADK_PORT"; then
    say "LOG PROXY_FAIL PORT_IN_USE $ADK_PORT"
    return 1
  fi
  # the proxy runs `agent-deck remote attach` for remote terminals: give it the same command + profile
  local adargs=(--ad "$(command -v "$AD" || echo "$AD")") a
  for a in "${PROFILE_ARGS[@]}"; do adargs+=("--ad-arg=$a"); done
  "$py" "$D/adk_proxy.py" --listen "127.0.0.1:$ADK_PORT" --upstream "127.0.0.1:$ADK_UP_PORT" \
    --static "$D/static" --token-file "$RUN/web-token" --app-version "${ADK_VERSION:-dev}" "${adargs[@]}" \
    </dev/null >"$RUN/proxy.log" 2>&1 &
  PROXY_PID=$!
  echo "$PROXY_PID" > "$RUN/proxy.pid"
  local i
  for i in $(seq 1 20); do
    if port_open "$ADK_PORT"; then return 0; fi
    kill -0 "$PROXY_PID" 2>/dev/null || break
    sleep 0.25
  done
  say "LOG PROXY_FAIL $(oneline "$RUN/proxy.log" 200)"
  kill "$PROXY_PID" 2>/dev/null
  PROXY_PID=""
  return 1
}

announce_web() {
  if [ -n "$PROXY_PID" ]; then say "WEB READY $ADK_PORT proxy"; else say "WEB READY $ADK_UP_PORT direct"; fi
}

# ---- start
if ! command -v "$AD" >/dev/null 2>&1; then
  say "ERR NOTFOUND $AD"
  exit 3
fi
say "HELLO $(command -v "$AD")"
say "VERSION ${ADK_VERSION:-dev}"
kill_stale

# ---- main loop: status snapshot for notifications + keep web/proxy alive
LAST_RESTART=0
WEB_WANTED=0
if [ "$ADK_WEB" = "1" ]; then
  WEB_WANTED=1                     # a failed first start (port busy, slow disk…) is retried every 30 s below
  LAST_RESTART=$(date +%s)
  if start_web; then
    start_proxy
    announce_web
  fi
fi

while :; do
  out=$(timeout 60 "$AD" "${PROFILE_ARGS[@]}" list --json 2>"$RUN/list.err")
  rc=$?
  out=${out//$'\r'/}
  out=${out//$'\n'/}
  if [ "$rc" -eq 0 ]; then
    # answered, but background jobs are left: find out whether it is waiting for them
    if [[ $out == *'"background-work"'* ]]; then
      marked=$(printf '%s' "$out" | timeout 15 python3 "$D/adk_proxy.py" --mark-background 2>/dev/null) && [ -n "$marked" ] && out=$marked
    fi
    say "OK $out"
  else
    err=$(oneline "$RUN/list.err" 400)
    [ "$rc" -eq 124 ] && err="timeout (60s) $err"
    say "ERR [rc=$rc] ${out:0:400} $err"
  fi

  if [ "$WEB_WANTED" = "1" ]; then
    now=$(date +%s)
    if [ -n "$WEB_PID" ] && ! kill -0 "$WEB_PID" 2>/dev/null; then
      say "WEB DOWN $(oneline "$RUN/web.log" 200)"
      WEB_PID=""
    fi
    if [ -n "$PROXY_PID" ] && ! kill -0 "$PROXY_PID" 2>/dev/null; then
      say "LOG PROXY_DOWN $(oneline "$RUN/proxy.log" 200)"
      PROXY_PID=""
    fi
    if { [ -z "$WEB_PID" ] || [ -z "$PROXY_PID" ]; } && [ $((now - LAST_RESTART)) -ge 30 ]; then
      LAST_RESTART=$now
      restarted=0
      if [ -z "$WEB_PID" ]; then start_web && restarted=1; fi
      if [ -n "$WEB_PID" ] && [ -z "$PROXY_PID" ] && command -v python3 >/dev/null 2>&1; then start_proxy && restarted=1; fi
      [ "$restarted" = "1" ] && [ -n "$WEB_PID" ] && announce_web
    fi
  fi
  sleep "$ADK_INTERVAL"
done
