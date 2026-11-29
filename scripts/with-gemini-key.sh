#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
execute=false
for arg in "$@"; do
  if [[ "$arg" == "--execute" ]]; then execute=true; fi
done
if $execute; then
  GEMINI_API_KEY="$(security find-generic-password -s gemini-api-clickmojo -w)"
  [[ -n "$GEMINI_API_KEY" ]] || { printf '%s\n' 'Empty Keychain secret' >&2; exit 1; }
  export GEMINI_API_KEY
fi
exec ./node_modules/.bin/tsx scripts/emoji-generate-batches.ts "$@"
