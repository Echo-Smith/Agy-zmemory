#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="agy-powertools-mods-zmemory"
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_ID}"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/${PLUGIN_ID}"
PURGE_DATA=0

for arg in "$@"; do
  if [ "$arg" = "--purge-data" ]; then
    PURGE_DATA=1
  fi
done

if [ -d "${TARGET_DIR}" ]; then
  rm -rf "${TARGET_DIR}"
  echo "Removed plugin directory: ${TARGET_DIR}"
else
  echo "Plugin directory not found: ${TARGET_DIR}"
fi

if [ "${PURGE_DATA}" -eq 1 ]; then
  if [ -d "${DATA_DIR}" ]; then
    rm -rf "${DATA_DIR}"
    echo "Purged plugin data directory: ${DATA_DIR}"
  fi
else
  echo "Kept local memory data at: ${DATA_DIR} (pass --purge-data to remove)."
fi
