import type { ProductCard } from '@/lib/product-card';
import type { Confirmation, ProductDraft } from '@/lib/product-choice';

// What the import window and the import route exchange (AGE-1979, FR-9 and FR-10).

/** How long the same request may be sent again and get its former result. */
export const IMPORT_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

const REQUEST_ID = /^([0-9a-z]{8,9})-[0-9a-f]{32}$/;

/**
 * The id of one logical request. It carries the time it was made, so the server can refuse a
 * request whose stored result has already expired instead of running it a second time.
 */
export function newImportRequestId(now = Date.now()): string {
  const random = crypto.getRandomValues(new Uint8Array(16));
  const hex = [...random].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${now.toString(36)}-${hex}`;
}

/** Milliseconds since the id was made (negative for a fast clock), or null for a malformed id. */
export function importRequestAge(id: unknown, now = Date.now()): number | null {
  const made = typeof id === 'string' ? id.match(REQUEST_ID)?.[1] : undefined;
  return made ? now - parseInt(made, 36) : null;
}

/** What the person decided about one line; `line` counts the lines of `parseImportText`. */
export type ImportLineChoice = {
  line: number;
  /** The choice is about this product of the line only; each of its products has its own choice. */
  part?: number;
  /** The AI found several products in the line, so nobody can tell whose its quantities are. */
  divided?: true;
  /** "This is one product": the line is not offered as several any more. */
  single?: true;
  /** A card the person took. */
  pick?: { productId: string; variantId: string | null };
  draft?: ProductDraft;
  confirmation?: Confirmation;
  /** What the AI added to the note. The server takes the line itself from the text, never from here. */
  note?: string;
};

export type ImportIssueKind =
  /** Cards with exactly these words: take one or change the text. */
  | 'exact'
  /** Similar cards: take one or say that the product is different. */
  | 'similar'
  /** The line has parts with cards: one product or several. */
  | 'split'
  /** A draft without cards: confirm the creation. */
  | 'new'
  /** The AI was not called or refused; the line may be sent again. */
  | 'unavailable'
  /** The AI was called and the result is lost; only a person may call it again. */
  | 'unknown'
  /** The AI found no product in the line. */
  | 'unrecognized'
  /** The person may not create more products. */
  | 'limit';

/** A line that was not added and waits for a person. Nothing was written for it. */
export type ImportIssue = {
  /**
   * The line of the request, where every product chosen by its `part` counts as one; several issues
   * share it when the AI read several products in it.
   */
  line: number;
  text: string;
  /** The product words of the line; a confirmation names them. */
  name: string;
  /** The note as it is written with the new product; without one, the note of the line. */
  note?: string;
  /** What the AI added to it, perhaps nothing; a choice repeats it as its `note`. */
  addition?: string;
  kind: ImportIssueKind;
  cards: ProductCard[];
  /** Ids the person has already rejected for this name; the next confirmation repeats them. */
  rejected: string[];
  single?: true;
  /** The AI divided the line; a choice repeats it. */
  divided?: true;
  parts?: string[];
  draft?: ProductDraft;
  /** The category of the draft in the language of the request. */
  category?: string;
  message?: string;
};

export type ImportedProduct = { id: string; name: string; category: string; note?: string };

export type ImportReport = {
  added: ImportedProduct[];
  created: ImportedProduct[];
  unresolved: ImportIssue[];
};
