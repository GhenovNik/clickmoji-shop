#!/usr/bin/env bash
# Full rebuild of the emoji batch plan (AGE-1465) in one command.
# Order matters: the historical generator rewrites manifest.json and clears batches/, then the US
# expansion and the picture refresh write their own IDs back. Each step owns only its IDs.
#
# All three steps run on a staged copy of docs/emoji-batches, inside the repository so the prettier
# config is found. The real docs change only after every step has succeeded, and then the staged
# batches/, refresh-ids.json and manifest.json replace the real ones. A failed step leaves the previous
# output as it was.
#
# Publish keeps a full copy of the previous output (batches/, refresh-ids.json, manifest.json) before
# the first move. Every failure after that point puts the copy back. If the copy-back fails too, the
# backup directory is kept and its path is printed, so the previous output can be restored by hand.
# A writer lock stops two rebuilds from interleaving. The lock records the owner PID and, once publishing
# starts, the backup path. SIGKILL skips the trap, so a killed run leaves the lock behind and the next
# rebuild refuses (fail-closed). The documented way out is scripts/emoji-rebuild-recover.sh, which checks
# that the owner is gone and the backup is whole, restores it and removes the lock (AGE-1465 #19).
#
# Offline: no database, no network, no UploadThing, no Gemini. Needs node_modules (npm ci).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() {
  echo "emoji-rebuild-all: $1" >&2
  exit 1
}

# The local binary only: npx could fetch tsx from the registry when the dependency is missing.
TSX="$ROOT/node_modules/.bin/tsx"
if [ ! -x "$TSX" ]; then
  fail "tsx is not installed in node_modules (run npm ci), nothing was changed"
fi

