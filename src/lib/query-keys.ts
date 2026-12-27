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
  ownProducts: () => ['own-products'] as const,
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

// Everything of a family is stored under its membership, and that names the family and the moment
// of joining: an answer for a former membership never lands under the key of the present one.
export const familyKeys = {
  /** Every family key: the family of the person and the data of every membership. */
  all: ['family'] as const,
  mine: ['family', 'mine'] as const,
  data: ['family', 'data'] as const,
  of: (membership: string) => ['family', 'data', membership] as const,
  lists: (membership: string) => ['family', 'data', membership, 'lists'] as const,
  list: (membership: string, listId: string) =>
    ['family', 'data', membership, 'list', listId] as const,
  journal: (membership: string) => ['family', 'data', membership, 'journal'] as const,
  notifications: (membership: string) => ['family', 'data', membership, 'notifications'] as const,
  searches: (membership: string) => ['family', 'data', membership, 'search'] as const,
  search: (membership: string, term: string, locale: string) =>
    ['family', 'data', membership, 'search', term, locale] as const,
  /** As `queryKeys.searchLine`, with the products of the family. */
  searchLine: (membership: string, line: string, locale: string) =>
    ['family', 'data', membership, 'search', 'line', line, locale] as const,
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
  // Its name stands in the menu of its product, in the search, among the favorites and in the lists.
  // The history keeps the name it stored.
  ownVariant: (): QueryKey[] => [
    queryKeys.products(),
    queryKeys.search(),
    queryKeys.favorites(),
    queryKeys.listPrefix(),
  ],
  // Its name, category and picture are shown everywhere a product is; a deletion also takes the
  // person's rows of lists and favorites and their pictures in the history.
  ownProduct: (): QueryKey[] => [
    queryKeys.ownProducts(),
    queryKeys.products(),
    queryKeys.search(),
    queryKeys.favorites(),
    queryKeys.categories(),
    queryKeys.lists(),
    queryKeys.listPrefix(),
    queryKeys.history(),
  ],
  // A new list exists; the history entry itself is unchanged.
  restoreHistory: (): QueryKey[] => [queryKeys.lists()],
};
