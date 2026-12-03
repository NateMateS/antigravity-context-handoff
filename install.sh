#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/context-handoff"

for arg in "$@"; do
  case "$arg" in
    --target=*) TARGET_DIR="${arg#*=}" ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

mkdir -p "$TARGET_DIR"

# Clean up legacy v1 MCP/UI files if upgrading from v1.x
rm -rf "$TARGET_DIR/mcp_config.json" "$TARGET_DIR/ui"

for f in plugin.json hooks.json config.json; do
  cp -f "$REPO_ROOT/$f" "$TARGET_DIR/$f"
done

for d in scripts skills sidecars assets; do
  rm -rf "$TARGET_DIR/$d"
  cp -R "$REPO_ROOT/$d" "$TARGET_DIR/$d"
done

echo ""
echo "Installed Context Handoff v2.17.6 to: $TARGET_DIR"
echo "User threshold overrides live in Antigravity's PLUGIN_DATA/config.json and survive updates."
echo "Open the sidecar panel from the '+' side-pane menu or via [Context Handoff](sidecar://context-handoff/monitor/)."
