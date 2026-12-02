#!/usr/bin/env bash
# Roblox Web — uninstaller.
# Removes the app-menu entry and roblox:// link handler (restoring the previous handler), stops the
# app if it's running, and deletes everything it downloaded or saved in this folder: the local
# Chromium, your encrypted login, preferences and logs. The source files are left in place.
#   ./uninstall.sh        asks before deleting
#   ./uninstall.sh -y     no questions
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo
echo "  ROBLOX WEB  ·  uninstall"
echo
echo "This will:"
echo "  - remove \"Roblox Web\" from the app menu and as the roblox:// link handler"
echo "  - stop Roblox Web if it is running"
echo "  - delete $DIR/chromium (the downloaded Chromium)"
echo "  - delete $DIR/data (your saved login, preferences and logs)"
echo
if [ "${1:-}" != "-y" ]; then
  read -r -p "Continue? [y/N] " ok
  case "$ok" in [yY]*) ;; *) echo "Cancelled."; exit 0 ;; esac
fi

# Stop a running copy (it wipes its browser profile on the way out).
NODE="$(command -v node || true)"
if [ -n "$NODE" ]; then
  "$NODE" "$DIR/app/main.mjs" --quit >/dev/null 2>&1 || true
fi
# Fallback: any process still running from this folder (whatever its command line looks like).
for pid in $(pgrep -f 'app/main\.mjs' 2>/dev/null) $(pgrep -f "$DIR/chromium/" 2>/dev/null); do
  if [ "$(readlink "/proc/$pid/cwd" 2>/dev/null)" = "$DIR" ] || tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -qF "$DIR/"; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
done
for _ in $(seq 1 50); do pgrep -f "$DIR/chromium/" >/dev/null 2>&1 || break; sleep 0.1; done
pkill -KILL -f "$DIR/chromium/" 2>/dev/null || true

if [ -n "$NODE" ]; then
  "$NODE" "$DIR/app/desktop.mjs" uninstall
else
  # Node is gone: do the minimum by hand.
  APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  MIME="${XDG_CONFIG_HOME:-$HOME/.config}/mimeapps.list"
  rm -f "$APPS/roblox-web.desktop" "$DIR/roblox-web.desktop"
  [ -f "$MIME" ] && sed -i -E '/^x-scheme-handler\/roblox(-player)?=roblox-web\.desktop;?$/d; s/roblox-web\.desktop;//g' "$MIME"
  echo "  Removed the app-menu entry and link handler"
fi

rm -rf "$DIR/chromium" "$DIR/data"
echo "  Deleted $DIR/chromium and $DIR/data"
echo
echo "Roblox Web is uninstalled. The source files are still in $DIR — delete the folder if you don't need them."
