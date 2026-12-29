#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="agy-powertools-mods-zmemory"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_ID}"

mkdir -p "${TARGET_DIR}"

# Copy plugin runtime files cleanly without touching agy-powertools or config.json
for item in plugin.json package.json mcp_config.json hooks.json README.md LICENSE assets lib rules scripts sidecars skills; do
  if [ -e "${SRC_DIR}/${item}" ]; then
    rm -rf "${TARGET_DIR}/${item}"
    cp -R "${SRC_DIR}/${item}" "${TARGET_DIR}/${item}"
  fi
done

chmod +x "${TARGET_DIR}/scripts/mcp-server.mjs" "${TARGET_DIR}/scripts/hook-runner.mjs" "${TARGET_DIR}/scripts/extract-worker.mjs" "${TARGET_DIR}/sidecars/zmemory/main.mjs"

echo "Installed ${PLUGIN_ID} to ${TARGET_DIR}"
echo "Open Antigravity -> Plugins to enable ZMemory for Antigravity."
