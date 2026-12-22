#!/usr/bin/env bash
set -euo pipefail
tool="$(dirname "$(realpath "$0")")"
export MOBILE_DIR="$PWD"
framework="${FRONTEND_FRAMEWORK:-angular}"
case "$framework" in
  angular|react) ;;
  *) echo "Invalid FRONTEND_FRAMEWORK" >&2; exit 1 ;;
esac
export WEB_DIR="$PWD/../$framework"
test -f ios/app.properties && test -s "$WEB_DIR/prod/index.html"
output="$PWD/ios/build/project"
mkdir -p "$output"
cp -R "$tool"/{MyScoutee,MyScoutee.xcodeproj,Scripts,Tests,test.sh} "$output/"
cd "$output"
python3 -B Scripts/configure.py "${1:-prod}"
node Scripts/bundle.cjs
if [[ "${2:-}" == --test ]]; then bash test.sh; fi
