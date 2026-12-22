// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { localizedName, SPANISH_DICTIONARY } from '@/lib/catalog-name';
import type { ProductCard } from '@/lib/product-card';
import formerNames from './spanish-former-names.json';

// The catalogue speaks the Spanish of Latin America, and the names it had before, those of Spain,
// still find the same products (AGE-2095). Opt-in: set INTEGRATION_DATABASE_URL to a disposable,
// migrated database; run it on a database created with the C locale too.
//
// The whole shared catalogue is in the database: an answer holds about ten cards, so a name must
// reach its product among all the others, not on an empty table.

const url = process.env.INTEGRATION_DATABASE_URL;

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});

const pairKey = ({ ru, en }: { ru: string; en: string }) => JSON.stringify([ru, en]);
const sections = new Set(formerNames.filter((row) => row.kind === 'category').map(pairKey));
// The search answers with products, so the renamed sections of the shop are not in this table.
const renamed = formerNames.filter((row) => !sections.has(pairKey(row)));

describe.skipIf(!url)('former Spanish names on PostgreSQL', () => {
  let db: PrismaClient;
  let categoryId: string;
  const idOf = new Map<string, string>();
  const cardsOf = new Map<string, ProductCard[]>();
  const cards = (term: string) => cardsOf.get(term) ?? [];
  const match = (term: string, ru: string, en: string) =>
    cards(term).find((card) => card.id === idOf.get(pairKey({ ru, en })))?.match;

  // [typed, Russian and English name of a card, how the card answers]. An ambiguous word finds the
  // product it used to name and is an exact match only for what it means in the catalogue now.
  const AMBIGUOUS: [string, string, string, string | undefined][] = [
    ['nata', 'Сливки', 'Cream', 'exact'],
    ['nata', 'Крем', 'Cream', 'words'],
    ['crema', 'Крем', 'Cream', 'exact'],
    ['crema', 'Сливки', 'Cream', 'words'],
    ['pomelo', 'Помело', 'Pomelo', 'exact'],
    ['pomelo', 'Грейпфрут', 'Grapefruit', 'words'],
    ['pampelmusa', 'Помело', 'Pomelo', 'words'],
    ['requesón', 'Творог', 'Cottage Cheese', 'words'],
    ['pastel', 'Торт', 'Cake', 'exact'],
    ['pastel', 'Пирог', 'Pie', 'words'],
    ['tarta', 'Торт', 'Cake', 'exact'],
    ['tarta', 'Пирог', 'Pie', 'words'],
    ['limón', 'Лимон', 'Lemon', 'words'],
    ['limón', 'Лайм', 'Lime', 'words'],
    ['patatas fritas', 'Чипсы', 'Potato chips', 'words'],
    ['patatas fritas', 'Картофель фри', 'French fries', 'words'],
    ['perrito caliente', 'Хот-дог', 'Hot dog', 'words'],
    ['lejía', 'Отбеливатель', 'Bleach', 'words'],
    ['moras', 'Ежевика', 'Blackberries', 'words'],
    ['magdalena', 'Кекс', 'Cupcake', 'words'],
  ];

  beforeAll(async () => {
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    const { searchManyProducts } = await import('./product-search');
    const order = 600000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `Каталог ${order}`, nameEn: `Catalogue ${order}`, emoji: '🧪', order },
      })
    ).id;
    const products = SPANISH_DICTIONARY.filter((row) => !sections.has(pairKey(row)));
    const rows = await db.product.createManyAndReturn({
      data: products.map(({ ru, en }) => ({
        name: ru,
        nameEn: en,
        emoji: '',
        categoryId,
        isGlobal: true,
      })),
      select: { id: true, name: true, nameEn: true },
    });
    for (const { id, name, nameEn } of rows) idOf.set(pairKey({ ru: name, en: nameEn }), id);

    const terms = [
      ...new Set([
        ...renamed.flatMap(({ former, es }) => [former, es]),
        ...AMBIGUOUS.map(([term]) => term),
      ]),
    ];
    const answers = await searchManyProducts({ terms, userId: null, locale: 'es' });
    terms.forEach((term, index) => cardsOf.set(term, answers[index]));
  }, 120_000);

  afterAll(async () => {
    if (!db) return;
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });

  it.each(renamed)('$former and $es both find $ru / $en', ({ ru, en, former, es }) => {
    const id = idOf.get(pairKey({ ru, en }));
    expect(id).toBeDefined();
    // The name a person reads on the card, or nothing when the card is not in the answer.
    const shown = (term: string) => {
      const card = cards(term).find((one) => one.id === id);
      return card && localizedName(card, 'es');
    };
    expect({ [former]: shown(former), [es]: shown(es) }).toEqual({ [former]: es, [es]: es });
  });

  it.each(AMBIGUOUS)('%s answers with %s / %s as %s', (term, ru, en, expected) => {
    expect(match(term, ru, en)).toBe(expected);
  });
});
