#!/usr/bin/env bash
# npm runs this command in the application's mobile directory.
set -euo pipefail
tool="$(dirname "$(realpath "$0")")"
app="$PWD/android"
test -f "$app/app.properties" || { echo "Run the Android build from frontend/mobile" >&2; exit 1; }
if [[ -f "$app/local.properties" ]]; then
  sdk="$(sed -n 's/^sdk.dir=//p' "$app/local.properties")"
  if [[ -n "$sdk" ]]; then export ANDROID_HOME="$sdk"; fi
fi
if [[ $# -eq 0 ]]; then set -- assembleProdDebug; fi
exec bash "$tool/gradlew" -p "$tool" --project-cache-dir "$app/.gradle" "-Pmobile.app=$app" "$@"
