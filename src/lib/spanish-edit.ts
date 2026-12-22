import { AI_INPUT_LIMITS } from '@/lib/ai-input-validation';

// The optional Spanish name in the owner's forms. A client that does not know the field leaves it
// out, and that must never erase a name somebody has written.

const usable = (row: { nameEs?: unknown } | null | undefined) =>
  row?.nameEs === undefined ||
  row.nameEs === null ||
  (typeof row.nameEs === 'string' &&
    row.nameEs.trim().length <= AI_INPUT_LIMITS.MAX_PRODUCT_NAME_LENGTH);

/** Tells whether every Spanish name of a product or category body, variants included, is usable. */
export function validSpanishEdits(body: { nameEs?: unknown; variants?: unknown }): boolean {
  return [body, ...(Array.isArray(body.variants) ? body.variants : [])].every(usable);
}

/** Absent: the stored name stays. Null or blank: no stored name, so the fallback applies again. */
export function spanishEdit(value: string | null | undefined): { nameEs?: string | null } {
  return value === undefined ? {} : { nameEs: value?.normalize('NFC').trim() || null };
}
