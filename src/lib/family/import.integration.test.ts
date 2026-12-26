// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newImportRequestId, type ImportIssue } from '@/lib/import-request';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
} from '@/test/family-harness';

// The provider is a fake below the SDK, so the reservations, the claim and the parsing are real.
const provider = vi.hoisted(() => ({
  prompts: [] as string[],
  reply: (async () => '[]') as () => Promise<string>,
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async ({ contents }: { contents: string }) => {
        provider.prompts.push(contents);
        return { text: await provider.reply() };
      },
    };
  },
}));
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
/** The hourly attempts of the imports. The limit never gives one back, so each question takes one. */
const hourly = vi.hoisted(() => ({
  attempts: [] as string[],
  /** Runs once, inside the claim of the call: its last wait. */
  meanwhile: null as (() => Promise<unknown>) | null,
}));
vi.mock('@/lib/auth-security', async (original) => {
  const { rateLimitMock } = await import('@/test/family-harness');
  const mocked = await rateLimitMock(original as () => Promise<object>);
  const checkRateLimit = async ({ key }: { key: string }) => {
    if (key.startsWith('ai:import:')) {
      hourly.attempts.push(key);
      const change = hourly.meanwhile;
      hourly.meanwhile = null;
      await change?.();
    }
    return mocked.checkRateLimit();
  };
  return { ...mocked, checkRateLimit };
});

const SODA = { nameRu: 'Тархун', nameEn: 'Tarragon soda', categoryId: 'home' };
/** The press "create" for one line whose draft the person has seen. */
const creating = (draft = SODA) => ({
  requestId: newImportRequestId(),
  text: draft.nameRu,
  choices: [
    { line: 0, draft, confirmation: { name: draft.nameRu, rejected: [] as string[], draft } },
  ],
});
const importing = (text: string, more: object = {}) => ({
  requestId: newImportRequestId(),
  text,
  ...more,
});

