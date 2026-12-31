#!/usr/bin/env bash
# Agent Deck Desktop - shared setup for the WSL-side scripts (sourced, not run).
# Loads config.sh (written by AgentDeckDesktop.ps1) and makes sure agent-deck and tmux are on PATH.

D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN="$D/run"
mkdir -p "$RUN"
# shellcheck source=/dev/null
. "$D/config.sh"     # ADK_AD, ADK_PROFILE_ARGS, ADK_INTERVAL, ADK_WEB, ADK_PORT, ADK_UP_PORT, ADK_TOKEN, ADK_VERSION
AD="$ADK_AD"
PROFILE_ARGS=("${ADK_PROFILE_ARGS[@]}")

# common install dirs first; borrow the login shell's PATH only when something is still missing
export PATH="$HOME/.local/bin:$HOME/bin:$HOME/go/bin:/usr/local/go/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:$PATH"
adk_import_path() {
  local sh tmp p
  sh=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)
  [ -x "$sh" ] || sh=/bin/bash
  tmp=$(mktemp 2>/dev/null || echo "/tmp/adk-path-$$")
  # written to a file, not a pipe, so background jobs started by .bashrc cannot hold us up
  # setsid: with a terminal, an interactive shell in the background is stopped and ignores TERM
  ADK_TMP="$tmp" timeout -k 2 8 $(command -v setsid) "$sh" "$1" 'printf "%s" "$PATH" > "$ADK_TMP"' </dev/null >/dev/null 2>&1
  p=$(head -c 8192 "$tmp" 2>/dev/null | tr -d '\r\n'); rm -f "$tmp"
  case "$p" in */*:*) ;; */*) p=${p// /:} ;; *) p= ;; esac
  [ -n "$p" ] && PATH="$PATH:$p"
}
adk_ready() { command -v "$AD" >/dev/null 2>&1 && command -v tmux >/dev/null 2>&1; }
adk_ready || adk_import_path -lic
adk_ready || adk_import_path -ic
export PATH
