#!/usr/bin/env bash
# Recovery after scripts/emoji-rebuild-all.sh was stopped without running its cleanup (SIGKILL, a closed
# terminal that sent SIGKILL, or another process interruption) while it held .emoji-rebuild.lock (AGE-1465 #19).
# It does NOT cover power loss or an operating-system crash: those writes are not synced, see the README.
#
# What the interrupted run leaves behind:
#   .emoji-rebuild.lock/owner      the PID of the rebuild
#   .emoji-rebuild.lock/inventory  the exact previous set, recorded before the first generator runs
#   .emoji-rebuild.lock/backup     a full copy of the previous batches/, manifest.json and refresh-ids.json,
#                                  recorded only once the copy is whole and just before publishing starts
#   .emoji-rebuild-stage.*         the staged copy
# If it was killed while publishing, docs/emoji-batches may lack batches/ or mix two generations.
#
# This script puts the previous output back from the backup and clears the lock. It is fail-closed:
# it changes nothing unless the lock is there, its owner PID is readable and no longer running, and the
# backup is inside this repository, contains no symlinks, is whole and records whether a registry existed.
# Anything else is an error that names what to check. Only one recovery runs at a time: it holds
# .emoji-rebuild.lock/recovering from the first look at the lock until the lock is removed (AGE-1465 #21).
# If the run had been killed after the last move but before it printed "published", the previous output
# is restored all the same: that is a consistent state, and the rebuild can be run again.
#
# Usage: bash scripts/emoji-rebuild-recover.sh
#
# Offline: no database, no network, no UploadThing, no Gemini.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ROOT_REAL="$(cd -P "$ROOT" && pwd -P)"
# Inventory helper shared with emoji-rebuild-all.sh (AGE-1465 Poco B3).
source "$ROOT/scripts/lib/emoji-rebuild-inventory.sh"

fail() {
  echo "emoji-rebuild-recover: $1" >&2
  exit 1
}

TARGET="$ROOT/docs/emoji-batches"
LOCK="$ROOT/.emoji-rebuild.lock"

if [ ! -d "$LOCK" ]; then
  fail "no $LOCK: no rebuild was interrupted, nothing to recover"
fi

# Exclusive ownership comes before any read of the lock. The marker lives inside the lock, so a rebuild
# cannot start meanwhile (its mkdir of the lock fails), and a second recovery cannot interleave with this one.
RECOVERING_MINE=0
recovery_trap() {
  if [ "$RECOVERING_MINE" = 1 ]; then
    rm -rf "$LOCK/recovering" 2>/dev/null || true
  fi
}
trap recovery_trap EXIT
if ! mkdir "$LOCK/recovering" 2>/dev/null; then
  if [ ! -d "$LOCK" ]; then
    fail "$LOCK was released by another recovery while this one started: nothing to recover. Nothing was changed"
  fi
  fail "another recovery holds $LOCK/recovering, or an earlier recovery was killed (its pid, if any: $(cat "$LOCK/recovering/owner" 2>/dev/null || echo unknown)). Check with ps that no emoji-rebuild-recover.sh is running, then remove $LOCK/recovering by hand and rerun. Nothing was changed"
fi
RECOVERING_MINE=1
echo "$$" > "$LOCK/recovering/owner"

OWNER_PID="$(cat "$LOCK/owner" 2>/dev/null || true)"
case "$OWNER_PID" in
  '' | *[!0-9]*)
    fail "$LOCK has no readable owner pid. Check with ps that no emoji-rebuild-all.sh is running, then remove $LOCK by hand. Nothing was changed"
    ;;
esac
if kill -0 "$OWNER_PID" 2>/dev/null; then
  fail "process $OWNER_PID is running: a rebuild may still be writing, or the pid was reused (check: ps -p $OWNER_PID -o pid=,command=). Nothing was changed"
fi

if ! emoji_live_writer_stopped "$LOCK"; then
  fail "a child writer may still be active or its PID is unknown. The lock is kept. Verify the process has stopped before retrying"
fi

