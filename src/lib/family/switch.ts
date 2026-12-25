export const FAMILY_LISTS_ENV = 'FAMILY_LISTS_ENABLED';

/**
 * The only place that reads the switch of the family lists (AGE-2097, FR-8c). It is read on every
 * call and not once per process, and only the exact value `1` is on: a typing mistake leaves the
 * family part closed. The deletion of an account does not ask it.
 */
export function familyListsEnabled(): boolean {
  return process.env.FAMILY_LISTS_ENABLED === '1';
}
