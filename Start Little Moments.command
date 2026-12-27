#!/bin/bash
# Double-click this file in Finder to start Little Moments in live mode.
# It keeps itself up to date with GitHub and opens the app in your browser.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js isn't installed. Download it from https://nodejs.org (LTS), install it, then double-click this file again."
  read -r -p "Press Enter to close."
  exit 1
fi

# If an older copy of Little Moments is still running on port 3000, stop it first.
for PID in $(lsof -ti tcp:3000 -sTCP:LISTEN 2>/dev/null); do
  if ps -o command= -p "$PID" | grep -qE "server\.js|scripts/live\.js"; then
    echo "Stopping the copy of Little Moments that was already running…"
    kill "$PID" 2>/dev/null; sleep 1
  else
    echo "Something else is using port 3000: $(ps -o command= -p "$PID")"
    echo "Close it and double-click this file again."
    read -r -p "Press Enter to close."
    exit 1
  fi
done

if [ ! -d node_modules ]; then
  echo "First start: installing what the app needs (takes a minute)…"
  npm install --no-audit --no-fund || { read -r -p "Install failed. Press Enter to close."; exit 1; }
fi

npm run live
