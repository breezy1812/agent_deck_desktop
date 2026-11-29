#!/usr/bin/env bash
# Agent Deck Desktop - agent-deck's recall switch ([recall] enabled = true in config.toml)
# on THIS machine. Standalone on purpose: it is also piped to remote servers over ssh.
#   recall-core.sh           turn it on (backs up config.toml first)
#                            -> DONE <file> | ALREADY <file> | FAIL <why>
#   recall-core.sh --check   -> ON <file> | OFF <file>

cfg_file() {   # same lookup order agent-deck uses: XDG first, then the legacy dir
  local xdg="${XDG_CONFIG_HOME:-$HOME/.config}/agent-deck/config.toml"
  if [ -f "$xdg" ]; then echo "$xdg"
  elif [ -f "$HOME/.agent-deck/config.toml" ]; then echo "$HOME/.agent-deck/config.toml"
  else echo "$xdg"; fi
}

recall_on() {
  [ -f "$1" ] || return 1
  awk '
    /^[[:space:]]*\[/ { sec = ($0 ~ /^[[:space:]]*\[recall\][[:space:]]*(#.*)?$/); next }
    sec && /^[[:space:]]*enabled[[:space:]]*=[[:space:]]*true([[:space:]]|#|$)/ { found = 1 }
    END { exit found ? 0 : 1 }' "$1"
}

CFG=$(cfg_file)
if [ "$1" = "--check" ]; then
  if recall_on "$CFG"; then echo "ON $CFG"; else echo "OFF $CFG"; fi
  exit 0
fi
if recall_on "$CFG"; then echo "ALREADY $CFG"; exit 0; fi

mkdir -p "$(dirname "$CFG")" || { echo "FAIL mkdir $(dirname "$CFG")"; exit 1; }
touch "$CFG" || { echo "FAIL touch $CFG"; exit 1; }
cp -p "$CFG" "$CFG.bak-agent-deck-desktop" 2>/dev/null

if grep -Eq '^[[:space:]]*\[recall\][[:space:]]*(#.*)?$' "$CFG"; then
  # the section exists: replace (or add) its enabled line
  tmp="$CFG.adk-tmp"
  awk '
    function flush() { if (sec && !done) { print "enabled = true"; done = 1 } }
    /^[[:space:]]*\[/ { flush(); sec = ($0 ~ /^[[:space:]]*\[recall\][[:space:]]*(#.*)?$/); print; next }
    sec && /^[[:space:]]*enabled[[:space:]]*=/ { if (!done) { print "enabled = true"; done = 1 }; next }
    { print }
    END { flush() }' "$CFG" > "$tmp" && cat "$tmp" > "$CFG"
  rm -f "$tmp"
else
  printf '\n[recall]\nenabled = true\n' >> "$CFG"
fi

if recall_on "$CFG"; then echo "DONE $CFG"; else echo "FAIL could not verify $CFG"; exit 1; fi
