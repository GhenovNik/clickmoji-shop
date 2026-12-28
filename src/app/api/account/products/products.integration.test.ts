// @vitest-environment node
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { newImportRequestId } from '@/lib/import-request';
import {
  changedAnswerSchema,
  choiceAnswerSchema,
  deletedAnswerSchema,
  listAnswerSchema,
  savedAnswerSchema,
} from '@/lib/own-product-schema';
import { personalPicturePath } from '@/lib/personal-picture-path';
import {
  as,
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
  type State,
} from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';

// «My products» (AGE-2090): the real routes on a real PostgreSQL. Only the session, the AI providers
// and the store of the rate limit are faked. INTEGRATION_DATABASE_URL names a migrated database on
// this machine whose name ends in `_test`; it is only copied.

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
const ai = vi.hoisted(() => ({ calls: 0 }));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContent: async () => {
        ai.calls += 1;
        return { text: '[]' };
      },
    };
  },
}));
vi.mock('openai', () => ({
  default: class {
    constructor() {
      ai.calls += 1;
    }
  },
}));
// The limiter of the other routes, in memory with a fresh window for every test. A save of an own
// product does not ask it: it counts in the table own_product_saves.
const limits = vi.hoisted(() => ({ run: 0 }));
vi.mock('@/lib/auth-security', async (original) => {
  const real = await original<typeof import('@/lib/auth-security')>();
  return {
    ...real,
    checkRateLimit: (options: Parameters<typeof real.checkRateLimit>[0]) =>
      real.checkRateLimit({ ...options, key: `${limits.run}:${options.key}` }),
  };
});
const searches = vi.hoisted(() => ({ calls: 0, broken: false }));
vi.mock('@/lib/services/product-creation', async (original) => {
  const real = await original<typeof import('@/lib/services/product-creation')>();
  return {
    ...real,
    decideByName: (options: Parameters<typeof real.decideByName>[0]) => {
      searches.calls += 1;
      if (searches.broken) return Promise.reject(new Error('the search does not answer'));
      return real.decideByName(options);
    },
  };
});

type Answer = { status: number; body: any; cache?: string | null };
const PAUSE = 2090;
const TOKEN = 'a'.repeat(43);
const PICTURE = personalPicturePath(TOKEN);
const OLD = new Date('2026-01-02T03:04:05.000Z');