# The backup record is absent only when the run never reached publish: the path is written before the
# first move. A record that exists but cannot be read is an error, never a sign that nothing started.
BACKUP=""
if [ -e "$LOCK/backup" ] || [ -L "$LOCK/backup" ]; then
  if [ -L "$LOCK/backup" ] || [ ! -f "$LOCK/backup" ] || [ ! -r "$LOCK/backup" ]; then
    fail "$LOCK/backup is present but unreadable. The lock is kept; check the record by hand. Nothing was changed"
  fi
  BACKUP="$(cat "$LOCK/backup" 2>/dev/null)" || fail "$LOCK/backup could not be read. The lock is kept. Nothing was changed"
  if [ -z "$BACKUP" ]; then
    fail "$LOCK/backup is empty. The lock is kept; check the record by hand. Nothing was changed"
  fi
  case "$BACKUP" in
    *$'\n'*) fail "$LOCK/backup holds more than one line. The lock is kept. Nothing was changed" ;;
  esac
fi

if [ -f "$LOCK/rollback-incomplete" ]; then
  recorded="$(cat "$LOCK/rollback-incomplete" 2>/dev/null || true)"
  if [ -z "$BACKUP" ] || [ "$recorded" != "$BACKUP" ]; then
    fail "the incomplete rollback has no consistent backup path. The lock is kept; check both records before retrying"
  fi
fi

if [ -z "$BACKUP" ]; then
  # The path is recorded only after the backup is whole and just before the first move, so the
  # interrupted run never touched the live output. Its state must still be the inventory recorded before
  # the first move (AGE-1465 Poco B3); a missing or damaged inventory or a changed live output stops here.
  if ! emoji_verify_inventory "$LOCK/inventory" "$TARGET"; then
    fail "docs/emoji-batches does not match the inventory recorded before publishing, or $LOCK/inventory is missing or damaged. The lock is kept. Nothing was changed"
  fi
  # The path is recorded only after the backup is whole and just before the first move, so the
  # interrupted run never touched the live output.
  echo "emoji-rebuild-recover: no backup was recorded, so the interrupted run had not started to publish; docs/emoji-batches is unchanged"
