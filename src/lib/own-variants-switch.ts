/**
 * The only place that reads the switch of the own variants (AGE-1980, FR-15). It is read on every call,
 * and only the exact value `1` is on. It closes the creation and the rename; an own variant that exists
 * is read, bought and deleted in both states.
 */
export function ownVariantsEnabled(): boolean {
  return process.env.OWN_VARIANTS_ENABLED === '1';
}