describe.skipIf(!url)('my products', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  let gate: pg.Client;

  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'local-only');
    gate = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await gate.connect();
    await gate.query(`CREATE FUNCTION zz_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(${PAUSE}); RETURN coalesce(NEW, OLD); END $$`);
    await gate.query(`CREATE FUNCTION zz_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'broken on purpose'; END $$`);
  }, 60_000);
  afterAll(() =>
    database.remove({ 'the gate': () => gate?.end(), 'the client': () => h?.db.$disconnect() })
  );

  const triggers: [name: string, table: string][] = [];
  const addTrigger = async (name: string, table: string, clause: string, fn: string) => {
    await gate.query(
      `CREATE ${clause} ON ${table} ${
        clause.startsWith('CONSTRAINT') ? 'DEFERRABLE INITIALLY DEFERRED ' : ''
      }FOR EACH ROW EXECUTE FUNCTION ${fn}()`
    );
    triggers.push([name, table]);
  };
  afterEach(async () => {
    await gate.query('SELECT pg_advisory_unlock_all()');
    for (const [name, table] of triggers.splice(0)) {
      await gate.query(`DROP TRIGGER ${name} ON ${table}`);
    }
  });

  /** Anna has two products: one with a personal picture and an own variant, one without both. */
  beforeEach(async () => {
    limits.run += 1;
    searches.calls = 0;
    searches.broken = false;
    ai.calls = 0;
    await h.seedPeople();
    await product('mine', 'Комб', {
      imageUrl: PICTURE,
      imageTextLocale: 'none',
      isCustom: true,
    });
    await product('bare', 'Арахис');
    await h.db.personalEmoji.create({
      data: { token: TOKEN, userId: 'anna', productId: 'mine', bytes: Buffer.from('png') },
    });
    await variant('own-variant', 'mine', 'Крупный', 'anna');
  });

  const product = (id: string, name: string, data: Record<string, unknown> = {}) =>
    h.db.product.create({
      data: {
        id,
        name,
        nameEn: name,
        emoji: '',
        categoryId: 'fruit',
        isGlobal: false,
        createdById: 'anna',
        updatedAt: OLD,
        ...data,
      },
    });
  const variant = (id: string, productId: string, name: string, createdById: string | null) =>
    h.db.productVariant.create({
      data: { id, productId, name, nameEn: name, emoji: '', createdById },
    });
  const rowOf = (id: string) => h.db.product.findUnique({ where: { id } });
  /** The counted saves of a person, as the table holds them. */
  const times = async (userId = 'anna') =>
    (await h.db.ownProductSaves.findUnique({ where: { userId } }))?.savedAt ?? [];
  const units = async (userId = 'anna') => (await times(userId)).length;
  /** Puts `count` earlier saves of Anna into the table: the given number of minutes ago. */
  const saved = (count: number, minutesAgo: number) =>
    gate.query(
      `INSERT INTO own_product_saves AS s ("userId", "savedAt")
       VALUES ('anna', array_fill(((now() AT TIME ZONE 'UTC') - make_interval(mins => $2))::timestamp(3),
         ARRAY[$1::int]))
       ON CONFLICT ("userId") DO UPDATE SET "savedAt" = s."savedAt" || EXCLUDED."savedAt"`,
      [count, minutesAgo]
    );
  const versionOf = async (id: string) => (await rowOf(id))!.updatedAt.toISOString();

  // ---- The routes ----
  const read = async (response: Response): Promise<Answer> => ({
    status: response.status,
    body: await response.json(),
    cache: response.headers.get('cache-control'),
  });
  const list = (id = 'anna', isGuest = false) =>
    as(
      id,
      async () => {
        const { GET } = await import('./route');
        return read(await GET(request('GET')));
      },
      isGuest
    );
  const patch = (
    productId: string,
    body: object,
    { id = 'anna', locale = 'en', isGuest = false } = {}
  ) =>
    as(
      id,
      async () => {
        const { PATCH } = await import('./[productId]/route');
        return read(
          await PATCH(request('PATCH', body, { headers: { 'accept-language': locale } }), {
            params: Promise.resolve({ productId }),
          })
        );
      },
      isGuest
    );
  const remove = (productId: string, id = 'anna', isGuest = false) =>
    as(
      id,
      async () => {
        const { DELETE } = await import('./[productId]/route');
        return read(await DELETE(request('DELETE'), { params: Promise.resolve({ productId }) }));
      },
      isGuest
    );
  /** A change of `mine` as a screen that has just read it sends it. */
  const change = async (body: object, options?: { locale?: string }, productId = 'mine') =>
    patch(productId, { updatedAt: await versionOf(productId), ...body }, options);

  const history = (id = 'anna') =>
    as(id, async () => {
      const { GET } = await import('@/app/api/history/route');
      return read(await GET(request('GET')));
    });
  const exported = (id = 'anna') =>
    as(id, async () => {
      const { GET } = await import('@/app/api/account/export/route');
      return read(await GET(request('GET')));
    });
  const search = (term: string) =>
    as('anna', async () => {
      const { GET } = await import('@/app/api/search/route');
      return read(await GET(request('GET', undefined, { path: `/api/search?q=${term}` })));
    });

  /** The rows that are not Anna's own: of other people, of families and of the shared catalogue. */
  async function others(state?: State) {
    const rows = state ?? (await h.stateOf());
    const mine = new Set(
      rows.lists.filter((row) => row.userId === 'anna').map((row) => row.id as string)
    );
    const myHistory = new Set(
      rows.list_histories.filter((row) => row.userId === 'anna').map((row) => row.id as string)
    );
    return {
      users: rows.users.filter((row) => row.id !== 'anna'),
      lists: rows.lists.filter((row) => row.userId !== 'anna'),
      items: rows.items.filter((row) => !mine.has(row.listId as string)),
      favorites: rows.favorites.filter((row) => row.userId !== 'anna'),
      variantFavorites: rows.variant_favorites.filter((row) => row.userId !== 'anna'),
      histories: rows.list_histories.filter((row) => row.userId !== 'anna'),
      historyItems: rows.list_history_items.filter(
        (row) => !myHistory.has(row.historyId as string)
      ),
      products: rows.products.filter(
        (row) => !['mine', 'bare'].includes(row.id as string) && row.createdById !== 'anna'
      ),
      variants: rows.product_variants.filter((row) => row.createdById !== 'anna'),
      personal: rows.personal_emojis.filter((row) => row.userId !== 'anna'),
      families: rows.families,
      members: rows.family_members,
      familyLists: rows.family_lists,
      familyItems: rows.family_items,
      familyEvents: rows.family_events,
    };
  }

  /** A list of a person with one item per entry. */
  const personalList = (
    id: string,
    userId: string,
    ...items: { productId: string; variantId?: string }[]
  ) =>
    h.db.list.create({
      data: { id, name: id, userId, items: { create: items } },
    });
  type HistoryRow = {
    id: string;
    productId: string | null;
    variantId?: string | null;
    variantName?: string;
  };
  const completed = (id: string, userId: string, rows: HistoryRow[]) =>
    h.db.listHistory.create({
      data: {
        id,
        listName: id,
        userId,
        items: {
          create: rows.map(({ variantName, ...row }) => ({
            ...row,
            productName: row.id,
            productEmoji: '',
            productImageUrl: PICTURE,
            imageTextLocale: 'none',
            localizedImages: { en: PICTURE },
            categoryName: 'Фрукты',
            addedAt: OLD,
            ...(variantName && {
              variantName,
              variantNameEn: `${variantName} en`,
              variantNameEs: `${variantName} es`,
              variantEmoji: '*',
            }),
          })),
        },
      },
    });

  describe('AC-1 the list', () => {
    it('gives my own products only, with the id of the account', async () => {
      await product('boris-own', 'Чужой', { createdById: 'boris' });
      await product('shared-mine', 'Общий мой', { isGlobal: true });
      await makeFamily('carl', 'dora');
      const { id: familyId } = (await h.db.family.findFirst())!;
      await h.familyProduct(familyId);
      const answer = await list();
      expect(answer.status).toBe(200);
      expect(answer.body.accountId).toBe('anna');
      expect(answer.body.products.map((one: { id: string }) => one.id).sort()).toEqual([
        'bare',
        'mine',
      ]);
      expect(answer.body.products.find((one: { id: string }) => one.id === 'mine')).toEqual({
        id: 'mine',
        name: 'Комб',
        nameEn: 'Комб',
        nameEs: null,
        categoryId: 'fruit',
        category: { id: 'fruit', name: 'Фрукты', nameEn: 'Fruit', nameEs: 'Fruta' },
        imageUrl: PICTURE,
        imageTextLocale: 'none',
        localizedImages: null,
        isCustom: true,
        updatedAt: OLD.toISOString(),
        hasPicture: true,
      });
    });

    it.each([
      [{}, false],
      [{ localizedImages: {} }, false],
      [{ localizedImages: { en: 'https://utfs.io/f/abc' } }, true],
      [{ imageUrlEn: 'https://utfs.io/f/abc' }, true],
      [{ imageTextLocale: 'ru' }, true],
      [{ isCustom: true }, true],
    ])(
      'tells whether %j is a picture, and never gives the former English one',
      async (data, has) => {
        await h.db.product.update({ where: { id: 'bare' }, data });
        const { body } = await list();
        const bare = body.products.find((one: { id: string }) => one.id === 'bare');
        expect(bare.hasPicture).toBe(has);
        expect(Object.keys(bare)).not.toContain('imageUrlEn');
        expect(Object.keys(bare)).not.toContain('createdById');
        expect(Object.keys(bare)).not.toContain('emoji');
      }
    );
  });

  describe('AC-2 a product that is not mine', () => {
    it('answers five kinds of ids with one 404 and changes nothing', async () => {
      await product('boris-own', 'Чужой', { createdById: 'boris' });
      await makeFamily('carl', 'dora');
      await h.familyProduct((await h.db.family.findFirst())!.id);
      const before = await h.stateOf();
      const ids = ['boris-own', 'apple', 'fam-jam', 'no such id!', 'nothing'];
      const answers: Answer[] = [];
      for (const id of ids) {
        answers.push(await patch(id, { updatedAt: OLD.toISOString(), name: 'Новое' }));
        answers.push(await remove(id));
      }
      expect(answers).toEqual(
        answers.map(() => ({
          status: 404,
          body: answers[0].body,
          cache: 'private, no-store',
        }))
      );
      expect(await h.stateOf()).toEqual(before);
      expect(await times()).toEqual([]);
    });
  });

  describe('AC-3 who may call', () => {
    const calls = () => [
      list(),
      patch('mine', { updatedAt: OLD.toISOString(), name: 'Новое' }),
      remove('mine'),
    ];

    it('answers 401 to the old session of a deleted account', async () => {
      await familyApi('anna').deleteAccount();
      for (const answer of await Promise.all(calls())) expect(answer.status).toBe(401);
    });

    it('answers a guest with GUEST_ACCOUNT and reads nothing of the body', async () => {
      await h.db.user.update({ where: { id: 'anna' }, data: { isGuest: true } });
      const answers = [
        await list('anna', true),
        await patch('mine', {}, { isGuest: true }),
        await remove('mine', 'anna', true),
      ];
      expect(answers.map(({ status, body }) => [status, body.code])).toEqual(
        answers.map(() => [403, 'GUEST_ACCOUNT'])
      );
    });

    it.each([
      {},
      { updatedAt: OLD.toISOString() },
      { name: 'Новое' },
      { updatedAt: 'yesterday', name: 'Новое' },
      { updatedAt: '2026-01-02T03:04:05Z', name: 'Новое' },
      { updatedAt: OLD.toISOString(), name: '' },
      { updatedAt: OLD.toISOString(), name: null },
      { updatedAt: OLD.toISOString(), name: 'а'.repeat(121) },
      { updatedAt: OLD.toISOString(), name: 'a\u0000b' },
      { updatedAt: OLD.toISOString(), categoryId: 'no spaces here' },
      { updatedAt: OLD.toISOString(), categoryId: 7 },
      { updatedAt: OLD.toISOString(), removeImage: false },
      { updatedAt: OLD.toISOString(), removeImage: 'true' },
    ])('refuses the body %j with 400, also for an id that is not mine', async (body) => {
      const answers = [await patch('mine', body), await patch('apple', body)];
      expect(answers.map(({ status }) => status)).toEqual([400, 400]);
      expect(await versionOf('mine')).toBe(OLD.toISOString());
    });

    it('refuses a body that is too large with 413', async () => {
      const answer = await patch('mine', { updatedAt: OLD.toISOString(), name: 'a'.repeat(9000) });
      expect(answer.status).toBe(413);
    });
  });

  describe('the answers pass the schema of the screen (AGE-2090, B3)', () => {
    const products = async () => listAnswerSchema.parse((await list()).body).products;

    it('of the list, for every kind of picture and name', async () => {
      await product('hidden', 'Скрытая', { imageUrlEn: PICTURE });
      await product('cleared', 'Без картинки', { localizedImages: {} });
      await product('spanish', 'С испанским', { nameEs: 'Con nombre' });
      await h.db.category.update({ where: { id: 'fruit' }, data: { nameEs: null } });
      const read = await products();
      expect(Object.fromEntries(read.map((one) => [one.id, one.hasPicture]))).toEqual({
        mine: true,
        hidden: true,
        bare: false,
        cleared: false,
        spanish: false,
      });
      expect(read.every((one) => one.category.nameEs === null)).toBe(true);
    });

    it('of a change, a repeat, a former version and a deletion', async () => {
      const saved = await change({ categoryId: 'home' });
      expect(savedAnswerSchema.safeParse(saved.body).error).toBeUndefined();
      const repeat = await change({ categoryId: 'home' });
      expect(savedAnswerSchema.safeParse(repeat.body).error).toBeUndefined();
      const former = await patch('mine', { updatedAt: OLD.toISOString(), categoryId: 'fruit' });
      expect(former.status).toBe(409);
      expect(changedAnswerSchema.safeParse(former.body).error).toBeUndefined();
      const cleared = await change({ removeImage: true });
      expect(savedAnswerSchema.safeParse(cleared.body).error).toBeUndefined();
      const gone = await remove('bare');
      expect(deletedAnswerSchema.safeParse(gone.body).error).toBeUndefined();
    });

    it('of the cards of a product and of a variant', async () => {
      const whole = await change({ name: 'Яблоко' });
      expect(choiceAnswerSchema.parse(whole.body).cards[0].matchedVariant).toBeNull();
      await h.db.productVariant.create({
        data: { id: 'sour', productId: 'apple', name: 'Антоновка', nameEn: 'Sour', emoji: '' },
      });
      const one = await change({ name: 'Антоновка' });
      expect(one.status).toBe(409);
      const cards = choiceAnswerSchema.parse(one.body).cards;
      expect(cards.map((card) => card.matchedVariant?.id)).toContain('sour');
      // The variant the screen names is a row of its own card (FR-16).
      for (const { matchedVariant, variants } of cards) {
        if (matchedVariant) expect(variants.map(({ id }) => id)).toContain(matchedVariant.id);
      }
    });
  });

  describe('AC-4 and AC-5 a new name', () => {
    it('is one in all languages, and is found; the history keeps the former one', async () => {
      await completed('done', 'anna', [{ id: 'row', productId: 'mine' }]);
      const answer = await change({ name: '  Комбуча \u00a0 домашняя ' });
      expect(answer.status).toBe(200);
      expect(await rowOf('mine')).toMatchObject({
        name: 'Комбуча домашняя',
        nameEn: 'Комбуча домашняя',
        nameEs: null,
        categoryId: 'fruit',
        imageUrl: PICTURE,
      });
      const { body } = await list();
      expect(body.products.find((one: { id: string }) => one.id === 'mine').name).toBe(
        'Комбуча домашняя'
      );
      const found = await search('Комбуча');
      expect(found.body.map((card: { id: string }) => card.id)).toContain('mine');
      expect((await history()).body[0].items[0].productName).toBe('row');
    });

    it('does not meet the product itself or its own variant', async () => {
      await h.db.productVariant.update({
        where: { id: 'own-variant' },
        data: { name: 'Комбуча', nameEn: 'Комбуча' },
      });
      expect(await change({ name: 'Комбуча' })).toMatchObject({ status: 200 });
    });

    it('is refused when another card has it, and no press rejects that', async () => {
      const taken = await change({ name: 'Яблоко' });
      expect(taken.status).toBe(409);
      expect(taken.body).toMatchObject({ code: 'PRODUCT_CHOICE_REQUIRED', canReject: false });
      expect(taken.body.cards.map((card: { id: string }) => card.id)).toEqual(['apple']);
      expect(taken.body.cards.map((card: { match: string }) => card.match)).toEqual(['exact']);
      const again = await change({
        name: 'Яблоко',
        confirmation: { name: 'Яблоко', rejected: ['apple'] },
      });
      expect(again.status).toBe(409);
      expect((await rowOf('mine'))!.name).toBe('Комб');
    });

    it('is offered the similar cards, and «keep my name» saves it', async () => {
      const asked = await change({ name: 'Яблок' });
      expect(asked.status).toBe(409);
      expect(asked.body).toMatchObject({ code: 'PRODUCT_CHOICE_REQUIRED', canReject: true });
      expect(asked.body.cards.map((card: { match: string }) => card.match)).not.toContain('exact');
      const rejected = asked.body.cards.map((card: { id: string }) => card.id);
      const kept = await change({
        name: 'Яблок',
        confirmation: { name: 'Яблок', rejected },
      });
      expect(kept.status).toBe(200);
      expect((await rowOf('mine'))!.name).toBe('Яблок');
    });

    it.each(['ru', 'en'])('drops the former Spanish name after a change in %s', async (locale) => {
      await h.db.product.update({ where: { id: 'mine' }, data: { nameEs: 'Té fermentado' } });
      expect(await change({ name: 'Чайный гриб' }, { locale })).toMatchObject({ status: 200 });
      expect((await rowOf('mine'))!.nameEs).toBeNull();
    });

    it('is the Spanish name too after a change in Spanish', async () => {
      expect(await change({ name: 'Kombucha casera' }, { locale: 'es' })).toMatchObject({
        status: 200,
      });
      expect((await rowOf('mine'))!.nameEs).toBe('Kombucha casera');
    });

    it('writes nothing when the search does not answer', async () => {
      await gate.query('ALTER TABLE product_variants RENAME COLUMN "nameEs" TO "gone"');
      try {
        const answer = await change({ name: 'Новое' });
        expect(answer.status).toBe(503);
        expect(answer.body.code).toBe('PRODUCT_SEARCH_FAILED');
        expect((await rowOf('mine'))!.name).toBe('Комб');
      } finally {
        await gate.query('ALTER TABLE product_variants RENAME COLUMN "gone" TO "nameEs"');
      }
    });
  });

  describe('AC-6 a new category', () => {
    it('changes no name and searches nothing', async () => {
      await h.db.product.update({ where: { id: 'mine' }, data: { nameEs: 'Té' } });
      const answer = await change({ categoryId: 'home' });
      expect(answer.status).toBe(200);
      expect(answer.body.product.category.id).toBe('home');
      expect(await rowOf('mine')).toMatchObject({
        name: 'Комб',
        nameEn: 'Комб',
        nameEs: 'Té',
        categoryId: 'home',
      });
      expect(searches.calls).toBe(0);
    });

    it('is refused with 400 when there is no such category', async () => {
      const before = await h.stateOf();
      expect(await change({ categoryId: 'nothing' })).toMatchObject({ status: 400 });
      expect(await h.stateOf()).toEqual(before);
    });
  });

  describe('AC-7 and AC-15 the removal of the picture', () => {
    const CLEARED = {
      imageUrl: null,
      imageUrlEn: null,
      localizedImages: null,
      imageTextLocale: null,
      isCustom: false,
      emojiPending: true,
    };

    it('clears every field and the personal picture, and a repeat writes nothing', async () => {
      const counters = async () => {
        const state = await h.stateOf();
        return [
          state.users.map((user) => user.createdProductsCount),
          state.ai_usage_counters,
          state.ai_monthly_budgets,
          state.personal_emoji_attempts,
          state.image_ai_calls,
        ];
      };
      const before = await counters();
      const first = await change({ removeImage: true });
      expect(first.status).toBe(200);
      expect(first.body.product.hasPicture).toBe(false);
      expect(await rowOf('mine')).toMatchObject(CLEARED);
      expect(await h.db.personalEmoji.count()).toBe(0);
      const version = await versionOf('mine');
      const again = await patch('mine', { updatedAt: OLD.toISOString(), removeImage: true });
      expect(again.status).toBe(200);
      expect(await versionOf('mine')).toBe(version);
      expect(await units()).toBe(1);
      expect(await counters()).toEqual(before);
      expect(ai.calls).toBe(0);
    });

    it('takes a product with an empty address and a picture in the dictionary', async () => {
      await h.db.product.update({
        where: { id: 'bare' },
        data: { localizedImages: { en: 'https://utfs.io/f/abc' } },
      });
      expect(await change({ removeImage: true }, undefined, 'bare')).toMatchObject({ status: 200 });
      expect(await rowOf('bare')).toMatchObject(CLEARED);
    });

    it('brings everything back when a write of its transaction fails', async () => {
      await addTrigger('zz_broken', 'products', 'TRIGGER zz_broken BEFORE UPDATE', 'zz_fail');
      const before = await h.stateOf();
      expect(await change({ removeImage: true })).toMatchObject({ status: 500 });
      expect(await h.stateOf()).toEqual(before);
    });
  });

  describe('AC-8 and AC-9 a deletion without other people', () => {
    it('removes my rows, keeps my history and no row of another person changes', async () => {
      await h.db.list.create({ data: { id: 'boris-list', name: 'b', userId: 'boris' } });
      await h.db.item.create({ data: { listId: 'boris-list', productId: 'apple' } });
      await h.db.favorite.create({ data: { userId: 'boris', productId: 'apple' } });
      await h.db.variantFavorite.create({ data: { userId: 'boris', variantId: 'gala' } });
      await completed('theirs', 'boris', [{ id: 'their-row', productId: 'apple' }]);
      await makeFamily('carl', 'dora');
      await makeList('carl', 'Семейный', ['apple']);

      await personalList('my-list', 'anna', { productId: 'mine' }, { productId: 'apple' });
      await h.db.favorite.create({ data: { userId: 'anna', productId: 'mine' } });
      await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'own-variant' } });
      await completed('done', 'anna', [
        { id: 'row', productId: 'mine', variantId: 'own-variant', variantName: 'Крупный' },
      ]);
      const before = await others();

      expect(await remove('mine')).toMatchObject({ status: 200, body: { success: true } });
      expect(await others()).toEqual(before);
      const state = await h.stateOf();
      expect(state.products.map((row) => row.id)).not.toContain('mine');
      expect(state.product_variants.map((row) => row.id)).not.toContain('own-variant');
      expect(state.personal_emojis).toEqual([]);
      expect(state.items.filter((row) => row.listId === 'my-list')).toHaveLength(1);
      expect(state.favorites.filter((row) => row.userId === 'anna')).toEqual([]);
      expect(state.variant_favorites.filter((row) => row.userId === 'anna')).toEqual([]);

      const [list] = (await history()).body;
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({
        productName: 'row',
        variantName: 'Крупный',
        productId: null,
        variantId: null,
        productImageUrl: null,
        localizedImages: null,
        imageTextLocale: null,
        productPicture: null,
        variantPicture: null,
      });
      expect(list.items[0]).not.toHaveProperty('productWasOwn');
      expect(list.items[0]).not.toHaveProperty('variantWasVisible');
      const file = (await exported()).body;
      expect(file.history[0].items[0].variantName).toBe('Крупный');
      expect(JSON.stringify(file.history)).not.toContain('personal-emoji');
      expect(JSON.stringify(file)).not.toMatch(/productWasOwn|variantWasVisible/);

      // «Buy again» skips the row.
      const again = await as('anna', async () => {
        const { POST } = await import('@/app/api/history/[historyId]/restore/route');
        return read(
          await POST(request('POST', {}), { params: Promise.resolve({ historyId: 'done' }) })
        );
      });
      expect(again.body).toMatchObject({ createdCount: 0, skippedCount: 1 });
    });

    it('brings everything back when a write of its transaction fails', async () => {
      await personalList('my-list', 'anna', { productId: 'mine' });
      await completed('done', 'anna', [{ id: 'row', productId: 'mine' }]);
      await addTrigger('zz_broken', 'products', 'TRIGGER zz_broken AFTER DELETE', 'zz_fail');
      const before = await h.stateOf();
      expect(await remove('mine')).toMatchObject({ status: 500 });
      expect(await h.stateOf()).toEqual(before);
    });
  });

  describe('AC-10 history and export agree after detaching a product in both branches', () => {
    const VARIANT_FIELDS = ['variantName', 'variantNameEn', 'variantNameEs', 'variantEmoji'];
    type Row = Record<string, unknown> & { id: string };
    const rowsOf = (body: any) =>
      Object.fromEntries(
        (body as { items: Row[] }[]).flatMap((entry) => entry.items).map((row) => [row.id, row])
      ) as Record<string, Row>;

    async function seed() {
      await product('second', 'Другой мой');
      await variant('second-variant', 'second', 'Второй', 'anna');
      await variant('hidden-variant', 'mine', 'Тайный', 'boris');
      await variant('earlier', 'mine', 'Чужой', 'boris');
      await completed('done', 'anna', [
        // A former row without a product, with a visible variant of this product and without one.
        { id: 'empty-visible', productId: null, variantId: 'own-variant', variantName: 'Крупный' },
        { id: 'empty-bare', productId: null, variantName: 'Старый' },
        // This product with its own variant, and with a variant that was gone before.
        { id: 'mine-own', productId: 'mine', variantId: 'own-variant', variantName: 'Крупный' },
        { id: 'mine-gone', productId: 'mine', variantId: 'earlier', variantName: 'Чужой' },
        // This product with the variant of another one, another one with a variant of this.
        {
          id: 'mine-crossed',
          productId: 'mine',
          variantId: 'second-variant',
          variantName: 'Второй',
        },
        {
          id: 'other-crossed',
          productId: 'second',
          variantId: 'own-variant',
          variantName: 'Крупный',
        },
        {
          id: 'other-global',
          productId: 'apple',
          variantId: 'own-variant',
          variantName: 'Крупный',
        },
        // A variant of another person that I must not see.
        {
          id: 'mine-hidden',
          productId: 'mine',
          variantId: 'hidden-variant',
          variantName: 'Тайный',
        },
      ]);
      // SET NULL leaves the name in storage before the product is removed.
      await h.db.productVariant.delete({ where: { id: 'earlier' } });
    }

    it.each(['deleted', 'kept'] as const)('%s', async (branch) => {
      await seed();
      // A variant of another person alone keeps the product. So the deleted branch has no hidden
      // variant: there this one is a shared variant.
      if (branch === 'deleted') {
        await h.db.productVariant.update({
          where: { id: 'hidden-variant' },
          data: { createdById: null },
        });
      }
      const shownBefore = rowsOf((await history()).body);
      const exportBefore = rowsOf((await exported()).body.history);

      expect(await remove('mine')).toMatchObject({ status: 200 });
      expect((await rowOf('mine')) === null).toBe(branch === 'deleted');

      const shownAfter = rowsOf((await history()).body);
      const exportAfter = rowsOf((await exported()).body.history);
      expect(Object.keys(shownAfter).sort()).toEqual(Object.keys(shownBefore).sort());
      expect(Object.keys(exportAfter).sort()).toEqual(Object.keys(exportBefore).sort());
      for (const [before, after] of [
        [shownBefore, shownAfter],
        [exportBefore, exportAfter],
      ]) {
        for (const name of Object.keys(before)) {
          for (const field of VARIANT_FIELDS) {
            expect(after[name][field] ?? null, `${name}.${field}`).toEqual(
              before[name][field] ?? null
            );
          }
          expect(after[name]).not.toHaveProperty('productWasOwn');
          expect(after[name]).not.toHaveProperty('variantWasVisible');
        }
      }
      for (const rows of [shownAfter, exportAfter]) {
        for (const name of ['mine-own', 'mine-gone']) {
          expect(rows[name]).toMatchObject({ productName: name, variantId: null });
        }
        expect(rows['mine-own'].variantName).toBe('Крупный');
        expect(rows['mine-gone'].variantName).toBeNull();
        expect(rows['empty-visible'].variantName).toBe('Крупный');
      }
      // Only the links visible at this deletion earn the proof, including a shared variant.
      const verified = await h.db.listHistoryItem.findMany({
        where: { variantWasVisible: true },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      expect(verified.map(({ id }) => id)).toEqual(
        branch === 'deleted'
          ? ['empty-visible', 'mine-hidden', 'mine-own']
          : ['empty-visible', 'mine-own']
      );
      // Both names remain in storage, even though the earlier one must stay hidden.
      expect(
        await h.db.listHistoryItem.findMany({
          where: { id: { in: ['mine-own', 'mine-gone'] } },
          select: { id: true, variantName: true, productWasOwn: true },
          orderBy: { id: 'asc' },
        })
      ).toEqual([
        { id: 'mine-gone', variantName: 'Чужой', productWasOwn: true },
        { id: 'mine-own', variantName: 'Крупный', productWasOwn: true },
      ]);
      for (const name of ['mine-own', 'mine-gone', 'mine-crossed', 'mine-hidden']) {
        expect(shownAfter[name]).toMatchObject({ productId: null, productImageUrl: null });
        expect(exportAfter[name]).toMatchObject({ productImageUrl: null, localizedImages: null });
      }
      expect(shownAfter['other-crossed']).toMatchObject({ productId: 'second', variantId: null });
      expect(exportAfter['other-crossed'].productImageUrl).toBe(
        exportBefore['other-crossed'].productImageUrl
      );
      // The rows survive without a name or picture; the stored snapshots are untouched.
      for (const name of ['empty-visible', 'empty-bare']) {
        for (const rows of [shownAfter, exportAfter]) {
          expect(rows[name]).toMatchObject({ productName: '—', productImageUrl: null });
        }
      }
      const stored = await h.db.listHistoryItem.findMany({
        where: { productName: { startsWith: 'empty' } },
      });
      expect(stored.map((row) => [row.productWasOwn, row.productImageUrl])).toEqual([
        [false, PICTURE],
        [false, PICTURE],
      ]);
    });
  });

  describe('AC-11 a deletion that others stand in the way of', () => {
    const KINDS: [string, () => Promise<unknown>][] = [
      ['a list', () => personalList('theirs', 'boris', { productId: 'mine' })],
      [
        'a list, through a variant',
        () => personalList('theirs', 'boris', { productId: 'apple', variantId: 'own-variant' }),
      ],
      ['a favorite', () => h.db.favorite.create({ data: { userId: 'boris', productId: 'mine' } })],
      [
        'a starred variant',
        () => h.db.variantFavorite.create({ data: { userId: 'boris', variantId: 'own-variant' } }),
      ],
      ['a history', () => completed('theirs', 'boris', [{ id: 'their-row', productId: 'mine' }])],
      [
        'a history, through a variant',
        () =>
          completed('theirs', 'boris', [
            { id: 'their-row', productId: 'apple', variantId: 'own-variant' },
          ]),
      ],
      ['a family row', () => familyRow({ productId: 'mine' })],
      ['a family row, through a variant', () => familyRow({ variantId: 'own-variant' })],
      ['a variant of another person', () => variant('theirs', 'mine', 'Чужой', 'boris')],
    ];
    async function familyRow(data: { productId?: string; variantId?: string }) {
      await makeFamily('carl', 'dora');
      const listId = await makeList('carl', 'Семейный', ['apple']);
      await h.db.familyItem.updateMany({ where: { listId }, data });
    }

    it.each(KINDS)('%s', async (_kind, seed) => {
      await seed();
      await product('second', 'Другой мой');
      await personalList(
        'my-list',
        'anna',
        { productId: 'mine' },
        { productId: 'second', variantId: 'own-variant' }
      );
      await h.db.favorite.create({ data: { userId: 'anna', productId: 'mine' } });
      await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'own-variant' } });
      const before = await others();

      expect(await remove('mine')).toMatchObject({ status: 200 });
      expect(await others()).toEqual(before);
      expect(await rowOf('mine')).toMatchObject({
        createdById: null,
        imageUrl: null,
        isCustom: false,
        emojiPending: true,
      });
      expect(await h.db.personalEmoji.count()).toBe(0);
      expect((await list()).body.products.map((one: { id: string }) => one.id)).toEqual(
        expect.not.arrayContaining(['mine'])
      );
      const items = await h.db.item.findMany({ where: { listId: 'my-list' } });
      expect(items.map((item) => item.productId)).toEqual(['second']);
      expect(await h.db.favorite.count({ where: { userId: 'anna' } })).toBe(0);
      expect(await h.db.variantFavorite.count({ where: { userId: 'anna' } })).toBe(0);
    });

    it('keeps a picture that is not personal', async () => {
      const picture = 'https://utfs.io/f/abc';
      await h.db.product.update({
        where: { id: 'bare' },
        data: { imageUrl: picture, isCustom: true },
      });
      await h.db.favorite.create({ data: { userId: 'boris', productId: 'bare' } });
      expect(await remove('bare')).toMatchObject({ status: 200 });
      expect(await rowOf('bare')).toMatchObject({ createdById: null, imageUrl: picture });
    });
  });

  describe('AC-12 and AC-13 versions, repeats and the limit', () => {
    /** The PATCH as it is, with its headers. */
    const answerOf = async (body: object, productId = 'mine') =>
      as('anna', async () => {
        const { PATCH } = await import('./[productId]/route');
        return PATCH(request('PATCH', body), { params: Promise.resolve({ productId }) });
      });

    it('refuses a change of a former version with the present product', async () => {
      const seen = await versionOf('mine');
      expect(await change({ name: 'Первое' })).toMatchObject({ status: 200 });
      const second = await patch('mine', { updatedAt: seen, categoryId: 'home' });
      expect(second.status).toBe(409);
      expect(second.body).toMatchObject({
        code: 'PRODUCT_CHANGED',
        accountId: 'anna',
        product: { id: 'mine', name: 'Первое' },
      });
      expect((await rowOf('mine'))!.categoryId).toBe('fruit');
      expect(await units()).toBe(1);
    });

    it('answers a repeat with success, writes nothing and spends nothing', async () => {
      const seen = await versionOf('mine');
      const body = { updatedAt: seen, name: 'Первое', categoryId: 'home' };
      expect(await patch('mine', body)).toMatchObject({ status: 200 });
      const version = await versionOf('mine');
      expect(await patch('mine', body)).toMatchObject({ status: 200 });
      expect(await versionOf('mine')).toBe(version);
      expect(await units()).toBe(1);
    });

    it('gives a later version than the former one, also inside one millisecond', async () => {
      const later = new Date(Date.now() + 60_000);
      await h.db.product.update({ where: { id: 'mine' }, data: { updatedAt: later } });
      expect(await change({ categoryId: 'home' })).toMatchObject({ status: 200 });
      expect((await rowOf('mine'))!.updatedAt.getTime()).toBe(later.getTime() + 1);
    });

    it.each([
      ['the name', { name: 'Другое' }],
      ['the category', { categoryId: 'home' }],
      ['the picture', { removeImage: true }],
    ])('takes one unit for a change of %s, at the time of now in UTC', async (_field, body) => {
      await saved(5, 30);
      expect(await change(body)).toMatchObject({ status: 200 });
      const all = await times();
      expect(all).toHaveLength(6);
      expect(Math.abs(all[5].getTime() - Date.now())).toBeLessThan(10_000);
    });

    it('takes no unit for a read or a deletion', async () => {
      await saved(5, 30);
      const before = await times();
      expect(await list()).toMatchObject({ status: 200 });
      expect(await remove('bare')).toMatchObject({ status: 200 });
      expect(await times()).toEqual(before);
    });

    it('passes the 60th save of an hour and refuses the 61st with the time of the oldest', async () => {
      await saved(59, 50);
      expect(await change({ categoryId: 'home' })).toMatchObject({ status: 200 });
      expect(await units()).toBe(60);
      const before = await h.stateOf();
      const refused = await answerOf({ updatedAt: await versionOf('mine'), categoryId: 'fruit' });
      expect(refused.status).toBe(429);
      // The oldest one leaves the hour in ten minutes.
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(590);
      expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(600);
      expect(refused.headers.get('cache-control')).toBe('private, no-store');
      expect(await h.stateOf()).toEqual(before);
      // A repeat without a change still succeeds, and counts nothing.
      expect(await change({ categoryId: 'home' })).toMatchObject({ status: 200 });
      expect(await change({ removeImage: true })).toMatchObject({ status: 429 });
      expect(await h.stateOf()).toEqual(before);
    });

    it('refuses the 61st change of an hour with 429 and keeps the row; a repeat still succeeds', async () => {
      for (let turn = 1; turn <= 60; turn += 1) {
        const answer = await change({ categoryId: turn % 2 ? 'home' : 'fruit' });
        expect(answer.status).toBe(200);
      }
      const before = await h.stateOf();
      const version = await versionOf('mine');
      const refused = await answerOf({ updatedAt: version, categoryId: 'home' });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(3000);
      expect(await h.stateOf()).toEqual(before);
      expect(await change({ categoryId: 'fruit' })).toMatchObject({ status: 200 });
      expect(await change({ removeImage: true })).toMatchObject({ status: 429 });
      expect(await h.stateOf()).toEqual(before);
    }, 60_000);

    it('passes again once the oldest save left the hour, and drops the old times', async () => {
      await saved(20, 61);
      await saved(40, 30);
      expect(await change({ categoryId: 'home' })).toMatchObject({ status: 200 });
      expect(await units()).toBe(41);
    });

    it('takes no unit for a refusal before the count', async () => {
      await saved(3, 30);
      const before = await times();
      const refused: [number, Promise<Answer> | (() => Promise<Answer>)][] = [
        [400, () => change({ categoryId: 'nothing' })],
        [400, () => patch('mine', { updatedAt: 'soon', categoryId: 'home' })],
        [404, () => patch('apple', { updatedAt: OLD.toISOString(), categoryId: 'home' })],
        [409, () => patch('mine', { updatedAt: new Date(0).toISOString(), categoryId: 'home' })],
        [409, () => change({ name: 'Яблоко' })],
      ];
      for (const [status, ask] of refused) {
        expect(await (ask as () => Promise<Answer>)()).toMatchObject({ status });
      }
      searches.broken = true;
      expect(await change({ name: 'Другое' })).toMatchObject({
        status: 503,
        body: { code: 'PRODUCT_SEARCH_FAILED' },
      });
      expect(await times()).toEqual(before);
    });

    /** Refuses what it is put on with this SQLSTATE, the first `failures` times. */
    async function refusing(clause: string, table: string, sqlstate: string, failures = 1_000_000) {
      await gate.query(`DROP SEQUENCE IF EXISTS zz_tries; CREATE SEQUENCE zz_tries`);
      await gate.query(`CREATE OR REPLACE FUNCTION zz_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('zz_tries') <= ${failures} THEN
            RAISE EXCEPTION 'refused on purpose' USING ERRCODE = '${sqlstate}';
          END IF;
          RETURN coalesce(NEW, OLD);
        END $$`);
      await addTrigger('zz_refuse', table, clause, 'zz_refuse');
    }

    it.each([
      ['the insert of the count is refused', 'TRIGGER zz_refuse BEFORE INSERT OR UPDATE', 'P0001'],
      [
        'the commit fails for a reason nobody knows',
        'CONSTRAINT TRIGGER zz_refuse AFTER INSERT OR UPDATE',
        'P0001',
      ],
    ])('keeps row and count and answers no success when %s', async (_name, clause, sqlstate) => {
      await saved(3, 30);
      await refusing(clause, 'own_product_saves', sqlstate);
      const before = await h.stateOf();
      const answer = await change({ categoryId: 'home' });
      expect(answer.status).toBe(500);
      expect(answer.body).not.toHaveProperty('code');
      expect(await h.stateOf()).toEqual(before);
    });

    // A rollback after the count is known: busy, never «nobody knows», and it may run again.
    it.each([
      [
        'a deadlock at the commit',
        'CONSTRAINT TRIGGER zz_refuse AFTER UPDATE',
        'products',
        '40P01',
      ],
      [
        'a lock refusal at the count',
        'TRIGGER zz_refuse BEFORE INSERT OR UPDATE',
        'own_product_saves',
        '55P03',
      ],
    ])(
      'answers busy and counts nothing after %s, three times',
      async (_name, clause, table, state) => {
        await saved(3, 30);
        await refusing(clause, table, state);
        const before = await h.stateOf();
        expect(await change({ categoryId: 'home' })).toMatchObject({
          status: 503,
          body: { code: 'PRODUCT_BUSY' },
        });
        expect(await h.stateOf()).toEqual(before);
        const { rows } = await gate.query('SELECT last_value FROM zz_tries');
        expect(Number(rows[0].last_value)).toBe(3);
      }
    );

    it('runs again after one known rollback and counts once', async () => {
      await refusing('CONSTRAINT TRIGGER zz_refuse AFTER UPDATE', 'products', '40P01', 1);
      expect(await change({ categoryId: 'home' })).toMatchObject({ status: 200 });
      expect(await units()).toBe(1);
    });

    it('answers busy, not 500, when the table of the count does not answer', async () => {
      await gate.query('BEGIN; LOCK TABLE own_product_saves IN ACCESS EXCLUSIVE MODE');
      const version = await versionOf('mine');
      try {
        expect(await patch('mine', { updatedAt: version, categoryId: 'home' })).toMatchObject({
          status: 503,
          body: { code: 'PRODUCT_BUSY' },
        });
      } finally {
        await gate.query('ROLLBACK');
      }
      expect(await versionOf('mine')).toBe(version);
      expect(await units()).toBe(0);
    }, 60_000);

    it('spends one unit for two identical changes at the same time', async () => {
      const body = { updatedAt: await versionOf('mine'), name: 'Вдвоём' };
      await addTrigger('zz_pause', 'products', 'TRIGGER zz_pause AFTER UPDATE', 'zz_pause');
      const [first, second] = await meet(
        () => patch('mine', body),
        () => patch('mine', body)
      );
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(await units()).toBe(1);
    });

    it.each([
      ['the same product', 'mine', 409],
      ['another product', 'bare', 429],
    ])(
      'lets one of two different changes of %s pass at 59 saves',
      async (_name, productId, status) => {
        await saved(59, 30);
        const version = await versionOf(productId);
        await addTrigger('zz_pause', 'products', 'TRIGGER zz_pause AFTER UPDATE', 'zz_pause');
        const [first, second] = await meet(
          async () => patch('mine', { updatedAt: await versionOf('mine'), categoryId: 'home' }),
          () => patch(productId, { updatedAt: version, name: 'Второе' })
        );
        expect([first.status, second.status]).toEqual([200, status]);
        expect(await units()).toBe(60);
      }
    );

    it.each(['the save', 'the deletion of the account'])(
      'leaves no count and no deadlock when %s is first',
      async (leader) => {
        const account = () => familyApi('anna').deleteAccount();
        const save = () => patch('mine', { updatedAt: OLD.toISOString(), categoryId: 'home' });
        const [table, event] = leader === 'the save' ? ['products', 'UPDATE'] : ['users', 'DELETE'];
        await addTrigger('zz_pause', table, `TRIGGER zz_pause AFTER ${event}`, 'zz_pause');
        const [first, second] = await meet<Answer, Answer>(
          leader === 'the save' ? save : account,
          leader === 'the save' ? account : save
        );
        expect([first.status, second.status]).toEqual(
          leader === 'the save' ? [200, 200] : [200, 401]
        );
        expect(await h.db.ownProductSaves.count()).toBe(0);
      }
    );
  });

  describe('AC-14 lists that get the product while it is deleted', () => {
    afterEach(() => vi.restoreAllMocks());

    /** A new list of Anna gets the product just before the lock of it, `attempts` times. */
    function listsKeepComing(attempts: number) {
      const query = pg.Client.prototype.query;
      let added = 0;
      vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
        this: pg.Client,
        ...args: any[]
      ) {
        const text: string = typeof args[0] === 'string' ? args[0] : args[0].text;
        if (added < attempts && /FROM products WHERE id = \$1 FOR UPDATE/.test(text)) {
          added += 1;
          await personalList(`late-${added}`, 'anna', { productId: 'mine' });
        }
        return (query as any).apply(this, args);
      } as any);
      return () => added;
    }
    const withoutLists = ({ lists: _lists, items: _items, ...rest }: State) => rest;

    it('answers busy after three such attempts and deletes nothing', async () => {
      const added = listsKeepComing(3);
      const before = await h.stateOf();
      expect(await remove('mine')).toMatchObject({ status: 503, body: { code: 'PRODUCT_BUSY' } });
      expect(added()).toBe(3);
      const after = await h.stateOf();
      expect(withoutLists(after)).toEqual(withoutLists(before));
      expect(after.items).toHaveLength(before.items.length + 3);
    });

    it.each([1, 2])('deletes after %i such attempt(s)', async (attempts) => {
      const added = listsKeepComing(attempts);
      expect(await remove('mine')).toMatchObject({
        status: 200,
        body: { success: true, accountId: 'anna', productId: 'mine' },
      });
      expect(added()).toBe(attempts);
      expect(await rowOf('mine')).toBeNull();
      expect(await h.db.item.count({ where: { productId: 'mine' } })).toBe(0);
    });
  });

  // ---- AC-14 ----
  /**
   * Holds `first` where a trigger of the test stops it, with all its locks; only then starts
   * `second`, and lets go when that one waits for a lock or has answered.
   */
  async function meet<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    await gate.query(`SELECT pg_advisory_lock(${PAUSE})`);
    const one = first();
    one.catch(() => {});
    await h.waitForLocks(1);
    let open = 1;
    const two = second().finally(() => void (open = 0));
    two.catch(() => {});
    await h.waitForLocks(() => 1 + open);
    await gate.query(`SELECT pg_advisory_unlock(${PAUSE})`);
    return Promise.all([one, two]);
  }

  const post = async (path: () => Promise<any>, body: unknown, params: object = {}) =>
    as('anna', async () => {
      const { POST } = await path();
      return read(await POST(request('POST', body), { params: Promise.resolve(params) }));
    });
  const addTo = (listId: string) => () =>
    post(
      () => import('@/app/api/lists/[listId]/items/route'),
      { items: [{ productId: 'mine' }] },
      { listId }
    );
  const importInto = (text: string, choices?: object[]) => () =>
    post(() => import('@/app/api/lists/import-text/route'), {
      listId: 'old',
      text,
      requestId: newImportRequestId(),
      ...(choices && { choices }),
    });
  const CREATE = {
    text: 'Фейхоа',
    choices: [
      {
        line: 0,
        draft: { nameRu: 'Фейхоа', nameEn: 'Feijoa', categoryId: 'fruit' },
        confirmation: {
          name: 'Фейхоа',
          rejected: [],
          draft: { nameRu: 'Фейхоа', nameEn: 'Feijoa', categoryId: 'fruit' },
        },
      },
    ],
  };

  /** What each of the others does, and the write at which the test can hold it. */
  type Op = { run: () => Promise<Answer>; table: string; event: string };
  const OPS: Record<string, Op> = {
    'an add to a list that has it': { run: addTo('old'), table: 'items', event: 'INSERT' },
    'an add to a list that does not': { run: addTo('new'), table: 'items', event: 'INSERT' },
    'buy again': {
      run: () =>
        post(
          () => import('@/app/api/history/[historyId]/restore/route'),
          {},
          { historyId: 'done' }
        ),
      table: 'items',
      event: 'INSERT',
    },
    'an import of its name': {
      run: importInto('Яблоко\nКомб'),
      table: 'items',
      event: 'INSERT',
    },
    'an import that creates a product': {
      run: importInto(`Комб\n${CREATE.text}`, [{ ...CREATE.choices[0], line: 1 }]),
      table: 'items',
      event: 'INSERT',
    },
    'a star of the product': {
      run: () => post(() => import('@/app/api/favorites/route'), { productId: 'mine' }),
      table: 'favorites',
      event: 'INSERT OR UPDATE',
    },
    'a star of its variant': {
      run: () => post(() => import('@/app/api/favorites/route'), { variantId: 'own-variant' }),
      table: 'variant_favorites',
      event: 'INSERT OR UPDATE',
    },
    'a completion of a list': {
      run: () => post(() => import('@/app/api/history/route'), { listId: 'old' }),
      table: 'list_history_items',
      event: 'INSERT',
    },
    'a new own variant': {
      run: () =>
        post(
          () => import('@/app/api/products/[productId]/variants/route'),
          { name: 'Мелкий' },
          { productId: 'mine' }
        ),
      table: 'product_variants',
      event: 'INSERT',
    },
    'the deletion of an own variant': {
      run: () =>
        as('anna', async () => {
          const { DELETE } =
            await import('@/app/api/products/[productId]/variants/[variantId]/route');
          return read(
            await DELETE(request('DELETE'), {
              params: Promise.resolve({ productId: 'mine', variantId: 'own-variant' }),
            })
          );
        }),
      table: 'product_variants',
      event: 'DELETE',
    },
    'a change of it': {
      run: () => patch('mine', { updatedAt: OLD.toISOString(), name: 'Переименованный' }),
      table: 'products',
      event: 'UPDATE',
    },
    'the deletion of the account': {
      run: () => familyApi('anna').deleteAccount(),
      table: 'users',
      event: 'DELETE',
    },
    'a second deletion': {
      run: () => remove('mine'),
      table: 'products',
      event: 'UPDATE OR DELETE',
    },
  };

  describe.each(['deleted', 'kept'] as const)('AC-14 two connections, the product %s', (branch) => {
    beforeEach(async () => {
      await personalList('old', 'anna', { productId: 'mine' }, { productId: 'apple' });
      await personalList('new', 'anna', { productId: 'apple' });
      await completed('done', 'anna', [
        { id: 'row', productId: 'mine' },
        { id: 'other', productId: 'apple' },
      ]);
      if (branch === 'kept') {
        await h.db.favorite.create({ data: { userId: 'boris', productId: 'mine' } });
      }
    });

    /** Rows of Anna that point at a product she cannot see. */
    const stranded = () =>
      h.db.$queryRaw<unknown[]>`
        SELECT 'item' AS kind, p.id FROM items i JOIN lists l ON l.id = i."listId"
          JOIN products p ON p.id = i."productId"
          WHERE l."userId" = 'anna' AND NOT p."isGlobal" AND p."createdById" IS DISTINCT FROM 'anna'
        UNION ALL SELECT 'star', p.id FROM favorites f JOIN products p ON p.id = f."productId"
          WHERE f."userId" = 'anna' AND NOT p."isGlobal" AND p."createdById" IS DISTINCT FROM 'anna'
        UNION ALL SELECT 'variant star', p.id FROM variant_favorites f
          JOIN product_variants v ON v.id = f."variantId" JOIN products p ON p.id = v."productId"
          WHERE f."userId" = 'anna' AND NOT p."isGlobal" AND p."createdById" IS DISTINCT FROM 'anna'
        UNION ALL SELECT 'history', p.id FROM list_history_items i
          JOIN list_histories l ON l.id = i."historyId" JOIN products p ON p.id = i."productId"
          WHERE l."userId" = 'anna' AND NOT p."isGlobal" AND p."createdById" IS DISTINCT FROM 'anna'`;

    const DELETION = () => ({
      table: 'products',
      event: branch === 'kept' ? 'UPDATE' : 'DELETE',
    });

    it.each(Object.keys(OPS))('the deletion first, then %s', async (name) => {
      const { table, event } = DELETION();
      await addTrigger('zz_pause', table, `TRIGGER zz_pause AFTER ${event}`, 'zz_pause');
      const before = await others();
      const [deletion, other] = await meet(() => remove('mine'), OPS[name].run);
      expect(deletion.status).toBe(200);
      expect([200, 401, 404, 409, 503]).toContain(other.status);
      expect(await stranded()).toEqual([]);
      if (name !== 'the deletion of the account') expect(await others()).toEqual(before);
    });

    it.each(Object.keys(OPS))('%s first, then the deletion', async (name) => {
      const op = OPS[name];
      await addTrigger('zz_pause', op.table, `TRIGGER zz_pause AFTER ${op.event}`, 'zz_pause');
      // The first change of a product by the edit leaves the version the deletion does not ask for.
      const [other, deletion] = await meet(op.run, () => remove('mine'));
      expect([200, 409, 503]).toContain(other.status);
      expect([200, 401, 404, 503]).toContain(deletion.status);
      expect(await stranded()).toEqual([]);
    });
  });

  describe('AC-14 an import that creates a product and a change of the name', () => {
    beforeEach(async () => {
      await personalList('old', 'anna');
    });
    const run = importInto(`Комб\n${CREATE.text}`, [{ ...CREATE.choices[0], line: 1 }]);
    const edit = () => patch('mine', { updatedAt: OLD.toISOString(), name: 'Переименованный' });

    it.each(['the import', 'the change'])('%s first: both end, no deadlock', async (leader) => {
      const [table, event] = leader === 'the import' ? ['items', 'INSERT'] : ['products', 'UPDATE'];
      await addTrigger('zz_pause', table, `TRIGGER zz_pause AFTER ${event}`, 'zz_pause');
      const [first, second] = await meet(
        leader === 'the import' ? run : edit,
        leader === 'the import' ? edit : run
      );
      expect([first.status, second.status]).toEqual([200, 200]);
    });
  });
});
