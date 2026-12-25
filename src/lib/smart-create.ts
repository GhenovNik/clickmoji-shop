import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { cardId, type ProductCard } from '@/lib/product-card';
import type { ProductDraft } from '@/lib/product-choice';

// The browser's side of POST /api/products/smart-create, for the form and the search. The server
// decides; this file only carries what was shown and pressed (AGE-1979, FR-6).

/** A draft proposed by the server; `categoryId` is absent when the AI matched no category. */
export type ProposedProductDraft = {
  nameRu: string;
  nameEn: string;
  /** The name typed in the Spanish interface; it is saved with the confirmed draft only. */
  nameEs?: string;
  categoryId?: string;
};

/** Stable React key for a confirmation form tied to one query and proposal. */
export function draftFormKey(name: string, draft: ProposedProductDraft): string {
  return [name, draft.nameRu, draft.nameEn, draft.nameEs ?? '', draft.categoryId ?? ''].join(':');
}

/** What the server asks for instead of creating. It belongs to `name` only. */
export type CreateChoice = {
  name: string;
  message: string;
  cards: ProductCard[];
  /** False when a card has exactly this name: take it or rename, there is nothing to reject. */
  canReject: boolean;
  draft?: ProposedProductDraft;
};

export type CreatedProduct = {
  id: string;
  name: string;
  nameEn?: string | null;
  nameEs?: string | null;
};

export type SmartCreateResult =
  | { kind: 'created'; product: CreatedProduct; emojiOffer?: PendingEmojiOffer }
  | { kind: 'exists'; card: ProductCard }
  | { kind: 'choice'; choice: CreateChoice };

/** A message the server wrote in the language of the request; any other failure has no text. */
export class ServerMessageError extends Error {}

/** One press of a create button. */
export type CreatePress = {
  name: string;
  /** The similar cards the person saw and rejected by it; empty when the search found nothing. */
  shown: ProductCard[];
  draft?: ProductDraft;
  categoryId?: string;
};

/** Another place a product is created in: its route takes the same body and gives the same answers. */
export type CreatePlace = {
  url: string;
  headers?: Record<string, string>;
  /** A refusal that belongs to the place and not to the product. */
  refusalOf?: (answer: unknown) => Error | null;
};

/** Sends one press; without a place the product becomes the person's own. */
export async function smartCreate(
  { name, shown, draft, categoryId }: CreatePress,
  { url, headers, refusalOf }: CreatePlace = { url: '/api/products/smart-create' }
): Promise<SmartCreateResult> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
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
    const refusal = refusalOf?.(data);
    if (refusal) throw refusal;
    throw message ? new ServerMessageError(message) : new Error('Failed to create product');
  }
  if (typeof data?.product?.id !== 'string') throw new Error('Unusable create answer');
  return data.exists
    ? { kind: 'exists', card: data.product }
    : { kind: 'created', product: data.product, emojiOffer: data.emojiOffer };
}
