#!/usr/bin/env bash
# Full rebuild of the emoji batch plan (AGE-1465) in one command, from the repository root.
# Order matters: the historical generator rewrites manifest.json and clears batches/, then the US
# expansion and the picture refresh write their own IDs back. Each step owns only its IDs.
# Offline: no database, no network, no UploadThing, no Gemini.
set -euo pipefail

SNAPSHOT="${SNAPSHOT:-docs/emoji-batches/catalog-snapshot-2026-11-25.json}"

npx tsx scripts/emoji-batches.ts
npx tsx scripts/emoji-us-batches.ts --snapshot "$SNAPSHOT"
npx tsx scripts/emoji-refresh-batches.ts --snapshot "$SNAPSHOT"
