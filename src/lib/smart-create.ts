import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardId, type ProductCard } from '@/lib/product-card';
import type { ProductDraft } from '@/lib/product-choice';

// The browser's side of POST /api/products/smart-create, for the form and the search. The server
// decides; this file only carries what was shown and pressed (AGE-1979, FR-6).

/** What the server asks for instead of creating. It belongs to `name` only. */
export type CreateChoice = {
  name: string;
  message: string;
  cards: ProductCard[];
  /** False when a card has exactly this name: take it or rename, there is nothing to reject. */
  canReject: boolean;
  draft?: ProductDraft;
};

export type CreatedProduct = { id: string; name: string; nameEn?: string | null };

export type SmartCreateResult =
  | { kind: 'created'; product: CreatedProduct; emojiOffer?: PendingEmojiOffer }
  | { kind: 'exists'; card: ProductCard }
  | { kind: 'choice'; choice: CreateChoice };

/** A message the server wrote in the language of the request; any other failure has no text. */
export class ServerMessageError extends Error {}

/**
 * Sends one press of a create button. `shown` are the similar cards the person saw and rejected by
 * that press, an empty list when the search found nothing.
 */
export async function smartCreate({
  name,
  shown,
  draft,
  categoryId,
}: {
  name: string;
  shown: ProductCard[];
  draft?: ProductDraft;
  categoryId?: string;
}): Promise<SmartCreateResult> {
  const response = await fetch('/api/products/smart-create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      productName: name,
      ...(categoryId && { categoryId }),
      ...(draft && { draft }),
      confirmation: { name, rejected: shown.map(cardId), ...(draft && { draft }) },
    }),
  });
  const data = await response.json().catch(() => null);
  const message = typeof data?.error === 'string' ? data.error.trim() : '';
  if (response.status === 409 && Array.isArray(data?.cards)) {
    const { cards, canReject, draft: proposed } = data;
    return {
      kind: 'choice',
      choice: { name, message, cards, canReject: canReject === true, draft: proposed },
    };
  }
  if (!response.ok) {
    throw message ? new ServerMessageError(message) : new Error('Failed to create product');
  }
  if (typeof data?.product?.id !== 'string') throw new Error('Unusable create answer');
  return data.exists
    ? { kind: 'exists', card: data.product }
    : { kind: 'created', product: data.product, emojiOffer: data.emojiOffer };
}
