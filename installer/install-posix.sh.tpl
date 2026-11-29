#!/bin/bash
# AI Presence – installer for __OS__.
# __HOWTO__
# Needs Node.js 18+ (https://nodejs.org). Installs into ~/.ai-presence, no sudo.
set -u
cd "$(dirname "$0")" || exit 1

finish() { echo; [ -t 0 ] && read -r -p "Press Enter to close this window… " _; exit "${1:-0}"; }

echo "AI Presence – one Discord Rich Presence for Claude Code, Codex and Antigravity"
echo

# Node.js: PATH first, then the usual install locations (a double-clicked script gets a minimal PATH)
NODE=""
for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node /snap/bin/node \
         "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "$HOME/.local/share/fnm/aliases/default/bin/node" \
         $(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V 2>/dev/null | tail -1); do
  if [ -n "$c" ] && [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
  echo "Node.js was not found. Install the LTS version from https://nodejs.org and run this installer again."
  finish 1
fi
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$MAJOR" -lt 18 ] 2>/dev/null; then
  echo "Node.js $("$NODE" -v) is too old – version 18 or newer is needed (https://nodejs.org)."
  finish 1
fi
echo "Node.js: $NODE ($("$NODE" -v))"
echo

LOG="$(mktemp 2>/dev/null || echo /tmp/ai-presence-install.log)"
"$NODE" bin/ai-presence.js install 2>&1 | tee "$LOG"
[ "${PIPESTATUS[0]}" -eq 0 ] || { echo; echo "Installation failed – see the messages above."; finish 1; }
CLI="${AIP_HOME:-$HOME/.ai-presence}/app/bin/ai-presence.js"

if grep -q "CONFLICT" "$LOG"; then
  echo
  read -r -p "Other Discord presences were found. Turn them off and let AI Presence take over? [Y/n] " MIG || MIG=""
  case "$MIG" in [nN]*) echo "Left as they are – they will compete for the Discord card.";; *) "$NODE" bin/ai-presence.js install --migrate | grep -E "migrated|legacy|warning" ;; esac
fi
rm -f "$LOG"

echo
echo "Optional: the Application ID of your own Discord app named \"Antigravity\" (Developer Portal)."
read -r -p "Antigravity Application ID (Enter = skip): " APP || APP=""
APP="$(printf '%s' "$APP" | tr -d '[:space:]')"
if [ -n "$APP" ]; then "$NODE" "$CLI" set-app antigravity "$APP" || echo "Not saved – set it later with: '$NODE' '$CLI' set-app antigravity <id>"; fi

echo
"$NODE" "$CLI" doctor
echo
echo "Done. Restart open Claude Code / Codex / agy sessions so they load the hooks."
echo "  Codex: start the Codex CLI in a terminal (codex) once and choose \"Trust all and continue\""
echo "         on the \"Hooks need review\" screen - until then Codex skips the hooks silently."
echo "         \"doctor\" above shows whether they are trusted."
echo "Status at any time: '$NODE' '$CLI' status"
finish 0
