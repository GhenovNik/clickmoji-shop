// AGE-2094: administration belongs to one account, named by ADMIN_OWNER_ID. The check is added
// on top of `role === 'ADMIN'` and not a guest; it never grants a role. Missing, empty or
// whitespace-only values close administration for everyone (fail closed).

export type AdminOwnerRefusal = 'not_configured' | 'not_owner';

/** Machine-readable reasons in API error bodies. They never carry the configured owner id. */
export const ADMIN_OWNER_REFUSAL_CODES = {
  not_configured: 'ADMIN_OWNER_NOT_CONFIGURED',
  not_owner: 'ADMIN_OWNER_MISMATCH',
} as const satisfies Record<AdminOwnerRefusal, string>;

const configuredOwner = () => process.env.ADMIN_OWNER_ID?.trim();

/** Leaves the configured owner out of a deletion of many accounts. */
export function exceptAdminOwner(): { NOT?: { id: string } } {
  const owner = configuredOwner();
  return owner ? { NOT: { id: owner } } : {};
}

/** Why an administrator account is refused, or null for the configured owner. */
export function adminOwnerRefusal(accountId: string): AdminOwnerRefusal | null {
  const owner = configuredOwner();
  if (!owner) return 'not_configured';
  return accountId === owner ? null : 'not_owner';
}
