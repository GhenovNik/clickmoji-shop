#!/bin/sh
# Runs inside the pinned tools image as root. Writes reports for the host:
#   $WORK/out/source/{identities.tsv,migration.txt}               live database, metadata only
#   $WORK/out/restored/{identities.tsv,migration.txt,counts.tsv,archive.list}  the restored copy
#   $WORK/out/restored/photo-references.txt  broken references to own photos in it (a number)
#   $WORK/out/restored/families.jsonl  rows and marks of each family in it, or `no-table`
#   $WORK/out/restored/pictures.jsonl  the record of picture calls in it, or `no-table`
# Restores $WORK/dump.custom into a temporary PostgreSQL 17 cluster. The cluster lives in a
# fresh mktemp directory inside this container, never in the bind-mounted work directory, so
# the server (which runs as the postgres user) needs no access to host files and no plaintext
# cluster is left on the host. The container itself is disposable (--rm, removed by the host
# on abort). The cluster is also stopped and deleted on every exit path, including HUP/INT/TERM.
# Clients run as root and reach the server through its socket.
# Any failed command stops the script with a non-zero status (set -e, ON_ERROR_STOP).
set -eu

# The host forwards DATABASE_URL by name; the libpq variables carry the same connection, so
# the URL itself is dropped before any tool runs.
unset DATABASE_URL

WORK=${BACKUP_WORK:-/work}
OUT="$WORK/out"
CLUSTER=${BACKUP_CLUSTER:-$(mktemp -d /tmp/pgcluster.XXXXXX)}
PGDATA="$CLUSTER/data"
RUNDIR="$CLUSTER/run"
LOGDIR="$CLUSTER/log"
PORT=5432

stop_cluster() {
  su-exec postgres pg_ctl -D "$PGDATA" -m fast stop > /dev/null 2>&1 || true
  rm -rf "$CLUSTER"
}
trap stop_cluster EXIT
trap 'exit 130' HUP INT TERM

command -v su-exec > /dev/null 2>&1 || { echo "verify: su-exec is missing from the image" >&2; exit 1; }

# The host writes PICTURE_TABLES of picture-calls.mjs there, with commas. They are not repeated here.
PICTURE_TABLES=$(cat "$WORK/picture-tables.txt") && [ -n "$PICTURE_TABLES" ] || { echo "verify: the tables of the picture budget are not named" >&2; exit 1; }

mkdir -p "$OUT/source" "$OUT/restored"

# Application tables in every user schema, keyed by schema-qualified name (%I quotes as
# needed). pg_catalog reports columns whatever the connecting role may read, so a role with
# partial privileges cannot shrink the list. Partitioned tables and their partitions both
# appear; a table with no columns cannot be compared and is reported as missing.
TABLE_FILTER="c.relkind IN ('r', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'"

IDENTITY_SQL="SELECT format('%I.%I', n.nspname, c.relname) || E'\t' || string_agg(format('%I %s %s', a.attname, format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'NOT NULL' ELSE 'NULL' END), ',' ORDER BY a.attnum)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
WHERE $TABLE_FILTER
GROUP BY n.nspname, c.relname
ORDER BY 1;"

# Exact row counts (count(*), not statistics), keyed the same way as the identities.
COUNTS_SQL="SELECT format('%I.%I', n.nspname, c.relname) || E'\t' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE $TABLE_FILTER
ORDER BY 1;"

# Latest applied Prisma migration. Prisma counts a migration as applied when it finished
# and was not rolled back; the table is the one Prisma uses in the public schema.
MIGRATION_SQL="SELECT migration_name FROM public._prisma_migrations
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
ORDER BY migration_name DESC LIMIT 1;"

# Source: metadata only, over the network, through the libpq variables. Nothing is
# written to the source. The password is dropped from the environment before the local
# cluster is used.
psql -X -q -A -t -v ON_ERROR_STOP=1 -c "$IDENTITY_SQL" > "$OUT/source/identities.tsv"
psql -X -q -A -t -v ON_ERROR_STOP=1 -c "$MIGRATION_SQL" > "$OUT/source/migration.txt"
unset PGPASSWORD

mkdir -p "$PGDATA" "$RUNDIR" "$LOGDIR"
chown -R postgres:postgres "$CLUSTER"

su-exec postgres initdb -D "$PGDATA" -U postgres --auth=trust -E UTF8 > "$LOGDIR/initdb.log" 2>&1
su-exec postgres pg_ctl -D "$PGDATA" -w -l "$LOGDIR/server.log" \
  -o "-k $RUNDIR -p $PORT -c listen_addresses=''" start > /dev/null

# Local clients run as root and address the socket explicitly, so the source's PG* values
# in the environment cannot redirect them.
LOCAL="-h $RUNDIR -p $PORT -U postgres"

createdb $LOCAL restored
# --exit-on-error: a single failed object makes the whole copy fail verification.
pg_restore $LOCAL --no-owner --no-privileges --exit-on-error -d restored "$WORK/dump.custom"
LC_ALL=C pg_restore --list "$WORK/dump.custom" > "$OUT/restored/archive.list"

restored() {
  psql $LOCAL -d restored -X -q -A -t -v ON_ERROR_STOP=1 -c "$1"
}
restored "$IDENTITY_SQL" > "$OUT/restored/identities.tsv"
restored "$MIGRATION_SQL" > "$OUT/restored/migration.txt"
restored "$COUNTS_SQL" > "$OUT/restored/counts.tsv"
restored "$(cat "$(dirname "$0")/photo-references.sql")" > "$OUT/restored/photo-references.txt"
# Only a database that says it has no such table skips the report; a failed question runs it, and fails.
if [ "$(restored "SELECT to_regclass('public.family_removals') IS NULL;")" = t ]; then
  echo no-table > "$OUT/restored/families.jsonl"
else
  restored "$(cat "$(dirname "$0")/family-report.sql")" > "$OUT/restored/families.jsonl"
fi
if [ "$(restored "SELECT bool_or(to_regclass(name) IS NULL)
  FROM unnest(string_to_array('$PICTURE_TABLES', ',')) AS name;")" = t ]; then
  echo no-table > "$OUT/restored/pictures.jsonl"
else
  restored "$(cat "$(dirname "$0")/picture-report.sql")" > "$OUT/restored/pictures.jsonl"
fi

echo "describe: done"
