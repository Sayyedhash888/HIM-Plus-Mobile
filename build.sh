#!/usr/bin/env bash
# Rebuild the HIM+ UDE Android preview APK.
#   1. node sync-web.mjs   (copies ../him-plus/dist and injects the mobile bridge)
#   2. gradle assembleRelease
#
# Env overrides:
#   RENDERER_DIST  path to the built upstream renderer (default: ../him-plus/dist)
#   JAVA_HOME      JDK 17+ (default: the Temurin 17 install used for the release build)
#   GRADLE         gradle launcher (default: ../.tools/gradle-8.7/bin/gradle, else `gradle` on PATH)
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f "${RENDERER_DIST:-../him-plus/dist}/index.html" ]; then
  echo "Missing renderer build (${RENDERER_DIST:-../him-plus/dist})." >&2
  echo "Clone https://github.com/Sayyedhash888/him-plus next to this repo, then run:" >&2
  echo "  ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npx vite build" >&2
  exit 1
fi

node sync-web.mjs

JAVA_HOME="${JAVA_HOME:-C:/Program Files/Eclipse Adoptium/jdk-17.0.20.101-hotspot}"
if [ -z "${GRADLE:-}" ]; then
  if [ -x ../.tools/gradle-8.7/bin/gradle ]; then
    GRADLE=../.tools/gradle-8.7/bin/gradle
  else
    GRADLE=gradle
  fi
fi
export JAVA_HOME
"$GRADLE" assembleRelease --console=plain

echo
echo "APK: $(pwd)/app/build/outputs/apk/release/app-release.apk"
