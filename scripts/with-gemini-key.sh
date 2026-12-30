#!/bin/bash
# Disable inherited xtrace before handling arguments or environment.
{ set +x; } 2>/dev/null
set -euo pipefail
cd "$(dirname "$0")/.."
# Never propagate a pre-existing key to tsx or its subprocesses.
unset GEMINI_API_KEY
# Request the Keychain only if the TypeScript entry point selects key access.
export EMOJI_GEMINI_KEYCHAIN=1
exec ./node_modules/.bin/tsx scripts/emoji-generate-batches.ts "$@"
