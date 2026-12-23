// The invented catalogue of a run. Ids carry the random mark of the run, so an answer with them can
// only come from the database of this run. Pictures are inside the rows: the server never fetches.

const picture = (drawing) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">${drawing}</svg>`
  )}`;

const apple = (color) =>
  picture(
    `<path d="M24 14c-6-5-16-1-16 10 0 9 6 18 11 18 2 0 3-1 5-1s3 1 5 1c5 0 11-9 11-18 0-11-10-15-16-10z" fill="${color}"/>` +
      '<path d="M24 14c0-4 1-7 4-9" stroke="#78350f" stroke-width="3" fill="none"/>'
  );
const milk = picture(
  '<path d="M15 16l4-9h10l4 9v26H15z" fill="#e0f2fe" stroke="#0284c7" stroke-width="2"/>' +
    '<path d="M15 25h18v10H15z" fill="#0ea5e9"/>'
);
const cheese = picture(
  '<path d="M5 28L34 12c6 2 9 8 9 16v10H5z" fill="#facc15" stroke="#ca8a04" stroke-width="2"/>' +
    '<circle cx="17" cy="32" r="3" fill="#ca8a04"/><circle cx="31" cy="26" r="4" fill="#ca8a04"/>'
);
const banana = picture(
  '<path d="M10 10c0 18 10 28 28 28 2 0 3-3 1-4C26 30 18 22 15 9c-1-3-5-2-5 1z" fill="#fde047" stroke="#a16207" stroke-width="2"/>'
);
const bread = picture(
  '<path d="M7 20c0-7 8-10 17-10s17 3 17 10c0 3-2 5-4 5v14H11V25c-2 0-4-2-4-5z" fill="#d97706" stroke="#92400e" stroke-width="2"/>'
);
const bun = picture(
  '<ellipse cx="24" cy="28" rx="18" ry="12" fill="#f59e0b" stroke="#92400e" stroke-width="2"/>' +
    '<path d="M14 25l4 5M23 23l3 6M32 23l3 5" stroke="#92400e" stroke-width="2"/>'
);

const CATEGORIES = [
  {
    key: 'dairy',
    name: 'Молочные продукты',
    nameEn: 'Dairy',
    picture: milk,
    products: [
      { key: 'milk', name: 'Молоко', nameEn: 'Milk', picture: milk },
      { key: 'cheese', name: 'Сыр', nameEn: 'Cheese', picture: cheese },
    ],
  },
  {
    key: 'fruit',
    name: 'Фрукты',
    nameEn: 'Fruit',
    picture: apple('#dc2626'),
    products: [
      {
        key: 'apple',
        name: 'Яблоко',
        nameEn: 'Apple',
        picture: apple('#dc2626'),
        variants: [
          { key: 'red', name: 'Красное', nameEn: 'Red', picture: apple('#dc2626') },
          { key: 'green', name: 'Зелёное', nameEn: 'Green', picture: apple('#65a30d') },
        ],
      },
      { key: 'banana', name: 'Банан', nameEn: 'Banana', picture: banana },
    ],
  },
  {
    key: 'bakery',
    name: 'Хлеб и выпечка',
    nameEn: 'Bakery',
    picture: bread,
    products: [
      { key: 'bread', name: 'Хлеб', nameEn: 'Bread', picture: bread },
      { key: 'bun', name: 'Булочка', nameEn: 'Bun', picture: bun },
    ],
  },
];

/** What the shopper puts on the list, category by category; the rest of the catalogue stays. */
const SHOPPING = [
  { category: 'dairy', picks: [{ product: 'milk' }, { product: 'cheese' }] },
  { category: 'fruit', picks: [{ product: 'apple', variant: 'green' }, { product: 'banana' }] },
];

export const idOf = (mark, ...keys) => ['journey', mark, ...keys].join('-');
export const markCategoryId = (mark) => idOf(mark, CATEGORIES[0].key);

/** Rows for the database, in the shape of a nested Prisma create. */
export function catalogueRows(mark) {
  return CATEGORIES.map((category, index) => ({
    id: idOf(mark, category.key),
    name: category.name,
    nameEn: category.nameEn,
    emoji: '🛒',
    isCustom: true,
    imageUrl: category.picture,
    order: index + 1,
    products: {
      create: category.products.map((product) => ({
        id: idOf(mark, product.key),
        name: product.name,
        nameEn: product.nameEn,
        emoji: '🛒',
        isCustom: true,
        imageUrl: product.picture,
        variants: {
          create: (product.variants ?? []).map((variant) => ({
            id: idOf(mark, product.key, variant.key),
            name: variant.name,
            nameEn: variant.nameEn,
            emoji: '🛒',
            imageUrl: variant.picture,
          })),
        },
      })),
    },
  }));
}

/** The same choice as names for the screen and ids for the database. */
export function shoppingPlan(mark) {
  return SHOPPING.map(({ category: categoryKey, picks }) => {
    const category = CATEGORIES.find((entry) => entry.key === categoryKey);
    return {
      category: category.name,
      items: picks.map((pick) => {
        const product = category.products.find((entry) => entry.key === pick.product);
        const variant = product.variants?.find((entry) => entry.key === pick.variant);
        return {
          product: product.name,
          productId: idOf(mark, product.key),
          variant: variant?.name ?? null,
          variantId: variant ? idOf(mark, product.key, variant.key) : null,
        };
      }),
    };
  });
}
