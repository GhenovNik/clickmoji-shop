// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { newImportRequestId } from '@/lib/import-request';

// Where Spanish names are written and kept: the owner's forms, a confirmed draft, the import, the
// history and the account export (AGE-2095) on a real PostgreSQL. Opt-in: set
// INTEGRATION_DATABASE_URL to a disposable, migrated database.
//
// The Spanish columns are read and prepared with SQL, so the file also runs on the code before
// AGE-2095 (with the migration applied) and fails there by its assertions.

const url = process.env.INTEGRATION_DATABASE_URL;
const doubles = vi.hoisted(() => ({
  session: { user: { id: '', role: 'USER' } },
  smartProduct: vi.fn(),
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
vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: doubles.session }),
  requireAdmin: async () => ({ session: doubles.session }),
}));
vi.mock('@/lib/services/ai-products', () => ({ analyzeSmartProduct: doubles.smartProduct }));

const MAX = 120;

describe.skipIf(!url)('stored Spanish names on PostgreSQL', () => {
  let db: PrismaClient;
  let categoryId: string;
  const createdCategories: string[] = [];
  let userId: string;
  let otherId: string;
  let productId: string;
  const word = () =>
    Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join(
      ''
    );
  const tag = word();

  type Table = 'products' | 'product_variants' | 'categories';
  const spanishOf = async (table: Table, id: string) => {
    const rows = await db.$queryRawUnsafe<{ nameEs: string | null }[]>(
      `SELECT "nameEs" FROM ${table} WHERE id = $1`,
      id
    );
    return rows[0]?.nameEs;
  };
  const setSpanish = (table: Table, id: string, nameEs: string | null) =>
    db.$executeRawUnsafe(`UPDATE ${table} SET "nameEs" = $1 WHERE id = $2`, nameEs, id);
  const request = (body: unknown, locale = 'es') =>
    new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `NEXT_LOCALE=${locale}` },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    const order = 500000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `Полка ${tag}`, nameEn: `Shelf ${tag}`, emoji: '🧪', order },
      })
    ).id;
    createdCategories.push(categoryId);
    userId = (await db.user.create({ data: { email: `me-${tag}@example.test` } })).id;
    otherId = (await db.user.create({ data: { email: `other-${tag}@example.test` } })).id;
    doubles.session.user.id = userId;
  });
  beforeEach(async () => {
    doubles.smartProduct.mockReset();
    productId = (
      await db.product.create({
        data: { name: `Киви ${tag}`, nameEn: `Kiwi ${tag}`, emoji: '', categoryId },
      })
    ).id;
  });
  afterEach(() => db.product.deleteMany({ where: { categoryId } }));
  afterAll(async () => {
    await cleanUp({
      environment: () => vi.unstubAllEnvs(),
      category: () => db?.category.deleteMany({ where: { id: { in: createdCategories } } }),
      user: () => db?.user.deleteMany({ where: { id: { in: [userId, otherId].filter(Boolean) } } }),
      db: () => db?.$disconnect(),
    });
  });

  describe("the owner's forms", () => {
    let variantId: string;
    beforeEach(async () => {
      variantId = (
        await db.productVariant.create({
          data: { productId, name: 'Голд', nameEn: 'Gold', emoji: '' },
        })
      ).id;
    });

    // Every body carries the other names, as the forms send them.
    const saves = {
      product: async (nameEs: object) => {
        const { PUT } = await import('./products/[productId]/route');
        const body = { name: `Киви ${tag}`, nameEn: `Kiwi ${tag}`, categoryId, ...nameEs };
        return PUT(request(body, 'ru'), { params: Promise.resolve({ productId }) });
      },
      variant: async (nameEs: object) => {
        const { PUT } = await import('./products/[productId]/route');
        const variants = [{ id: variantId, name: 'Голд', nameEn: 'Gold', ...nameEs }];
        const body = { name: `Киви ${tag}`, nameEn: `Kiwi ${tag}`, categoryId, variants };
        return PUT(request(body, 'ru'), { params: Promise.resolve({ productId }) });
      },
      category: async (nameEs: object) => {
        const { PUT } = await import('./categories/[categoryId]/route');
        const body = { name: `Полка ${tag}`, nameEn: `Shelf ${tag}`, ...nameEs };
        return PUT(request(body, 'ru'), { params: Promise.resolve({ categoryId }) });
      },
    };
    const stored: Record<keyof typeof saves, () => [Table, string]> = {
      product: () => ['products', productId],
      variant: () => ['product_variants', variantId],
      category: () => ['categories', categoryId],
    };

    describe.each(['product', 'variant', 'category'] as const)('%s', (kind) => {
      const save = saves[kind];
      const read = () => spanishOf(...stored[kind]());
      beforeEach(() => setSpanish(...stored[kind](), 'Antes'));

      it.each([
        ['an absent field keeps the name', {}, 'Antes'],
        ['null clears it', { nameEs: null }, null],
        ['a blank text clears it', { nameEs: '  ' }, null],
        ['a text replaces it without outer spaces', { nameEs: ' Después ' }, 'Después'],
        ['exactly 120 characters fit', { nameEs: 'ñ'.repeat(MAX) }, 'ñ'.repeat(MAX)],
      ])('%s', async (_what, body, expected) => {
        expect((await save(body)).status).toBe(200);
        expect(await read()).toBe(expected);
      });

      it.each([
        ['121 characters', 'ñ'.repeat(MAX + 1)],
        ['a number', 7],
        ['a list', ['Uno']],
      ])('refuses %s and changes nothing', async (_what, nameEs) => {
        const response = await save({ nameEs });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: expect.stringContaining('120') });
        expect(await read()).toBe('Antes');
      });
    });

    it('creates a product with a variant and a category with their Spanish names', async () => {
      const products = await import('./products/route');
      const categories = await import('./categories/route');
      const name = word();
      const product = await (
        await products.POST(
          request({
            name,
            nameEn: name,
            nameEs: ' Piña ',
            categoryId,
            variants: [
              { name: 'а', nameEn: 'a', nameEs: 'Dulce' },
              { name: 'б', nameEn: 'b' },
            ],
          })
        )
      ).json();
      expect(await spanishOf('products', product.id)).toBe('Piña');
      const variants = product.variants as { id: string; name: string }[];
      const idOf = (own: string) => variants.find((variant) => variant.name === own)!.id;
      expect(await spanishOf('product_variants', idOf('а'))).toBe('Dulce');
      expect(await spanishOf('product_variants', idOf('б'))).toBeNull();

      const category = await (
        await categories.POST(
          request({ name, nameEn: tag, nameEs: 'Estante', emoji: '🧪', order: 700000 })
        )
      ).json();
      createdCategories.push(category.id);
      expect(await spanishOf('categories', category.id)).toBe('Estante');
    });
  });

  describe('a product created in the Spanish interface', () => {
    let typed: string;
    let names: { nameRu: string; nameEn: string };
    beforeEach(async () => {
      // Different random words: a shared part would make the names similar to other cards.
      typed = `Ñame ${word()}`;
      names = { nameRu: `ямс${word()}`, nameEn: `yam${word()}` };
      doubles.smartProduct.mockImplementation(async () => ({
        result: { ...names, categoryName: `Shelf ${tag}`, emoji: '' },
        promptVersion: 'test',
        model: 'fake',
      }));
      await db.aiUsageCounter.deleteMany({ where: { userId } });
      await db.user.update({ where: { id: userId }, data: { createdProductsCount: 0 } });
    });
    const post = async (body: object, locale = 'es') => {
      const { POST } = await import('./products/smart-create/route');
      return POST(request(body, locale));
    };
    const created = () =>
      db.$queryRawUnsafe<{ id: string; nameEs: string | null }[]>(
        `SELECT id, "nameEs" FROM products WHERE "createdById" = $1 AND "nameEn" = $2`,
        userId,
        names.nameEn
      );
    const confirm = (draft: object, name = typed) => ({
      productName: name,
      draft,
      confirmation: { name, rejected: [], draft },
    });

    it('proposes the typed name with the draft and saves it only after the confirmation', async () => {
      const asked = await post({
        productName: `  ${typed} `,
        confirmation: { name: typed, rejected: [] },
      });
      expect(asked.status).toBe(409);
      const { draft } = await asked.json();
      expect(draft).toEqual({ ...names, nameEs: typed, categoryId });
      // Cancelling sends nothing more: the draft alone has written nothing.
      expect(await created()).toEqual([]);

      expect((await post(confirm(draft))).status).toBe(200);
      expect(await created()).toEqual([{ id: expect.any(String), nameEs: typed }]);

      // The same press again finds the card instead of making another one.
      expect(await (await post(confirm(draft))).json()).toMatchObject({ exists: true });
      expect(await created()).toHaveLength(1);
      expect(doubles.smartProduct).toHaveBeenCalledTimes(1);
    });

    it.each(['ru', 'en'])('proposes no Spanish name in the %s interface', async (locale) => {
      const asked = await post(
        { productName: typed, confirmation: { name: typed, rejected: [] } },
        locale
      );
      expect((await asked.json()).draft).toEqual({ ...names, categoryId });
    });

    it.each([
      ['another name', () => 'Otra cosa'],
      ['121 characters', () => 'ñ'.repeat(MAX + 1)],
      ['a value that is not a text', () => ({ es: 'Otra' })],
    ])('refuses a draft with %s and creates nothing', async (_what, swapped) => {
      const draft = { ...names, categoryId, nameEs: swapped() };
      expect((await post(confirm(draft))).status).toBe(400);
      expect(await created()).toEqual([]);
    });

    it.each([
      [MAX, 200],
      [MAX + 1, 400],
    ])('a typed name of %i characters answers %i', async (length, status) => {
      const long = `${word()} `.padEnd(length, 'ñ');
      const draft = { ...names, categoryId, nameEs: long };
      expect((await post(confirm(draft, long))).status).toBe(status);
      expect((await created()).map(({ nameEs }) => nameEs)).toEqual(status === 200 ? [long] : []);
    });

    it('never writes the typed name to a card that exists', async () => {
      const { id } = await db.product.create({
        data: { name: names.nameRu, nameEn: names.nameEn, emoji: '', categoryId },
      });
      const draft = { ...names, categoryId, nameEs: typed };
      const response = await post(confirm(draft));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ cards: [{ id }] });
      expect(await spanishOf('products', id)).toBeNull();
      expect(await created()).toEqual([]);
    });

    it('the import creates a card without a Spanish name, also when a draft carries one', async () => {
      const { POST } = await import('./lists/import-text/route');
      const list = await db.list.create({ data: { userId, name: 'Compra' } });
      const draft = { ...names, categoryId, nameEs: typed };
      const response = await POST(
        request({
          listId: list.id,
          requestId: newImportRequestId(),
          text: typed,
          choices: [
            {
              line: 0,
              draft,
              confirmation: { name: typed, rejected: [], draft },
            },
          ],
        })
      );
      expect(response.status).toBe(200);
      expect((await created()).map(({ nameEs }) => nameEs)).toEqual([null]);
    });
  });

  describe('a completed list', () => {
    type Row = { productNameEs: unknown; variantNameEs: unknown; categoryNameEs: unknown };
    const snapshot = (historyId: string) =>
      db.$queryRawUnsafe<Row[]>(
        `SELECT "productNameEs", "variantNameEs", "categoryNameEs"
         FROM list_history_items WHERE "historyId" = $1`,
        historyId
      );
    const history = async (id: string) => {
      const { GET } = await import('./history/route');
      const entries: { id: string; items: Record<string, unknown>[] }[] = await (
        await GET(new Request('http://localhost/api/history'))
      ).json();
      return entries.find((entry) => entry.id === id)!.items;
    };
    const addVariant = async (ofProduct: string, nameEs: string) => {
      const variant = await db.productVariant.create({
        data: { productId: ofProduct, name: 'Голд', nameEn: 'Gold', emoji: '' },
      });
      await setSpanish('product_variants', variant.id, nameEs);
      return variant.id;
    };
    const complete = async (variantId: string) => {
      const { POST } = await import('./history/route');
      const list = await db.list.create({
        data: { userId, name: 'Compra', items: { create: { productId, variantId } } },
      });
      const response = await POST(request({ listId: list.id }));
      expect(response.status).toBe(200);
      return (await response.json()).id as string;
    };
    const spanish = {
      productNameEs: 'Kiwi de antes',
      variantNameEs: 'Dorado de antes',
      categoryNameEs: 'Estante de antes',
    };

    beforeEach(async () => {
      await setSpanish('products', productId, spanish.productNameEs);
      await setSpanish('categories', categoryId, spanish.categoryNameEs);
    });

    it('keeps the Spanish names it was completed with after the catalogue is renamed', async () => {
      const variantId = await addVariant(productId, spanish.variantNameEs);
      const id = await complete(variantId);
      expect(await snapshot(id)).toEqual([spanish]);

      await setSpanish('products', productId, 'Kiwi nuevo');
      await setSpanish('product_variants', variantId, 'Dorado nuevo');
      await setSpanish('categories', categoryId, null);
      expect(await snapshot(id)).toEqual([spanish]);
      expect(await history(id)).toEqual([expect.objectContaining(spanish)]);
      const { exportAccountData } = await import('@/lib/account');
      expect(JSON.stringify(await exportAccountData(userId))).toContain('Dorado de antes');
    });

    // Rows from before the variant checks: the snapshot names a variant of somebody else's private
    // product, or one of another visible product.
    it.each([
      ['a private product of another user', false],
      ['another product', true],
    ])('an old snapshot does not reveal a variant of %s', async (_whose, isGlobal) => {
      const foreign = await db.product.create({
        data: {
          name: word(),
          nameEn: word(),
          emoji: '',
          categoryId,
          isGlobal,
          createdById: otherId,
        },
      });
      const secret = `Secreto${word()}`;
      const variantId = await addVariant(foreign.id, 'Hoy');
      const id = await complete(await addVariant(productId, 'Propio'));
      await db.$executeRawUnsafe(
        `UPDATE list_history_items SET "variantId" = $1, "variantName" = 'ч', "variantNameEn" = 'x',
         "variantNameEs" = $2 WHERE "historyId" = $3`,
        variantId,
        secret,
        id
      );

      const items = await history(id);
      expect(items).toEqual([
        expect.objectContaining({ productNameEs: 'Kiwi de antes', variantNameEs: null }),
      ]);
      expect(JSON.stringify(items)).not.toContain(secret);
      const { exportAccountData } = await import('@/lib/account');
      const exported = JSON.stringify(await exportAccountData(userId));
      expect(exported).toContain('Kiwi de antes');
      expect(exported).not.toContain(secret);
    });
  });
});
