// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// Ranking by the interface language on a real PostgreSQL with pg_trgm. Opt-in like
// src/lib/ai-quota.integration.test.ts: set INTEGRATION_DATABASE_URL to a disposable, migrated
// database.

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

describe.skipIf(!url)('searchProducts on PostgreSQL', () => {
  let db: PrismaClient;
  let searchProducts: typeof import('./product-search').searchProducts;
  let categoryId: string;
  const suffix = Math.random().toString(36).slice(2, 8);

  beforeAll(async () => {
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    ({ searchProducts } = await import('./product-search'));
    const order = 900000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `Тест ${suffix}`, nameEn: `Test ${suffix}`, emoji: '🧪', order },
      })
    ).id;
    // Almonds match the Russian prefix of the query, Mint the English one.
    for (const [name, nameEn] of [
      [`Мята${suffix}`, `Mint${suffix}`],
      [`Миндаль${suffix}`, `Almonds${suffix}`],
      [`Кабачок${suffix}`, `Zucchini${suffix}`],
    ]) {
      await db.product.create({
        data: { name, nameEn, emoji: '🧪', categoryId, isGlobal: true, imageUrlEn: null },
      });
    }
  });

  afterAll(async () => {
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  it('ranks matches in the interface language first', async () => {
    const ru = await searchProducts({ term: `мин`, userId: null, locale: 'ru' });
    const en = await searchProducts({ term: `min`, userId: null, locale: 'en' });

    expect(ru.filter((p) => p.name.endsWith(suffix))[0]?.name).toBe(`Миндаль${suffix}`);
    expect(en.filter((p) => p.name.endsWith(suffix))[0]?.nameEn).toBe(`Mint${suffix}`);
  });

  it('matches mixed-case Cyrillic and Spanish names and treats underscores as literal text', async () => {
    const ruTag = [...suffix]
      .map((ch) => String.fromCharCode(0x0430 + (ch.charCodeAt(0) % 26)))
      .join('');
    const russian = await db.product.create({
      data: {
        name: `ЁЖ_СЫР${ruTag}`,
        nameEn: `Cheese${ruTag}`,
        categoryId,
        emoji: '🧀',
        isGlobal: true,
      },
    });
    const spanishAccented = await db.product.create({
      data: {
        name: `Йогурт${ruTag}`,
        nameEn: `LÁCTEO`,
        categoryId,
        emoji: '🥛',
        isGlobal: true,
      },
    });
    const spanishDecoy = await db.product.create({
      data: {
        name: `Кефир${ruTag}`,
        nameEn: `LÍCTEO`,
        categoryId,
        emoji: '🥛',
        isGlobal: true,
      },
    });
    const spanishNye = await db.product.create({
      data: {
        name: `Ананас${ruTag}`,
        nameEn: `PIÑA`,
        categoryId,
        emoji: '🍍',
        isGlobal: true,
      },
    });
    const spanishPlain = await db.product.create({
      data: {
        name: `Соус${ruTag}`,
        nameEn: `PINA`,
        categoryId,
        emoji: '🍍',
        isGlobal: true,
      },
    });

    const ruIds = async (term: string) =>
      (await searchProducts({ term, locale: 'ru', userId: null })).map((p) => p.id);
    const enIds = async (term: string) =>
      (await searchProducts({ term, locale: 'en', userId: null })).map((p) => p.id);

    // Pure-Cyrillic mixed-case search must work without relying on ASCII trigrams.
    expect(await ruIds(`ёж_Сыр${ruTag}`)).toContain(russian.id);

    // Spanish uppercase accented letters (Á, Ñ) must rank exact/prefix matches above decoys.
    const lacteoResults = await enIds('lácteo');
    expect(lacteoResults.indexOf(spanishAccented.id)).toBeGreaterThanOrEqual(0);
    expect(
      lacteoResults.indexOf(spanishDecoy.id) === -1 ||
        lacteoResults.indexOf(spanishAccented.id) < lacteoResults.indexOf(spanishDecoy.id)
    ).toBe(true);
    expect(await enIds('la\u0301cteo')).toContain(spanishAccented.id);
    expect((await enIds('piña'))[0]).toBe(spanishNye.id);
    expect(await enIds('pina')).not.toContain(spanishNye.id);
    expect((await enIds('pina'))[0]).toBe(spanishPlain.id);

    const literal = await searchProducts({ term: '_', locale: 'ru', userId: null });
    expect(literal.map((p) => p.id)).toContain(russian.id);
    expect(
      literal.every(
        ({ name, nameEn, matchedVariant }) =>
          name.includes('_') ||
          nameEn.includes('_') ||
          Boolean(matchedVariant?.name.includes('_') || matchedVariant?.nameEn.includes('_'))
      )
    ).toBe(true);
  });

  it('finds a product by the other language too', async () => {
    const russianQueryInEnglishUi = await searchProducts({
      term: `кабачок${suffix}`,
      userId: null,
      locale: 'en',
    });
    const englishQueryInRussianUi = await searchProducts({
      term: `zucchini${suffix}`,
      userId: null,
      locale: 'ru',
    });

    expect(russianQueryInEnglishUi.map((p) => p.nameEn)).toContain(`Zucchini${suffix}`);
    expect(englishQueryInRussianUi.map((p) => p.name)).toContain(`Кабачок${suffix}`);
  });

  it('returns what the UI needs to show the result in either language', async () => {
    const [result] = await searchProducts({
      term: `zucchini${suffix}`,
      userId: null,
      locale: 'en',
    });

    expect(result).toMatchObject({ localizedImages: null, imageTextLocale: null });
    expect(result.category).toMatchObject({
      nameEn: `Test ${suffix}`,
      isCustom: false,
      imageUrl: null,
    });
  });

  describe('existing cards (AGE-1979)', () => {
    // Letters only, so the suffix stays a part of the word it is attached to.
    const tag = suffix.replace(/\d/g, 'x');
    const users: string[] = [];
    let honeycrisp: { id: string };
    let appleProduct: { id: string };

    const find = (term: string, userId: string | null = null, locale: 'ru' | 'en' = 'ru') =>
      searchProducts({ term, userId, locale });
    const cards = async (term: string, userId: string | null = null) =>
      (await find(term, userId)).map((card) => [
        card.match,
        card.matchedVariant?.name ?? card.name,
      ]);

    beforeAll(async () => {
      for (const who of ['owner', 'stranger']) {
        const email = `${who}-${suffix}@example.test`;
        users.push((await db.user.create({ data: { email } })).id);
      }
      const base = { emoji: '🧪', categoryId };
      const apple = await db.product.create({
        data: {
          ...base,
          name: 'Яблоко',
          nameEn: 'Apple',
          variants: {
            create: [
              { name: `Ханикрисп${tag}`, nameEn: `Honeycrisp${tag}`, emoji: '🍎' },
              { name: `Голден${tag}`, nameEn: `Golden${tag}`, emoji: '🍏' },
            ],
          },
        },
        include: { variants: true },
      });
      honeycrisp = apple.variants.find((variant) => variant.name.startsWith('Ханикрисп'))!;
      appleProduct = { id: apple.id };
      await db.product.create({
        data: { ...base, name: `Мёд ${tag} липовый`, nameEn: `Linden ${tag} honey` },
      });
      await db.product.create({
        data: { ...base, name: `Соус ${tag}`, nameEn: `Pina${tag.slice(0, 1)} ${tag} dip` },
      });
      await db.product.create({
        data: {
          ...base,
          name: `Секрет${tag}`,
          nameEn: `Secret${tag}`,
          isGlobal: false,
          createdById: users[0],
          variants: {
            create: { name: `Тайный${tag}`, nameEn: `Hidden${tag}`, emoji: '🧪' },
          },
        },
      });
    });

    afterAll(async () => {
      await db?.user.deleteMany({ where: { id: { in: users } } });
    });

    it.each([
      ['яблоко ханикрисп', 'exact'],
      ['Honeycrisp apple', 'exact'],
      ['ханикрисп яблоко', 'exact'],
      ['ХАНИКРИСП', 'exact'],
      ['manzana honeycrisp', 'exact'],
      ['ябло хани', 'words'],
    ])('AC-1, AC-2: "%s" puts the Honeycrisp variant first', async (typed, match) => {
      // The tag keeps this file's Honeycrisp apart from any other one in the database.
      const term = typed.replace(/(ханикрисп|honeycrisp)/iu, `$1${tag}`);
      const [first] = await find(term);
      expect(first).toMatchObject({
        match,
        id: appleProduct.id,
        matchedVariant: {
          id: honeycrisp.id,
          name: `Ханикрисп${tag}`,
          nameEn: `Honeycrisp${tag}`,
          imageUrl: null,
        },
      });
    });

    it('does not report a variant when only the words of its product match', async () => {
      const apples = (await find('яблоко')).filter(({ id }) => id === appleProduct.id);
      expect(apples).toHaveLength(1);
      expect(apples[0]).toMatchObject({ match: 'exact', matchedVariant: null });
    });

    it('classes exact, words and fuzzy matches and returns them in this order', async () => {
      expect(await cards(`ЛИПОВЫЙ, мед ${tag}`)).toContainEqual(['exact', `Мёд ${tag} липовый`]);
      expect(await cards(`мед ${tag}`)).toContainEqual(['words', `Мёд ${tag} липовый`]);
      expect(await cards(`ханикрипс${tag}`)).toContainEqual(['fuzzy', `Ханикрисп${tag}`]);
      const classes = (await find('яблоко')).map((card) => card.match);
      const order = ['exact', 'words', 'fuzzy'];
      expect(classes).toEqual([...classes].sort((a, b) => order.indexOf(a) - order.indexOf(b)));
    });

    it('still finds the middle of a word, as a fuzzy match', async () => {
      expect(await cards(`аникрисп${tag}`)).toContainEqual(['fuzzy', `Ханикрисп${tag}`]);
      expect(await cards(`екрет${tag}`, users[0])).toContainEqual(['fuzzy', `Секрет${tag}`]);
    });

    it('AC-2: ñ and n are different letters', async () => {
      const spanish = await find(`piña${tag.slice(0, 1)} ${tag}`);
      expect(spanish.filter((card) => card.match !== 'fuzzy')).toEqual([]);
      const plain = await find(`pina${tag.slice(0, 1)} ${tag}`);
      expect(plain[0]).toMatchObject({ match: 'words', name: `Соус ${tag}` });
    });

    it('AC-3: a private product and its variant are found by their owner only', async () => {
      const queries = [`секрет${tag}`, `hidden${tag}`, `секрет${tag} тайный${tag}`];
      for (const term of queries) {
        expect((await find(term, users[0]))[0]).toMatchObject({
          match: 'exact',
          name: `Секрет${tag}`,
        });
        for (const userId of [users[1], null]) {
          const names = (await find(term, userId)).map((card) => card.name);
          expect(names).not.toContain(`Секрет${tag}`);
        }
      }
    });

    it('keeps the ten products of the former ranking when variants match better', async () => {
      const word = `сорт${tag}`;
      const base = { emoji: '🧪', categoryId };
      for (let index = 0; index < 10; index += 1) {
        await db.product.create({
          data: { ...base, name: `Ж${index} не${word}`, nameEn: `${tag}-${index}` },
        });
      }
      await db.product.create({
        data: {
          ...base,
          name: `Носитель${tag}`,
          nameEn: `Carrier${tag}`,
          variants: {
            create: Array.from({ length: 12 }, (_, index) => ({
              name: `${word} ${index}`,
              nameEn: `kind ${index}`,
              emoji: '🧪',
            })),
          },
        },
      });
      const found = await find(word);
      expect(found[0].matchedVariant).not.toBeNull();
      expect(found.filter((card) => card.name.endsWith(`не${word}`))).toHaveLength(10);
    });

    it('searches many names at once with the same answers', async () => {
      const { searchManyProducts } = await import('./product-search');
      const terms = [`ханикрисп${tag}`, '', `мед ${tag}`, `ханикрисп${tag}`];
      const many = await searchManyProducts({ terms, userId: null, locale: 'ru' });
      expect(many).toEqual(await Promise.all(terms.map((term) => find(term))));
    });

    it('AC-6: carries no emoji of a product or a variant', async () => {
      const [card] = await find(`ханикрисп${tag}`);
      expect(card).not.toHaveProperty('emoji');
      expect(card.matchedVariant).not.toHaveProperty('emoji');
      expect(card.variants[0]).not.toHaveProperty('emoji');
      expect(card.category.emoji).toBe('🧪');
    });
  });
});
