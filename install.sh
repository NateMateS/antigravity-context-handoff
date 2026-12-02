#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/context-handoff"
FORCE_CONFIG=0

for arg in "$@"; do
  case "$arg" in
    --force-config) FORCE_CONFIG=1 ;;
    --target=*) TARGET_DIR="${arg#*=}" ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p "$TARGET_DIR"

for f in plugin.json hooks.json mcp_config.json; do
  cp -f "$REPO_ROOT/$f" "$TARGET_DIR/$f"
done

if [ "$FORCE_CONFIG" -eq 1 ] || [ ! -f "$TARGET_DIR/config.json" ]; then
  cp -f "$REPO_ROOT/config.json" "$TARGET_DIR/config.json"
else
  echo "Preserving existing $TARGET_DIR/config.json (pass --force-config to overwrite)."
fi

for d in scripts skills ui assets; do
  rm -rf "$TARGET_DIR/$d"
  cp -R "$REPO_ROOT/$d" "$TARGET_DIR/$d"
  find "$TARGET_DIR/$d" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
done

echo ""
echo "Installed Context Handoff plugin to: $TARGET_DIR"
echo "Antigravity discovers plugins automatically. If the MCP server was already running,"
echo "restart 'context-handoff_monitor' from Settings -> MCP Servers to pick up changes."
