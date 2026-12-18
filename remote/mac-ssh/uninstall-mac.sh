#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for c in \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.fnm/current/bin/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node"; do
    if [ -x "$c" ]; then
      echo "$c"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | tail -n 1 || true
    return 0
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js not found." >&2
  exit 1
fi

exec "$NODE_BIN" "$SCRIPT_DIR/setup-mac-hosts.mjs" uninstall "$@"
