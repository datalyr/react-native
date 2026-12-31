#!/bin/bash
# Tests the Swift code of the IPv4 request (tests/ios) on this Mac, and compiles it for the oldest
# iOS version the SDK supports. Needs Xcode; no app, and no network but this machine's own.
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
SOURCES=(ios/DatalyrHTTPReader.swift ios/DatalyrIPv4Note.swift)

IOS="$(sed -n 's/.*s\.platform *= *:ios, *"\([0-9.]*\)".*/\1/p' datalyr-react-native.podspec)"
xcrun swiftc -typecheck -swift-version 5 -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  -target "arm64-apple-ios$IOS-simulator" "${SOURCES[@]}"
xcrun swiftc -swift-version 5 -o "$WORK/tests" "${SOURCES[@]}" tests/ios/main.swift
"$WORK/tests"
