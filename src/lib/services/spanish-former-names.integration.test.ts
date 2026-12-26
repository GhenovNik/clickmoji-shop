// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { localizedName, SPANISH_DICTIONARY } from '@/lib/catalog-name';
import type { ProductCard } from '@/lib/product-card';
import { productWords } from '@/lib/product-words';
import { formerSpanishNames, sectionPairs } from './testdata/former-spanish-names';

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
const sections = sectionPairs();
// Computed from the dictionary of the last release with the Spanish of Spain, so a name changed
// later is here by itself. The search answers with products: a renamed shop section is not here.
const renamed = formerSpanishNames().filter((row) => !sections.has(pairKey(row)));

// This description shares too little with "Corn dog": the word groups hold content words, and "en" and
// "de" match nothing on that card. It is pinned, so that a change which makes it findable takes it
// off this list.
const UNREACHABLE = new Set(['Salchicha rebozada en masa de maíz']);

describe.skipIf(!url)('former Spanish names on PostgreSQL', () => {
  let db: PrismaClient;
  let categoryId: string;
  const idOf = new Map<string, string>();
  const cardsOf = new Map<string, ProductCard[]>();
  const cards = (term: string) => cardsOf.get(term) ?? [];
  const match = (term: string, ru: string, en: string) =>
    cards(term).find((card) => card.id === idOf.get(pairKey({ ru, en })))?.match;

  // [typed, Russian and English name of a card, how the card answers]. A word that names another
  // product now, or several, finds the product it used to name; only a card that is called so today
  // may be exact.
  const AMBIGUOUS: [string, string, string, string][] = [
    ['nata', 'Сливки', 'Cream', 'words'],
    ['nata', 'Сливки', 'Heavy cream', 'words'],
    ['crema', 'Крем', 'Cream', 'exact'],
    ['crema', 'Сливки', 'Cream', 'words'],
    ['pomelo', 'Помело', 'Pomelo', 'exact'],
    ['pomelo', 'Грейпфрут', 'Grapefruit', 'words'],
    ['pampelmusa', 'Помело', 'Pomelo', 'words'],
    ['requesón', 'Творог', 'Cottage Cheese', 'words'],
    ['pastel', 'Торт', 'Cake', 'exact'],
    ['pastel', 'Пирог', 'Pie', 'words'],
    ['tarta', 'Пирог', 'Pie', 'words'],
    ['limón', 'Лимон', 'Lemon', 'words'],
    ['limón', 'Лайм', 'Lime', 'words'],
    ['lima', 'Лайм', 'Lime', 'words'],
    ['patatas fritas', 'Картофель фри', 'French fries', 'words'],
    ['patatas fritas', 'Чипсы', 'Potato chips', 'words'],
    ['papas fritas', 'Картофель фри', 'French fries', 'words'],
    ['papas fritas', 'Чипсы', 'Potato chips', 'words'],
    ['tortitas', 'Блины', 'Pancakes', 'words'],
    ['nueces', 'Орехи', 'Nuts', 'exact'],
    ['nueces', 'Грецкий орех', 'Walnuts', 'words'],
    ['salchichas', 'Сосиски', 'Sausages', 'exact'],
    ['salchicha', 'Колбаса', 'Sausage', 'words'],
    ['caramelos', 'Конфеты', 'Candy', 'words'],
    ['arándano', 'Черника', 'Blueberry', 'words'],
    ['arándano', 'Клюква', 'Cranberries', 'words'],
    ['lejía', 'Отбеливатель', 'Bleach', 'words'],
    ['moras', 'Ежевика', 'Blackberries', 'words'],
    ['magdalena', 'Кекс', 'Cupcake', 'words'],
    ['perrito caliente', 'Хот-дог', 'Hot dog', 'words'],
    ['lápiz labial', 'Помада', 'Lipstick', 'words'],
    ['queso feta', 'Брынза', 'Feta cheese', 'exact'],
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
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  it('compares the dictionary with its former version', () => {
    expect(renamed.length).toBeGreaterThan(100);
  });

  it.each(renamed)('$former and $es both find $ru / $en', ({ ru, en, former, es }) => {
    const id = idOf.get(pairKey({ ru, en }));
    expect(id).toBeDefined();
    // The name a person reads on the card, or nothing when the card is not in the answer.
    const shown = (term: string) => {
      const card = cards(term).find((one) => one.id === id);
      return card && localizedName(card, 'es');
    };
    const byFormer = UNREACHABLE.has(former) ? undefined : es;
    expect({ [former]: shown(former), [es]: shown(es) }).toEqual({ [former]: byFormer, [es]: es });
  });

  it('a former name that names another product now is exact for that product only', () => {
    const spelled = (name: string) => [...new Set(productWords(name))].sort().join(' ');
    const wrong = renamed.flatMap(({ former }) => {
      const exact = cards(former).filter((card) => card.match === 'exact');
      const calledSo = exact.filter(
        (card) => spelled(localizedName(card, 'es')) === spelled(former)
      );
      return calledSo.length > 0 && calledSo.length < exact.length
        ? [`${former}: ${exact.map((card) => card.name).join(', ')}`]
        : [];
    });
    expect(wrong).toEqual([]);
  });

  it.each(AMBIGUOUS)('%s answers with %s / %s as %s', (term, ru, en, expected) => {
    expect(match(term, ru, en)).toBe(expected);
  });
});
