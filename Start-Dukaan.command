#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT_DIR"
export DUKAAN_OPEN_ADMIN=1
# `|| EXIT_CODE=$?` is load-bearing: under `set -e` a bare failing command
# would exit this wrapper immediately, skipping the press-Enter prompt (and
# EXIT_CODE would never be captured). The guard captures the failure, lets
# the prompt run, then exits with the child's code.
EXIT_CODE=0
bash "$ROOT_DIR/start-dukaan.sh" "$@" || EXIT_CODE=$?
if [ "$EXIT_CODE" -ne 0 ]; then
  echo ""
  read -r -p "Press Enter to close this window..."
fi
exit "$EXIT_CODE"
