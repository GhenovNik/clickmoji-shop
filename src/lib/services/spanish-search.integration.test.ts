// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { newImportRequestId } from '@/lib/import-request';

// Spanish names in the search box, the product form and the import (AGE-2095, FR-6) on a real
// PostgreSQL. Opt-in: set INTEGRATION_DATABASE_URL to a disposable, migrated database; run it on a
// database created with the C locale too.
//
// The Spanish names are written with SQL, so the file also runs on the code before AGE-2095 (with
// the migration applied) and fails there by its assertions.

const url = process.env.INTEGRATION_DATABASE_URL;
const doubles = vi.hoisted(() => ({
  session: { user: { id: '', role: 'USER' } },
  ai: vi.fn(async () => {
    throw new Error('the AI must not be called');
  }),
}));

vi.mock('@/lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
  return {
    prisma: new PrismaClient({
      adapter: createPrismaPgAdapter(process.env.INTEGRATION_DATABASE_URL),
    }),
  };
});
vi.mock('@/lib/auth', () => ({ auth: async () => doubles.session }));
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: doubles.session }),
  requireAdmin: async () => ({ session: doubles.session }),
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = { generateContent: doubles.ai };
  },
}));

type UiLocale = 'ru' | 'en' | 'es';
type Card = {
  id: string;
  name: string;
  match: string;
  matchedVariant: { id: string; name: string } | null;
};

