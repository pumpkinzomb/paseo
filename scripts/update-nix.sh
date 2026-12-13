#!/usr/bin/env bash
# Recompute the pnpm dependency store checksum with the pinned Nix fetcher.
# --check only compares the result; the default updates the sidecar, not the lockfile.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"
HASH_FILE=nix/pnpm-deps.hash
case "${1:-}" in
  --check) check=true ;;
  "") check=false ;;
  *) echo "Usage: ./scripts/update-nix.sh [--check]" >&2; exit 2 ;;
esac
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
# The probe is pinned to the same fetcher and intentionally uses a fake checksum
# so a cached output for the old sidecar cannot make this check pass.
# A stuck fetch that prints no progress must fail instead of waiting indefinitely.
if nix build --no-link --option max-silent-time 420 --option timeout 1800 \
    "path:$ROOT_DIR#pnpm-deps-prefetch" >"$log" 2>&1; then
  echo "ERROR: checksum discovery unexpectedly succeeded." >&2
  exit 1
fi
new_hash="$(sed -nE 's/^[[:space:]]*got:[[:space:]]*(sha256-[A-Za-z0-9+\/]{43}=)[[:space:]]*$/\1/p' "$log" | tail -n 1)"
if [ -z "$new_hash" ]; then
  cat "$log" >&2
  echo "ERROR: Nix did not return a dependency checksum." >&2
  exit 1
fi
old_hash=""
if [ -f "$HASH_FILE" ]; then
  old_hash="$(tr -d '[:space:]' < "$HASH_FILE")"
fi
if [ "$old_hash" = "$new_hash" ]; then
  printf 'Nix pnpm dependency checksum is up to date: %s\n' "$new_hash"
elif $check; then
  printf 'ERROR: %s is stale.\n  current:  %s\n  expected: %s\nRun ./scripts/update-nix.sh\n' "$HASH_FILE" "$old_hash" "$new_hash" >&2
  exit 1
else
  printf '%s\n' "$new_hash" > "$HASH_FILE"
  printf 'Updated %s: %s\n' "$HASH_FILE" "$new_hash"
fi
