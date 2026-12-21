#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# The sleep inhibitor must not keep an earlier build checkout busy during recovery.
(cd / && exec /usr/bin/caffeinate -i -w "$$") &
exec "$(command -v node)" scripts/signing/release.mjs "$@"
