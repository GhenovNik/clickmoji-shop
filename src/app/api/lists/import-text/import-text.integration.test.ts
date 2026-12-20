// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { newImportRequestId, type ImportIssue, type ImportLineChoice } from '@/lib/import-request';
import { stubSharedRedis } from '@/test/fake-redis';

// "Import list from text" end to end on a real PostgreSQL. Only the AI provider (the @google/genai
// SDK) and the shared Redis are faked; the route handler, search, AI budget, prompt, response
// parsing and the writes run for real. Opt-in like the other *.integration.test.ts files: set
// INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;

const provider = vi.hoisted(() => ({
  prompts: [] as string[],
  reply: '' as string,
  userId: '',
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        provider.prompts.push(contents);
        return { text: provider.reply };
      },
    };
  },
}));

vi.mock('@/lib/auth-guards', () => ({
  requireUser: async () => ({ session: { user: { id: provider.userId, role: 'USER' } } }),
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

describe.skipIf(!url)('POST /api/lists/import-text on PostgreSQL', () => {
  const tag = Math.random()
    .toString(36)
    .replace(/[^a-z]/g, '')
    .slice(0, 6);
  const milk = `Молоко${tag}`;
  const eggs = `Яйца${tag}`;
  const soda = `Тархун${tag}`;
  const proposal = {
    line: 1,
    nameRu: soda,
    nameEn: `Tarragon${tag}`,
    categoryName: `Dairy ${tag}`,
  };

  let db: PrismaClient;
  let route: typeof import('./route');
  let listId: string;
  let categoryId: string;
  let stranger: string;

  async function send(body: {
    text: string;
    requestId?: string;
    listId?: string;
    choices?: ImportLineChoice[];
  }) {
    const response = await route.POST(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ listId, requestId: newImportRequestId(), ...body }),
      })
    );
    const json = await response.json();
    const unresolved: ImportIssue[] = json.results?.unresolved ?? [];
    return { status: response.status, body: json, unresolved };
  }
  const items = async () =>
    (
      await db.item.findMany({
        where: { listId },
        include: { product: true, variant: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((item) => [item.variant?.name ?? item.product.name, item.note]);
  const ownProducts = () => db.product.findMany({ where: { createdById: provider.userId } });
  const confirm = (issue: ImportIssue): ImportLineChoice => ({
    line: 0,
    draft: issue.draft,
    note: issue.note,
    confirmation: {
      name: issue.name,
      rejected: [...issue.rejected, ...issue.cards.map((c) => c.matchedVariant?.id ?? c.id)],
      draft: issue.draft,
    },
  });

  beforeAll(async () => {
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    route = await import('./route');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-google-genai-key-for-tests');
    stubSharedRedis();
    const user = (who: string) => db.user.create({ data: { email: `${who}-${tag}@example.test` } });
    provider.userId = (await user('import')).id;
    stranger = (await user('stranger')).id;
    const order = 2_000_000 + Math.floor(Math.random() * 1_000_000);
    categoryId = (
      await db.category.create({
        data: { name: `Молочное ${tag}`, nameEn: `Dairy ${tag}`, emoji: '🧺', order },
      })
    ).id;
    const base = { emoji: '🥛', categoryId };
    await db.product.create({ data: { ...base, name: milk, nameEn: `Milk${tag}` } });
    await db.product.create({
      data: {
        ...base,
        name: eggs,
        nameEn: `Eggs${tag}`,
        variants: { create: { name: `Перепелиные${tag}`, nameEn: `Quail${tag}`, emoji: '🥚' } },
      },
    });
    await db.product.create({
      data: {
        ...base,
        name: `Чужое${tag}`,
        nameEn: `Foreign${tag}`,
        isGlobal: false,
        createdById: stranger,
      },
    });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    if (!db) return;
    await db.user.deleteMany({ where: { id: { in: [provider.userId, stranger] } } });
    await db.category.deleteMany({ where: { id: categoryId } });
    await db.$disconnect();
  });

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    provider.prompts = [];
    provider.reply = '[]';
    await db.product.deleteMany({ where: { createdById: provider.userId } });
    await db.user.update({
      where: { id: provider.userId },
      data: { createdProductsCount: 0 },
    });
    listId = (await db.list.create({ data: { userId: provider.userId, name: 'Покупки' } })).id;
  });

  it('adds existing cards, a variant included, with their notes and without an AI call', async () => {
    const result = await send({
      text: `${milk} 2 л\nперепелиные${tag} яйца${tag}\n${eggs}; ${milk}`,
    });
    expect(result.status).toBe(200);
    expect(await items()).toEqual([
      [milk, '2 л'],
      [`Перепелиные${tag}`, null],
      [eggs, null],
      [milk, null],
    ]);
    expect(result.unresolved).toEqual([]);
    expect(provider.prompts).toEqual([]);
    expect(await db.aiUsageCounter.count({ where: { userId: provider.userId } })).toBe(0);
  });

  it('creates a product only after the draft is confirmed', async () => {
    provider.reply = JSON.stringify([{ ...proposal, note: '2 бутылки' }]);
    const text = `${soda} 2 бутылки`;
    const first = await send({ text: `${milk}\n${text}` });
    expect(await items()).toEqual([[milk, null]]);
    expect(await ownProducts()).toEqual([]);
    expect(first.unresolved).toMatchObject([{ kind: 'new', text }]);

    const request = {
      requestId: newImportRequestId(),
      text,
      choices: [confirm(first.unresolved[0])],
    };
    const created = await send(request);
    expect(created.body.results.created).toHaveLength(1);
    expect((await send(request)).body).toEqual(created.body);
    expect(await ownProducts()).toMatchObject([
      { name: soda, emoji: '', isGlobal: false, emojiPending: true },
    ]);
    expect(await items()).toHaveLength(2);
    expect(provider.prompts).toHaveLength(1);
  });

  it('concurrent copies of one request write once', async () => {
    const draft = { nameRu: soda, nameEn: `Tarragon${tag}`, categoryId };
    const request = {
      requestId: newImportRequestId(),
      text: `${milk}\n${soda}`,
      choices: [
        { line: 1, draft, confirmation: { name: soda, rejected: [], draft } },
      ] as ImportLineChoice[],
    };
    const results = await Promise.all([send(request), send(request), send(request)]);
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200]);
    for (const { body } of results) {
      expect(body.results.added).toHaveLength(2);
      expect(body.results.created).toHaveLength(1);
    }
    expect(await items()).toHaveLength(2);
    expect(await ownProducts()).toHaveLength(1);
    const user = await db.user.findUniqueOrThrow({ where: { id: provider.userId } });
    expect(user.createdProductsCount).toBe(1);
  });

  it('without Redis in production the AI parse works and a repeat writes nothing twice', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const configured = process.env.UPSTASH_REDIS_REST_URL!;
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    const { forgetImportRequests } = await import('@/lib/services/import-request-store');
    const textCalls = () =>
      db.aiUsageCounter.aggregate({ where: { userId: provider.userId }, _sum: { count: true } });
    try {
      provider.reply = JSON.stringify([proposal]);
      const before = (await textCalls())._sum.count ?? 0;
      const request = { requestId: newImportRequestId(), text: `${milk}\n${soda}` };
      const first = await send(request);
      expect(first.unresolved).toMatchObject([{ kind: 'new', text: soda }]);
      expect((await send(request)).body).toEqual(first.body);
      expect(provider.prompts).toHaveLength(1);
      // The daily quota lives in the database and is charged without Redis too.
      expect((await textCalls())._sum.count).toBe(before + 1);

      // Another instance knows nothing: it may pay again, but writes no second row.
      forgetImportRequests();
      await send(request);
      expect(await items()).toEqual([[milk, null]]);

      const create = {
        requestId: newImportRequestId(),
        text: soda,
        choices: [confirm(first.unresolved[0])],
      };
      const copies = await Promise.all([send(create), send(create)]);
      forgetImportRequests();
      copies.push(await send(create));
      for (const { body } of copies) expect(body.results.created).toHaveLength(1);
      expect(await ownProducts()).toHaveLength(1);
      expect(await items()).toHaveLength(2);
    } finally {
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('UPSTASH_REDIS_REST_URL', configured);
    }
  });

  it('a repeat does not bring back a row the person has removed', async () => {
    provider.reply = JSON.stringify([proposal]);
    const request = { requestId: newImportRequestId(), text: `${milk}\n${soda}` };
    const first = await send(request);
    expect(await items()).toEqual([[milk, null]]);
    await db.item.deleteMany({ where: { listId } });
    expect((await send(request)).body).toEqual(first.body);
    expect(await items()).toEqual([]);
    expect(provider.prompts).toHaveLength(1);
  });

  it('two isolated instances without Redis write one product and one row', async () => {
    const configured = process.env.UPSTASH_REDIS_REST_URL!;
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    const here = route;
    // A second copy of every module: nothing in memory is shared with the first.
    vi.resetModules();
    const other = await import('./route');
    const { prisma: otherDb } = await import('@/lib/prisma');
    expect(other.POST).not.toBe(here.POST);
    const draft = { nameRu: soda, nameEn: `Tarragon${tag}`, categoryId };
    const request = {
      requestId: newImportRequestId(),
      text: `${milk} 2 л\n${soda} 3 шт`,
      choices: [
        { line: 1, draft, confirmation: { name: soda, rejected: [], draft } },
      ] as ImportLineChoice[],
    };
    try {
      for (const copies of [[here, other], [other]]) {
        const answers = await Promise.all(
          copies.map((instance) => {
            route = instance;
            return send(request);
          })
        );
        for (const { status, body } of answers) {
          expect(status).toBe(200);
          expect(body.results.created).toHaveLength(1);
        }
        expect(await items()).toEqual([
          [milk, '2 л'],
          [soda, '3 шт'],
        ]);
        expect(await ownProducts()).toHaveLength(1);
      }
    } finally {
      route = here;
      vi.stubEnv('UPSTASH_REDIS_REST_URL', configured);
      if ((otherDb as unknown) !== db) await otherDb.$disconnect();
    }
  });

  it('never shows or takes a private product of another user', async () => {
    const foreign = await db.product.findFirstOrThrow({ where: { createdById: stranger } });
    provider.reply = JSON.stringify([{ ...proposal, existingProductId: foreign.id }]);
    const pick = { productId: foreign.id, variantId: null };
    const result = await send({ text: `Чужое${tag}`, choices: [{ line: 0, pick }] });
    expect(JSON.stringify(result.body)).not.toContain(foreign.id);
    expect(provider.prompts[0]).not.toContain(foreign.id);
    expect(await items()).toEqual([]);

    const list = await db.list.create({ data: { userId: stranger, name: 'Чужой' } });
    expect((await send({ text: milk, listId: list.id })).status).toBe(404);
    expect(await db.item.count({ where: { listId: list.id } })).toBe(0);
  });
});
