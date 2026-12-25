const FAMILY_SPEC =
  'https://github.com/GhenovNik/knowledge-base/blob/main/projects/clickmoji-shop/specs/AGE-2097-family-lists.md';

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
  // The family tables (FR-3, FR-8c): one family that ends can be more than 20% of each of them.
  {
    // The family goes when its last member leaves, is removed or deletes the account.
    table: 'public.families',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
  {
    // A member leaves, is removed by the organizer or deletes the account.
    table: 'public.family_members',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
  {
    // Members delete lists; the drafts of a person who leaves go too, and the rest with the family.
    table: 'public.family_lists',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
  {
    // Members delete products from a list; the rest goes with the list.
    table: 'public.family_items',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
  {
    // The journal of a family goes with the family.
    table: 'public.family_events',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
  {
    // They go with the membership of their reader and with their list.
    table: 'public.family_notifications',
    deletedBy: 'user',
    spec: FAMILY_SPEC,
  },
];
