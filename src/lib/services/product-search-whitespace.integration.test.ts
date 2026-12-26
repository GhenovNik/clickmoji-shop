// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { localizedName } from '@/lib/catalog-name';

// A name a person sees is a name the search finds, whatever whitespace is stored around it
// (AGE-2095). The screen trims in JavaScript, the search in SQL. Opt-in: set
// INTEGRATION_DATABASE_URL to a disposable, migrated database; run it on a database created with
// the C locale too.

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

const RARE = [
  ['U+2003', '\u2003'],
  ['U+3000', '\u3000'],
  ['U+FEFF', '\ufeff'],
  ['U+000B', '\u000b'],
  ['a mix of them', ' \u2003\u3000\ufeff\u000b\u2028'],
] as const;

describe.skipIf(!url)('whitespace around stored names on PostgreSQL', () => {
  let db: PrismaClient;
  let searchProducts: typeof import('./product-search').searchProducts;
  let categoryId: string;
  // Letters only, so the tag stays a part of the word it is attached to.
  const tag = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26))
  ).join('');

  type Names = { name: string; nameEn: string; nameEs?: string | null };
  // The dictionary translates this pair, so its Spanish name is not stored anywhere.
  const PAIR = { name: 'Облепиха', nameEn: 'Sea buckthorn' };
  const TRANSLATION = 'Bayas de espino amarillo';

  const add = (names: Names, variants: Names[] = []) =>
    db.product.create({
      data: {
        ...names,
        emoji: '',
        categoryId,
        isGlobal: true,
        variants: { create: variants.map((variant) => ({ ...variant, emoji: '' })) },
      },
      include: { variants: true },
    });
  const search = async (term: string, locale: 'ru' | 'en' | 'es') =>
    (await searchProducts({ term, locale, userId: null })).map((card) => ({
      match: card.match,
      id: card.id,
      variantId: card.matchedVariant?.id ?? null,
    }));

  beforeAll(async () => {
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    ({ searchProducts } = await import('./product-search'));
    const order = 700000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `Пробелы ${tag}`, nameEn: `Spaces ${tag}`, emoji: '', order },
      })
    ).id;
  });

  afterAll(async () => {
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  describe.each(RARE)('%s', (_label, space) => {
    it('a blank nameEs of a product leaves the dictionary name searchable', async () => {
      const product = await add({ ...PAIR, nameEs: space });
      expect(localizedName(product, 'es')).toBe(TRANSLATION);
      expect(await search(TRANSLATION, 'es')).toContainEqual({
        match: 'exact',
        id: product.id,
        variantId: null,
      });
      await db.product.delete({ where: { id: product.id } });
    });

    it('a blank nameEs of a variant leaves the dictionary name searchable', async () => {
      const product = await add({ name: `Основа${tag}`, nameEn: `Basis${tag}` }, [
        { ...PAIR, nameEs: space },
      ]);
      const [variant] = product.variants;
      expect(localizedName(variant, 'es')).toBe(TRANSLATION);
      expect(await search(TRANSLATION, 'es')).toContainEqual({
        match: 'exact',
        id: product.id,
        variantId: variant.id,
      });
      await db.product.delete({ where: { id: product.id } });
    });

    it('name and nameEn surrounded by it still join the dictionary', async () => {
      const product = await add({
        name: `${space}${PAIR.name}${space}`,
        nameEn: `${space}${PAIR.nameEn}${space}`,
      });
      expect(localizedName(product, 'es')).toBe(TRANSLATION);
      expect(await search(TRANSLATION, 'es')).toContainEqual({
        match: 'exact',
        id: product.id,
        variantId: null,
      });
      await db.product.delete({ where: { id: product.id } });
    });

    it('a stored Spanish name surrounded by it is found and is exact', async () => {
      const product = await add({
        name: `Штука${tag}`,
        nameEn: `Gadget${tag}`,
        nameEs: `${space}Zutano${tag}${space}`,
      });
      expect(localizedName(product, 'es')).toBe(`Zutano${tag}`);
      expect((await search(`zutano${tag}`, 'es'))[0]).toEqual({
        match: 'exact',
        id: product.id,
        variantId: null,
      });
      await db.product.delete({ where: { id: product.id } });
    });
  });

  // Ten cards hold the typed text later in a shorter name; a name that starts with it goes first.
  it.each([
    ['ru', 'name', ' '],
    ['en', 'nameEn', ' '],
    ['es', 'nameEs', '\u2003'],
  ] as const)(
    '%s: whitespace before %s does not push a name that starts with the typed text out of the answer',
    async (locale, field, space) => {
      const word = `kolme${tag}${locale}`;
      const named = (value: string, index: number) => ({
        name: `Ж${index}`,
        nameEn: `Q${index}`,
        [field]: value,
      });
      for (let index = 0; index < 10; index += 1) await add(named(`Ab ${word}`, index));
      const product = await add(named(`${space}${word} with a rather long ending`, 10));
      expect((await search(word, locale))[0]).toMatchObject({ match: 'words', id: product.id });
    }
  );

  // The database splits a name into words by its own idea of a letter: no locale counts a fraction
  // as one, and the C locale knows only the Russian and Spanish letters it is given.
  it.each([
    ['a fraction', 'Сливки деревенские топленые особые жирные ½', '½ сливки'],
    ['a Ukrainian letter', 'Сік березовий свіжий натуральний літній', 'березовий сік'],
  ])(
    'splits a stored name with %s into the same words as JavaScript',
    async (_what, name, term) => {
      const product = await add({ name, nameEn: `Words${tag}` });
      expect(await search(term, 'ru')).toContainEqual({
        match: 'words',
        id: product.id,
        variantId: null,
      });
    }
  );
});
