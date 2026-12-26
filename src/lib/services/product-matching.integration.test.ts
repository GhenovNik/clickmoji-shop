// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { newImportRequestId, type ImportIssue, type ImportLineChoice } from '@/lib/import-request';

// Real PostgreSQL integration tests for AGE-1979 matching (AC-1, AC-2, AC-4, AC-5).
// Uses only public APIs present on origin/master 6555e8e so this file runs unmodified on 6555e8e
// to prove AC-1 fails there and passes on HEAD.

const url = process.env.INTEGRATION_DATABASE_URL;

const doubles = vi.hoisted(() => ({
  userId: '',
  smartCalls: 0,
  smartReply: { nameRu: '', nameEn: '', categoryName: '' },
  importPrompts: [] as string[],
  importReply: (async () => '[]') as () => Promise<string>,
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
  requireUser: async () => ({ session: { user: { id: doubles.userId, role: 'USER' } } }),
  requireAdmin: async () => ({ session: { user: { id: doubles.userId, role: 'USER' } } }),
}));
vi.mock('@/lib/services/ai-products', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/ai-products')>();
  return {
    ...actual,
    analyzeSmartProduct: async () => {
      doubles.smartCalls += 1;
      return { result: doubles.smartReply, promptVersion: 'test', model: 'fake' };
    },
  };
});
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        doubles.importPrompts.push(contents);
        return { text: await doubles.importReply() };
      },
    };
  },
}));