describe.skipIf(!url)('Spanish names in the search on PostgreSQL', () => {
  let db: PrismaClient;
  let search: typeof import('@/app/api/search/route');
  let importText: typeof import('@/app/api/lists/import-text/route');
  let smartCreate: typeof import('@/app/api/products/smart-create/route');
  let categoryId: string;
  let owner: string;
  let stranger: string;
  // Letters only, so the tag stays a part of the word it is attached to.
  const tag = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26))
  ).join('');

  type Names = [name: string, nameEn: string, nameEs?: string | null];
  const setSpanish = (table: 'products' | 'product_variants', id: string, nameEs: string | null) =>
    db.$executeRawUnsafe(`UPDATE ${table} SET "nameEs" = $1 WHERE id = $2`, nameEs, id);
  const add = async ([name, nameEn, nameEs]: Names, variants: Names[] = [], createdById = '') => {
    const product = await db.product.create({
      data: {
        name,
        nameEn,
        emoji: '',
        categoryId,
        isGlobal: !createdById,
        createdById: createdById || null,
        variants: {
          create: variants.map(([own, ownEn]) => ({ name: own, nameEn: ownEn, emoji: '' })),
        },
      },
      select: { id: true, variants: { select: { id: true, name: true } } },
    });
    if (nameEs !== undefined) await setSpanish('products', product.id, nameEs);
    for (const [own, , ownEs] of variants) {
      const variant = product.variants.find((one) => one.name === own)!;
      if (ownEs !== undefined) await setSpanish('product_variants', variant.id, ownEs);
    }
    return product;
  };

  /** The search box and the form "add a product" both ask this route. */
  const find = async (term: string, locale: UiLocale): Promise<Card[]> => {
    const query = new URLSearchParams({ q: term, locale });
    const response = await search.GET(new Request(`http://localhost/api/search?${query}`));
    expect(response.status).toBe(200);
    return response.json();
  };
  const own = async (term: string, locale: UiLocale, ids: string[]) =>
    (await find(term, locale))
      .filter((card) => ids.includes(card.id))
      .map((card) => [card.match, card.id]);
  const post = (path: string, body: unknown, locale: UiLocale) =>
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
      body: JSON.stringify(body),
    });
  /** Imports one line and returns the added rows. */
  const importLine = async (text: string, locale: UiLocale) => {
    const list = await db.list.create({
      data: { userId: doubles.session.user.id, name: 'Import' },
    });
    await importText.POST(
      post(
        '/api/lists/import-text',
        { listId: list.id, requestId: newImportRequestId(), text },
        locale
      )
    );
    const items = await db.item.findMany({ where: { listId: list.id } });
    return items.map(({ productId, variantId }) => ({ productId, variantId }));
  };

  let plain: { id: string };
  let withVariant: { id: string; variants: { id: string }[] };
  let secret: { id: string };

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', '');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    search = await import('@/app/api/search/route');
    importText = await import('@/app/api/lists/import-text/route');
    smartCreate = await import('@/app/api/products/smart-create/route');
    const order = 500000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `Испания ${tag}`, nameEn: `Spain ${tag}`, emoji: '🧪', order },
      })
    ).id;
    const user = async (who: string) =>
      (await db.user.create({ data: { email: `${who}-${tag}@example.test` } })).id;
    owner = await user('owner');
    stranger = await user('stranger');
    doubles.session.user.id = stranger;

    // Invented Spanish words: neither the dictionary nor the word groups know them.
    plain = await add([`Штука${tag}`, `Gadget${tag}`, `Ñurrutiá${tag} Élfico`]);
    withVariant = await add(
      [`Основа${tag}`, `Basis${tag}`, `Zutanó${tag}`],
      [
        [`Вид${tag}`, `Kind${tag}`, `Perengaño${tag}`],
        [`Другой${tag}`, `Other${tag}`],
      ]
    );
    secret = await add([`Тайна${tag}`, `Mystery${tag}`, `Escondida${tag}`], [], owner);
  });

  afterAll(async () => {
    await cleanUp({
      environment: () => vi.unstubAllEnvs(),
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      user: () => db?.user.deleteMany({ where: { id: { in: [owner, stranger].filter(Boolean) } } }),
      db: () => db?.$disconnect(),
    });
  });

  describe.each(['ru', 'en', 'es'] as const)('in the %s interface', (locale) => {
    it.each([
      ['Russian', `штука${tag}`],
      ['English', `GADGET${tag}`],
      ['Spanish', `ñurrutiá${tag} élfico`],
      ['Spanish without accents, in another order', `ELFICO, ñurrutia${tag}`],
    ])('finds a product by its %s name', async (_language, term) => {
      expect((await find(term, locale))[0]).toMatchObject({ match: 'exact', id: plain.id });
      expect(await importLine(term, locale)).toEqual([{ productId: plain.id, variantId: null }]);
    });

    it('keeps ñ and n apart', async () => {
      const cards = await own(`nurrutia${tag} elfico`, locale, [plain.id]);
      expect(cards.filter(([match]) => match !== 'fuzzy')).toEqual([]);
    });

    it.each([
      ['its own Spanish name', `perengaño${tag}`],
      ['the Spanish names of the product and the variant', `Zutano${tag} perengaño${tag}`],
    ])('finds a variant by %s', async (_how, term) => {
      const [variant] = withVariant.variants;
      expect((await find(term, locale))[0]).toMatchObject({
        match: 'exact',
        id: withVariant.id,
        matchedVariant: { id: variant.id },
      });
      expect(await importLine(term, locale)).toEqual([
        { productId: withVariant.id, variantId: variant.id },
      ]);
    });

    it('shows a private card with a Spanish name to its owner only', async () => {
      const term = `escondida${tag}`;
      expect(await own(term, locale, [secret.id])).toEqual([]);
      expect(await importLine(term, locale)).toEqual([]);
      const ask = () =>
        smartCreate.POST(post('/api/products/smart-create', { productName: term }, locale));
      const refused = JSON.stringify(await (await ask()).json());
      expect(refused).not.toContain(secret.id);
      expect(refused).not.toContain(`Escondida${tag}`);

      doubles.session.user.id = owner;
      try {
        expect(await own(term, locale, [secret.id])).toEqual([['exact', secret.id]]);
        expect(await importLine(term, locale)).toEqual([{ productId: secret.id, variantId: null }]);
        expect(await (await ask()).json()).toMatchObject({
          exists: true,
          product: { id: secret.id },
        });
      } finally {
        doubles.session.user.id = stranger;
      }
    });
  });

  describe('names of the dictionary', () => {
    let buckthorn: { id: string };
    const term = 'bayas de espino amarillo';
    beforeAll(async () => {
      buckthorn = await add(['Облепиха', 'Sea buckthorn']);
    });

    it.each([null, '', '  '])('are found when the column is %j', async (nameEs) => {
      await setSpanish('products', buckthorn.id, nameEs);
      expect(await own(term, 'es', [buckthorn.id])).toEqual([['exact', buckthorn.id]]);
      // Nobody reads this translation in Russian or English, so there it can be rejected.
      for (const locale of ['ru', 'en'] as const) {
        expect(await own(term, locale, [buckthorn.id])).toEqual([['words', buckthorn.id]]);
      }
    });

    it('are not a name of a card that has its own Spanish name', async () => {
      await setSpanish('products', buckthorn.id, `Falsa${tag} vera`);
      expect(await own(term, 'es', [buckthorn.id])).toEqual([]);
      expect(await own(`falsa${tag} vera`, 'es', [buckthorn.id])).toEqual([
        ['exact', buckthorn.id],
      ]);
    });

    it('never make two different products exact by themselves', async () => {
      const black = await add(['Хлеб черный', 'Rye Bread']);
      const rye = await add(['хлеб ржаной', 'riy braed']);
      const cards = await own('pan de centeno', 'es', [black.id, rye.id]);
      expect(cards.map(([match]) => match)).toEqual(['words', 'words']);
    });

    it('offer the grapefruit for the word of Spain, which is another fruit in Latin America', async () => {
      const pomelo = await add(['Помело', 'Pomelo']);
      const grapefruit = await add(['Грейпфрут', 'Grapefruit']);
      const cards = await own('pomelo', 'es', [pomelo.id, grapefruit.id]);
      expect(cards).toEqual([
        ['exact', pomelo.id],
        ['words', grapefruit.id],
      ]);
      expect(await own('pomelo', 'ru', [pomelo.id, grapefruit.id])).toEqual([
        ['exact', pomelo.id],
        ['words', grapefruit.id],
      ]);
    });

    it('keep cilantro and coriander apart (AGE-1979)', async () => {
      const cilantro = await add(['Кинза', 'Cilantro']);
      const coriander = await add(['Кориандр', 'Coriander']);
      for (const locale of ['ru', 'en', 'es'] as const) {
        const ids = [cilantro.id, coriander.id];
        expect(await own('cilantro', locale, ids)).toEqual([
          ['exact', cilantro.id],
          ['words', coriander.id],
        ]);
      }
    });
  });

  describe('order', () => {
    it('es: a Spanish match goes before an English one, and a fallback is still an English one', async () => {
      const english = await add([`Аа${tag}`, `Solmira${tag} one`]);
      const spanish = await add([`Яя${tag}`, `Zz${tag}`, `Solmira${tag} dos`]);
      expect(await own(`solmira${tag}`, 'es', [english.id, spanish.id])).toEqual([
        ['words', spanish.id],
        ['words', english.id],
      ]);
    });

    it.each(['ru', 'en'] as const)('%s: Spanish names only add cards', async (locale) => {
      const word = `kolme${tag}${locale}`;
      for (let index = 0; index < 8; index += 1) await add([`Ж${index} ${word}`, `B${index}`]);
      const others: string[] = [];
      for (let index = 0; index < 11; index += 1) {
        others.push((await add([`Ы${index} ${tag}`, `C${index} ${tag}`])).id);
      }
      const before = (await find(word, locale)).map((card) => card.id);
      expect(before.length).toBeGreaterThanOrEqual(8);
      for (const id of others) await setSpanish('products', id, `${word} de más`);
      const after = (await find(word, locale)).map((card) => card.id);
      expect(after.filter((id) => before.includes(id))).toEqual(before);
      expect(after.some((id) => others.includes(id))).toBe(true);
    });
  });
});
