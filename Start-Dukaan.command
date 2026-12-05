#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"
export DUKAAN_OPEN_ADMIN=1
bash "$ROOT_DIR/start-dukaan.sh" "$@"
EXIT_CODE=$?
if [ "$EXIT_CODE" -ne 0 ]; then
  echo ""
  read -r -p "Press Enter to close this window..."
fi
exit "$EXIT_CODE"
