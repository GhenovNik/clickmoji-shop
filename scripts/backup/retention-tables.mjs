// Tables whose rows are deleted on schedule. Losing rows, even all of them, is normal there, so the
// row-drop guard does not apply; the tables are still dumped, restored, compared and counted.
// Every field is required:
//   table  schema-qualified name, spelled exactly as in identities.tsv and counts.tsv
//   hours  retention period; it states the rule and is not measured
//   spec   link to the spec that sets the period
// A listed table that the dumped database does not have stops the backup, so add an entry only once
// its migration is applied. See "Tables with a retention period" in docs/ops.md.
export const RETENTION_TABLES = [
  {
    table: 'public.import_requests',
    hours: 48,
    // FR-10
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-1979.md',
  },
];
