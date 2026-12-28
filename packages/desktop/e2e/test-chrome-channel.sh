#!/usr/bin/env bash
# Linux CI only. Chrome for Testing supports unpacked extensions in new headless mode.
set -euo pipefail
[[ "$1" == STABLE || "$1" == BETA ]]
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
version=$(curl -fsS --retry 2 "https://googlechromelabs.github.io/chrome-for-testing/LATEST_RELEASE_$1")
[[ "$version" =~ ^[0-9]+(\.[0-9]+){3}$ ]]
curl -fsS --retry 2 "https://storage.googleapis.com/chrome-for-testing-public/$version/linux64/chrome-linux64.zip" -o "$dir/chrome.zip"
unzip -q "$dir/chrome.zip" -d "$dir"
NEKO_TEST_CHROME="$dir/chrome-linux64/chrome" node packages/desktop/e2e/chrome-bridge.e2e.cjs
