#!/bin/bash
# AGE-2039: operator-only write of the four new catalog sections to the production database.
#
#   bash scripts/age-2039-categories.sh <run-root>
#
# <run-root> is the AGE-2039 import kit folder; each run gets its own categories-run.* folder there
# with the backup receipt, the pinned rollback dump, the preview and the final report.
#
# Order of work (nothing is written before step 4):
#   0. hidden input of the production DATABASE_URL; local addresses are refused; the first (594)
#      and second (360) AGE-1465 waves must be confirmed by their import reports;
#   1. a fresh verified backup through scripts/backup/run-scheduled.sh, pinned into run/rollback;
#   2. read-only preview against production; it records the exact plan, its hash, the target,
#      the run id and the rollback dump SHA-256 in run/categories-preview.json;
#   3. explicit confirmation of that plan (run/categories-approval.json);
#   4. the write: it checks all of the above itself, computes the plan again under a table lock,
#      refuses if it differs from the approved hash, else creates all missing sections or none.
# The address is passed only in the environment of the node process; never in argv, a file or a log.
set +x
set -euo pipefail
umask 077
unset DATABASE_URL DIRECT_URL AGE2039_DATABASE_URL NODE_OPTIONS NODE_PATH BASH_ENV ENV
[[ $# == 1 && -d "$1" && ! -L "$1" ]] || { printf 'Usage: bash %s <run-root>\n' "$0" >&2; exit 2; }
root="$(cd "$1" && pwd -P)"
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
tsx="$repo/node_modules/.bin/tsx"
cli="$repo/scripts/db-categories.ts"
status="$HOME/Library/Logs/clickmoji-backup/status.tsv"
lock="$root/.categories-lock"
[[ -x "$tsx" && -t 0 ]] || { printf '%s\n' 'Needs installed dependencies and a terminal with hidden input.' >&2; exit 2; }

printf '%s' 'Paste the Clickmoji Production DATABASE_URL from Vercel (input hidden): ' >&2
if ! IFS= read -rs prod_url; then printf '\nInput aborted; nothing was written.\n' >&2; exit 2; fi
printf '\n' >&2
AGE2039_DATABASE_URL="$prod_url" "$tsx" "$cli" add-age-2039-categories --target production --preflight \
  || { unset prod_url; printf '%s\n' 'Preflight refused; nothing was written.' >&2; exit 1; }

mkdir "$lock" 2>/dev/null || { printf '%s\n' 'Another run is active or left a lock. Do not retry blindly.' >&2; exit 1; }
trap 'rmdir "$lock"' EXIT
run="$(mktemp -d "$root/categories-run.XXXXXXXX")"
fail() { unset prod_url; printf '%s\nRun folder: %s\n' "$1" "$run" >&2; exit 1; }
cli_run() { AGE2039_DATABASE_URL="$prod_url" "$tsx" "$cli" add-age-2039-categories --target production --run "$run" "$@"; }

printf '%s\n' '1/4: fresh verified backup for rollback.'
if [[ -f "$status" ]]; then wc -c < "$status" | tr -d ' '; else printf '0\n'; fi > "$run/backup-offset.txt"
date -u +%Y-%m-%dT%H:%M:%SZ > "$run/backup-start.txt"
(cd "$repo" && env -i HOME="$HOME" PATH="$PATH" LANG=en_US.UTF-8 bash scripts/backup/run-scheduled.sh) \
  > "$run/backup.log" 2>&1 || fail 'The scheduled backup failed; nothing was written.'
pinned="$("$tsx" "$cli" age-2039-backup-receipt --run "$run")" \
  || fail 'No fresh verified backup with a matching SHA-256; nothing was written.'
printf 'Rollback copy: %s\n' "$pinned"

printf '%s\n' '2/4: read-only preview against production (also checks the prior waves and the target).'
cli_run || fail 'Preview refused or found conflicts; nothing was written.'

printf '%s\n' '3/4: confirmation of exactly this plan.'
"$tsx" "$cli" age-2039-confirm --run "$run" || fail 'Not confirmed; nothing was written.'

printf '%s\n' '4/4: write in one transaction.'
cli_run --apply || fail 'Write not confirmed. Check categories-report.json. Do not retry automatically.'
unset prod_url
printf 'Report: %s\n' "$run/categories-report.json"