else
  case "$BACKUP" in
    *..*) fail "the backup path in $LOCK/backup contains '..'. Nothing was changed" ;;
    "$ROOT"/.emoji-rebuild-backup.*) ;;
    *) fail "the backup path in $LOCK/backup is not a .emoji-rebuild-backup.* folder of this repository. Nothing was changed" ;;
  esac
  if [ -L "$BACKUP" ] || [ ! -d "$BACKUP" ]; then
    fail "the backup $BACKUP is missing or is a symlink. Nothing was changed"
  fi
  # The resolved folder must still be a backup folder of this repository, so no ancestor link can redirect it.
  BACKUP_REAL="$(cd -P "$BACKUP" 2>/dev/null && pwd -P)" || fail "the backup $BACKUP cannot be resolved. Nothing was changed"
  case "$BACKUP_REAL" in
    "$ROOT_REAL"/.emoji-rebuild-backup.*) ;;
    *) fail "the backup $BACKUP resolves outside this repository. Nothing was changed" ;;
  esac
  PREVIOUS="$BACKUP/previous"
  if [ ! -d "$PREVIOUS/batches" ] || [ ! -f "$PREVIOUS/manifest.json" ]; then
    fail "the backup $BACKUP is incomplete (batches/ and manifest.json are required). Restore by hand from it or from git. Nothing was changed"
  fi
  if [ -n "$(find "$BACKUP" -type l -print -quit)" ]; then
    fail "the backup $BACKUP contains a symlink. Nothing was changed"
  fi
  # AGE-1465 Poco B3: before anything in docs/emoji-batches changes, the backup must be exactly the inventory
  # recorded before the first move. A missing or damaged inventory is refused the same way.
  if ! emoji_verify_inventory "$LOCK/inventory" "$PREVIOUS"; then
    fail "the backup $BACKUP does not match the inventory recorded before publishing, or $LOCK/inventory is missing or damaged. Lock and backup are kept. Nothing was changed"
  fi
  # The registry state was recorded before the backup was published. Without it, recovery cannot tell
  # whether refresh-ids.json must come back or must be removed, so it stops here.
  REGISTRY_STATE="$(cat "$BACKUP/registry-state" 2>/dev/null || true)"
  case "$REGISTRY_STATE" in
    present)
      if [ ! -f "$PREVIOUS/refresh-ids.json" ]; then
        fail "the backup $BACKUP records a registry, but refresh-ids.json is missing. Lock and backup are kept. Nothing was changed"
      fi
      ;;
    absent)
      if [ -e "$PREVIOUS/refresh-ids.json" ]; then
        fail "the backup $BACKUP records no registry, but holds refresh-ids.json. Lock and backup are kept. Nothing was changed"
      fi
      ;;
    *)
      fail "the backup $BACKUP has no readable registry record (registry-state). Lock and backup are kept. Nothing was changed"
      ;;
  esac
  # The live output is checked before anything is removed or copied: a symlink in the way (the output folder,
  # batches/, manifest.json or refresh-ids.json) is refused, never followed or replaced (AGE-1465 Poco r3 #32).
  if ! emoji_check_destination "$TARGET" "$ROOT_REAL/docs/emoji-batches"; then
    fail "docs/emoji-batches, or one of batches/, manifest.json, refresh-ids.json in it, is a symlink or not the expected folder. The lock and backup are kept. Nothing was changed"
  fi
  # Files are copied, never moved, so the backup stays whole until the copy-back has finished.
  rm -rf "$TARGET/batches"
  cp -Rp "$PREVIOUS/batches" "$TARGET/batches" || fail "copying batches/ back failed; the backup is kept in $BACKUP"
  cp -p "$PREVIOUS/manifest.json" "$TARGET/manifest.json" || fail "copying manifest.json back failed; the backup is kept in $BACKUP"
  if [ "$REGISTRY_STATE" = present ]; then
    cp -p "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "copying refresh-ids.json back failed; the backup is kept in $BACKUP"
  else
    rm -f "$TARGET/refresh-ids.json"
  fi
  # The lock and the backup go only after the restored output equals the backup byte for byte. With no
  # registry before the run, no refresh-ids.json may be left (AGE-1465 Poco r2 B2).
  if ! diff -r "$PREVIOUS/batches" "$TARGET/batches" >/dev/null 2>&1 || ! cmp -s "$PREVIOUS/manifest.json" "$TARGET/manifest.json"; then
    fail "the restored batches/ or manifest.json differ from the backup $BACKUP. Lock and backup are kept. Nothing else was changed"
  fi
  if [ "$REGISTRY_STATE" = present ]; then
    cmp -s "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "the restored refresh-ids.json differs from the backup $BACKUP. Lock and backup are kept. Nothing else was changed"
  elif [ -e "$TARGET/refresh-ids.json" ]; then
    fail "refresh-ids.json is still present, but the backup $BACKUP had none. Lock and backup are kept. Nothing else was changed"
  fi
  # The restored tree must also match the inventory recorded before publishing (AGE-1465 Poco r3 #32).
  if ! emoji_verify_inventory "$LOCK/inventory" "$TARGET"; then
    fail "the restored docs/emoji-batches does not match the inventory recorded before publishing. Lock and backup are kept. Nothing else was changed"
  fi
  echo "emoji-rebuild-recover: restored the previous batches/, manifest.json and refresh-ids.json from $BACKUP"
fi

# The staged copy of the interrupted run is scratch. Other .emoji-rebuild-backup.* folders are not
# touched: one may hold the output of an earlier failed rollback, and only the operator knows.
# Order: stage, then the lock, and the backup last. The lock is released in one rename out of the
# acquisition path and only then deleted (AGE-1465 Poco r3 #31). The EXIT trap is disowned before the
# rename: from then on $LOCK may already be another run's lock, so the trap must not touch its marker.
# A kill after the lock is gone leaves only a backup folder, which the report below names.
rm -rf "$ROOT"/.emoji-rebuild-stage.*
RECOVERING_MINE=0
RELEASED="$ROOT/.emoji-rebuild-release.$$"
if ! mv "$LOCK" "$RELEASED"; then
  RECOVERING_MINE=1
  fail "could not release $LOCK; the lock and backup are kept. Nothing else was changed"
fi
rm -rf "$RELEASED" || echo "emoji-rebuild-recover: could not remove $RELEASED, remove it by hand" >&2
if [ -n "$BACKUP" ]; then
  rm -rf "$BACKUP"
fi
for left in "$ROOT"/.emoji-rebuild-backup.*; do
  if [ -e "$left" ]; then
    echo "emoji-rebuild-recover: left in place, remove by hand when you know it is not needed: $left"
  fi
done
echo "emoji-rebuild-recover: lock removed; docs/emoji-batches is safe to rebuild"
