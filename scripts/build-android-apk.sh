#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

API_BASE_VAL="$(grep -E '^VITE_API_BASE=' .env 2>/dev/null | head -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'" || true)"
if [ -n "$API_BASE_VAL" ]; then
  echo "==> Baked VITE_API_BASE: $API_BASE_VAL"
  HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 "${API_BASE_VAL%/}/api/status" || echo "000")"
  if [ "$HTTP_CODE" != "200" ]; then
    echo "⚠️  WARNING: ${API_BASE_VAL%/}/api/status returned HTTP $HTTP_CODE (AI Insights & live bot features require an online backend tunnel)."
  else
    echo "✓  Backend tunnel reachable (HTTP 200)"
  fi
fi

echo "==> 1/4 Building frontend bundle (npm run build)..."
npm run build

echo "==> 2/4 Cleaning stale non-arm64-v8a jniLibs..."
JNILIBS_DIR="src-tauri/gen/android/app/src/main/jniLibs"
if [ -d "$JNILIBS_DIR" ]; then
  for dir in "$JNILIBS_DIR"/*; do
    [ -d "$dir" ] || continue
    if [ "$(basename "$dir")" != "arm64-v8a" ]; then
      rm -rf "$dir"
    fi
  done
fi

echo "==> 3/4 Building lean signed ARM64 release APK..."
cargo tauri android build --apk --split-per-abi --target aarch64

APK_SRC="$(find src-tauri/gen/android/app/build/outputs/apk -type f -name 'app-arm64-release.apk' | head -n 1 || true)"
if [ -z "$APK_SRC" ] || [ ! -f "$APK_SRC" ]; then
  echo "ERROR: app-arm64-release.apk not found under src-tauri/gen/android/app/build/outputs/apk" >&2
  find src-tauri/gen/android/app/build/outputs/apk -type f >&2 || true
  exit 1
fi

APK_DEST="$HOME/Downloads/Dukaan-arm64.apk"
cp -f "$APK_SRC" "$APK_DEST"

BYTES=$(stat -f "%z" "$APK_DEST")
MB=$(awk -v b="$BYTES" 'BEGIN { printf "%.2f", b / (1024 * 1024) }')
echo "==> 4/4 Copied signed APK to $APK_DEST (${MB} MB / ${BYTES} bytes)"

APKSIGNER="$(find "${ANDROID_HOME:-$HOME/Library/Android/sdk}/build-tools" -name apksigner 2>/dev/null | sort -V | tail -n 1 || true)"
if [ -n "$APKSIGNER" ]; then
  echo "==> Verifying APK signature with $APKSIGNER..."
  "$APKSIGNER" verify --print-certs "$APK_DEST"
elif command -v jarsigner >/dev/null 2>&1; then
  echo "==> Verifying APK signature with jarsigner..."
  jarsigner -verify "$APK_DEST"
fi