// AGE-2097, FR-14, AC-10, AC-2 and AC-12, on real PostgreSQL and through the real route.
describe.skipIf(!url)('an import into a family list', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let family: string;
  let supper: string;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const carl = familyApi('carl');

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'x');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await h?.db.$disconnect();
  });
  /** Runs once, after the offer of the pictures was stored: the last wait of a creation. */
  let afterOffer: (() => Promise<unknown>) | null;
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    afterOffer = null;
    vi.stubGlobal('fetch', async (address: string) => {
      if (address !== 'http://redis.invalid') throw new Error(`unexpected request ${address}`);
      const change = afterOffer;
      afterOffer = null;
      await change?.();
      return Response.json({ result: 'OK' });
    });
    provider.prompts = [];
    hourly.attempts = [];
    hourly.meanwhile = null;
    provider.reply = async () => JSON.stringify([{ line: 1, ...SODA, categoryName: 'Home' }]);
    await h.seedPeople();
    await h.db.$executeRaw`TRUNCATE TABLE family_removals, ai_monthly_budgets`;
    // anna and boris are one family, carl another one; boris has a private product too.
    family = await makeFamily('anna', 'boris');
    await makeFamily('carl');
    supper = await makeList('anna', 'Ужин', ['pear']);
    await h.db.product.create({
      data: {
        id: 'boris-own',
        name: 'Тайное печенье',
        nameEn: 'Secret cookies',
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: 'boris',
      },
    });
  });

  type Api = ReturnType<typeof familyApi>;
  type Answer = Awaited<ReturnType<Api['importText']>>;
  const itemsOf = async (listId = supper) =>
    (await h.db.familyItem.findMany({ where: { listId }, orderBy: [{ createdAt: 'asc' }] })).map(
      ({ productId, note }) => [productId, note]
    );
  const familyProducts = () =>
    h.db.product.findMany({ where: { familyId: { not: null } }, orderBy: { id: 'asc' } });
  const steps = () => h.db.importRequest.findMany();
  const kinds = ({ body }: Answer) =>
    (body.results.unresolved as ImportIssue[]).map(({ text, kind }) => [text, kind]);
  const refusalOf = ({ status, body }: Answer) => [status, body.code];
  const added = ({ body }: Answer) => (body.results.added as { id: string }[]).map(({ id }) => id);

  const leave = async (who: Api) => {
    const { body } = await who.leave();
    expect((await who.leave(body.consent)).status).toBe(200);
  };
  const removeBoris = async () => {
    const { body } = await anna.remove('boris');
    expect((await anna.remove('boris', body.consent)).status).toBe(200);
  };
  const joinAgain = async () => {
    const { body } = await anna.invite();
    expect((await boris.join(body.token)).status).toBe(200);
  };
  const leaveAndJoin = async () => {
    await leave(boris);
    await joinAgain();
  };
  const complete = async () => expect((await anna.complete(supper)).status).toBe(200);
  const deleteList = async () => expect((await anna.deleteList(supper)).status).toBe(200);

  const GONE = [404, 'FAMILY_NOT_FOUND'] as const;
  const DONE = [409, 'LIST_COMPLETED'] as const;
  const CHANGES: [string, () => Promise<unknown>, readonly [number, string]][] = [
    ['the member leaves', () => leave(boris), GONE],
    ['the member is removed', removeBoris, GONE],
    ['the member leaves and joins again', leaveAndJoin, GONE],
    ['the list is completed', complete, DONE],
    ['the list is deleted', deleteList, GONE],
  ];

  describe('the lines', () => {
    it('of a member are written as every addition: order, names, notes, author, journal', async () => {
      await h.familyProduct(family);
      const before = await h.db.familyNotification.count();
      const answer = await boris.importText(supper, importing('Яблоко 2 кг\nНаше варенье\nЛимон'));
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(added(answer)).toEqual(['apple', 'fam-jam', 'lemon']);
      expect(await itemsOf()).toEqual([
        ['pear', null],
        ['apple', '2 кг'],
        ['fam-jam', null],
        ['lemon', null],
      ]);
      const rows = await h.db.familyItem.findMany({ where: { addedById: 'boris' } });
      expect(rows).toHaveLength(3);
      expect(rows.find(({ productId }) => productId === 'apple')).toMatchObject({
        productName: 'Яблоко',
        productNameEn: 'Apple',
        productNameEs: 'Apple ES',
      });
      const journal = (await h.eventsOf(family)).filter(
        ({ type, actorId }) => type === 'item_added' && actorId === 'boris'
      );
      expect(journal.map(({ productName }) => productName).sort()).toEqual([
        'Лимон',
        'Наше варенье',
        'Яблоко',
      ]);
      expect(await h.db.familyNotification.count()).toBe(before);
      expect(provider.prompts).toEqual([]);
      // The other member reads the same list; nothing personal was touched.
      const seen = (await anna.list(supper)).body.list.items;
      expect(seen.map(({ product }: { product: { id: string } }) => product.id)).toContain(
        'fam-jam'
      );
      expect(await h.db.item.count()).toBe(0);
      expect(await h.db.funnelEvent.count({ where: { type: 'ITEM_ADD' } })).toBe(0);
    });

    it('go into the own draft without a word in the journal, and into no draft of another', async () => {
      const own = await makeList('boris', 'Черновик', ['pear'], { publish: false });
      const journal = await h.eventsOf(family);
      expect((await boris.importText(own, importing('Яблоко'))).status).toBe(200);
      expect(await itemsOf(own)).toHaveLength(2);
      expect(await h.eventsOf(family)).toEqual(journal);
      const before = await h.stateOf();
      expect(refusalOf(await anna.importText(own, importing('Яблоко')))).toEqual(GONE);
      expect(await h.stateOf()).toEqual(before);
    });

    it('are kept by no cache, and marked as an answer of the handler', async () => {
      const { POST } = await import('@/app/api/family/lists/[listId]/import/route');
      const send = (listId: string) =>
        as('anna', () =>
          POST(request('POST', importing('Яблоко')), { params: Promise.resolve({ listId }) })
        );
      for (const [listId, status] of [
        [supper, 200],
        ['unknown', 404],
      ] as const) {
        const { headers, ...answer } = await send(listId);
        expect(answer).toBeDefined();
        expect(headers.get('cache-control')).toBe('private, no-store');
        if (status === 404) {
          expect(headers.get('x-clickmoji-localized-error')).not.toBeNull();
        }
      }
    });

    it.each([
      ['a line longer than a note', 'я'.repeat(1001), /1000/],
      ['a character no text can hold', 'Яблоко\u0000', /./],
    ])('are refused before anything is read or paid: %s', async (_name, text, message) => {
      const before = await h.stateOf();
      const answer = await boris.importText(supper, importing(`Лимон\n${text}`));
      expect(answer.status).toBe(400);
      expect(answer.body.error).toMatch(message);
      expect(await h.stateOf()).toEqual(before);
      expect(provider.prompts).toEqual([]);
    });
  });

  describe('a refusal of the list', () => {
    it.each([
      ['an outsider', 'carl', 'supper', GONE],
      ['an administrator who is no member', 'admin', 'supper', GONE],
      ['an unknown list', 'boris', 'unknown', GONE],
      ['a personal list', 'boris', 'boris-list', GONE],
      ['a completed list', 'boris', 'completed', DONE],
    ] as const)('comes first, and nothing is written: %s', async (_name, who, target, code) => {
      await h.db.list.create({ data: { id: 'boris-list', name: 'Мой', userId: 'boris' } });
      if (target === 'completed') await complete();
      const listId = target === 'supper' || target === 'completed' ? supper : target;
      const before = await h.stateOf();
      for (const press of [importing('Яблоко'), importing('Тархун'), creating()]) {
        expect(refusalOf(await familyApi(who).importText(listId, press))).toEqual(code);
      }
      expect(await h.stateOf()).toEqual(before);
      expect(provider.prompts).toEqual([]);
    });

    it('of a completed list comes before the search', async () => {
      const searches = vi.spyOn(pg.Client.prototype, 'query');
      const searched = () =>
        searches.mock.calls.filter(([query]) => /products/.test(JSON.stringify(query))).length;
      expect((await boris.importText(supper, importing('Яблоко'))).status).toBe(200);
      expect(searched()).toBeGreaterThan(0);
      await complete();
      searches.mockClear();
      expect(refusalOf(await boris.importText(supper, importing('Яблоко')))).toEqual(DONE);
      expect(searched()).toBe(0);
      searches.mockRestore();
    });

    it('is what the personal route says about a family list, whoever asks', async () => {
      const { POST } = await import('@/app/api/lists/import-text/route');
      const before = await h.stateOf();
      for (const who of ['anna', 'boris', 'carl']) {
        const answer = await as(who, () =>
          POST(request('POST', { ...importing('Яблоко'), listId: supper }))
        );
        expect(answer.status).toBe(404);
      }
      expect(await h.stateOf()).toEqual(before);
    });

    it('is a typed 503 while the switch is off', async () => {
      const press = importing('Яблоко\nТархун');
      const before = await h.stateOf();
      vi.stubEnv('FAMILY_LISTS_ENABLED', '');
      expect(refusalOf(await boris.importText(supper, press))).toEqual([503, 'FAMILY_OFF']);
      expect(await h.stateOf()).toEqual(before);
      expect(provider.prompts).toEqual([]);
    });
  });

  describe('the products a line may match', () => {
    const NOT_HERE = ['boris-own', 'carl-jam'];
    beforeEach(async () => {
      const { familyId } = await h.db.familyMember.findUniqueOrThrow({ where: { userId: 'carl' } });
      await h.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('clickmoji.family_product_write', ${familyId}, true)`;
        await tx.product.create({
          data: {
            id: 'carl-jam',
            name: 'Чужой джем',
            nameEn: 'Foreign jam',
            emoji: '',
            categoryId: 'home',
            isGlobal: false,
            familyId,
          },
        });
      });
    });

    it('are never private or of another family: not by name, by a pick or by the AI', async () => {
      provider.reply = async () =>
        JSON.stringify([
          {
            line: 1,
            nameRu: 'Тайное печенье',
            nameEn: 'Secret cookies',
            categoryName: 'Home',
            existingProductId: 'boris-own',
          },
          {
            line: 2,
            nameRu: 'Чужой джем',
            nameEn: 'Foreign jam',
            categoryName: 'Home',
            existingProductId: 'carl-jam',
          },
        ]);
      const answer = await boris.importText(
        supper,
        importing('Тайное печенье\nЧужой джем', {
          choices: NOT_HERE.map((productId, line) => ({
            line,
            pick: { productId, variantId: null },
          })),
        })
      );
      expect(answer.status).toBe(200);
      expect(kinds(answer)).toEqual([
        ['Тайное печенье', 'new'],
        ['Чужой джем', 'new'],
      ]);
      expect(JSON.stringify(answer.body)).not.toMatch(/boris-own|carl-jam/);
      expect(provider.prompts).toHaveLength(1);
      expect(provider.prompts[0]).not.toMatch(/boris-own|carl-jam/);
      expect(await itemsOf()).toEqual([['pear', null]]);
    });

    it('are shown to the AI and may be named by it when they are of this family', async () => {
      await h.familyProduct(family);
      provider.reply = async () =>
        JSON.stringify([
          {
            line: 1,
            nameRu: 'Повидло',
            nameEn: 'Marmalade',
            categoryName: 'Home',
            existingProductId: 'fam-jam',
          },
        ]);
      const answer = await boris.importText(supper, importing('Повидло'));
      expect(provider.prompts[0]).toContain('fam-jam');
      const [issue] = answer.body.results.unresolved as ImportIssue[];
      expect(issue.cards.map(({ id }) => id)).toEqual(['fam-jam']);
      // The person takes the card.
      const { status } = await boris.importText(
        supper,
        importing('Повидло', {
          choices: [{ line: 0, pick: { productId: 'fam-jam', variantId: null } }],
        })
      );
      expect(status).toBe(200);
      expect((await itemsOf()).map(([id]) => id)).toEqual(['pear', 'fam-jam']);
    });

    it('get a new one only after a confirmation, and it is of the family', async () => {
      const proposal = await boris.importText(supper, importing('Тархун'));
      expect(kinds(proposal)).toEqual([['Тархун', 'new']]);
      expect(await familyProducts()).toHaveLength(1);

      const answer = await boris.importText(supper, creating());
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      expect(answer.body.results.emojiOffer).toMatchObject({ available: true });
      const [{ id }] = answer.body.results.created;
      expect(await h.db.product.findUniqueOrThrow({ where: { id } })).toMatchObject({
        name: 'Тархун',
        familyId: family,
        isGlobal: false,
        createdById: null,
        emojiPending: true,
      });
      expect(await itemsOf()).toEqual([
        ['pear', null],
        [id, null],
      ]);
      const { createdProductsCount } = await h.db.user.findUniqueOrThrow({
        where: { id: 'boris' },
      });
      expect(createdProductsCount).toBe(0);
      expect((await anna.search('Тархун')).body.products).toMatchObject([{ id }]);
      expect((await carl.search('Тархун')).body.products).toEqual([]);
    });

    it('get one of the family from a platform administrator too', async () => {
      const { body } = await anna.invite();
      const admin = familyApi('admin');
      expect((await admin.join(body.token)).status).toBe(200);
      expect((await admin.importText(supper, creating())).status).toBe(200);
      expect((await familyProducts()).filter(({ familyId }) => familyId === family)).toMatchObject([
        { name: 'Тархун', isGlobal: false, createdById: null },
      ]);
    });

    it('get one product from two members who import the same new name at once', async () => {
      const [first, second] = await h.inOrder(
        'families',
        family,
        () => anna.importText(supper, creating()),
        () => boris.importText(supper, creating())
      );
      expect([first.status, second.status]).toEqual([200, 200]);
      const [made, ...more] = (await familyProducts()).filter((one) => one.familyId === family);
      expect(more).toEqual([]);
      expect(first.body.results.created).toMatchObject([{ id: made.id }]);
      expect(second.body.results.created).toEqual([]);
      expect(added(second)).toEqual([made.id]);
      expect((await itemsOf()).map(([id]) => id)).toEqual(['pear', made.id, made.id]);
    });
  });

  describe('a repeated step', () => {
    const MIXED = 'Яблоко\nТархун';

    it('after its answer, and after a lost one: the same answer, nothing twice', async () => {
      const press = importing(MIXED);
      const first = await boris.importText(supper, press);
      expect(added(first)).toEqual(['apple']);
      expect(kinds(first)).toEqual([['Тархун', 'new']]);
      const before = await h.stateOf();
      expect(await boris.importText(supper, press)).toEqual(first);
      expect(await h.stateOf()).toEqual(before);
      expect(provider.prompts).toHaveLength(1);
      expect(await itemsOf()).toHaveLength(2);
    });

    it('when the answer to COMMIT was lost: one row, one call', async () => {
      // The client of the application itself: `prisma` is a view of it.
      const { prisma } = globalThis as unknown as { prisma: (typeof h)['db'] };
      const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      let lost = 0;
      const spy = vi.spyOn(prisma, '$transaction').mockImplementation((async (
        ...args: unknown[]
      ) => {
        const result = await real(...args);
        if (lost === 0) {
          lost += 1;
          throw new Error('Connection terminated');
        }
        return result;
      }) as never);
      const answer = await boris.importText(supper, importing(MIXED));
      spy.mockRestore();
      expect([lost, answer.status, added(answer)]).toEqual([1, 200, ['apple']]);
      expect(await itemsOf()).toHaveLength(2);
      expect(provider.prompts).toHaveLength(1);
    });

    it('by two copies at once: one writes, one calls the provider', async () => {
      const press = importing(MIXED);
      const [first, second] = await h.inOrder(
        'families',
        family,
        () => boris.importText(supper, press),
        () => boris.importText(supper, press)
      );
      expect([first.status, second.status]).toEqual([200, 200]);
      expect([added(first), added(second)]).toEqual([['apple'], ['apple']]);
      expect(await itemsOf()).toHaveLength(2);
      expect(provider.prompts).toHaveLength(1);
      const made = await h.inOrder(
        'families',
        family,
        ...[creating()].flatMap((one) => [
          () => boris.importText(supper, one),
          () => boris.importText(supper, one),
        ])
      );
      expect(made.map(({ status }) => status)).toEqual([200, 200]);
      expect(await familyProducts()).toHaveLength(1);
      expect(await itemsOf()).toHaveLength(3);
    });

    it('with another list, family or content is refused', async () => {
      const press = importing(MIXED);
      expect((await boris.importText(supper, press)).status).toBe(200);
      const other = await makeList('anna', 'Завтрак', ['pear']);
      const REUSED = [409, 'IMPORT_REUSED'];
      const refused = async (listId: string, sent: object) => {
        const before = await h.stateOf();
        const answer = await boris.importText(listId, sent);
        expect(refusalOf(answer)).toEqual(REUSED);
        expect(answer.body).not.toHaveProperty('results');
        expect(await h.stateOf()).toEqual(before);
      };
      await refused(other, press);
      await refused(supper, { ...press, text: 'Лимон' });
      await refused(supper, { ...press, choices: [{ line: 0, note: '2 кг' }] });
      // A step of a personal list with the same id is another step as well.
      await h.db.list.create({ data: { id: 'boris-list', name: 'Мой', userId: 'boris' } });
      const { POST } = await import('@/app/api/lists/import-text/route');
      const personal = await as('boris', () =>
        POST(request('POST', { ...press, listId: 'boris-list' }))
      );
      expect(personal.status).toBe(409);
      await leave(boris);
      expect((await boris.create('Новая')).status).toBe(200);
      await refused(await makeList('boris', 'Свой', ['pear']), press);
      expect(provider.prompts).toHaveLength(1);
    });

    describe.each([
      ['with its answer stored', false],
      ['with only its rows stored', true],
    ])('%s', (_name, withoutAnswer) => {
      it.each([
        ['leaving', () => leave(boris), GONE],
        ['a removal', removeBoris, GONE],
        ['leaving and joining again', leaveAndJoin, GONE],
        ['the deletion of the list', deleteList, GONE],
      ] as const)('is refused after %s', async (how, change, code) => {
        const page = familyApi('boris', (await boris.family()).body.family.membership);
        const press = importing(MIXED);
        expect((await page.importText(supper, press)).status).toBe(200);
        if (withoutAnswer) {
          await h.db.$executeRaw`UPDATE import_requests SET response = NULL`;
        }
        await change();
        const before = await h.stateOf();
        for (const [who, expected] of [
          [page, code],
          // A page that names no membership speaks about the present one, and the step is not its.
          [boris, how === 'leaving and joining again' ? [409, 'IMPORT_REUSED'] : code],
        ] as const) {
          const answer = await who.importText(supper, press);
          expect(refusalOf(answer)).toEqual(expected);
          expect(JSON.stringify(answer.body)).not.toMatch(/apple|Яблоко|Тархун/);
        }
        expect(await h.stateOf()).toEqual(before);
        expect(provider.prompts).toHaveLength(1);
      });
    });

    it('is refused after the deletion of the account', async () => {
      const press = importing(MIXED);
      expect((await boris.importText(supper, press)).status).toBe(200);
      const { body } = await boris.deleteAccount();
      expect((await boris.deleteAccount(body.consent)).status).toBe(200);
      const before = await h.stateOf();
      const answer = await boris.importText(supper, press);
      expect(answer.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(answer.body)).not.toMatch(/apple|Яблоко|Тархун/);
      expect(await h.stateOf()).toEqual(before);
      expect(await steps()).toEqual([]);
      expect(provider.prompts).toHaveLength(1);
    });

    it('tells of its rows also when the list was completed since, and adds nothing', async () => {
      const press = importing('Яблоко');
      const first = await boris.importText(supper, press);
      await complete();
      const before = await h.stateOf();
      expect(await boris.importText(supper, press)).toEqual(first);
      expect(await h.stateOf()).toEqual(before);
    });
  });

  // Every wait of a step, with every change that can end the right to it.
  describe('a change during a wait', () => {
    const spending = async () => ({
      units: (await h.db.aiUsageCounter.findMany()).map(({ userId, count }) => [userId, count]),
      budget: await h.db.$queryRaw<{ reserved: number; spent: number }[]>`
        SELECT "reservedMicroUsd"::int AS reserved, "spentMicroUsd"::int AS spent
        FROM ai_monthly_budgets`,
    });
    beforeEach(async () => {
      await h.db.$executeRaw`
        INSERT INTO ai_usage_counters ("userId", "windowStart", "count", "updatedAt")
        VALUES ('boris', date_trunc('day', now() AT TIME ZONE 'UTC'), 3, now())`;
      await h.db.$executeRaw`
        INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd", "updatedAt")
        VALUES (date_trunc('month', now() AT TIME ZONE 'UTC'), 0, 1000, now())`;
    });
    const BEFORE = { units: [['boris', 3]], budget: [{ reserved: 0, spent: 1000 }] };
    const expectCharged = async () => {
      const { units, budget } = await spending();
      expect([units, budget[0].reserved]).toEqual([[['boris', 4]], 0]);
      expect(budget[0].spent).toBeGreaterThan(1000);
    };

    /** Holds what `sql` locks, runs `change` once the started request waits for it. */
    const whileHeld = async <T>(
      sql: string,
      start: () => Promise<T>,
      change: () => Promise<unknown>
    ) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = h.db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(sql);
          held.resolve();
          await release.promise;
        },
        { timeout: 30_000 }
      );
      await Promise.race([held.promise, holder]);
      const running = start();
      try {
        await h.waitForLocks(1);
        await change();
      } finally {
        release.resolve();
        await holder;
      }
      return running;
    };
    const HOLD_STEP = 'SELECT 1 FROM import_requests FOR UPDATE';
    const notShown = ({ body }: Answer) => {
      expect(body).not.toHaveProperty('results');
      expect(JSON.stringify(body)).not.toMatch(/apple|Tarragon/);
    };

    it.each(CHANGES)('before the search: %s', async (_name, change, code) => {
      const answer = await whileHeld(
        'LOCK TABLE categories IN ACCESS EXCLUSIVE MODE',
        () => boris.importText(supper, importing('Яблоко\nТархун')),
        change
      );
      expect(refusalOf(answer)).toEqual(code);
      notShown(answer);
      expect(await h.db.familyItem.count({ where: { productId: 'apple' } })).toBe(0);
      expect(await steps()).toEqual([]);
      expect(provider.prompts).toEqual([]);
      expect(await spending()).toEqual(BEFORE);
    });

    it.each(['leaves', 'is removed', 'has the list completed', 'has the list deleted'])(
      'while the write waits for the lock: the member %s first',
      async (how) => {
        const consent = (await (how === 'is removed' ? anna.remove('boris') : boris.leave())).body
          .consent;
        const change = {
          leaves: () => boris.leave(consent),
          'is removed': () => anna.remove('boris', consent),
          'has the list completed': () => anna.complete(supper),
          'has the list deleted': () => anna.deleteList(supper),
        }[how]!;
        const [changed, answer] = await h.inOrder('families', family, change, () =>
          boris.importText(supper, creating())
        );
        expect(changed.status).toBe(200);
        expect(refusalOf(answer)).toEqual(how === 'has the list completed' ? DONE : GONE);
        notShown(answer);
        expect(await familyProducts()).toEqual([]);
        expect(await h.db.product.count({ where: { name: 'Тархун' } })).toBe(0);
        expect(await steps()).toEqual([]);
        expect(await spending()).toEqual(BEFORE);
      }
    );

    describe.each(['ai_usage_counters', 'ai_monthly_budgets'])(
      'while %s is waited for',
      (table) => {
        it.each(CHANGES)('%s: nobody is asked', async (_name, change, code) => {
          const answer = await whileHeld(
            `SELECT 1 FROM ${table} FOR UPDATE`,
            () => boris.importText(supper, importing('Тархун')),
            change
          );
          expect(refusalOf(answer)).toEqual(code);
          notShown(answer);
          expect(provider.prompts).toEqual([]);
          expect(await spending()).toEqual(BEFORE);
          expect((await steps()).map((step) => [step.parseStartedAt, step.parse])).toEqual([
            [null, null],
          ]);
        });
      }
    );

    // The claim of the call is itself a wait: the step of a first press without a provider is there.
    it.each(CHANGES)('while the claim waits: %s', async (_name, change, code) => {
      const press = importing('Тархун');
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.stubEnv('GOOGLE_GENAI_API_KEY', '');
      expect((await boris.importText(supper, press)).status).toBe(500);
      vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
      const answer = await whileHeld(HOLD_STEP, () => boris.importText(supper, press), change);
      quiet.mockRestore();
      expect(refusalOf(answer)).toEqual(code);
      expect(provider.prompts).toEqual([]);
      expect(await spending()).toEqual(BEFORE);
    });

    it.each(CHANGES)('while the AI answers: %s', async (_name, change, code) => {
      const reply = provider.reply;
      provider.reply = async () => {
        await change();
        return reply();
      };
      const press = importing('Тархун');
      const answer = await boris.importText(supper, press);
      expect(refusalOf(answer)).toEqual(code);
      notShown(answer);
      expect(provider.prompts).toHaveLength(1);
      await expectCharged();
      expect((await steps()).map((step) => [step.parse, step.response])).toEqual([[null, null]]);
      // The person repeats: still refused, and not paid again.
      const again = await boris.importText(supper, press);
      const rejoined = change === leaveAndJoin;
      expect(refusalOf(again)).toEqual(rejoined ? [409, 'IMPORT_REUSED'] : code);
      notShown(again);
      expect(provider.prompts).toHaveLength(1);
    });

    it.each(CHANGES)('while the result is saved: %s', async (_name, change, code) => {
      // The row of the step is held from inside the answer, so the save of the parse waits.
      const reply = provider.reply;
      const release = Promise.withResolvers<void>();
      let holder: Promise<unknown> | undefined;
      provider.reply = async () => {
        const held = Promise.withResolvers<void>();
        holder = h.db.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(HOLD_STEP);
            held.resolve();
            await release.promise;
          },
          { timeout: 30_000 }
        );
        await held.promise;
        return reply();
      };
      const running = boris.importText(supper, importing('Тархун'));
      try {
        await h.waitForLocks(1);
        await change();
      } finally {
        release.resolve();
      }
      const answer = await running;
      await holder;
      expect(refusalOf(answer)).toEqual(code);
      notShown(answer);
      expect((await steps()).map(({ response }) => response)).toEqual([null]);
      await expectCharged();
    });

    it.each(CHANGES)(
      'rows written before the AI was asked stay, and %s',
      async (name, change, code) => {
        const reply = provider.reply;
        provider.reply = async () => {
          await change();
          return reply();
        };
        const press = importing('Яблоко\nТархун');
        const answer = await boris.importText(supper, press);
        const rows = await h.db.familyItem.count({ where: { productId: 'apple' } });
        expect(rows).toBe(name === 'the list is deleted' ? 0 : 1);
        if (code === DONE) {
          // A completed list refuses what is left. What was added is no secret and no failure.
          for (const seen of [answer, await boris.importText(supper, press)]) {
            expect([seen.status, added(seen)]).toEqual([200, ['apple']]);
            expect(kinds(seen)).toEqual([['Тархун', 'unavailable']]);
            expect(JSON.stringify(seen.body)).not.toContain('Tarragon');
          }
          expect(provider.prompts).toHaveLength(1);
        } else {
          expect(refusalOf(answer)).toEqual(code);
          notShown(answer);
        }
      }
    );

    describe('just before the answer', () => {
      it.each(CHANGES)('of a new product: %s', async (_name, change, code) => {
        let changed = false;
        afterOffer = async () => {
          await change();
          changed = true;
        };
        const answer = await boris.importText(supper, creating());
        expect(changed).toBe(true);
        // The product stays with the family. Completing the list takes back nothing that was made.
        expect(await familyProducts()).toMatchObject([{ name: 'Тархун', familyId: family }]);
        if (code === DONE)
          expect([answer.status, added(answer)]).toEqual([200, [expect.any(String)]]);
        else {
          expect(refusalOf(answer)).toEqual(code);
          expect(answer.body).not.toHaveProperty('results');
        }
      });

      it.each(CHANGES)('while the answer is saved: %s', async (_name, change, code) => {
        const press = importing('Яблоко');
        expect((await boris.importText(supper, press)).status).toBe(200);
        await h.db.$executeRaw`UPDATE import_requests SET response = NULL`;
        const answer = await whileHeld(HOLD_STEP, () => boris.importText(supper, press), change);
        if (code === DONE) expect([answer.status, added(answer)]).toEqual([200, ['apple']]);
        else {
          expect(refusalOf(answer)).toEqual(code);
          notShown(answer);
        }
      });
    });

    // The mark of the call is set, the right has ended, the provider was not asked. Nothing proves to
    // a later copy that it was not, so the mark stays and only the money goes back.
    it.each(CHANGES)('between the claim and the provider: %s', async (name, change, code) => {
      const press = importing('Тархун');
      hourly.meanwhile = change;
      const answer = await boris.importText(supper, press);
      expect(hourly.meanwhile).toBeNull();
      expect(refusalOf(answer)).toEqual(code);
      notShown(answer);
      const [claimed] = await steps();
      expect(claimed).toMatchObject({
        parseStartedAt: expect.any(Date),
        parse: null,
        response: null,
      });
      const expectNothingPaid = async () => {
        expect(provider.prompts).toEqual([]);
        expect(await spending()).toEqual(BEFORE);
        expect(hourly.attempts).toEqual(['ai:import:boris']);
        expect(await steps()).toEqual([claimed]);
      };
      await expectNothingPaid();

      const again = await boris.importText(supper, press);
      const rejoined = name === 'the member leaves and joins again';
      expect(refusalOf(again)).toEqual(rejoined ? [409, 'IMPORT_REUSED'] : code);
      await expectNothingPaid();
      if (code !== DONE) return;
      // Also when nothing but the mark stands before the provider: the list is open again.
      await h.db.familyList.update({
        where: { id: supper },
        data: { completedAt: null, completedById: null },
      });
      expect(refusalOf(await boris.importText(supper, press))).toEqual([503, 'IMPORT_AI_UNKNOWN']);
      await expectNothingPaid();
    });

    // The answer with what the AI proposed: its last waits, and a repeat of it later.
    describe.each([
      ['with rows of the step', 'Яблоко\nТархун', true],
      ['with nothing but the proposals', 'Тархун', false],
    ])('of an answer %s', (_kind, text, hasRows) => {
      /** A step whose parse is stored and whose answer is not: a repeat goes straight to the save. */
      const parsedStep = async () => {
        const press = importing(text);
        const first = await boris.importText(supper, press);
        expect(kinds(first)).toEqual([['Тархун', 'new']]);
        await h.db.$executeRaw`UPDATE import_requests SET response = NULL`;
        return press;
      };
      const responses = async () => (await steps()).map(({ response }) => response);
      /** What the person may be told once `change` has ended the right to add anything. */
      const expectNoProposals = (answer: Answer, code: readonly [number, string]) => {
        expect(JSON.stringify(answer.body)).not.toContain('Tarragon');
        if (code === DONE && hasRows) {
          expect([answer.status, added(answer)]).toEqual([200, ['apple']]);
          expect(kinds(answer)).toEqual([['Тархун', 'unavailable']]);
          const [issue] = answer.body.results.unresolved as ImportIssue[];
          expect(issue).toMatchObject({ line: 1, cards: [] });
          expect(issue.message).toMatch(/./);
          expect(issue).not.toHaveProperty('draft');
        } else {
          expect(refusalOf(answer)).toEqual(code);
          notShown(answer);
        }
      };
      const expectRepeatsRefused = async (
        press: object,
        name: string,
        code: readonly [number, string]
      ) => {
        const before = await h.stateOf();
        const rejoined = name === 'the member leaves and joins again';
        for (let time = 0; time < 2; time += 1) {
          expectNoProposals(
            await boris.importText(supper, press),
            rejoined ? [409, 'IMPORT_REUSED'] : code
          );
        }
        expect(await h.stateOf()).toEqual(before);
        expect(provider.prompts).toHaveLength(1);
      };

      // `ready` does what comes before the change itself, so its first lock is that of the change.
      const QUEUED: [string, () => Promise<() => Promise<unknown>>, readonly [number, string]][] = [
        [
          'the member leaves',
          async () => {
            const { consent } = (await boris.leave()).body;
            return () => boris.leave(consent);
          },
          GONE,
        ],
        [
          'the member is removed',
          async () => {
            const { consent } = (await anna.remove('boris')).body;
            return () => anna.remove('boris', consent);
          },
          GONE,
        ],
        [
          'the member leaves and joins again',
          async () => {
            const { consent } = (await boris.leave()).body;
            return async () => {
              const left = await boris.leave(consent);
              await joinAgain();
              return left;
            };
          },
          GONE,
        ],
        ['the list is completed', async () => () => anna.complete(supper), DONE],
        ['the list is deleted', async () => () => anna.deleteList(supper), GONE],
      ];
      it.each(QUEUED)('the save waits and %s first', async (name, ready, code) => {
        const press = await parsedStep();
        const change = await ready();
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const holder = h.db.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(HOLD_STEP);
            await tx.$executeRaw`SELECT 1 FROM families WHERE id = ${family} FOR UPDATE`;
            held.resolve();
            await release.promise;
          },
          { timeout: 30_000 }
        );
        await Promise.race([held.promise, holder]);
        const changing = change();
        let saving: Promise<Answer> | undefined;
        try {
          await h.waitForLocks(1);
          saving = boris.importText(supper, press);
          await h.waitForLocks(2);
        } finally {
          release.resolve();
          await holder;
        }
        expect(await changing).toMatchObject({ status: 200 });
        const answer = await saving;
        expect(await responses()).toEqual([null]);
        expectNoProposals(answer, code);
        await expectRepeatsRefused(press, name, code);
      });

      it('the save comes first and the completion waits for it', async () => {
        const press = await parsedStep();
        const [answer, completed] = await (async () => {
          const held = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const holder = h.db.$transaction(
            async (tx) => {
              await tx.$executeRawUnsafe(HOLD_STEP);
              held.resolve();
              await release.promise;
            },
            { timeout: 30_000 }
          );
          await Promise.race([held.promise, holder]);
          const running: Promise<Answer>[] = [];
          try {
            running.push(boris.importText(supper, press));
            await h.waitForLocks(1);
            running.push(anna.complete(supper));
            await h.waitForLocks(2);
          } finally {
            release.resolve();
            await holder;
          }
          return Promise.all(running);
        })();
        expect(completed.status).toBe(200);
        // Stored while the list was open; whether it was still open when shown is up to the race.
        expect(await responses()).toEqual([
          expect.objectContaining({ results: expect.anything() }),
        ]);
        if (JSON.stringify(answer.body).includes('Tarragon')) {
          expect(kinds(answer)).toEqual([['Тархун', 'new']]);
        } else {
          expectNoProposals(answer, DONE);
        }
        await expectRepeatsRefused(press, 'the list is completed', DONE);
      });

      it.each(CHANGES)('saved, not yet shown, and %s', async (name, change, code) => {
        const press = await parsedStep();
        const { prisma } = globalThis as unknown as { prisma: (typeof h)['db'] };
        const real = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
        let saved: unknown[] = [];
        // The save is the only transaction of such a repeat.
        const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (
          ...args: unknown[]
        ) => {
          const result = await real(...args);
          saved = await responses();
          await change();
          return result;
        }) as never);
        const answer = await boris.importText(supper, press);
        spy.mockRestore();
        expect(saved).toEqual([expect.objectContaining({ results: expect.anything() })]);
        expectNoProposals(answer, code);
        await expectRepeatsRefused(press, name, code);
      });

      it.each(CHANGES)('a repeat reads the stored answer while %s', async (name, change, code) => {
        const press = importing(text);
        expect(kinds(await boris.importText(supper, press))).toEqual([['Тархун', 'new']]);
        const answer = await whileHeld(
          'LOCK TABLE import_requests IN ACCESS EXCLUSIVE MODE',
          () => boris.importText(supper, press),
          change
        );
        expectNoProposals(answer, code);
        await expectRepeatsRefused(press, name, code);
      });

      it.each(CHANGES)('a repeat long after %s', async (name, change, code) => {
        const press = importing(text);
        const first = await boris.importText(supper, press);
        // While the list is open the stored answer is the answer.
        expect(await boris.importText(supper, press)).toEqual(first);
        await change();
        await expectRepeatsRefused(press, name, code);
      });
    });

    it('an answer that could not be saved is shown, and a repeat builds it again', async () => {
      const press = importing('Яблоко\nТархун');
      const first = await boris.importText(supper, press);
      await h.db.$executeRaw`UPDATE import_requests SET response = NULL`;
      const { prisma } = globalThis as unknown as { prisma: (typeof h)['db'] };
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const spy = vi
        .spyOn(prisma, '$transaction')
        .mockRejectedValueOnce(new Error('Connection terminated'));
      expect(await boris.importText(supper, press)).toEqual(first);
      expect(quiet).toHaveBeenCalledWith('Import step could not be saved');
      spy.mockRestore();
      quiet.mockRestore();
      expect((await steps()).map(({ response }) => response)).toEqual([null]);
      expect(await boris.importText(supper, press)).toEqual(first);
      expect((await steps()).map(({ response }) => response)).toEqual([first.body]);
      expect(provider.prompts).toHaveLength(1);
      expect(await itemsOf()).toHaveLength(2);
    });

    it('a repeat for a completed list keeps the new product and the offer of its picture', async () => {
      const { choices } = creating();
      provider.reply = async () =>
        JSON.stringify([{ line: 1, nameRu: 'Халва', nameEn: 'Halva', categoryName: 'Home' }]);
      const press = importing('Тархун\nХалва\nЯблоко', { choices });
      const { body: first } = await boris.importText(supper, press);
      expect(first.results).toMatchObject({
        added: [{ name: 'Tarragon soda' }, { id: 'apple' }],
        created: [{ name: 'Tarragon soda' }],
        unresolved: [{ text: 'Халва', kind: 'new' }],
        emojiOffer: { available: true },
      });
      await complete();
      const before = await h.stateOf();
      const { status, body } = await boris.importText(supper, press);
      expect(status).toBe(200);
      expect(body.message).toBe(first.message);
      expect(body.results).toEqual({
        ...first.results,
        unresolved: [expect.objectContaining({ line: 1, text: 'Халва', kind: 'unavailable' })],
      });
      expect(JSON.stringify(body)).not.toContain('Halva');
      expect(await h.stateOf()).toEqual(before);
    });

    it('no transaction is open while the AI answers', async () => {
      let open = -1;
      const reply = provider.reply;
      provider.reply = async () => {
        const [row] = await h.db.$queryRaw<{ open: number }[]>`
          SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`;
        open = row.open;
        return reply();
      };
      expect((await boris.importText(supper, importing('Тархун'))).status).toBe(200);
      expect(open).toBe(0);
    });

    it('no second request is paid after a refused one when the member has left', async () => {
      provider.reply = async () => {
        await leave(boris);
        // Surely not billed, so the service would ask once more.
        throw Object.assign(new Error('overloaded'), { status: 429 });
      };
      const answer = await boris.importText(supper, importing('Тархун'));
      expect(refusalOf(answer)).toEqual(GONE);
      expect(provider.prompts).toHaveLength(1);
      expect((await spending()).units).toEqual([['boris', 3]]);
    });
  });
});
