#!/usr/bin/env bash
# Roblox Web — launches the standalone Web Play app.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "Roblox Web needs Node.js 20+ (https://nodejs.org)." >&2
  exit 1
fi
exec node "$DIR/app/main.mjs" "$@"
