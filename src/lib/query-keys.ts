const listPrefix = () => ['list'] as const;

// React Query keys for server state, in one place so that a mutation and the queries it changes
// cannot drift apart. Prefix keys (`products()`, `categoryProducts()`, `search()`) match every query below them.
export const queryKeys = {
  lists: () => ['lists'] as const,
  listPrefix,
  list: (listId: string) => [...listPrefix(), listId] as const,
  history: () => ['history'] as const,
  favorites: () => ['favorites'] as const,
  categories: () => ['categories'] as const,
  products: () => ['products'] as const,
  categoryProducts: (categoryId: string) => ['products', categoryId] as const,
  // The server sorts by the interface language, so a fetched order belongs to one language.
  categoryProductsIn: (categoryId: string, locale: string) =>
    ['products', categoryId, locale] as const,
  search: () => ['search'] as const,
  // Search ranks by the interface language, so results are cached per language.
  searchQuery: (query: string, locale: string) => ['search', query, locale] as const,
  // Whether a line of the import with several names is one product of the catalog.
  searchLine: (line: string, locale: string) => ['search', 'line', line, locale] as const,
};

type QueryKey = readonly unknown[];

// Operation -> server entities it changes. A mutation invalidates exactly these keys.
export const changedBy = {
  // New items in the list and new item counts; products the import created appear in the catalog,
  // search results and category counts.
  importText: (listId: string, createdProducts: boolean): QueryKey[] => [
    queryKeys.list(listId),
    queryKeys.lists(),
    ...(createdProducts ? [queryKeys.products(), queryKeys.search(), queryKeys.categories()] : []),
  ],
  // The list is emptied (items and count) and a new history entry exists.
  completeList: (listId: string): QueryKey[] => [
    queryKeys.list(listId),
    queryKeys.lists(),
    queryKeys.history(),
  ],
  // A new list exists; the history entry itself is unchanged.
  restoreHistory: (): QueryKey[] => [queryKeys.lists()],
};
