/** PostgreSQL stores every character of a text but this one; it would fail the whole request. */
export function isStorableText(value: string): boolean {
  return !value.includes('\u0000');
}
