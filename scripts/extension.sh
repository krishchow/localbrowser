#!/bin/sh
# Installs the bridge extension in your Chrome, or updates it after a rebuild.
#
#   scripts/extension.sh
#
# First run: builds the extension, opens chrome://extensions with a floating panel that holds a
# tile to drag onto the page, and waits until the extension reaches the gateway. Later runs: rebuilds and tells the browser
# to load the new build, with nothing to click.
set -eu
cd "$(dirname "$0")/.."
ROOT=$PWD
DIST="$ROOT/extension/dist"

[ -f .env ] || scripts/init-env.sh
# Without the file Docker makes an empty folder in its place, and the gateway cannot start.
[ -e policy.yaml ] || cp policy.example.yaml policy.yaml
env_value() { grep "^$1=" .env | head -1 | cut -d= -f2-; }
PORT=$(env_value MCP_PORT); PORT=${PORT:-8787}
TOKEN=$(env_value CALLER_TOKEN)

health() { curl -fsS --max-time 2 "http://127.0.0.1:$PORT/healthz" 2>/dev/null || true; }
connected() { health | grep -q '"connected":true'; }
running_build() { health | sed -n 's/.*"build":"\([^"]*\)".*/\1/p'; }
wait_for() { # wait_for <seconds> <command...>
  limit=$1; shift; waited=0
  until "$@"; do
    [ "$waited" -ge "$limit" ] && return 1
    sleep 2; waited=$((waited + 2))
  done
}

echo "Building the extension…"
(
  cd extension
  [ -d node_modules ] || npm ci --no-audit --no-fund >/dev/null 2>&1
  npm run build >/dev/null 2>&1
) || { echo "The extension build failed. Run 'npm run build' in extension/ to see why."; exit 1; }
LOCAL_BUILD=$(sed -n 's/.*"build": *"\([^"]*\)".*/\1/p' "$DIST/gateway.json")

echo "Starting the gateway…"
docker compose up -d --build >/dev/null 2>&1 || { echo "docker compose up failed. Is Docker (OrbStack) running?"; exit 1; }
wait_for 30 sh -c "curl -fsS --max-time 2 http://127.0.0.1:$PORT/healthz >/dev/null 2>&1" || { echo "The gateway did not come up on port $PORT. See 'docker compose logs gateway'."; exit 1; }
# A browser that already has the extension redials within 30 seconds.
is_current() { [ "$(running_build)" = "$LOCAL_BUILD" ]; }
MARKER="$ROOT/.build/extension-installed"
if ! wait_for 4 connected && [ -f "$MARKER" ]; then
  # Installed before: after a gateway restart the extension can take up to 30 seconds to redial.
  echo "Waiting for Chrome to reconnect…"
  wait_for 40 connected || true
fi
mark_installed() { mkdir -p "$ROOT/.build"; : > "$MARKER"; }

if connected; then
  mark_installed
  if is_current; then
    echo "The extension is installed, connected, and on the current build ($LOCAL_BUILD). Nothing to do."
    exit 0
  fi
  echo "Chrome is running an older build ($(running_build)). Reloading it…"
  curl -fsS -X POST -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/admin/extension/reload" >/dev/null
  if wait_for 40 is_current; then
    echo "Updated. Chrome is now on build $LOCAL_BUILD."
    exit 0
  fi
  # In Chrome 159 the extension is back within a second. If a browser does not restart it, one click does.
  [ "$(uname)" = Darwin ] && osascript -e 'tell application "Google Chrome" to tell front window to make new tab with properties {URL:"chrome://extensions"}' -e 'tell application "Google Chrome" to activate' >/dev/null 2>&1 || true
  echo "Chrome did not come back on the new build. On chrome://extensions, press the reload arrow on \"localbrowser bridge\" (and switch it on if it is off), then run this script again."
  exit 1
fi

