import type { CardMatch, CardVariant, ProductCard } from '@/lib/product-card';
import { createFakeImportRequests } from '@/test/fake-import-requests';
import { answerVisibleCards } from '@/test/fake-visible-cards';
import { exactByWordOrder, productWords, sameWordSet, wordMatcher } from '@/lib/product-words';

// An in-memory catalogue for the creation and import routes: only the queries they make. The real
// search and the real transactions run in the *.integration.test.ts files on PostgreSQL.

export type FakeProduct = {
  id: string;
  name: string;
  nameEn: string;
  categoryId: string;
  isGlobal: boolean;
  createdById: string | null;
  emoji?: string;
  variants?: CardVariant[];
};
export type FakeItem = {
  id: string;
  listId: string;
  productId: string;
  variantId?: string | null;
  note: string | null;
};
type Where = { id?: { in: string[] }; OR?: Array<{ isGlobal?: true; createdById?: string }> };

export const FAKE_CATEGORIES = [
  { id: 'cat-dairy', name: 'Молочные продукты', nameEn: 'Dairy', order: 1 },
  { id: 'cat-bakery', name: 'Хлеб и выпечка', nameEn: 'Bread & Bakery', order: 2 },
];

export const fakeVariant = (id: string, name: string, nameEn: string): CardVariant => ({
  id,
  name,
  nameEn,
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
});

export function createFakeCatalog() {
  const steps = createFakeImportRequests();
  const state = {
    products: [] as FakeProduct[],
    items: [] as FakeItem[],
    lists: [{ id: 'list-b', name: 'Покупки', userId: 'user-b' }],
    users: [{ id: 'user-b', createdProductsCount: 0 }],
    /** Searched names, in order; `failSearch` may reject a name. */
    searched: [] as string[],
    failSearch: (_term: string): boolean => false,
    failItem: (_productId: string): boolean => false,
  };

  const visible = (product: FakeProduct, userId: string | null) =>
    product.isGlobal || (userId !== null && product.createdById === userId);

  const toCard = (
    product: FakeProduct,
    match: CardMatch,
    matchedVariant: CardVariant | null
  ): ProductCard => ({
    ...fakeVariant(product.id, product.name, product.nameEn),
    isCustom: false,
    category: {
      ...FAKE_CATEGORIES.find(({ id }) => id === product.categoryId)!,
      emoji: '🧺',
      isCustom: false,
      imageUrl: null,
    },
    variants: product.variants ?? [],
    match,
    matchedVariant,
  });

  function searchOne(term: string, userId: string | null): ProductCard[] {
    state.searched.push(term);
    if (state.failSearch(term)) throw new Error('search failed');
    const typed = productWords(term);
    if (typed.length === 0) return [];
    const classOf = (names: string[]): CardMatch | null => {
      if (names.some((name) => sameWordSet(typed, productWords(name)))) return 'exact';
      const words = names.flatMap(productWords);
      return typed.every((word) => words.some(wordMatcher(word))) ? 'words' : null;
    };
    const nameWordsOf = (card: ProductCard) =>
      card.matchedVariant
        ? [
            card.matchedVariant.name,
            card.matchedVariant.nameEn,
            `${card.name} ${card.matchedVariant.name}`,
          ].map(productWords)
        : [card.name, card.nameEn].map(productWords);
    const cards = state.products
      .filter((product) => visible(product, userId))
      .flatMap((product) => {
        const own = classOf([product.name, product.nameEn]);
        const variants = (product.variants ?? []).flatMap((variant) => {
          const match = classOf([variant.name, variant.nameEn, `${product.name} ${variant.name}`]);
          return match === 'exact' || (match && !own) ? [toCard(product, match, variant)] : [];
        });
        return own ? [toCard(product, own, null), ...variants] : variants;
      });
    const winners = exactByWordOrder(
      typed,
      cards.filter((card) => card.match === 'exact'),
      nameWordsOf
    );
    const resolved = winners
      ? cards.map((card) =>
          card.match === 'exact' && !winners.has(card) ? { ...card, match: 'words' as const } : card
        )
      : cards;
    return resolved.sort((a, b) => Number(b.match === 'exact') - Number(a.match === 'exact'));
  }

  const search = {
    searchManyProducts: async ({ terms, userId }: { terms: string[]; userId: string | null }) =>
      terms.map((term) => searchOne(term, userId)),
    visibleProductCards: async ({ ids, userId }: { ids: string[]; userId: string }) =>
      new Map(
        state.products
          .filter((product) => ids.includes(product.id) && visible(product, userId))
          .map((product) => [product.id, toCard(product, 'fuzzy', null)])
      ),
  };

  const productOf = (id: string) => state.products.find((product) => product.id === id)!;
  const withCategory = (product: FakeProduct) => ({
    ...product,
    category: FAKE_CATEGORIES.find(({ id }) => id === product.categoryId)!,
  });

  const prisma = {
    list: {
      findUnique: async ({ where }: { where: { id: string; userId: string } }) =>
        state.lists.find(({ id, userId }) => id === where.id && userId === where.userId) ?? null,
    },
    category: { findMany: async () => FAKE_CATEGORIES },
    user: {
      updateMany: async ({ where }: { where: { id: string } }) => {
        const user = state.users.find(({ id }) => id === where.id);
        if (!user) return { count: 0 };
        user.createdProductsCount += 1;
        return { count: 1 };
      },
    },
    product: {
      findMany: async ({ where }: { where: Where }) =>
        state.products
          .filter((product) => !where.id || where.id.in.includes(product.id))
          .filter((product) =>
            visible(product, where.OR?.find((rule) => rule.createdById)?.createdById ?? null)
          ),
      create: async ({ data }: { data: FakeProduct }) => {
        const product = { ...data, id: `product-${state.products.length}` };
        state.products.push(product);
        return { ...withCategory(product), variants: [] };
      },
    },
    item: {
      create: async ({ data }: { data: Omit<FakeItem, 'id'> }) => {
        if (state.failItem(data.productId)) throw new Error('insert refused');
        const item = { id: `item-${(nextItem += 1)}`, ...data };
        state.items.push(item);
        return item;
      },
    },
    importRequest: steps.importRequest,
    $queryRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      if (query.join('').includes('import_requests')) {
        return steps.usage(values[0] as string, values[1] as Date);
      }
      const cards = answerVisibleCards(
        query,
        values,
        state.products,
        state.products.flatMap(({ id: productId, variants }) =>
          (variants ?? []).map(({ id }) => ({ id, productId }))
        )
      );
      if (cards) return cards;
      // lockOwnedList.
      return state.lists.filter((list) => list.id === values[0] && list.userId === values[1]);
    },
    $executeRaw: async (query: TemplateStringsArray, ...values: unknown[]) => {
      if (query.join('').includes('import_requests')) steps.deleteExpired(values[0] as Date);
      return 1;
    },
    // One after another: in the database the key of the step and the row lock on the list order them.
    $transaction: (run: (tx: unknown) => Promise<unknown>) => {
      const result = transactions.then(() => transact(run));
      transactions = result.catch(() => undefined);
      return result;
    },
  };
  let nextItem = 0;
  let transactions: Promise<unknown> = Promise.resolve();
  const transact = async (run: (tx: unknown) => Promise<unknown>) => {
    const before = structuredClone({
      products: state.products,
      items: state.items,
      users: state.users,
    });
    const rows = new Map(steps.store.rows);
    try {
      return await run(prisma);
    } catch (error) {
      Object.assign(state, before);
      steps.store.rows = rows;
      throw error;
    }
  };

  return { state, steps: steps.store, prisma, search };
}
