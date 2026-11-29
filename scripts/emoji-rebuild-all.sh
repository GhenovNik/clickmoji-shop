#!/usr/bin/env bash
# Full rebuild of the emoji batch plan (AGE-1465) in one command.
# Order matters: the historical generator rewrites manifest.json and clears batches/, then the US
# expansion and the picture refresh write their own IDs back. Each step owns only its IDs.
#
# All three steps run on a staged copy of docs/emoji-batches, inside the repository so the prettier
# config is found. The real docs change only after every step has succeeded, and then the staged
# batches/ and manifest.json replace the real ones. A failed step leaves the previous output as it was.
# A writer lock stops two rebuilds from interleaving.
#
# Offline: no database, no network, no UploadThing, no Gemini. Needs node_modules (npm ci).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# The local binary only: npx could fetch tsx from the registry when the dependency is missing.
TSX="$ROOT/node_modules/.bin/tsx"
if [ ! -x "$TSX" ]; then
  echo "emoji-rebuild-all: tsx is not installed in node_modules (run npm ci), nothing was changed" >&2
  exit 1
fi

SNAPSHOT_IN="${SNAPSHOT:-docs/emoji-batches/catalog-snapshot-2026-11-25.json}"
case "$SNAPSHOT_IN" in
  /*) SNAPSHOT_ABS="$SNAPSHOT_IN" ;;
  *) SNAPSHOT_ABS="$ROOT/$SNAPSHOT_IN" ;;
esac
if [ ! -f "$SNAPSHOT_ABS" ]; then
  echo "emoji-rebuild-all: snapshot not found: $SNAPSHOT_IN, nothing was changed" >&2
  exit 1
fi

TARGET="$ROOT/docs/emoji-batches"
LOCK="$ROOT/.emoji-rebuild.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  echo "emoji-rebuild-all: another rebuild holds $LOCK, nothing was changed" >&2
  exit 1
fi
STAGE="$(mktemp -d "$ROOT/.emoji-rebuild-stage.XXXXXX")"
cleanup() {
  rm -rf "$STAGE"
  rmdir "$LOCK" 2>/dev/null || true
}
trap cleanup EXIT

# Stage: every step writes into the copy. Its relative paths resolve from the staging root.
mkdir -p "$STAGE/docs"
cp -R "$TARGET" "$STAGE/docs/emoji-batches"
cd "$STAGE"
"$TSX" "$ROOT/scripts/emoji-batches.ts"
"$TSX" "$ROOT/scripts/emoji-us-batches.ts" --snapshot "$SNAPSHOT_ABS"
# The committed manifest is the reference for the sheets to draw again: the historical step has
# already dropped the refresh entries from the staged copy.
"$TSX" "$ROOT/scripts/emoji-refresh-batches.ts" --snapshot "$SNAPSHOT_ABS" --previous "$TARGET/manifest.json"
cd "$ROOT"

STAGED="$STAGE/docs/emoji-batches"
if [ ! -f "$STAGED/manifest.json" ] || [ ! -d "$STAGED/batches" ]; then
  echo "emoji-rebuild-all: a step did not produce its output, nothing was published" >&2
  exit 1
fi

# Publish: the previous batches/ is moved aside first, so it can be put back if the swap fails.
# manifest.json is replaced last, by one rename.
PREVIOUS="$STAGE/previous"
mkdir -p "$PREVIOUS"
mv "$TARGET/batches" "$PREVIOUS/batches"
if ! mv "$STAGED/batches" "$TARGET/batches"; then
  mv "$PREVIOUS/batches" "$TARGET/batches"
  echo "emoji-rebuild-all: publishing batches/ failed, the previous output is back" >&2
  exit 1
fi
if ! mv "$STAGED/manifest.json" "$TARGET/manifest.json"; then
  rm -rf "$TARGET/batches"
  mv "$PREVIOUS/batches" "$TARGET/batches"
  echo "emoji-rebuild-all: publishing manifest.json failed, the previous output is back" >&2
  exit 1
fi
echo "emoji-rebuild-all: published docs/emoji-batches (batches/ and manifest.json)"