# First install. Chrome only loads an unpacked extension by hand, so make that hand movement short.
if [ "$(uname)" != Darwin ]; then
  echo "Open chrome://extensions, turn on Developer mode, click Load unpacked and choose:"
  echo "  $DIST"
else
  printf '%s' "$DIST" | pbcopy
  # One boolean from Chrome's settings, to skip a step that is already done. Nothing else is read.
  PREFS="$HOME/Library/Application Support/Google/Chrome/Default/Preferences"
  DEV_MODE=$(python3 -I -c '
import json, sys
try:
    prefs = json.load(open(sys.argv[1]))
    print("on" if prefs.get("extensions", {}).get("ui", {}).get("developer_mode") else "off")
except Exception:
    print("unknown")' "$PREFS" 2>/dev/null || echo unknown)

  # Chrome comes to the front on whichever desktop its window is on, with the extensions page open.
  OPENED=yes
  osascript >/dev/null 2>&1 <<'APPLESCRIPT' || OPENED=no
tell application "Google Chrome"
  if (count of windows) = 0 then make new window
  -- Use an extensions tab that is already open before making another.
  set found to false
  repeat with w in windows
    set tabIndex to 0
    repeat with t in tabs of w
      set tabIndex to tabIndex + 1
      if URL of t starts with "chrome://extensions" then
        set active tab index of w to tabIndex
        set index of w to 1
        set found to true
        exit repeat
      end if
    end repeat
    if found then exit repeat
  end repeat
  if not found then tell front window to make new tab with properties {URL:"chrome://extensions"}
  activate
end tell
APPLESCRIPT

  # A floating panel with a tile to drag, attached to the Chrome window wherever that window is.
  PANEL="$ROOT/.build/install-panel"
  if command -v swiftc >/dev/null 2>&1; then
    if [ ! -x "$PANEL" ] || [ scripts/install-panel.swift -nt "$PANEL" ]; then
      mkdir -p "$ROOT/.build"
      swiftc -O -o "$PANEL" scripts/install-panel.swift >/dev/null 2>&1 || rm -f "$PANEL"
    fi
  fi

  echo
  if [ "$OPENED" = yes ]; then
    echo "Chrome is on chrome://extensions."
  else
    echo "Could not drive Chrome (macOS may have asked to allow it). By hand: open chrome://extensions in Chrome."
  fi
  step=1
  if [ "$DEV_MODE" != on ]; then
    echo "  $step. Turn on \"Developer mode\" (top right of the page)."
    step=$((step + 1))
  fi
  if [ -x "$PANEL" ]; then
    echo "  $step. Drag the \"localbrowser bridge\" tile from the panel at the bottom of the Chrome window onto the page."
    echo "     Or click \"Load unpacked\", press Cmd+Shift+G, paste (the path is on your clipboard) and press Return twice."
    echo
    echo "Waiting for the extension to reach the gateway (up to 10 minutes)…"
    code=0
    "$PANEL" --folder "$DIST" --health "http://127.0.0.1:$PORT/healthz" --dev-mode "$DEV_MODE" --prefs "$PREFS" --timeout 600 || code=$?
    case $code in
      0) mark_installed; echo "Connected: build $(running_build). The localbrowser bridge is ready; its toolbar icon shows sessions and Stop."; exit 0 ;;
      1) echo "Closed before the extension connected. Run this script again when you want to finish."; exit 1 ;;
      *) echo "Not connected yet. After loading the extension, run this script again to check."; exit 1 ;;
    esac
  fi
  echo "  $step. Click \"Load unpacked\", press Cmd+Shift+G, paste (the path is on your clipboard) and press Return twice."
fi
echo
echo "Waiting for the extension to reach the gateway (up to 10 minutes)…"
if wait_for 600 connected; then
  echo "Connected: build $(running_build). The localbrowser bridge is ready; its toolbar icon shows sessions and Stop."
else
  echo "Not connected yet. After loading the extension, run this script again to check."
  exit 1
fi
