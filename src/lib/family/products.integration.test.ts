// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordTextProviderAttempt } from '@/lib/ai-pricing';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
} from '@/test/family-harness';
import { useDisposableDatabase } from '@/test/own-database';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

const fake = vi.hoisted(() => ({ analyze: vi.fn(), generate: vi.fn(), upload: vi.fn() }));
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);
// The two providers and the upload are fakes: nothing here is paid or leaves this computer.
vi.mock('@/lib/services/ai-products', () => ({ analyzeSmartProduct: fake.analyze }));
vi.mock('@/lib/services/emoji-assets', () => ({
  generateEmojiImage: fake.generate,
  uploadEmojiImage: fake.upload,
}));

const JAM = { nameRu: 'Варенье', nameEn: 'Jam', categoryId: 'home' };
const press = (draft = JAM, rejected: string[] = []) => ({
  productName: draft.nameRu,
  draft,
  confirmation: { name: draft.nameRu, rejected, draft },
});
/** The first press: the search found nothing and the person asks for a proposal. */
const ask = (name = JAM.nameRu, rejected: string[] = []) => ({
  productName: name,
  confirmation: { name, rejected },
});
const PICTURE = 'https://3kv5vvupx6.ufs.sh/f/family-jam.webp';

// AGE-2097, FR-10, FR-11, FR-12 and AC-8, on real PostgreSQL and through the real routes.
describe.skipIf(!url)('the products of a family', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let store: Map<string, string>;
  let family: string;
  let supper: string;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const carl = familyApi('carl');

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'http://redis.invalid');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'x');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await h?.db.$disconnect();
  });
  beforeEach(async () => {
    vi.stubEnv('FAMILY_LISTS_ENABLED', '1');
    store = new Map();
    // The shared store of the picture offers, in memory.
    vi.stubGlobal('fetch', async (address: string, init: { body: string }) => {
      if (address !== 'http://redis.invalid') throw new Error(`unexpected request ${address}`);
      const [command, key, value, ...rest] = JSON.parse(init.body) as string[];
      let result: unknown = null;
      if (command === 'MGET')
        result = [key, value, ...rest].filter(Boolean).map((k) => store.get(k) ?? null);
      if (command === 'GET') result = store.get(key) ?? null;
      if (command === 'DEL') result = Number(store.delete(key));
      if (command === 'SET') {
        const taken = store.has(key);
        const refused = (rest.includes('NX') && taken) || (rest.includes('XX') && !taken);
        if (!refused) store.set(key, value);
        result = refused ? null : 'OK';
      }
      return Response.json({ result });
    });
    fake.analyze.mockReset().mockImplementation(async () => ({
      result: { nameRu: JAM.nameRu, nameEn: JAM.nameEn, categoryName: 'Home', emoji: '' },
      promptVersion: 'test',
      model: 'fake',
    }));
    fake.generate.mockReset().mockImplementation(async () => ({ imageBuffer: Buffer.from('x') }));
    fake.upload.mockReset().mockImplementation(async () => ({ imageUrl: PICTURE }));
    await h.seedPeople();
    // The monthly budget is shared by all tests of one database.
    await h.db.$executeRaw`TRUNCATE TABLE family_removals`;
    await emptyPictureAccount(h.db);
    await acceptPictures(h.db);
    // anna and boris are one family, carl another one; anna has a private product too.
    family = await makeFamily('anna', 'boris');
    await makeFamily('carl');
    supper = await makeList('anna', 'Ужин', ['apple']);
    await h.db.product.create({
      data: {
        id: 'anna-own',
        name: 'Тайное печенье',
        nameEn: 'Secret cookies',
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: 'anna',
      },
    });
  });

  const products = () =>
    h.db.product.findMany({ where: { familyId: { not: null } }, orderBy: { id: 'asc' } });
  const made = async (who = anna, draft = JAM) => {
    const answer = await who.createProduct(supper, press(draft));
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return answer.body as { product: { id: string; name: string }; emojiOffer: { scope: string } };
  };
  const leave = async (who: ReturnType<typeof familyApi>) => {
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
  const found = async (who: ReturnType<typeof familyApi>, term: string) =>
    ((await who.search(term)).body.products as { id: string }[]).map(({ id }) => id);
  const ownSearch = (id: string, term: string) =>
    as(id, async () => {
      const { GET } = await import('@/app/api/search/route');
      const path = `/api/search?q=${encodeURIComponent(term)}&locale=ru`;
      return (await GET(request('GET', undefined, { path }))).text();
    });

  describe('creation', () => {
    it('proposes first, then makes one row of the family that every member finds', async () => {
      const proposal = await boris.createProduct(supper, ask());
      expect(proposal.status).toBe(409);
      expect(proposal.body).toMatchObject({
        code: 'PRODUCT_CONFIRMATION_REQUIRED',
        cards: [],
        draft: JAM,
      });
      expect(await products()).toEqual([]);

      const { product } = await made(boris);
      const [row, ...more] = await h.db.$queryRaw<Record<string, unknown>[]>`
        SELECT * FROM products WHERE "familyId" IS NOT NULL`;
      expect(more).toEqual([]);
      expect(row).toMatchObject({
        id: product.id,
        name: 'Варенье',
        nameEn: 'Jam',
        categoryId: 'home',
        familyId: family,
        isGlobal: false,
        createdById: null,
        emojiPending: true,
        imageUrl: null,
      });
      for (const who of [anna, boris]) expect(await found(who, 'варен')).toEqual([product.id]);
      expect(await found(carl, 'варен')).toEqual([]);
      for (const id of ['anna', 'boris', 'carl', 'admin']) {
        expect(await ownSearch(id, 'Варенье')).toBe('[]');
      }
      expect(fake.analyze).toHaveBeenCalledTimes(1);
      // The counter of private products and the journal belong to other actions.
      const { createdProductsCount } = await h.db.user.findUniqueOrThrow({
        where: { id: 'boris' },
      });
      expect(createdProductsCount).toBe(0);
      expect((await h.eventsOf(family)).map(({ type }) => type)).not.toContain('product_deleted');
      expect(JSON.stringify(product)).not.toContain(family);
    });

    it('is kept by no cache, as every answer of the family', async () => {
      const { POST } = await import('@/app/api/family/lists/[listId]/products/route');
      const params = Promise.resolve({ listId: supper });
      const answer = await as('anna', () => POST(request('POST', ask()), { params }));
      expect([answer.status, answer.headers.get('cache-control')]).toEqual([
        409,
        'private, no-store',
      ]);
    });

    it('takes the quota of the caller, and only for the call of the provider', async () => {
      await boris.createProduct(supper, ask());
      await made(boris);
      const units = await h.db.aiUsageCounter.findMany();
      expect(units).toMatchObject([{ userId: 'boris', count: 1 }]);
    });

    it('is a product of the family for a platform administrator too', async () => {
      const { body } = await anna.invite();
      const admin = familyApi('admin');
      expect((await admin.join(body.token)).status).toBe(200);
      const { product } = await made(admin);
      expect(await products()).toMatchObject([
        { id: product.id, isGlobal: false, createdById: null },
      ]);
      expect(await ownSearch('carl', 'Варенье')).toBe('[]');
    });

    it('meets the products of the family and of everybody, before the provider is asked', async () => {
      const { product } = await made();
      for (const [name, id] of [
        ['Варенье', product.id],
        ['Яблоко', 'apple'],
      ]) {
        const { status, body } = await boris.createProduct(supper, ask(name));
        expect([status, body.exists, body.product.id]).toEqual([200, true, id]);
      }
      expect(fake.analyze).not.toHaveBeenCalled();
    });

    it('never offers a private product, the own one included', async () => {
      fake.analyze.mockImplementation(async () => ({
        result: { nameRu: 'Тайное печенье', nameEn: 'Secret cookies', categoryName: 'Home' },
      }));
      for (const who of [anna, boris]) {
        expect(await found(who, 'Тайное печенье')).toEqual([]);
        const { status, body } = await who.createProduct(supper, ask('Тайное печенье'));
        expect([status, body.code, body.cards]).toEqual([409, 'PRODUCT_CONFIRMATION_REQUIRED', []]);
        expect(JSON.stringify(body)).not.toContain('anna-own');
      }
    });

    it('does not take a family from the request', async () => {
      const other = (await h.db.familyMember.findUniqueOrThrow({ where: { userId: 'carl' } }))
        .familyId;
      const { status } = await boris.createProduct(supper, { ...press(), familyId: other });
      expect(status).toBe(200);
      expect(await h.db.product.count({ where: { familyId: other } })).toBe(0);
      expect(await h.db.product.count({ where: { familyId: family } })).toBe(1);
    });

    it('gives one product to two members who create the same name at once', async () => {
      const [first, second] = await h.inOrder(
        'families',
        family,
        () => anna.createProduct(supper, press()),
        () => boris.createProduct(supper, press())
      );
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(await products()).toHaveLength(1);
      expect(first.body.exists).toBeUndefined();
      expect(second.body).toMatchObject({ exists: true, product: { id: first.body.product.id } });
    });

    it('lets two families have the same name', async () => {
      await made();
      const list = await makeList('carl', 'Свой', ['apple']);
      const answer = await carl.createProduct(list, press());
      expect([answer.status, answer.body.exists]).toEqual([200, undefined]);
      expect(await products()).toHaveLength(2);
    });
  });

  describe('a refusal of the target', () => {
    // Nothing is made anywhere: neither in the family nor as a private or a shared product.
    const refused = async (
      run: () => Promise<{ status: number; body: { code?: string } }>,
      status: number,
      code: string
    ) => {
      const before = await h.stateOf();
      const answer = await run();
      expect([answer.status, answer.body.code]).toEqual([status, code]);
      const after = await h.stateOf();
      expect(after.products).toEqual(before.products);
      expect(after.ai_usage_counters).toEqual(before.ai_usage_counters);
      expect(fake.analyze).not.toHaveBeenCalled();
    };

    it.each(['a stranger', 'a draft of another member', 'an unknown list', 'a personal list'])(
      'comes before the provider: %s',
      async (name) => {
        let list = supper;
        if (name === 'a draft of another member') {
          list = await makeList('boris', 'Черновик', ['apple'], { publish: false });
        } else if (name === 'an unknown list') list = 'unknown';
        else if (name === 'a personal list') {
          list = 'anna-list';
          await h.db.list.create({ data: { id: list, name: 'Мой', userId: 'anna' } });
        }
        const who = name === 'a stranger' ? carl : anna;
        await refused(() => who.createProduct(list, ask()), 404, 'FAMILY_NOT_FOUND');
        await refused(() => who.createProduct(list, press()), 404, 'FAMILY_NOT_FOUND');
      }
    );

    it('comes for a completed list', async () => {
      await anna.complete(supper);
      await refused(() => anna.createProduct(supper, ask()), 409, 'LIST_COMPLETED');
      await refused(() => anna.createProduct(supper, press()), 409, 'LIST_COMPLETED');
    });

    it('comes for a page of a former membership', async () => {
      const page = familyApi('boris', (await boris.family()).body.family.membership);
      await leave(boris);
      await joinAgain();
      await refused(() => page.createProduct(supper, ask()), 404, 'FAMILY_NOT_FOUND');
      await refused(() => page.createProduct(supper, press()), 404, 'FAMILY_NOT_FOUND');
    });
  });

  describe('a change while the AI answers', () => {
    const during = (change: () => Promise<unknown>) => {
      const answer = fake.analyze.getMockImplementation()!;
      fake.analyze.mockImplementationOnce(async () => {
        await change();
        return answer();
      });
    };
    it.each([
      ['the member leaves', () => leave(boris), 404, 'FAMILY_NOT_FOUND'],
      ['the member is removed', () => removeBoris(), 404, 'FAMILY_NOT_FOUND'],
      [
        'the member leaves and joins again',
        async () => {
          await leave(boris);
          await joinAgain();
        },
        404,
        'FAMILY_NOT_FOUND',
      ],
      ['the list is completed', () => anna.complete(supper), 409, 'LIST_COMPLETED'],
      ['the list is deleted', () => anna.deleteList(supper), 404, 'FAMILY_NOT_FOUND'],
    ] as const)('%s: no card, no draft, nothing made', async (_name, change, status, code) => {
      // A card of the family that the answer would show.
      const { product } = await made(anna, { ...JAM, nameRu: 'Повидло густое', nameEn: 'Butter' });
      const before = await products();
      during(change);
      const answer = await boris.createProduct(supper, ask('Повидло', [product.id]));
      expect([answer.status, answer.body.code]).toEqual([status, code]);
      expect(answer.body).not.toHaveProperty('cards');
      expect(answer.body).not.toHaveProperty('draft');
      expect(await products()).toEqual(before);
      expect(fake.analyze).toHaveBeenCalledTimes(1);
    });

    // The table the request waits for: the variants belong to the search, the categories are read
    // for the provider after it.
    it.each([
      ['during the first search: no card', 'product_variants', true],
      ['just before the paid call: nobody is asked', 'categories', false],
    ] as const)('the member leaves %s', async (_name, table, exists) => {
      if (exists) await made();
      const { consent } = (await boris.leave()).body;
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = h.db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const creating = boris.createProduct(supper, ask());
      await h.waitForLocks(1);
      expect((await boris.leave(consent)).status).toBe(200);
      release.resolve();
      await holder;
      const { status, body } = await creating;
      expect([status, body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
      expect(body).not.toHaveProperty('cards');
      expect(fake.analyze).not.toHaveBeenCalled();
    });

    it('is refused as well when the AI names no known category', async () => {
      fake.analyze.mockImplementation(async () => ({
        result: { nameRu: 'Повидло', nameEn: 'Marmalade', categoryName: 'Nowhere' },
      }));
      during(() => leave(boris));
      const answer = await boris.createProduct(supper, ask('Повидло'));
      expect([answer.status, answer.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
    });

    it('holds no lock and no transaction meanwhile', async () => {
      let open = -1;
      during(async () => {
        const [row] = await h.db.$queryRaw<{ open: number }[]>`
          SELECT count(*)::int AS open FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`;
        open = row.open;
      });
      expect((await boris.createProduct(supper, ask())).status).toBe(409);
      expect(open).toBe(0);
    });
  });

  describe('a change while the save waits for the lock', () => {
    it.each(['leaves', 'is removed'])('the member %s first: nothing is made', async (how) => {
      const ending = how === 'leaves' ? boris.leave : (c?: unknown) => anna.remove('boris', c);
      const { consent } = (await ending()).body;
      const [gone, save] = await h.inOrder(
        'families',
        family,
        () => ending(consent),
        () => boris.createProduct(supper, press())
      );
      expect([gone.status, save.status, save.body.code]).toEqual([200, 404, 'FAMILY_NOT_FOUND']);
      expect(await products()).toEqual([]);
      expect(await h.db.product.count({ where: { createdById: 'boris' } })).toBe(0);
    });

    it('the save first: the product stays with the family', async () => {
      const { consent } = (await boris.leave()).body;
      const [save, gone] = await h.inOrder(
        'families',
        family,
        () => boris.createProduct(supper, press()),
        () => boris.leave(consent)
      );
      expect([save.status, gone.status]).toEqual([200, 200]);
      expect(await found(anna, 'Варенье')).toEqual([save.body.product.id]);
      expect((await boris.search('Варенье')).status).toBe(404);
    });

    it('the list is completed first: nothing is made', async () => {
      const [done, save] = await h.inOrder(
        'families',
        family,
        () => anna.complete(supper),
        () => boris.createProduct(supper, press())
      );
      expect([done.status, save.status, save.body.code]).toEqual([200, 409, 'LIST_COMPLETED']);
      expect(await products()).toEqual([]);
    });
  });

  // The right to a paid call may end while the quota and the budget wait for the database. Every
  // change here happens then, or after the provider was asked, and never before.
  describe('the last moment before a paid call', () => {
    const spending = async () => ({
      units: (await h.db.aiUsageCounter.findMany()).map(({ userId, count }) => [userId, count]),
      budget: await h.db.$queryRaw<{ reserved: number; spent: number }[]>`
        SELECT "reservedMicroUsd"::int AS reserved, "spentMicroUsd"::int AS spent
        FROM ai_monthly_budgets`,
    });
    // The creator has used some of both already, so there are rows to hold and to compare.
    beforeEach(async () => {
      await h.db.$executeRaw`
        INSERT INTO ai_usage_counters ("userId", "windowStart", "count", "updatedAt")
        VALUES ('boris', date_trunc('day', now() AT TIME ZONE 'UTC'), 3, now())`;
      await h.db.$executeRaw`
        INSERT INTO ai_monthly_budgets ("monthStart", "reservedMicroUsd", "spentMicroUsd", "updatedAt")
        VALUES (date_trunc('month', now() AT TIME ZONE 'UTC'), 0, 1000, now())`;
    });
    const BEFORE = { units: [['boris', 3]], budget: [{ reserved: 0, spent: 1000 }] };

    // A picture call takes all it needs in one transaction, which begins with a lock of this table and
    // then holds the row of the person: a change of the membership comes before it or after it.
    const PICTURE_TAKING = 'the taking of a picture call';
    /** Holds what the reservation needs, and lets it go after `change`. */
    const whileReserving = async <T>(
      table: 'ai_monthly_budgets' | 'ai_usage_counters' | typeof PICTURE_TAKING,
      start: () => Promise<T>,
      change: () => Promise<unknown>
    ) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = h.db.$transaction(
        async (tx) => {
          if (table === PICTURE_TAKING) {
            await tx.$executeRaw`LOCK TABLE ai_monthly_budgets IN SHARE ROW EXCLUSIVE MODE`;
          } else {
            await tx.$queryRawUnsafe(`SELECT 1 FROM ${table} FOR UPDATE`);
          }
          held.resolve();
          await release.promise;
        },
        { timeout: 15_000 }
      );
      await held.promise;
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
    const attemptOf = (id: string) => `pending-emoji:attempt:${id}`;
    const painting = async () => {
      const { product, emojiOffer } = await made(boris);
      return { product, step: { scope: emojiOffer.scope, productId: product.id } };
    };
    const remove = async (id: string) => expect((await anna.deleteProduct(id)).status).toBe(200);
    const saveElsewhere = async (step: { scope: string; productId: string }) => {
      store.set(attemptOf(step.productId), PICTURE);
      expect((await boris.picture('PUT', step)).status).toBe(200);
    };
    const complete = async () => expect((await anna.complete(supper)).status).toBe(200);

    const ENDS: [string, () => Promise<unknown>][] = [
      ['leaves', () => leave(boris)],
      ['is removed', () => removeBoris()],
      [
        'leaves and joins again',
        async () => {
          await leave(boris);
          await joinAgain();
        },
      ],
    ];
    const LIST_ENDS: [string, () => Promise<unknown>, number, string][] = [
      ['has the list completed', complete, 409, 'LIST_COMPLETED'],
      ['has the list deleted', () => anna.deleteList(supper), 404, 'FAMILY_NOT_FOUND'],
    ];

    describe.each(['ai_monthly_budgets', 'ai_usage_counters'] as const)(
      'while %s is waited for',
      (table) => {
        it.each([
          ...ENDS.map(([name, change]) => [name, change, 404, 'FAMILY_NOT_FOUND'] as const),
          ...LIST_ENDS,
        ])('a text: the member %s', async (_name, change, status, code) => {
          const answer = await whileReserving(
            table,
            () => boris.createProduct(supper, ask()),
            change
          );
          expect([answer.status, answer.body.code]).toEqual([status, code]);
          expect(fake.analyze).not.toHaveBeenCalled();
          expect(await spending()).toEqual(BEFORE);
          expect(await products()).toEqual([]);
        });
      }
    );

    describe('while a picture call waits to be taken', () => {
      it.each(ENDS)('a picture: the creator %s', async (_name, change) => {
        const { product, step } = await painting();
        const answer = await whileReserving(
          PICTURE_TAKING,
          () => boris.picture('POST', step),
          change
        );
        expect([answer.status, answer.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
        expect(fake.generate).not.toHaveBeenCalled();
        expect(await spending()).toEqual(BEFORE);
        // The product still waits, and its one attempt was not used.
        expect(store.has(attemptOf(product.id))).toBe(false);
      });

      it.each(['deleted', 'given a picture in another tab'])(
        'a picture: the product is %s',
        async (how) => {
          const { product, step } = await painting();
          const answer = await whileReserving(
            PICTURE_TAKING,
            () => boris.picture('POST', step),
            () => (how === 'deleted' ? remove(product.id) : saveElsewhere(step))
          );
          expect(answer).toEqual({ status: 404, body: { error: expect.any(String) } });
          expect(fake.generate).not.toHaveBeenCalled();
          expect(await spending()).toEqual(BEFORE);
        }
      );
    });

    it('makes no call either when the accounting of the refusal fails', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await h.db.$executeRawUnsafe(`CREATE FUNCTION test_no_return() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no return'; END $$`);
      try {
        for (const [table, column] of [
          ['ai_usage_counters', 'count'],
          ['ai_monthly_budgets', 'reservedMicroUsd'],
        ]) {
          await h.db.$executeRawUnsafe(`CREATE TRIGGER test_no_return BEFORE UPDATE ON ${table}
            FOR EACH ROW WHEN (NEW."${column}" < OLD."${column}")
            EXECUTE FUNCTION test_no_return()`);
        }
        const answer = await whileReserving(
          'ai_usage_counters',
          () => boris.createProduct(supper, ask()),
          () => leave(boris)
        );
        expect([answer.status, answer.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
        expect(fake.analyze).not.toHaveBeenCalled();
        // Too much is kept rather than too little.
        const { units, budget } = await spending();
        expect(units).toEqual([['boris', 4]]);
        expect(budget[0].reserved).toBeGreaterThan(0);
        const said = log.mock.calls.map(([text]) => String(text));
        expect(said).toContain('Unused AI call: the daily unit was not returned:');
        expect(said).toContain('Monthly AI budget reconciliation failed:');
      } finally {
        await h.db.$executeRawUnsafe('DROP FUNCTION test_no_return() CASCADE');
        log.mockRestore();
      }
    });

    describe('after the provider was asked', () => {
      const charged = async () => {
        const { units, budget } = await spending();
        expect([units, budget[0].reserved]).toEqual([[['boris', 4]], 0]);
        expect(budget[0].spent).toBeGreaterThan(1000);
      };

      it.each([
        ...ENDS.map(([name, change]) => [name, change, 404, 'FAMILY_NOT_FOUND'] as const),
        ...LIST_ENDS,
      ])(
        'a text is paid once and not shown: the member %s',
        async (_name, change, status, code) => {
          const answer = fake.analyze.getMockImplementation()!;
          fake.analyze.mockImplementationOnce(async () => {
            await change();
            return answer();
          });
          const got = await boris.createProduct(supper, ask());
          expect([got.status, got.body.code]).toEqual([status, code]);
          expect(got.body).not.toHaveProperty('draft');
          expect(fake.analyze).toHaveBeenCalledTimes(1);
          await charged();
          expect(await products()).toEqual([]);
        }
      );

      it.each([
        ...ENDS.map(([name, change]) => [`the creator ${name}`, change] as const),
        ['the product is deleted', null] as const,
        ['the product is given a picture in another tab', null] as const,
      ])('a picture is paid once, not shown and not stored: %s', async (name, change) => {
        const { product, step } = await painting();
        fake.generate.mockImplementationOnce(async () => {
          if (change) await change();
          else if (name === 'the product is deleted') await remove(product.id);
          else await saveElsewhere(step);
          return { imageBuffer: Buffer.from('x') };
        });
        const { status, body } = await boris.picture('POST', step);
        expect([status, body.imageUrl]).toEqual([404, undefined]);
        expect(fake.generate).toHaveBeenCalledTimes(1);
        expect(fake.upload).not.toHaveBeenCalled();
        await charged();
      });

      it('no second request is paid after a failed one when the member has left', async () => {
        let requests = 0;
        // The service pauses after a failed request and asks before the next one.
        fake.analyze.mockImplementationOnce(
          async ({ beforeRetry }: { beforeRetry?: () => Promise<void> }) => {
            requests += 1;
            recordTextProviderAttempt({
              model: 'gemini-helium',
              promptChars: 100,
              promptBytes: 100,
              outcome: 'timeout',
            });
            await leave(boris);
            await beforeRetry?.();
            requests += 1;
          }
        );
        const { status, body } = await boris.createProduct(supper, ask());
        expect([status, body.code, requests]).toEqual([404, 'FAMILY_NOT_FOUND', 1]);
        // A failed text gives the unit back, as ever, and the month keeps a cautious estimate.
        const { units, budget } = await spending();
        expect([units, budget[0].reserved]).toEqual([[['boris', 3]], 0]);
        expect(budget[0].spent).toBeGreaterThan(1000);
      });
    });
  });

  // Every answer belongs to the membership that is present when it is given.
  describe('a change just before the answer', () => {
    /** Runs `change` once, after the first command to the shared store that has this text. */
    const afterCommand = (text: string, change: () => Promise<unknown>) => {
      const shared = globalThis.fetch;
      const seen = { done: false };
      vi.stubGlobal('fetch', async (...call: Parameters<typeof fetch>) => {
        const answer = await shared(...call);
        if (!seen.done && String(call[1]?.body).includes(text)) {
          seen.done = true;
          await change();
        }
        return answer;
      });
      return seen;
    };

    describe.each([
      ['a ready picture', 'MGET'],
      ['a picture just stored', 'KEEPTTL'],
    ])('%s', (_name, command) => {
      it.each(['the creator leaves', 'the product is deleted'])('is not told: %s', async (how) => {
        const { product, emojiOffer } = await made(boris);
        const step = { scope: emojiOffer.scope, productId: product.id };
        if (command === 'MGET') expect((await boris.picture('POST', step)).status).toBe(200);
        const seen = afterCommand(command, () =>
          how === 'the creator leaves' ? leave(boris) : anna.deleteProduct(product.id)
        );
        const { status, body } = await boris.picture('POST', step);
        expect([seen.done, status, body.imageUrl]).toEqual([true, 404, undefined]);
      });
    });

    it('a product made is not shown to a member who left, and stays with the family', async () => {
      const seen = afterCommand('"SET"', () => leave(boris));
      const { status, body } = await boris.createProduct(supper, press());
      expect([seen.done, status, body.code]).toEqual([true, 404, 'FAMILY_NOT_FOUND']);
      expect(body).not.toHaveProperty('product');
      expect(await products()).toMatchObject([{ name: 'Варенье', familyId: family }]);
    });

    it('a product made is no refusal because the list was completed meanwhile', async () => {
      const seen = afterCommand('"SET"', () => anna.complete(supper));
      const { status, body } = await boris.createProduct(supper, press());
      expect([seen.done, status, body.product.name]).toEqual([true, 200, 'Варенье']);
    });
  });

  it('shows a card to members only: not to an outsider and not to a former member', async () => {
    const { product } = await made();
    expect(await found(boris, 'Варенье')).toEqual([product.id]);
    const list = await makeList('carl', 'Свой', ['apple']);
    const before = await carl.createProduct(list, ask());
    expect([before.status, before.body.cards]).toEqual([409, []]);
    await leave(boris);
    expect((await boris.search('Варенье')).status).toBe(404);
    expect(await ownSearch('boris', 'Варенье')).toBe('[]');
    // In a family of his own the product of the former one is not there either.
    expect((await boris.create('Новая')).status).toBe(200);
    expect(await found(boris, 'Варенье')).toEqual([]);
  });

  it.each(['', ' and comes back'])(
    'answers a search with nothing when the member leaves%s while it runs',
    async (then) => {
      await made();
      const { consent } = (await boris.leave()).body;
      let release!: () => void;
      const held = Promise.withResolvers<void>();
      const holder = h.db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('LOCK TABLE product_variants IN ACCESS EXCLUSIVE MODE');
        held.resolve();
        await new Promise<void>((resolve) => (release = resolve));
      });
      await held.promise;
      const searching = boris.search('Варенье');
      await h.waitForLocks(1);
      expect((await boris.leave(consent)).status).toBe(200);
      // Another membership of the same family; the request named none.
      if (then) await joinAgain();
      release();
      await holder;
      const { status, body } = await searching;
      expect([status, body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
      expect(body).not.toHaveProperty('products');
    }
  );

  describe('the picture', () => {
    const own = (id: string, method: 'POST' | 'PUT', body: object) =>
      as(id, async () => {
        const route = await import('@/app/api/admin/products/pending-emoji/route');
        return (await route[method](request(method, body))).status;
      });
    const picture = async (id: string) =>
      (await h.db.product.findUniqueOrThrow({ where: { id } })).imageUrl;

    it('is made and saved by the creator and shown to the family', async () => {
      const { product, emojiOffer } = await made(boris);
      const step = { scope: emojiOffer.scope, productId: product.id };
      expect(await boris.picture('POST', step)).toEqual({
        status: 200,
        body: { imageUrl: PICTURE },
      });
      expect(await picture(product.id)).toBeNull();
      expect(await boris.picture('PUT', step)).toEqual({
        status: 200,
        body: { imageUrl: PICTURE },
      });
      expect(await picture(product.id)).toBe(PICTURE);
      expect((await anna.search('Варенье')).body.products[0].imageUrl).toBe(PICTURE);
      expect((await boris.picture('PUT', step)).status).toBe(404);
      expect(fake.generate).toHaveBeenCalledTimes(1);
      expect(await h.db.emojiLibraryItem.count()).toBe(0);
    });

    it('of an administrator does not enter the shared library, nor the queue', async () => {
      const { body } = await anna.invite();
      const admin = familyApi('admin');
      await admin.join(body.token);
      const { product, emojiOffer } = await made(admin);
      const step = { scope: emojiOffer.scope, productId: product.id };
      const queue = await as('admin', async () =>
        (await import('@/app/api/admin/products/pending-emoji/route')).GET(request('GET'))
      );
      expect(JSON.stringify((await queue.json()).products)).not.toContain(product.id);
      // The personal route does not know a scope of a family.
      expect(await own('admin', 'POST', step)).toBe(404);
      expect(fake.generate).not.toHaveBeenCalled();
      expect((await admin.picture('POST', step)).status).toBe(200);
      expect(await own('admin', 'PUT', step)).toBe(404);
      expect((await admin.picture('PUT', step)).status).toBe(200);
      expect(await h.db.emojiLibraryItem.count()).toBe(0);
    });

    it('is made by nobody else, and not from another scope', async () => {
      const { product, emojiOffer } = await made(boris);
      const step = { scope: emojiOffer.scope, productId: product.id };
      for (const who of [anna, carl]) expect((await who.picture('POST', step)).status).toBe(404);
      expect((await boris.picture('POST', { ...step, productId: 'apple' })).status).toBe(404);
      expect((await boris.picture('POST', { ...step, scope: 'x' })).status).toBe(404);
      expect(fake.generate).not.toHaveBeenCalled();
    });

    // An offer names only products of its creation. The write must not depend on that alone.
    it('reaches no product outside of the family, even when an offer names one', async () => {
      const { product: other } = (
        await carl.createProduct(await makeList('carl', 'Чай', ['apple']), press())
      ).body;
      const { emojiOffer } = await made(boris);
      const [key, record] = [...store].find(([name]) => name.endsWith(emojiOffer.scope))!;
      store.set(
        key,
        JSON.stringify({ ...JSON.parse(record), ids: ['anna-own', 'apple', other.id] })
      );
      await h.db.product.updateMany({
        where: { id: { in: ['anna-own', 'apple'] } },
        data: { emojiPending: true, imageUrl: null },
      });
      for (const productId of ['anna-own', 'apple', other.id]) {
        const step = { scope: emojiOffer.scope, productId };
        expect((await boris.picture('POST', step)).status, productId).toBe(404);
        store.set(`pending-emoji:attempt:${productId}`, PICTURE);
        expect((await boris.picture('PUT', step)).status, productId).toBe(404);
        expect(await picture(productId)).toBeNull();
      }
      expect(fake.generate).not.toHaveBeenCalled();
    });

    it('is not painted for a creator who leaves before the paid call', async () => {
      const { product, emojiOffer } = await made(boris);
      const shared = globalThis.fetch;
      let left = false;
      vi.stubGlobal('fetch', async (...call: Parameters<typeof fetch>) => {
        const answer = await shared(...call);
        if (!left && String(call[1]?.body).includes(emojiOffer.scope)) {
          left = true;
          await leave(boris);
        }
        return answer;
      });
      const step = { scope: emojiOffer.scope, productId: product.id };
      const { status, body } = await boris.picture('POST', step);
      expect([left, status, body.code]).toEqual([true, 404, 'FAMILY_NOT_FOUND']);
      expect(fake.generate).not.toHaveBeenCalled();
    });

    it('is refused to a member who left and came back', async () => {
      const { product, emojiOffer } = await made(boris);
      const step = { scope: emojiOffer.scope, productId: product.id };
      expect((await boris.picture('POST', step)).status).toBe(200);
      await leave(boris);
      const gone = await boris.picture('PUT', step);
      expect([gone.status, gone.body.code]).toEqual([404, 'FAMILY_NOT_FOUND']);
      await joinAgain();
      expect((await boris.picture('PUT', step)).status).toBe(404);
      expect(await picture(product.id)).toBeNull();
    });

    it.each(['leaves', 'is removed'])(
      'the creator %s while the AI paints: no answer, no upload, no write',
      async (how) => {
        const { product, emojiOffer } = await made(boris);
        const step = { scope: emojiOffer.scope, productId: product.id };
        fake.generate.mockImplementationOnce(async () => {
          await (how === 'leaves' ? leave(boris) : removeBoris());
          return { imageBuffer: Buffer.from('x') };
        });
        const { status, body } = await boris.picture('POST', step);
        expect([status, body.code, body.imageUrl]).toEqual([404, 'FAMILY_NOT_FOUND', undefined]);
        expect(fake.upload).not.toHaveBeenCalled();
        expect(await picture(product.id)).toBeNull();
      }
    );

    it('the creator leaves during the upload: the address is not told', async () => {
      const { product, emojiOffer } = await made(boris);
      fake.upload.mockImplementationOnce(async () => {
        await leave(boris);
        return { imageUrl: PICTURE };
      });
      const step = { scope: emojiOffer.scope, productId: product.id };
      const { status, body } = await boris.picture('POST', step);
      expect([status, body.imageUrl]).toEqual([404, undefined]);
    });

    it('the creator leaves while the save waits for the lock: nothing is written', async () => {
      const { product, emojiOffer } = await made(boris);
      const step = { scope: emojiOffer.scope, productId: product.id };
      await boris.picture('POST', step);
      const { consent } = (await boris.leave()).body;
      const [gone, save] = await h.inOrder(
        'families',
        family,
        () => boris.leave(consent),
        () => boris.picture('PUT', step)
      );
      expect([gone.status, save.status]).toEqual([200, 404]);
      expect(await picture(product.id)).toBeNull();
    });

    it('is not saved on a product that was deleted meanwhile', async () => {
      const { product, emojiOffer } = await made(boris);
      const step = { scope: emojiOffer.scope, productId: product.id };
      await boris.picture('POST', step);
      const [gone, save] = await h.inOrder(
        'families',
        family,
        () => anna.deleteProduct(product.id),
        () => boris.picture('PUT', step)
      );
      expect([gone.status, save.status]).toEqual([200, 404]);
    });
  });

  describe('deletion', () => {
    const marks = () => h.db.familyRemoval.findMany({ orderBy: { number: 'asc' } });
    const deletions = async () =>
      (await h.eventsOf(family)).filter(({ type }) => type === 'product_deleted');

    it('is allowed to any member and leaves the names, the mark and one event', async () => {
      const { product, emojiOffer } = await made(anna);
      const step = { scope: emojiOffer.scope, productId: product.id };
      await anna.picture('POST', step);
      await anna.picture('PUT', step);
      await anna.add(supper, { productId: product.id, note: 'банка' });
      expect((await boris.deleteProduct(product.id)).status).toBe(200);
      expect(await products()).toEqual([]);

      const { items } = (await anna.list(supper)).body.list;
      expect(items[1]).toMatchObject({
        note: 'банка',
        product: { name: 'Варенье', nameEn: 'Jam', imageUrl: null, category: null },
      });
      expect(await marks()).toMatchObject([
        {
          familyId: family,
          number: 1,
          reason: 'product_deleted',
          products: 1,
          items: 0,
          lists: 0,
          members: 0,
          events: 0,
          notifications: 0,
          familyEnded: false,
        },
      ]);
      expect(await deletions()).toMatchObject([
        {
          actorId: 'boris',
          productName: 'Варенье',
          productNameEn: 'Jam',
          productNameEs: null,
          listId: null,
        },
      ]);
      const [entry] = (await anna.journal()).body.entries;
      expect(entry).toMatchObject({
        type: 'product_deleted',
        actor: { id: 'boris', me: false },
        product: { name: 'Варенье', nameEn: 'Jam', nameEs: null },
      });
      for (const who of [anna, boris]) expect(await found(who, 'Варенье')).toEqual([]);
    });

    it('is refused without a trace for everything that is no product of the family', async () => {
      const { product } = await made(anna);
      const list = await makeList('carl', 'Свой', ['apple']);
      const { body } = await carl.createProduct(list, press());
      const before = await h.stateOf();
      const cases: [ReturnType<typeof familyApi>, string, string][] = [
        [boris, 'unknown', 'PRODUCT_NOT_FOUND'],
        [boris, 'apple', 'PRODUCT_NOT_FOUND'],
        [boris, 'anna-own', 'PRODUCT_NOT_FOUND'],
        [anna, 'anna-own', 'PRODUCT_NOT_FOUND'],
        [boris, body.product.id, 'PRODUCT_NOT_FOUND'],
        [carl, product.id, 'PRODUCT_NOT_FOUND'],
        [familyApi('dora'), product.id, 'FAMILY_NOT_FOUND'],
        [familyApi('admin'), product.id, 'FAMILY_NOT_FOUND'],
        [familyApi('boris', `${family}:1`), product.id, 'FAMILY_NOT_FOUND'],
      ];
      for (const [who, id, code] of cases) {
        const answer = await who.deleteProduct(id);
        expect([id, answer.status, answer.body.code]).toEqual([id, 404, code]);
      }
      expect(await h.stateOf()).toEqual(before);
    });

    it('of two members at once writes one mark and one event', async () => {
      const { product } = await made(anna);
      const [first, second] = await h.inOrder(
        'families',
        family,
        () => anna.deleteProduct(product.id),
        () => boris.deleteProduct(product.id)
      );
      expect([first.status, second.status, second.body.code]).toEqual([
        200,
        404,
        'PRODUCT_NOT_FOUND',
      ]);
      expect(await marks()).toHaveLength(1);
      expect(await deletions()).toHaveLength(1);
      expect((await boris.deleteProduct(product.id)).status).toBe(404);
      expect(await marks()).toHaveLength(1);
      expect(await deletions()).toHaveLength(1);
    });

    it('and an adding of the same product at once: the item keeps its names or is refused', async () => {
      const { product } = await made(anna);
      const remove = () => anna.deleteProduct(product.id);
      const add = () => boris.add(supper, { productId: product.id });
      const [added, removed] = await h.inOrder('families', family, add, remove);
      expect([added.status, removed.status]).toEqual([200, 200]);
      const { items } = (await anna.list(supper)).body.list;
      expect(items.at(-1).product).toMatchObject({ name: 'Варенье', imageUrl: null });

      const again = (await made(anna)).product.id;
      const late = await h.inOrder(
        'families',
        family,
        () => anna.deleteProduct(again),
        () => boris.add(supper, { productId: again })
      );
      expect(late.map(({ status }) => status)).toEqual([200, 404]);
    });

    it('a member who left first deletes nothing', async () => {
      const { product } = await made(anna);
      const { consent } = (await boris.leave()).body;
      const answers = await h.inOrder(
        'families',
        family,
        () => boris.leave(consent),
        () => boris.deleteProduct(product.id)
      );
      expect(answers.map(({ status }) => status)).toEqual([200, 404]);
      expect(await products()).toHaveLength(1);
      expect((await marks()).map(({ reason }) => reason)).toEqual(['left']);
    });
  });

  it('writes nothing while the switch is off (AC-12)', async () => {
    const { product, emojiOffer } = await made(boris);
    const step = { scope: emojiOffer.scope, productId: product.id };
    const before = await h.stateOf();
    vi.stubEnv('FAMILY_LISTS_ENABLED', '');
    for (const run of [
      () => boris.createProduct(supper, ask('Повидло')),
      () => boris.createProduct(supper, press({ ...JAM, nameRu: 'Повидло' })),
      () => boris.picture('POST', step),
      () => boris.picture('PUT', step),
      () => boris.deleteProduct(product.id),
    ]) {
      const { status, body } = await run();
      expect([status, body.code]).toEqual([503, 'FAMILY_OFF']);
    }
    expect(await h.stateOf()).toEqual(before);
    expect(fake.analyze).not.toHaveBeenCalled();
    expect(fake.generate).not.toHaveBeenCalled();
  });

  it('refuses a guest before anything else', async () => {
    const { POST } = await import('@/app/api/family/lists/[listId]/products/route');
    await h.db.user.update({ where: { id: 'boris' }, data: { isGuest: true } });
    const response = await as(
      'boris',
      () => POST(request('POST', ask()), { params: Promise.resolve({ listId: supper }) }),
      true
    );
    expect([response.status, (await response.json()).code]).toEqual([403, 'GUEST_ACCOUNT']);
    expect(fake.analyze).not.toHaveBeenCalled();
  });
});