describe.skipIf(!url)('AGE-1979 product matching on PostgreSQL', () => {
  let db: PrismaClient;
  let searchProducts: (typeof import('./product-search'))['searchProducts'];
  let smartCreate: (typeof import('@/app/api/products/smart-create/route'))['POST'];
  let importText: (typeof import('@/app/api/lists/import-text/route'))['POST'];
  let categoryId: string;
  let categoryNameEn: string;
  let listId: string;
  const tag = randomBytes(4).toString('hex');
  const ids = new Map<string, string>();
  const createdUsers: string[] = [];
  const createdProductsCount = () =>
    db.product.count({
      where: { createdById: doubles.userId, id: { notIn: [...ids.values()] } },
    });

  const postSmartCreate = async (body: Record<string, unknown>) => {
    const res = await smartCreate(
      new Request('http://localhost/api/products/smart-create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
        body: JSON.stringify(body),
      })
    );
    return { status: res.status, body: await res.json() };
  };

  const postImport = async (body: {
    text: string;
    requestId?: string;
    choices?: ImportLineChoice[];
  }) => {
    const res = await importText(
      new Request('http://localhost/api/lists/import-text', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'NEXT_LOCALE=ru' },
        body: JSON.stringify({
          listId,
          requestId: body.requestId ?? newImportRequestId(),
          text: body.text,
          ...(body.choices && { choices: body.choices }),
        }),
      })
    );
    const json = await res.json();
    const unresolved: ImportIssue[] = json.results?.unresolved ?? [];
    return { status: res.status, body: json, unresolved };
  };

  beforeAll(async () => {
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    ({ prisma: db } = (await import('@/lib/prisma')) as unknown as { prisma: PrismaClient });
    ({ searchProducts } = await import('./product-search'));
    ({ POST: smartCreate } = await import('@/app/api/products/smart-create/route'));
    ({ POST: importText } = await import('@/app/api/lists/import-text/route'));

    categoryNameEn = `MatchCat ${tag}`;
    categoryId = (
      await db.category.create({
        data: {
          name: `MatchCat ${tag}`,
          nameEn: categoryNameEn,
          emoji: '🧪',
          order: 700000 + Math.floor(Math.random() * 50000),
        },
      })
    ).id;
  });

  beforeEach(async ({ onTestFinished }) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('AI_DAILY_CALLS_PER_USER', undefined);
    vi.stubEnv('AI_MONTHLY_BUDGET_USD', '1000000');
    doubles.smartCalls = 0;
    doubles.importPrompts = [];
    doubles.importReply = async () => '[]';
    const user = await db.user.create({
      data: { email: `match-${randomBytes(5).toString('hex')}-${tag}@example.test` },
    });
    createdUsers.push(user.id);
    onTestFinished(async () => {
      await db.product.deleteMany({ where: { createdById: user.id } });
    });
    doubles.userId = user.id;
    listId = (await db.list.create({ data: { userId: user.id, name: 'List' } })).id;

    // Seed each test's catalog privately for its own user so parallel integration tests
    // (such as product-search.integration.test.ts) never see these unsuffixed dictionary words.
    // Appending a tag to the words would break whole-word dictionary synonyms, and adding a
    // shared tag word would artificially raise pg_trgm similarity above 0.3 for unrelated pairs.
    ids.clear();
    const seed = async (key: string, name: string, nameEn: string) => {
      const product = await db.product.create({
        data: { name, nameEn, emoji: '', categoryId, isGlobal: false, createdById: user.id },
      });
      ids.set(key, product.id);
    };

    await seed('cilantro', 'Кинза', 'Cilantro');
    await seed('salsa', 'Сальса', 'Salsa');
    await seed('peas', 'Горох', 'Peas');
    await seed('mushrooms', 'Грибы', 'Mushrooms');
    await seed('cherry', 'Вишня', 'Cherry');
    await seed('soda', 'Газировка', 'Soda');
    await seed('dish-soap', 'Средство для ручного мытья посуды', 'Dish soap');
    await seed('soap-dish', 'Мыльница', 'Soap dish');
    await seed('tomato', 'Помидор', 'Tomato');
    await seed('green-onion', 'Зеленый лук', 'Green onion');

    const apple = await db.product.create({
      data: {
        name: 'Яблоко',
        nameEn: 'Apple',
        emoji: '',
        categoryId,
        isGlobal: false,
        createdById: user.id,
        variants: {
          create: { name: 'Ханикрисп', nameEn: 'Honeycrisp', emoji: '' },
        },
      },
      include: { variants: true },
    });
    ids.set('apple', apple.id);
    ids.set('honeycrisp', apple.variants[0].id);
  });

  afterAll(async () => {
    await cleanUp({
      environment: () => vi.unstubAllEnvs(),
      mocks: () => vi.restoreAllMocks(),
      user: () => db?.user.deleteMany({ where: { id: { in: createdUsers } } }),
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      db: () => db?.$disconnect(),
    });
  });

  describe('AC-1: all seven spec table examples on PostgreSQL', () => {
    it('row 1: Кориандр (draft EN Coriander) vs Кинза / Cilantro', async () => {
      const otherId = ids.get('cilantro')!;
      const before = await postSmartCreate({ productName: 'Кориандр' });
      expect(before.status).toBe(409);
      expect(before.body).toMatchObject({
        code: 'PRODUCT_CHOICE_REQUIRED',
        canReject: true,
        cards: [{ id: otherId }],
      });
      expect(doubles.smartCalls).toBe(0);

      for (const categoryName of [categoryNameEn, 'Unknown category']) {
        doubles.smartCalls = 0;
        doubles.smartReply = { nameRu: 'Кориандр', nameEn: 'Coriander', categoryName };
        const res = await postSmartCreate({
          productName: 'Кориандр',
          confirmation: { name: 'Кориандр', rejected: [otherId] },
        });
        expect(res.status).toBe(409);
        const nonRejectableOther =
          res.body.code === 'PRODUCT_CHOICE_REQUIRED' &&
          res.body.canReject === false &&
          res.body.cards.some((c: { id: string }) => c.id === otherId);
        expect(nonRejectableOther).toBe(false);
        expect(doubles.smartCalls).toBe(1);
      }

      doubles.importReply = async () =>
        JSON.stringify([
          { line: 1, nameRu: 'Кориандр', nameEn: 'Coriander', categoryName: categoryNameEn },
        ]);
      const imp = await postImport({ text: 'Кориандр' });
      expect(doubles.importPrompts).toHaveLength(0);
      expect(imp.unresolved[0]).toMatchObject({ kind: 'similar', cards: [{ id: otherId }] });
    });

    it.each([
      [
        'row 5: Черешня (draft EN Cherry) vs Вишня / Cherry',
        'Черешня',
        'Черешня',
        'Cherry',
        'cherry',
      ],
      ['row 6: Сода (draft EN Soda) vs Газировка / Soda', 'Сода', 'Сода', 'Soda', 'soda'],
    ])('%s', async (_label, input, nameRu, nameEn, otherKey) => {
      const otherId = ids.get(otherKey)!;

      // smart-create WITH category and WITHOUT category
      for (const categoryName of [categoryNameEn, 'Unknown category']) {
        doubles.smartCalls = 0;
        doubles.smartReply = { nameRu, nameEn, categoryName };
        const res = await postSmartCreate({
          productName: input,
          confirmation: { name: input, rejected: [] },
        });
        expect(res.status).toBe(409);
        const nonRejectableOther =
          res.body.code === 'PRODUCT_CHOICE_REQUIRED' &&
          res.body.canReject === false &&
          res.body.cards.some((c: { id: string }) => c.id === otherId);
        expect(nonRejectableOther).toBe(false);
        expect(doubles.smartCalls).toBe(1);
      }

      // import-text (decide rule 4)
      doubles.importReply = async () =>
        JSON.stringify([{ line: 1, nameRu, nameEn, categoryName: categoryNameEn }]);
      const imp = await postImport({ text: input });
      const exactOther = imp.unresolved.some(
        (issue) => issue.kind === 'exact' && issue.cards.some((c) => c.id === otherId)
      );
      expect(exactOther).toBe(false);
    });

    it.each([
      ['row 2: Соус vs Сальса', 'Соус', 'salsa'],
      ['row 2: Sauce vs Salsa', 'Sauce', 'salsa'],
      ['row 2: соусы vs Сальса', 'соусы', 'salsa'],
      ['row 3: Горошек vs Горох', 'Горошек', 'peas'],
      ['row 4: Шампиньоны vs Грибы', 'Шампиньоны', 'mushrooms'],
      ['row 4: шампиньон vs Грибы', 'шампиньон', 'mushrooms'],
    ])(
      '%s shows a rejectable card before AI and analyzes once after rejection',
      async (_label, input, otherKey) => {
        const otherId = ids.get(otherKey)!;
        const found = await searchProducts({ term: input, userId: doubles.userId, locale: 'ru' });
        expect(found.some((c) => c.id === otherId && c.match === 'exact')).toBe(false);
        expect(
          found.some((c) => c.id === otherId && (c.match === 'words' || c.match === 'fuzzy'))
        ).toBe(true);

        const imp = await postImport({ text: input });
        expect(await db.item.count({ where: { listId, productId: otherId } })).toBe(0);
        expect(imp.unresolved[0]).toMatchObject({ kind: 'similar', cards: [{ id: otherId }] });
        expect(doubles.importPrompts).toHaveLength(0);

        doubles.smartCalls = 0;
        const sc = await postSmartCreate({ productName: input });
        expect(sc.status).toBe(409);
        expect(sc.body).toMatchObject({
          code: 'PRODUCT_CHOICE_REQUIRED',
          canReject: true,
          cards: [{ id: otherId }],
        });
        expect(doubles.smartCalls).toBe(0);

        doubles.smartReply = {
          nameRu: /[а-яё]/i.test(input) ? input : 'Домашний вариант',
          nameEn: /[а-яё]/i.test(input) ? 'Custom item' : input,
          categoryName: categoryNameEn,
        };
        const afterReject = await postSmartCreate({
          productName: input,
          confirmation: { name: input, rejected: [otherId] },
        });
        expect(afterReject.status).toBe(409);
        expect(afterReject.body.code).toBe('PRODUCT_CONFIRMATION_REQUIRED');
        expect(doubles.smartCalls).toBe(1);

        const confirmedBody = {
          productName: input,
          draft: afterReject.body.draft,
          confirmation: { name: input, rejected: [otherId], draft: afterReject.body.draft },
        };
        const created = await postSmartCreate(confirmedBody);
        expect(created.status).toBe(200);
        expect(doubles.smartCalls).toBe(1);

        // Repeating the confirmed request finds the created product without paying again.
        const repeated = await postSmartCreate(confirmedBody);
        expect(repeated.status).toBe(200);
        expect(repeated.body).toMatchObject({
          exists: true,
          product: { id: created.body.product.id },
        });
        expect(doubles.smartCalls).toBe(1);
      }
    );

    it('row 7: Dish soap and Soap dish disambiguate cleanly without AI', async () => {
      for (const [term, ownKey, otherKey] of [
        ['Dish soap', 'dish-soap', 'soap-dish'],
        ['Soap dish', 'soap-dish', 'dish-soap'],
      ]) {
        const found = await searchProducts({ term, userId: doubles.userId, locale: 'en' });
        const exact = found.filter((c) => c.match === 'exact');
        expect(exact.map((c) => c.id)).toEqual([ids.get(ownKey)!]);
        expect(found.find((c) => c.id === ids.get(otherKey)!)?.match).toBe('words');

        const sc = await postSmartCreate({ productName: term });
        expect(sc.status).toBe(200);
        expect(sc.body).toMatchObject({ exists: true, product: { id: ids.get(ownKey)! } });
      }
      expect(doubles.smartCalls).toBe(0);
    });
  });

  describe('AC-2: FR-2 true matches remain exact', () => {
    it.each([
      ['кинза', 'cilantro', null],
      ['Cilantro', 'cilantro', null],
      ['Томаты', 'tomato', null],
      ['manzana', 'apple', null],
      ['ханикрисп яблоко', 'apple', 'honeycrisp'],
      ['Honeycrisp apple', 'apple', 'honeycrisp'],
      ['Green onion', 'green-onion', null],
    ])('"%s" stays exact', async (term, productKey, variantKey) => {
      const results = await searchProducts({ term, userId: doubles.userId, locale: 'ru' });
      const expected = {
        match: 'exact',
        id: ids.get(productKey)!,
        matchedVariant: variantKey ? { id: ids.get(variantKey)! } : null,
      };
      if (productKey === 'apple' && variantKey === null) {
        // product-search.integration.test.ts also creates a global Apple product when run in parallel.
        expect(results[0]?.match).toBe('exact');
        expect(results.find((c) => c.id === ids.get('apple')!)).toMatchObject(expected);
        return;
      }
      expect(results[0]).toMatchObject(expected);
    });
  });

  describe('AC-4: word-order collision edge cases (FR-4)', () => {
    const extraProductIds: string[] = [];
    afterAll(async () => {
      if (extraProductIds.length > 0) {
        await db.product.deleteMany({ where: { id: { in: extraProductIds } } });
      }
    });

    const wordTag = [...tag]
      .map((ch) => String.fromCharCode(97 + (parseInt(ch, 16) % 26)))
      .join('');

    it('third word order and duplicate same order return multiple exact choices (no create)', async () => {
      const a = await db.product.create({
        data: {
          name: `KitA${wordTag}`,
          nameEn: `Alpha${wordTag} beta${wordTag} kit${wordTag}`,
          emoji: '',
          categoryId,
          isGlobal: false,
          createdById: doubles.userId,
        },
      });
      const b = await db.product.create({
        data: {
          name: `KitB${wordTag}`,
          nameEn: `Beta${wordTag} alpha${wordTag} kit${wordTag}`,
          emoji: '',
          categoryId,
          isGlobal: false,
          createdById: doubles.userId,
        },
      });
      const c = await db.product.create({
        data: {
          name: `DuoA${wordTag}`,
          nameEn: `Same${wordTag} order${wordTag} duo${wordTag}`,
          emoji: '',
          categoryId,
          isGlobal: false,
          createdById: doubles.userId,
        },
      });
      const d = await db.product.create({
        data: {
          name: `DuoB${wordTag}`,
          nameEn: `Same${wordTag} order${wordTag} duo${wordTag}`,
          emoji: '',
          categoryId,
          isGlobal: false,
          createdById: doubles.userId,
        },
      });
      extraProductIds.push(a.id, b.id, c.id, d.id);

      // Third order: neither a nor b keeps "kit alpha beta".
      const third = await postSmartCreate({
        productName: `kit${wordTag} alpha${wordTag} beta${wordTag}`,
      });
      expect(third.status).toBe(409);
      expect(third.body).toMatchObject({ code: 'PRODUCT_CHOICE_REQUIRED', canReject: false });
      expect(third.body.cards.map((card: { id: string }) => card.id).sort()).toEqual(
        [a.id, b.id].sort()
      );

      // Two cards with the exact same order.
      const dup = await postSmartCreate({
        productName: `Same${wordTag} order${wordTag} duo${wordTag}`,
      });
      expect(dup.status).toBe(409);
      expect(dup.body).toMatchObject({ code: 'PRODUCT_CHOICE_REQUIRED', canReject: false });
      expect(dup.body.cards.map((card: { id: string }) => card.id).sort()).toEqual(
        [c.id, d.id].sort()
      );
      expect(doubles.smartCalls).toBe(0);
    });

    it('detects collision even when a colliding card falls past the 10-card limit', async () => {
      // 11 cards with the same word set: 10 in order "zeta omega" and 1 in order "omega zeta".
      for (let i = 0; i < 10; i += 1) {
        const p = await db.product.create({
          data: {
            name: `Zeta${wordTag} ${i}`,
            nameEn: `Zeta${wordTag} omega${wordTag}`,
            emoji: '',
            categoryId,
            isGlobal: false,
            createdById: doubles.userId,
          },
        });
        extraProductIds.push(p.id);
      }
      const swapped = await db.product.create({
        data: {
          name: `Zzz${wordTag}`,
          nameEn: `Omega${wordTag} zeta${wordTag}`,
          emoji: '',
          categoryId,
          isGlobal: false,
          createdById: doubles.userId,
        },
      });
      extraProductIds.push(swapped.id);

      // Unique order match past index 10 still wins cleanly.
      const exactSwapped = await searchProducts({
        term: `Omega${wordTag} zeta${wordTag}`,
        userId: doubles.userId,
        locale: 'en',
      });
      expect(exactSwapped.filter((c) => c.match === 'exact').map((c) => c.id)).toEqual([
        swapped.id,
      ]);

      // All 10 matching "Zeta omega" stay exact (no automatic single choice).
      const tie = await searchProducts({
        term: `Zeta${wordTag} omega${wordTag}`,
        userId: doubles.userId,
        locale: 'en',
      });
      expect(tie.filter((c) => c.match === 'exact').length).toBeGreaterThan(1);
    });
  });

  describe('AC-5: call counters, quota/budget after reject, and mixed import list', () => {
    it('tracks 0→0, 0→1 (rows 2–4), and 1→1 (one-language drafts)', async () => {
      // True exact: 0 calls
      expect((await postSmartCreate({ productName: 'кинза' })).status).toBe(200);
      expect(doubles.smartCalls).toBe(0);

      // Row 3 (Peas vs green peas): pg_trgm similarity = 0.4 -> fuzzy card before rejection (0 calls), 1 call after reject.
      const firstPeas = await postSmartCreate({ productName: 'Горошек' });
      expect(firstPeas.status).toBe(409);
      expect(firstPeas.body).toMatchObject({
        code: 'PRODUCT_CHOICE_REQUIRED',
        canReject: true,
        cards: [{ id: ids.get('peas')! }],
      });
      expect(doubles.smartCalls).toBe(0);

      doubles.smartReply = {
        nameRu: 'Горошек',
        nameEn: 'Sweet pea',
        categoryName: categoryNameEn,
      };
      const afterReject = await postSmartCreate({
        productName: 'Горошек',
        confirmation: { name: 'Горошек', rejected: [ids.get('peas')!] },
      });
      expect(afterReject.status).toBe(409);
      expect(afterReject.body.code).toBe('PRODUCT_CONFIRMATION_REQUIRED');
      expect(doubles.smartCalls).toBe(1);

      const createdPeas = await postSmartCreate({
        productName: 'Горошек',
        draft: afterReject.body.draft,
        confirmation: {
          name: 'Горошек',
          rejected: [ids.get('peas')!],
          draft: afterReject.body.draft,
        },
      });
      expect(createdPeas.status).toBe(200);
      expect(doubles.smartCalls).toBe(1);

      // Single-language false exact draft (sweet cherry -> EN Cherry): 1 call before & after reject/create.
      doubles.smartCalls = 0;
      doubles.smartReply = {
        nameRu: 'Черешня',
        nameEn: 'Cherry',
        categoryName: categoryNameEn,
      };
      const cherryProposal = await postSmartCreate({
        productName: 'Черешня',
        confirmation: { name: 'Черешня', rejected: [] },
      });
      expect(cherryProposal.status).toBe(409);
      expect(cherryProposal.body).toMatchObject({
        code: 'PRODUCT_CHOICE_REQUIRED',
        canReject: true,
        cards: [{ id: ids.get('cherry')! }],
      });
      expect(doubles.smartCalls).toBe(1);

      const cherryCreated = await postSmartCreate({
        productName: 'Черешня',
        draft: cherryProposal.body.draft,
        confirmation: {
          name: 'Черешня',
          rejected: [ids.get('cherry')!],
          draft: cherryProposal.body.draft,
        },
      });
      expect(cherryCreated.status).toBe(200);
      expect(doubles.smartCalls).toBe(1);
    });

    it('refuses creation after explicit rejection when daily quota is exhausted (429) without calling the model', async () => {
      vi.stubEnv('AI_DAILY_CALLS_PER_USER', '1');
      const now = new Date();
      const windowStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      );
      await db.aiUsageCounter.create({
        data: { userId: doubles.userId, windowStart, count: 1 },
      });
      const res = await postSmartCreate({
        productName: 'Горошек',
        confirmation: { name: 'Горошек', rejected: [ids.get('peas')!] },
      });
      expect(res.status).toBe(429);
      expect(doubles.smartCalls).toBe(0);
    });

    it('refuses creation after explicit rejection when monthly budget is exhausted (503) without calling the model', async () => {
      vi.stubEnv('AI_MONTHLY_BUDGET_USD', '0');
      const res = await postSmartCreate({
        productName: 'Горошек',
        confirmation: { name: 'Горошек', rejected: [ids.get('peas')!] },
      });
      expect(res.status).toBe(503);
      expect(doubles.smartCalls).toBe(0);
    });

    it('mixed import list with real pg_trgm: exact + former false exact + unknown line', async () => {
      const unknownName = `редкийтархун${tag.replace(/\d/g, 'а')}`;
      doubles.importReply = async () =>
        JSON.stringify([
          { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon drink', categoryName: categoryNameEn },
        ]);

      const step1Id = newImportRequestId();
      const step1 = await postImport({
        requestId: step1Id,
        text: `кинза\nгорошек\n${unknownName}`,
      });
      expect(step1.status).toBe(200);
      expect(await db.item.count({ where: { listId, productId: ids.get('cilantro')! } })).toBe(1);
      expect(doubles.importPrompts).toHaveLength(1);
      expect(doubles.importPrompts[0].split('"""')[1].trim()).toBe(`1. ${unknownName}`);

      // Repeat step 1: idempotent.
      expect(
        (await postImport({ requestId: step1Id, text: `кинза\nгорошек\n${unknownName}` })).body
      ).toEqual(step1.body);
      expect(doubles.importPrompts).toHaveLength(1);

      const peasIssue = step1.unresolved.find((i) => i.name.toLowerCase() === 'горошек')!;
      const tarragonIssue = step1.unresolved.find((i) => i.name.toLowerCase() === unknownName)!;
      expect(peasIssue.kind).toBe('similar');
      expect(peasIssue.cards.some((c) => c.id === ids.get('peas')!)).toBe(true);
      expect(tarragonIssue.kind).toBe('new');

      // Step 2: reject Peas for the green-peas line and confirm ready draft for the unknown line.
      doubles.importReply = async () =>
        JSON.stringify([
          { line: 1, nameRu: 'Зелёный горошек', nameEn: 'Sweet pea', categoryName: categoryNameEn },
        ]);
      const step2Id = newImportRequestId();
      const step2Choices: ImportLineChoice[] = [
        {
          line: 0,
          confirmation: { name: 'горошек', rejected: [ids.get('peas')!] },
        },
        {
          line: 1,
          draft: tarragonIssue.draft,
          confirmation: { name: unknownName, rejected: [], draft: tarragonIssue.draft },
        },
      ];
      const step2 = await postImport({
        requestId: step2Id,
        text: `горошек\n${unknownName}`,
        choices: step2Choices,
      });
      expect(step2.status).toBe(200);
      expect(doubles.importPrompts).toHaveLength(2);
      expect(doubles.importPrompts[1].split('"""')[1].trim()).toBe('1. горошек');
      expect(await createdProductsCount()).toBe(1);

      // Repeat step 2: idempotent.
      expect(
        (
          await postImport({
            requestId: step2Id,
            text: `горошек\n${unknownName}`,
            choices: step2Choices,
          })
        ).body
      ).toEqual(step2.body);
      expect(doubles.importPrompts).toHaveLength(2);
      expect(await createdProductsCount()).toBe(1);

      // Step 3: confirm ready draft for the green-peas line -> no new AI call.
      const peasDraft = step2.unresolved.find((i) => i.name.toLowerCase() === 'горошек')!.draft!;
      const step3 = await postImport({
        text: 'горошек',
        choices: [
          {
            line: 0,
            draft: peasDraft,
            confirmation: { name: 'горошек', rejected: [ids.get('peas')!], draft: peasDraft },
          },
        ],
      });
      expect(step3.status).toBe(200);
      expect(doubles.importPrompts).toHaveLength(2);
      expect(await createdProductsCount()).toBe(2);
    });

    it('mixed import with cilantro, sauce, champignons, and unknown line sends only unknown first', async () => {
      const unknownName = `редкийтархун${tag.replace(/\d/g, 'а')}`;
      doubles.importReply = async () =>
        JSON.stringify([
          { line: 1, nameRu: 'Тархун', nameEn: 'Tarragon drink', categoryName: categoryNameEn },
        ]);

      const step1Id = newImportRequestId();
      const step1 = await postImport({
        requestId: step1Id,
        text: `кинза\nСоус\nШампиньоны\n${unknownName}`,
      });
      expect(step1.status).toBe(200);
      expect(await db.item.count({ where: { listId, productId: ids.get('cilantro')! } })).toBe(1);
      expect(doubles.importPrompts).toHaveLength(1);
      expect(doubles.importPrompts[0].split('"""')[1].trim()).toBe(`1. ${unknownName}`);
      expect(step1.unresolved.find((i) => i.name === 'Соус')).toMatchObject({
        kind: 'similar',
        cards: [{ id: ids.get('salsa')! }],
      });
      expect(step1.unresolved.find((i) => i.name === 'Шампиньоны')).toMatchObject({
        kind: 'similar',
        cards: [{ id: ids.get('mushrooms')! }],
      });

      // Repeat step 1: idempotent.
      expect(
        (
          await postImport({
            requestId: step1Id,
            text: `кинза\nСоус\nШампиньоны\n${unknownName}`,
          })
        ).body
      ).toEqual(step1.body);
      expect(doubles.importPrompts).toHaveLength(1);

      const tarragonDraft = step1.unresolved.find(
        (i) => i.name.toLowerCase() === unknownName
      )!.draft!;
      doubles.importReply = async () =>
        JSON.stringify([
          { line: 1, nameRu: 'Соус барбекю', nameEn: 'Barbecue dip', categoryName: categoryNameEn },
        ]);
      const step2Id = newImportRequestId();
      const step2Choices: ImportLineChoice[] = [
        { line: 0, confirmation: { name: 'Соус', rejected: [ids.get('salsa')!] } },
        {
          line: 2,
          draft: tarragonDraft,
          confirmation: { name: unknownName, rejected: [], draft: tarragonDraft },
        },
      ];
      const step2 = await postImport({
        requestId: step2Id,
        text: `Соус\nШампиньоны\n${unknownName}`,
        choices: step2Choices,
      });
      expect(step2.status).toBe(200);
      expect(doubles.importPrompts).toHaveLength(2);
      expect(doubles.importPrompts[1].split('"""')[1].trim()).toBe('1. Соус');
      expect(step2.unresolved.find((i) => i.name === 'Шампиньоны')).toMatchObject({
        kind: 'similar',
        cards: [{ id: ids.get('mushrooms')! }],
      });
      expect(await createdProductsCount()).toBe(1);

      // Repeat step 2: no extra AI call or duplicate product.
      expect(
        (
          await postImport({
            requestId: step2Id,
            text: `Соус\nШампиньоны\n${unknownName}`,
            choices: step2Choices,
          })
        ).body
      ).toEqual(step2.body);
      expect(doubles.importPrompts).toHaveLength(2);

      // Confirm ready draft for the rejected line -> 0 new AI calls.
      const sauceDraft = step2.unresolved.find((i) => i.name === 'Соус')!.draft!;
      const step3 = await postImport({
        text: 'Соус',
        choices: [
          {
            line: 0,
            draft: sauceDraft,
            confirmation: { name: 'Соус', rejected: [ids.get('salsa')!], draft: sauceDraft },
          },
        ],
      });
      expect(step3.status).toBe(200);
      expect(doubles.importPrompts).toHaveLength(2);
      expect(await createdProductsCount()).toBe(2);
    });
  });
});
