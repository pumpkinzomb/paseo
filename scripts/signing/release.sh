#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
exec /usr/bin/caffeinate -i "$(command -v node)" scripts/signing/release.mjs "$@"
