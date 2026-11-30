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
# Before the first generator runs the exact previous set is inventoried (relative paths and SHA-256, see
# scripts/lib/emoji-rebuild-inventory.sh) and kept in the lock. The backup copy is checked against it before
# publishing, and every restore, the automatic rollback included, checks it again (AGE-1465 Poco B3).
#
# Guarantee limit (AGE-1465 Poco r3 #14): the recovery covers an interrupted PROCESS (SIGKILL, a closed
# terminal). It does not cover power loss or a crash of the operating system: the writes are not synced to
# disk, so after such a crash the previous output must be checked by hand with git and the inventory.
#
# Offline: no database, no network, no UploadThing, no Gemini. Needs node_modules (npm ci).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ROOT_REAL="$(cd -P "$ROOT" && pwd -P)"
# Inventory helper shared with emoji-rebuild-recover.sh (AGE-1465 Poco B3).
source "$ROOT/scripts/lib/emoji-rebuild-inventory.sh"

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
KEEP_LOCK=0

# Puts the previous output back from the backup copy. Files are copied, never moved, so the backup
# stays whole until the copy-back has finished. Returns non-zero when a copy fails, and before any copy
# when the backup is not exactly the inventory recorded before publishing (AGE-1465 Poco B3).
restore_previous() {
  emoji_verify_inventory "$LOCK/inventory" "$PREVIOUS" || return 1
  # A symlink in the live output is never followed or replaced (AGE-1465 Poco r3 #32).
  emoji_check_destination "$TARGET" "$ROOT_REAL/docs/emoji-batches" || return 1
  emoji_live_write "$LOCK" rm -rf "$TARGET/batches" &&
    emoji_live_write "$LOCK" cp -Rp "$PREVIOUS/batches" "$TARGET/batches" &&
    emoji_live_write "$LOCK" cp -p "$PREVIOUS/manifest.json" "$TARGET/manifest.json" || return 1
  if [ "$HAD_REGISTRY" = 1 ]; then
    emoji_live_write "$LOCK" cp -p "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || return 1
  else
    emoji_live_write "$LOCK" rm -f "$TARGET/refresh-ids.json" || return 1
  fi
  emoji_verify_inventory "$LOCK/inventory" "$TARGET"
}

# Removes the lock in one step: it is renamed out of the acquisition path first, so no other rebuild or
# recovery can see it half removed, and only then deleted (AGE-1465 Poco r3 #31). Returns non-zero when the
# rename fails; the lock then stays and so must the backup it names.
release_lock() {
  local released="$ROOT/.emoji-rebuild-release.$$"
  mv "$LOCK" "$released" 2>/dev/null || return 1
  rm -rf "$released" 2>/dev/null || echo "emoji-rebuild-all: could not remove $released, remove it by hand" >&2
  return 0
}

cleanup() {
  # Under set -e a failing rm must not end the trap before the lock is released, so every step is guarded.
  # The backup is deleted last: once the lock is gone, the backup is only a leftover that recovery reports.
  local discard_backup=1
  if [ "$PUBLISHING" = 1 ] && [ "$PUBLISHED" = 0 ]; then
    # Judged by the filesystem, not by an in-memory flag: a signal can arrive after mv has renamed
    # batches/ but before the flag is set. replaced-batches exists only once that rename has happened.
    if ! emoji_live_writer_stopped "$LOCK"; then
      KEEP_LOCK=1
      discard_backup=0
      echo "emoji-rebuild-all: a child write may still be active; lock, staging and backup are kept" >&2
      return
    elif [ ! -e "$STAGE/replaced-batches" ]; then
      # The first move never took effect, so the live output was never touched: nothing to restore.
      echo "emoji-rebuild-all: publish did not start, docs/emoji-batches is unchanged" >&2
    elif restore_previous; then
      echo "emoji-rebuild-all: publish did not finish, the previous batches/, refresh-ids.json and manifest.json are back" >&2
    else
      # The rollback did not finish, so docs/emoji-batches may mix two generations. The lock stays and
      # rollback-incomplete names the backup: the next rebuild refuses until the recovery has restored
      # the whole backup, checked it and removed the lock (AGE-1465 Poco r2 B2).
      KEEP_LOCK=1
      discard_backup=0
      printf '%s\n' "$BACKUP" > "$LOCK/rollback-incomplete" 2>/dev/null || echo "emoji-rebuild-all: could not write $LOCK/rollback-incomplete" >&2
      echo "emoji-rebuild-all: automatic rollback failed; the previous output is kept in $BACKUP (batches/, refresh-ids.json, manifest.json); the lock stays. Restore with: bash scripts/emoji-rebuild-recover.sh" >&2
    fi
  fi
  if [ -n "$STAGE" ]; then
    rm -rf "$STAGE" 2>/dev/null || echo "emoji-rebuild-all: could not remove staging $STAGE" >&2
  fi
  # The lock is released before the backup it names. A failed rollback keeps it, so the rebuild stays
  # blocked until the recovery has run.
  if [ "$KEEP_LOCK" = 0 ]; then
    release_lock || discard_backup=0
  fi
  if [ "$discard_backup" = 1 ] && [ -n "$BACKUP" ]; then
    rm -rf "$BACKUP" 2>/dev/null || echo "emoji-rebuild-all: could not remove $BACKUP" >&2
  fi
}
trap cleanup EXIT