SNAPSHOT_IN="${SNAPSHOT:-docs/emoji-batches/catalog-snapshot-2026-11-25.json}"
case "$SNAPSHOT_IN" in
  /*) SNAPSHOT_ABS="$SNAPSHOT_IN" ;;
  *) SNAPSHOT_ABS="$ROOT/$SNAPSHOT_IN" ;;
esac
if [ ! -f "$SNAPSHOT_ABS" ]; then
  fail "snapshot not found: $SNAPSHOT_IN, nothing was changed"
fi

TARGET="$ROOT/docs/emoji-batches"
LOCK="$ROOT/.emoji-rebuild.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  # The lock holds the owner's PID and, once publishing starts, the backup path. After a SIGKILL the
  # trap never runs, so these lines are the only record of what to recover by hand.
  # An unfinished rollback is checked first: the live output may mix two generations, so nothing runs.
  if [ -f "$LOCK/rollback-incomplete" ]; then
    ROLLBACK_BACKUP="$(cat "$LOCK/rollback-incomplete" 2>/dev/null || echo unknown)"
    fail "an earlier publish was not rolled back: docs/emoji-batches may mix two generations. The whole previous output is in $ROLLBACK_BACKUP. Run: bash scripts/emoji-rebuild-recover.sh (it restores that backup, checks it and removes the lock). Nothing was changed"
  fi
  OWNER_PID="$(cat "$LOCK/owner" 2>/dev/null || echo unknown)"
  OWNER_BACKUP="$(cat "$LOCK/backup" 2>/dev/null || echo none)"
  if [ "$OWNER_PID" != unknown ] && kill -0 "$OWNER_PID" 2>/dev/null; then
    fail "another rebuild (pid $OWNER_PID) holds $LOCK, nothing was changed"
  fi
  fail "$LOCK is left from an earlier run that was killed (pid $OWNER_PID, not running; backup $OWNER_BACKUP). Run: bash scripts/emoji-rebuild-recover.sh (it restores the backup and removes the lock). Nothing was changed"
fi
echo "$$" > "$LOCK/owner"

STAGE=""
BACKUP=""
PREVIOUS=""
PUBLISHING=0
PUBLISHED=0
HAD_REGISTRY=0
MOVED_ASIDE=0
KEEP_LOCK=0

# Puts the previous output back from the backup copy. Files are copied, never moved, so the backup
# stays whole until the copy-back has finished. Returns non-zero when a copy fails.
restore_previous() {
  rm -rf "$TARGET/batches" &&
    cp -Rp "$PREVIOUS/batches" "$TARGET/batches" &&
    cp -p "$PREVIOUS/manifest.json" "$TARGET/manifest.json" || return 1
  if [ "$HAD_REGISTRY" = 1 ]; then
    cp -p "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || return 1
  else
    rm -f "$TARGET/refresh-ids.json" || return 1
  fi
}

cleanup() {
  # Under set -e a failing rm must not end the trap before the lock is released, so every step is guarded.
  if [ "$PUBLISHING" = 1 ] && [ "$PUBLISHED" = 0 ]; then
    if [ "$MOVED_ASIDE" = 0 ]; then
      # The first move failed, so the live output was never touched: nothing to restore.
      echo "emoji-rebuild-all: publish did not start, docs/emoji-batches is unchanged" >&2
      rm -rf "$BACKUP" 2>/dev/null || echo "emoji-rebuild-all: could not remove $BACKUP" >&2
    elif restore_previous; then
      rm -rf "$BACKUP" 2>/dev/null || echo "emoji-rebuild-all: could not remove $BACKUP" >&2
      echo "emoji-rebuild-all: publish did not finish, the previous batches/, refresh-ids.json and manifest.json are back" >&2
    else
      # The rollback did not finish, so docs/emoji-batches may mix two generations. The lock stays and
      # rollback-incomplete names the backup: the next rebuild refuses until the recovery has restored
      # the whole backup, checked it and removed the lock (AGE-1465 Poco r2 B2).
      KEEP_LOCK=1
      printf '%s\n' "$BACKUP" > "$LOCK/rollback-incomplete" 2>/dev/null || echo "emoji-rebuild-all: could not write $LOCK/rollback-incomplete" >&2
      echo "emoji-rebuild-all: automatic rollback failed; the previous output is kept in $BACKUP (batches/, refresh-ids.json, manifest.json); the lock stays. Restore with: bash scripts/emoji-rebuild-recover.sh" >&2
    fi
  elif [ -n "$BACKUP" ]; then
    rm -rf "$BACKUP" 2>/dev/null || echo "emoji-rebuild-all: could not remove $BACKUP" >&2
  fi
  if [ -n "$STAGE" ]; then
    rm -rf "$STAGE" 2>/dev/null || echo "emoji-rebuild-all: could not remove staging $STAGE" >&2
  fi
  # The lock holds owner and backup files, so it is removed as a whole; it is ours until this point.
  # A failed rollback keeps it, so the rebuild stays blocked until the recovery has run.
  if [ "$KEEP_LOCK" = 0 ]; then
    rm -rf "$LOCK" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# A symlink in the output would let a generator's writeFileSync overwrite its target outside the staged
# tree, so the rebuild refuses to start. cp -R would copy the link as it is, so no copy is made here.
if [ -n "$(find "$TARGET" -type l -print -quit)" ]; then
  fail "docs/emoji-batches contains a symlink; replace it with a regular file first, nothing was changed"
fi

# Stage: every step writes into the copy. Its relative paths resolve from the staging root.
STAGE="$(mktemp -d "$ROOT/.emoji-rebuild-stage.XXXXXX")"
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
  fail "a step did not produce its output, nothing was published"
fi

# Save the previous output in full. Any failure here stops before the first move, so the real docs
# are still exactly as they were. The registry only grows (AGE-1465 #30): a retired refresh ID stays
# in it, so its number is never issued again.
BACKUP="$(mktemp -d "$ROOT/.emoji-rebuild-backup.XXXXXX")"
PREVIOUS="$BACKUP/previous"
mkdir -p "$PREVIOUS"
if [ ! -d "$TARGET/batches" ]; then
  fail "docs/emoji-batches/batches/ is missing, nothing was changed"
fi
cp -Rp "$TARGET/batches" "$PREVIOUS/batches" || fail "saving the previous batches/ failed, nothing was changed"
cp -p "$TARGET/manifest.json" "$PREVIOUS/manifest.json" || fail "saving the previous manifest.json failed, nothing was changed"
if [ -f "$TARGET/refresh-ids.json" ]; then
  cp -p "$TARGET/refresh-ids.json" "$PREVIOUS/refresh-ids.json" || fail "saving the previous refresh-ids.json failed, nothing was changed"
  HAD_REGISTRY=1
fi

# Publish. The rollback is armed before the first move. manifest.json is replaced last, by one rename.
# The backup path goes into the lock first, so a run killed during publish leaves it on record.
echo "$BACKUP" > "$LOCK/backup"
PUBLISHING=1
# MOVED_ASIDE is set only after this move succeeds: if it fails, the live batches/ is still in place
# and the cleanup must not restore anything over it.
mv "$TARGET/batches" "$STAGE/replaced-batches" || fail "moving the previous batches/ aside failed"
MOVED_ASIDE=1
mv "$STAGED/batches" "$TARGET/batches" || fail "publishing batches/ failed"
mv "$STAGED/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "publishing refresh-ids.json failed"
mv "$STAGED/manifest.json" "$TARGET/manifest.json" || fail "publishing manifest.json failed"
PUBLISHED=1
echo "emoji-rebuild-all: published docs/emoji-batches (batches/, refresh-ids.json and manifest.json)"
