# Shared inventory helper for scripts/emoji-rebuild-all.sh and scripts/emoji-rebuild-recover.sh (AGE-1465
# Poco B3). It is sourced, never run. An inventory is the exact set of paths and SHA-256 digests under a
# folder. Paths are relative to that folder, so the same content gives the same bytes wherever it lives.

# SHA-256 of one file, printed as 64 lower-case hex digits.
emoji_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    sha256sum "$1" | awk '{ print $1 }'
  fi
}

# emoji_inventory BASE ENTRY...
# Prints one line per path below each ENTRY, sorted in C byte order:
#   d PATH            a directory
#   f PATH SHA256     a regular file
#   link PATH         a symbolic link
#   other PATH        anything else
#   unreadable PATH   a file whose digest could not be computed
#   missing ENTRY     an ENTRY that does not exist under BASE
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
          printf 'link %s\n' "$path"
        elif [ -d "$path" ]; then
          printf 'd %s\n' "$path"
        elif [ -f "$path" ]; then
          if digest="$(emoji_sha256 "$path")" && [ "${#digest}" = 64 ]; then
            printf 'f %s %s\n' "$path" "$digest"
          else
            printf 'unreadable %s\n' "$path"
          fi
        else
          printf 'other %s\n' "$path"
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
  if ! grep -qx 'd batches' "$file"; then
    return 1
  fi
  if ! grep -qE '^f manifest\.json [0-9a-f]{64}$' "$file"; then
    return 1
  fi
  if grep -vqE '^(d [^ ]+|f [^ ]+ [0-9a-f]{64}|missing (batches|manifest\.json|refresh-ids\.json))$' "$file"; then
    return 1
  fi
  if ! now="$(emoji_inventory "$base" batches manifest.json refresh-ids.json)"; then
    return 1
  fi
  [ "$now" = "$(cat "$file")" ]
}
