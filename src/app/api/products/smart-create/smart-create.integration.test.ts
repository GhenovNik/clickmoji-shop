// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

// smart-create with the real search, quota, budget and writes; only the session and the provider
// are replaced. Opt-in: set INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;
const provider = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ user: { id: '', role: 'USER' } }));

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
  requireUser: async () => ({ session }),
  requireAdmin: async () => ({ session }),
}));
vi.mock('@/lib/services/ai-products', () => ({ analyzeSmartProduct: provider }));

describe.skipIf(!url)('smart-create on PostgreSQL', () => {
  let db: PrismaClient;
  let POST: (request: Request) => Promise<Response>;
  let categoryId: string;
  let owner: string;
  let stranger: string;
  const randomTag = () =>
    Math.random()
      .toString(36)
      .replace(/[^a-z]/g, '')
      .slice(0, 6);
  const tag = randomTag();

  const create = (body: Record<string, unknown>) =>
    POST(
      new Request('http://localhost/api/products/smart-create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    );
  const spent = async (userId: string) => ({
    units: await db.aiUsageCounter.count({ where: { userId } }),
    products: await db.product.count({ where: { createdById: userId } }),
  });
  const answerWith = (nameRu: string, nameEn: string) =>
    provider.mockImplementation(async () => ({
      result: { nameRu, nameEn, categoryName: `Test ${tag}`, emoji: '🍎' },
      promptVersion: 'test',
      model: 'fake',
    }));

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    ({ POST } = await import('./route'));
    const order = 800000 + Math.floor(Math.random() * 90000);
    const category = { name: `Тест ${tag}`, nameEn: `Test ${tag}`, emoji: '🧪', order };
    categoryId = (await db.category.create({ data: category })).id;
    const user = (who: string) => db.user.create({ data: { email: `${who}-${tag}@example.test` } });
    owner = (await user('owner')).id;
    stranger = (await user('stranger')).id;
    await db.product.create({
      data: {
        name: `Яблоко${tag}`,
        nameEn: `Apple${tag}`,
        emoji: '🍎',
        categoryId,
        variants: {
          create: { name: `Ханикрисп${tag}`, nameEn: `Honeycrisp${tag}`, emoji: '🍏' },
        },
      },
    });
  });

  beforeEach(async () => {
    provider.mockReset();
    session.user.id = owner;
    await db.product.deleteMany({ where: { createdById: { in: [owner, stranger] } } });
    await db.aiUsageCounter.deleteMany({ where: { userId: { in: [owner, stranger] } } });
    await db.user.updateMany({
      where: { id: { in: [owner, stranger] } },
      data: { createdProductsCount: 0 },
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.user.deleteMany({ where: { id: { in: [owner, stranger] } } });
    await db.$disconnect();
  });

  // This one fails by its assertion on the code before AGE-1979: the AI was called first.
  it.each([`яблоко${tag}`, `ханикрисп${tag}`, `apple${tag}, HONEYCRISP${tag}`])(
    'returns the existing card for "%s" without an AI call',
    async (productName) => {
      answerWith(`Яблоко${tag}`, `Apple${tag}`);
      const response = await create({ productName });
      expect(provider).toHaveBeenCalledTimes(0);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        exists: true,
        product: { name: `Яблоко${tag}` },
      });
      expect(await spent(owner)).toEqual({ units: 0, products: 0 });
    }
  );

  it('creates nothing and pays nothing until the person confirms', async () => {
    answerWith(`Груша${tag}`, `Pear${tag}`);
    const productName = `груша${tag}`;
    expect((await create({ productName })).status).toBe(409);
    expect(await spent(owner)).toEqual({ units: 0, products: 0 });

    const confirmed = { productName, confirmation: { name: productName, rejected: [] } };
    const proposalResponse = await create(confirmed);
    expect(proposalResponse.status).toBe(409);
    const { draft } = await proposalResponse.json();
    expect(draft).toMatchObject({ nameRu: `Груша${tag}`, nameEn: `Pear${tag}`, categoryId });
    expect(await spent(owner)).toEqual({ units: 1, products: 0 });

    const withDraft = {
      productName,
      draft,
      confirmation: { name: productName, rejected: [], draft },
    };
    const response = await create(withDraft);
    expect(response.status).toBe(200);
    const { product } = await response.json();
    expect(product).toMatchObject({ name: `Груша${tag}`, isGlobal: false });
    expect(product).not.toHaveProperty('emoji');
    expect(await spent(owner)).toEqual({ units: 1, products: 1 });
    expect(await db.product.findUnique({ where: { id: product.id } })).toMatchObject({
      emoji: '',
      emojiPending: true,
      createdById: owner,
    });

    // The same press again finds the product it made.
    expect(await (await create(withDraft)).json()).toMatchObject({
      exists: true,
      product: { id: product.id },
    });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await spent(owner)).toEqual({ units: 1, products: 1 });
  });

  it('creates one product when two confirmed requests run together', async () => {
    const productName = `слива${tag}`;
    const draft = { nameRu: `Слива${tag}`, nameEn: `Plum${tag}`, categoryId };
    const request = {
      productName,
      draft,
      confirmation: { name: productName, rejected: [], draft },
    };
    const responses = await Promise.all([create(request), create(request)]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    expect((await spent(owner)).products).toBe(1);
    const user = await db.user.findUniqueOrThrow({ where: { id: owner } });
    expect(user.createdProductsCount).toBe(1);
  });

  it('does not show a private product of another user, only lets its name be used', async () => {
    await db.product.create({
      data: {
        name: `Тайна${tag}`,
        nameEn: `Mystery${tag}`,
        emoji: '',
        categoryId,
        isGlobal: false,
        createdById: stranger,
      },
    });
    const response = await create({ productName: `тайна${tag}` });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'PRODUCT_CONFIRMATION_REQUIRED',
      cards: [],
    });
  });

  it('allows an eleventh product with a single text analysis', async () => {
    await db.user.update({ where: { id: owner }, data: { createdProductsCount: 10 } });
    const suffix = randomTag();
    answerWith(`Айва${suffix}`, `Quince${suffix}`);
    const productName = `айва${suffix}`;
    const confirmation = { name: productName, rejected: [] };
    const proposal = await create({ productName, confirmation });
    expect(proposal.status).toBe(409);
    const { draft } = await proposal.json();
    expect(draft).toMatchObject({ nameRu: `Айва${suffix}`, categoryId });
    expect(
      (await create({ productName, draft, confirmation: { ...confirmation, draft } })).status
    ).toBe(200);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await spent(owner)).toEqual({ units: 1, products: 1 });
    expect(await createdCount()).toBe(11);
  });

  const createdCount = async () =>
    (await db.user.findUniqueOrThrow({ where: { id: owner } })).createdProductsCount;

  it('counts both when two confirmed requests for different products run together', async () => {
    await db.user.update({ where: { id: owner }, data: { createdProductsCount: 9 } });
    // A shared tag could make the names similar, and the second request would get a choice (409).
    const persimmon = {
      nameRu: `хурма${randomTag()}`,
      nameEn: `Persimmon${randomTag()}`,
      categoryId,
    };
    const lychee = {
      nameRu: `личи${randomTag()}`,
      nameEn: `Lychee${randomTag()}`,
      categoryId,
    };
    const pending = Promise.all(
      [persimmon, lychee].map((draft) =>
        create({
          productName: draft.nameRu,
          draft,
          confirmation: { name: draft.nameRu, rejected: [], draft },
        })
      )
    );
    const statuses = (await pending).map(({ status }) => status).sort();
    expect({
      statuses,
      products: (await spent(owner)).products,
      counter: await createdCount(),
    }).toEqual({ statuses: [200, 200], products: 2, counter: 11 });
  });

  it('rolls back the counter when the product insert fails after the increment', async () => {
    await db.user.update({ where: { id: owner }, data: { createdProductsCount: 5 } });
    const name = `Doomed ${tag}`;
    const doomed = await db.category.create({
      data: { name, nameEn: name, emoji: '🧪', order: 900000 + Math.floor(Math.random() * 90000) },
    });
    const draft = {
      nameRu: `фейхоа${randomTag()}`,
      nameEn: `Feijoa${randomTag()}`,
      categoryId: doomed.id,
    };
    // The category disappears after the route has read it, so PostgreSQL refuses the insert by its
    // foreign key, inside the transaction that has already taken one creation.
    const originalFind = db.category.findUnique.bind(db.category);
    const findSpy = vi.spyOn(db.category, 'findUnique').mockImplementation(((
      args: Parameters<typeof originalFind>[0]
    ) =>
      originalFind(args).then(async (found) => {
        await db.category.delete({ where: { id: doomed.id } });
        return found;
      })) as unknown as typeof originalFind);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await create({
      productName: draft.nameRu,
      draft,
      confirmation: { name: draft.nameRu, rejected: [], draft },
    });
    log.mockRestore();
    findSpy.mockRestore();
    expect(provider).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    expect((await spent(owner)).products).toBe(0);
    expect(await createdCount()).toBe(5);
  });
});
