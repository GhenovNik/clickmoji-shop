// Tables whose rows are deleted in ordinary use: on schedule, or by the people they belong to. Losing
// rows, even all of them, is normal there, so the row-drop guard does not apply; the tables are still
// dumped, restored, compared and counted. An entry has three fields:
//   table  schema-qualified name, spelled exactly as in identities.tsv and counts.tsv
//   spec   link to the spec that sets the rule
// and exactly one reason:
//   hours             retention period; it states the rule and is not measured
//   deletedBy: 'user' no period: a row stays until its person removes it, at any moment
// A listed table that the dumped database does not have stops the backup, so add an entry only once
// its migration is applied. See "Tables that lose rows by design" in docs/ops.md.
export const RETENTION_TABLES = [
  {
    table: 'public.import_requests',
    hours: 48,
    // FR-10
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-1979.md',
  },
  {
    // One row per person with an own photo. While few people have one, a single person who goes back
    // to a character is already more than 20% of the table. A picture that still leads to a photo
    // without a row is refused separately (container/photo-references.sql).
    table: 'public.user_avatar_photos',
    deletedBy: 'user',
    // FR-12, FR-15
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2111-account.md',
  },
  {
    table: 'public.personal_emoji_drafts',
    hours: 24,
    // FR-8
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2098-picture-budget.md',
  },
  {
    // One person who deletes an account may own most rows of this table and of the next one. What the
    // guard no longer sees is refused separately and exactly (container/picture-report.sql).
    table: 'public.personal_emojis',
    deletedBy: 'user',
    // FR-8, FR-9
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2098-picture-budget.md',
  },
  {
    // Only with the account. The lasting record of the calls, image_ai_calls, is never deleted and so
    // is not in this list.
    table: 'public.personal_emoji_attempts',
    deletedBy: 'user',
    // FR-8, FR-9
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2098-picture-budget.md',
  },
  {
    // One row per person who has saved an own product, gone only with the account. While few people
    // have one, a single deleted account is more than 20% of the table and would stop the backup.
    table: 'public.own_product_saves',
    deletedBy: 'user',
    // FR-5
    spec: 'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2090-my-products.md',
  },
];
