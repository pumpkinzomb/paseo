#!/bin/bash
# Run only after a successful full Mac mini upgrade and service restoration.
set -euo pipefail
cd "$(dirname "$0")/../.."
{
  cat scripts/retire-incompatible-renderers.mjs
  echo 'console.log("Retired incompatible renderers",retireIncompatibleRenderers("mini",true))'
} | /usr/bin/ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes macmini 'set -e; cli="/Applications/Neko Agent.app/Contents/Resources/bin/paseo"; "$cli" daemon status --home "$HOME/.paseo" --no-providers --json </dev/null | /usr/bin/jq -e ".connectedDaemon==\"reachable\"" >/dev/null; exec /opt/homebrew/bin/node --input-type=module'
