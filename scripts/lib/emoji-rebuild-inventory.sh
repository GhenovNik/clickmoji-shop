# Shared inventory helper for scripts/emoji-rebuild-all.sh and scripts/emoji-rebuild-recover.sh (AGE-1465
# Poco B3). It is sourced, never run. An inventory is the exact set of paths and SHA-256 digests under a
# folder. Paths are relative to that folder, so the same content gives the same bytes wherever it lives.

# SHA-256 of one file, printed as 64 lower-case hex digits.
emoji_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 < "$1" | awk '{ print $1 }'
  else
    sha256sum < "$1" | awk '{ print $1 }'
  fi
}

# emoji_hex TEXT
# Prints the bytes of TEXT as lower-case hex. Every path in an inventory is written this way, so a name with
# spaces, tabs or newlines is one unambiguous token and cannot split or fake a line (AGE-1465 Poco r3 #15).
emoji_hex() {
  printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n'
}

# emoji_inventory BASE ENTRY...
# Prints one line per path below each ENTRY, sorted in C byte order. The path is hex-encoded (emoji_hex):
#   d HEXPATH                 a directory
#   f HEXPATH SHA256          a regular file
#   link HEXPATH             a symbolic link
#   other HEXPATH            anything else
#   unreadable HEXPATH       a file whose digest could not be computed
#   missing ENTRY             an ENTRY that does not exist under BASE (ENTRY is a fixed name, not encoded)
# Returns non-zero when the listing itself fails, so a caller never keeps a partial inventory.
emoji_inventory() {
  local base="$1" entry path digest
  shift
  (
    set -o pipefail
    cd "$base" || exit 1
    for entry in "$@"; do
      if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then
        printf 'missing %s\n' "$entry"
        continue
      fi
      find "$entry" -print0 | LC_ALL=C sort -z | while IFS= read -r -d '' path; do
        if [ -L "$path" ]; then
          printf 'link %s\n' "$(emoji_hex "$path")"
        elif [ -d "$path" ]; then
          printf 'd %s\n' "$(emoji_hex "$path")"
        elif [ -f "$path" ]; then
          if digest="$(emoji_sha256 "$path")" && [ "${#digest}" = 64 ]; then
            printf 'f %s %s\n' "$(emoji_hex "$path")" "$digest"
          else
            printf 'unreadable %s\n' "$(emoji_hex "$path")"
          fi
        else
          printf 'other %s\n' "$(emoji_hex "$path")"
        fi
      done || exit 1
    done
  )
}

# emoji_verify_inventory FILE BASE
# Returns 0 only when FILE is a complete inventory and BASE holds exactly the recorded paths and digests.
# The entries are batches/, manifest.json and refresh-ids.json; an absent refresh-ids.json is recorded as
# "missing refresh-ids.json", so an absent registry has to be absent again. A missing, empty or damaged
# FILE (unknown line, link, other, unreadable, or no batches/ or manifest.json line) returns non-zero.
emoji_verify_inventory() {
  local file="$1" base="$2" now
  if [ -L "$file" ] || [ ! -f "$file" ] || [ ! -r "$file" ] || [ ! -s "$file" ]; then
    return 1
  fi
  if ! grep -qxF "d $(emoji_hex batches)" "$file"; then
    return 1
  fi
  if ! grep -qE "^f $(emoji_hex manifest.json) [0-9a-f]{64}\$" "$file"; then
    return 1
  fi
  if grep -vqE '^(d [0-9a-f]+|f [0-9a-f]+ [0-9a-f]{64}|missing (batches|manifest\.json|refresh-ids\.json))$' "$file"; then
    return 1
  fi
  if ! now="$(emoji_inventory "$base" batches manifest.json refresh-ids.json)"; then
    return 1
  fi
  [ "$now" = "$(cat "$file")" ]
}

# emoji_check_destination TARGET EXPECTED_REAL
# Returns 0 only when TARGET is a real directory whose resolved path is EXPECTED_REAL, and when batches/,
# manifest.json and refresh-ids.json directly inside it are not symbolic links. Both restore paths (the
# automatic rollback and recovery) write only there, so a link in the way makes them refuse before anything
# is removed or copied (AGE-1465 Poco r3 #32). Symlinks are never followed or replaced by a restore.
emoji_check_destination() {
  local target="$1" expected="$2" real name
  if [ -L "$target" ] || [ ! -d "$target" ]; then
    return 1
  fi
  real="$(cd -P "$target" 2>/dev/null && pwd -P)" || return 1
  if [ "$real" != "$expected" ]; then
    return 1
  fi
  for name in batches manifest.json refresh-ids.json; do
    if [ -L "$target/$name" ]; then
      return 1
    fi
  done
  return 0
}

# Record each live mutation before launching it and keep the record until the child exits. If the
# controlling shell dies in the launch window, the pending record fails closed.
emoji_live_write() {
  local lock="$1" pid result=0
  shift
  printf '%s\n' pending > "$lock/writer" || return 1
  "$@" &
  pid=$!
  if ! printf '%s\n' "$pid" > "$lock/writer"; then
    wait "$pid" || true
    return 1
  fi
  wait "$pid" || result=$?
  if kill -0 "$pid" 2>/dev/null; then
    return 1
  fi
  rm -f "$lock/writer" || return 1
  return "$result"
}

emoji_live_writer_stopped() {
  local record="$1/writer" pid
  if [ ! -e "$record" ] && [ ! -L "$record" ]; then
    return 0
  fi
  [ ! -L "$record" ] && [ -f "$record" ] || return 1
  pid="$(cat "$record")" || return 1
  case "$pid" in
    ''|0|*[!0-9]*) return 1 ;;
  esac
  ! kill -0 "$pid" 2>/dev/null
}
