#!/usr/bin/env bash
# Roblox Web — installer.
# Registers "Roblox Web" as a desktop app (app menu + roblox:// / roblox-player: link handler) and
# downloads the local Chromium. Everything stays inside this folder; outside it, only the app-menu
# link and the link-handler lines in ~/.config/mimeapps.list are added. Run ./uninstall.sh to undo.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo
echo "  ROBLOX WEB  ·  install"
echo

if [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
  echo "Roblox Web currently supports Linux x86_64 only." >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  echo "Node.js 20 or newer is required (https://nodejs.org)." >&2
  exit 1
fi
NODE="$(readlink -f "$NODE")"
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Node.js 20 or newer is required (found $("$NODE" --version))." >&2
  exit 1
fi
if ! command -v unzip >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1; then
  echo "Either 'unzip' or 'python3' is needed to unpack Chromium." >&2
  exit 1
fi

mkdir -p "$DIR/data" && chmod 700 "$DIR/data"

echo "1/2  Chromium (downloaded into $DIR/chromium)"
"$NODE" "$DIR/app/main.mjs" --prepare
echo

echo "2/2  Desktop registration"
"$NODE" "$DIR/app/desktop.mjs" install
echo

echo "Done. Open \"Roblox Web\" from your app menu (Games), or click any roblox:// link."
echo "To remove it again: $DIR/uninstall.sh"
