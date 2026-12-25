import { createContext } from 'react';
import type { PicturePlace } from '@/components/products/PendingEmojiActions';
import type { ProductCard } from '@/lib/product-card';

/**
 * Another list than a personal one that the import window works for (AGE-2097). Without it the
 * window asks the personal routes. The window is mounted for one such place and never changes it.
 */
export type ImportPlace = {
  /** The route of a press; it takes the body of the personal one, and the list from its address. */
  url: string;
  headers?: Record<string, string>;
  /** Called with the body of a refusal; the text of it is shown in the window anyway. */
  onRefusal?: (answer: unknown) => void;
  /** Reads again what an import may have changed. */
  refresh: (createdProducts: boolean) => void;
  /** Where the lines go: shown before the first of them is sent and while some still wait. */
  target: string;
  /** What becomes of a product that is created here. */
  catalogue: string;
  search: ImportSearch;
  pictures: PicturePlace;
  onPictureSaved: () => void;
};

/** The cards the window shows beside a line, from the products this list may have. */
export type ImportSearch = {
  key: (line: string, locale: string) => readonly unknown[];
  cards: (term: string, locale: string) => Promise<ProductCard[]>;
  retry: (failures: number, error: Error) => boolean;
};

export const ImportSearchContext = createContext<ImportSearch | null>(null);
