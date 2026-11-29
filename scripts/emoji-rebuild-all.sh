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
# The generators refuse to write unless they run under this wrapper (scripts/lib/staged-write.ts, AGE-1465 #11).
export EMOJI_REBUILD_STAGE=1
"$TSX" "$ROOT/scripts/emoji-batches.ts"
# The committed manifest is the reference for changed US sheets (AGE-1465 #30): the staged copy has
# already lost the US entries. A changed sheet under an ID the manifest holds is refused (a new ID is needed).
"$TSX" "$ROOT/scripts/emoji-us-batches.ts" --snapshot "$SNAPSHOT_ABS" --previous "$TARGET/manifest.json"
# The committed manifest is the reference for the sheets to draw again: the historical step has
# already dropped the refresh entries from the staged copy.
"$TSX" "$ROOT/scripts/emoji-refresh-batches.ts" --snapshot "$SNAPSHOT_ABS" --previous "$TARGET/manifest.json"
cd "$ROOT"

STAGED="$STAGE/docs/emoji-batches"
if [ ! -f "$STAGED/manifest.json" ] || [ ! -d "$STAGED/batches" ] || [ ! -f "$STAGED/refresh-ids.json" ]; then
  echo "emoji-rebuild-all: a step did not produce its output, nothing was published" >&2
  exit 1
fi

# Publish: the previous batches/ and refresh-ids.json are kept aside first, so they can be put back if
# a later swap fails. manifest.json is replaced last, by one rename. The registry only grows (AGE-1465
# #30): a retired refresh ID stays in it, so its number is never issued again.
PREVIOUS="$STAGE/previous"
mkdir -p "$PREVIOUS"
mv "$TARGET/batches" "$PREVIOUS/batches"
HAD_REGISTRY=0
if [ -f "$TARGET/refresh-ids.json" ]; then
  cp -p "$TARGET/refresh-ids.json" "$PREVIOUS/refresh-ids.json"
  HAD_REGISTRY=1
fi
restore_previous() {
  rm -rf "$TARGET/batches"
  mv "$PREVIOUS/batches" "$TARGET/batches"
  if [ "$HAD_REGISTRY" = 1 ]; then
    cp -p "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json"
  else
    rm -f "$TARGET/refresh-ids.json"
  fi
}
if ! mv "$STAGED/batches" "$TARGET/batches"; then
  mv "$PREVIOUS/batches" "$TARGET/batches"
  echo "emoji-rebuild-all: publishing batches/ failed, the previous output is back" >&2
  exit 1
fi
if ! mv "$STAGED/refresh-ids.json" "$TARGET/refresh-ids.json"; then
  restore_previous
  echo "emoji-rebuild-all: publishing refresh-ids.json failed, the previous output is back" >&2
  exit 1
fi
if ! mv "$STAGED/manifest.json" "$TARGET/manifest.json"; then
  restore_previous
  echo "emoji-rebuild-all: publishing manifest.json failed, the previous output is back" >&2
  exit 1
fi
echo "emoji-rebuild-all: published docs/emoji-batches (batches/, refresh-ids.json and manifest.json)"