# A symlink in the output would let a generator's writeFileSync overwrite its target outside the staged
# tree, so the rebuild refuses to start. cp -R would copy the link as it is, so no copy is made here.
if [ -n "$(find "$TARGET" -type l -print -quit)" ]; then
  fail "docs/emoji-batches contains a symlink; replace it with a regular file first, nothing was changed"
fi

# The inventory of the exact previous set (AGE-1465 Poco B3), taken from the live output BEFORE any generator
# runs (AGE-1465 Poco r3 #12, #13). The generators write only into the staged copy, so the live output is
# still exactly this set when the run stops at any point before publishing. A SIGKILL during a generator
# therefore leaves an inventory that recovery can verify, not a lock it must refuse. It is kept in the lock,
# not in the backup, so a damaged backup cannot redefine what is whole.
if [ ! -d "$TARGET/batches" ]; then
  fail "docs/emoji-batches/batches/ is missing, nothing was changed"
fi
{ emoji_inventory "$TARGET" batches manifest.json refresh-ids.json > "$LOCK/inventory" &&
  emoji_verify_inventory "$LOCK/inventory" "$TARGET"; } || fail "recording the inventory of docs/emoji-batches failed, nothing was changed"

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

# Save the previous output in full. The copy is checked against the inventory recorded above, and every
# restore checks the copy against it again. Any failure here stops before the first move, so the real docs
# are still exactly as they were. The registry only grows (AGE-1465 #30): a retired refresh ID stays
# in it, so its number is never issued again.
BACKUP="$(mktemp -d "$ROOT/.emoji-rebuild-backup.XXXXXX")"
PREVIOUS="$BACKUP/previous"
mkdir -p "$PREVIOUS"
cp -Rp "$TARGET/batches" "$PREVIOUS/batches" || fail "saving the previous batches/ failed, nothing was changed"
cp -p "$TARGET/manifest.json" "$PREVIOUS/manifest.json" || fail "saving the previous manifest.json failed, nothing was changed"
if [ -f "$TARGET/refresh-ids.json" ]; then
  cp -p "$TARGET/refresh-ids.json" "$PREVIOUS/refresh-ids.json" || fail "saving the previous refresh-ids.json failed, nothing was changed"
  HAD_REGISTRY=1
fi
# Persisted for recovery: whether a registry existed before this run. Recovery cannot restore the
# registry state without it, so it is written and checked before the backup is recorded.
if [ "$HAD_REGISTRY" = 1 ]; then
  printf '%s\n' present > "$BACKUP/registry-state" || fail "recording the previous registry state failed, nothing was changed"
else
  printf '%s\n' absent > "$BACKUP/registry-state" || fail "recording the previous registry state failed, nothing was changed"
fi
# The copy must be exactly the recorded inventory before publishing starts. Nothing live has moved yet.
emoji_verify_inventory "$LOCK/inventory" "$PREVIOUS" || fail "the copy of the previous output does not match the inventory recorded before publishing, nothing was changed"

# Publish. The rollback is armed before the first move. manifest.json is replaced last, by one rename.
# The backup path goes into the lock first, so a run killed during publish leaves it on record. The
# record must be written: without it a killed run would look as if it had not started to publish.
printf '%s\n' "$BACKUP" > "$LOCK/backup" || fail "recording the backup path in $LOCK failed, nothing was changed"
PUBLISHING=1
# A move that signals failure stops here; cleanup judges by the filesystem whether batches/ was moved aside.
emoji_live_write "$LOCK" mv "$TARGET/batches" "$STAGE/replaced-batches" || fail "moving the previous batches/ aside failed"
emoji_live_write "$LOCK" mv "$STAGED/batches" "$TARGET/batches" || fail "publishing batches/ failed"
emoji_live_write "$LOCK" mv "$STAGED/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "publishing refresh-ids.json failed"
emoji_live_write "$LOCK" mv "$STAGED/manifest.json" "$TARGET/manifest.json" || fail "publishing manifest.json failed"
PUBLISHED=1
echo "emoji-rebuild-all: published docs/emoji-batches (batches/, refresh-ids.json and manifest.json)"
