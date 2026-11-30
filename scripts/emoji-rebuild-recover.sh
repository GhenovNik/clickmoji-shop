#!/usr/bin/env bash
# Recovery after scripts/emoji-rebuild-all.sh was stopped without running its cleanup (SIGKILL, power
# loss, a closed terminal that sent SIGKILL) while it held .emoji-rebuild.lock (AGE-1465 #19).
#
# What the interrupted run leaves behind:
#   .emoji-rebuild.lock/owner   the PID of the rebuild
#   .emoji-rebuild.lock/backup  a full copy of the previous batches/, manifest.json and refresh-ids.json,
#                               recorded only once the copy is whole and just before publishing starts
#   .emoji-rebuild-stage.*      the staged copy
# If it was killed while publishing, docs/emoji-batches may lack batches/ or mix two generations.
#
# This script puts the previous output back from the backup and clears the lock. It is fail-closed:
# it changes nothing unless the lock is there, its owner PID is readable and no longer running, and the
# backup is inside this repository and whole. Anything else is an error that names what to check.
# If the run had been killed after the last move but before it printed "published", the previous output
# is restored all the same: that is a consistent state, and the rebuild can be run again.
#
# Usage: bash scripts/emoji-rebuild-recover.sh
#
# Offline: no database, no network, no UploadThing, no Gemini.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() {
  echo "emoji-rebuild-recover: $1" >&2
  exit 1
}

TARGET="$ROOT/docs/emoji-batches"
LOCK="$ROOT/.emoji-rebuild.lock"

if [ ! -d "$LOCK" ]; then
  fail "no $LOCK: no rebuild was interrupted, nothing to recover"
fi

OWNER_PID="$(cat "$LOCK/owner" 2>/dev/null || true)"
case "$OWNER_PID" in
  '' | *[!0-9]*)
    fail "$LOCK has no readable owner pid. Check with ps that no emoji-rebuild-all.sh is running, then remove $LOCK by hand. Nothing was changed"
    ;;
esac
if kill -0 "$OWNER_PID" 2>/dev/null; then
  fail "process $OWNER_PID is running: a rebuild may still be writing, or the pid was reused (check: ps -p $OWNER_PID -o pid=,command=). Nothing was changed"
fi

BACKUP="$(cat "$LOCK/backup" 2>/dev/null || true)"
if [ -f "$LOCK/rollback-incomplete" ]; then
  recorded="$(cat "$LOCK/rollback-incomplete" 2>/dev/null || true)"
  if [ -z "$BACKUP" ] || [ "$recorded" != "$BACKUP" ]; then
    fail "the incomplete rollback has no consistent backup path. The lock is kept; check both records before retrying"
  fi
fi
if [ -z "$BACKUP" ]; then
  # The path is recorded only after the backup is whole and just before the first move, so the
  # interrupted run never touched the live output.
  echo "emoji-rebuild-recover: no backup was recorded, so the interrupted run had not started to publish; docs/emoji-batches is unchanged"
else
  case "$BACKUP" in
    *..*) fail "the backup path in $LOCK/backup contains '..'. Nothing was changed" ;;
    "$ROOT"/.emoji-rebuild-backup.*) ;;
    *) fail "the backup path in $LOCK/backup is not a .emoji-rebuild-backup.* folder of this repository. Nothing was changed" ;;
  esac
  PREVIOUS="$BACKUP/previous"
  if [ ! -d "$PREVIOUS/batches" ] || [ ! -f "$PREVIOUS/manifest.json" ]; then
    fail "the backup $BACKUP is incomplete (batches/ and manifest.json are required). Restore by hand from it or from git. Nothing was changed"
  fi
  # Files are copied, never moved, so the backup stays whole until the copy-back has finished.
  rm -rf "$TARGET/batches"
  cp -Rp "$PREVIOUS/batches" "$TARGET/batches" || fail "copying batches/ back failed; the backup is kept in $BACKUP"
  cp -p "$PREVIOUS/manifest.json" "$TARGET/manifest.json" || fail "copying manifest.json back failed; the backup is kept in $BACKUP"
  if [ -f "$PREVIOUS/refresh-ids.json" ]; then
    cp -p "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "copying refresh-ids.json back failed; the backup is kept in $BACKUP"
  else
    rm -f "$TARGET/refresh-ids.json"
  fi
  # The lock and the backup go only after the restored output equals the backup byte for byte. With no
  # registry before the run, no refresh-ids.json may be left (AGE-1465 Poco r2 B2).
  if ! diff -r "$PREVIOUS/batches" "$TARGET/batches" >/dev/null 2>&1 || ! cmp -s "$PREVIOUS/manifest.json" "$TARGET/manifest.json"; then
    fail "the restored batches/ or manifest.json differ from the backup $BACKUP. Lock and backup are kept. Nothing else was changed"
  fi
  if [ -f "$PREVIOUS/refresh-ids.json" ]; then
    cmp -s "$PREVIOUS/refresh-ids.json" "$TARGET/refresh-ids.json" || fail "the restored refresh-ids.json differs from the backup $BACKUP. Lock and backup are kept. Nothing else was changed"
  elif [ -e "$TARGET/refresh-ids.json" ]; then
    fail "refresh-ids.json is still present, but the backup $BACKUP had none. Lock and backup are kept. Nothing else was changed"
  fi
  echo "emoji-rebuild-recover: restored the previous batches/, manifest.json and refresh-ids.json from $BACKUP"
fi

# The staged copy of the interrupted run is scratch. Other .emoji-rebuild-backup.* folders are not
# touched: one may hold the output of an earlier failed rollback, and only the operator knows.
rm -rf "$ROOT"/.emoji-rebuild-stage.*
rm -rf "$LOCK"
if [ -n "$BACKUP" ]; then
  rm -rf "$BACKUP"
fi
for left in "$ROOT"/.emoji-rebuild-backup.*; do
  if [ -e "$left" ]; then
    echo "emoji-rebuild-recover: left in place, remove by hand when you know it is not needed: $left"
  fi
done
echo "emoji-rebuild-recover: lock removed; docs/emoji-batches is safe to rebuild"
