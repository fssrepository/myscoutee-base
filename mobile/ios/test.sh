#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
swiftc -frontend -parse MyScoutee/*.swift
swiftc MyScoutee/NativePolicy.swift Tests/NativePolicyTests.swift -o build/NativePolicyTests
./build/NativePolicyTests
node --test Tests/bridge.test.cjs
python3 -B Tests/config_test.py
if [[ "$(uname -s)" == Darwin ]]; then
    xcodebuild -project MyScoutee.xcodeproj -scheme MyScoutee -configuration Debug \
        -destination 'generic/platform=iOS Simulator' -derivedDataPath build/DerivedData \
        CODE_SIGNING_ALLOWED=NO build
else
    echo "SKIP iOS Simulator build. Requires Xcode on macOS."
fi
