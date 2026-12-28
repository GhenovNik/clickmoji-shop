// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, openFamilyDatabase, request, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';

/** What stands between the first decision and the transaction: the only place a test can step in. */
const limiter = vi.hoisted(() => ({
  real: false,
  calls: [] as { key: string; limit: number; windowMs: number }[],
  between: async () => {},
}));
vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) => {
  const real = await original<typeof import('@/lib/auth-security')>();
  return {
    ...real,
    checkRateLimit: async (options: (typeof limiter.calls)[number]) => {
      limiter.calls.push(options);
      await limiter.between();
      return limiter.real ? real.checkRateLimit(options) : { allowed: true, resetAt: 0 };
    },
  };
});
const ai = vi.hoisted(() => ({ analyzeSmartProduct: vi.fn(), runTextAiCall: vi.fn() }));
vi.mock('@/lib/services/ai-products', () => ({ analyzeSmartProduct: ai.analyzeSmartProduct }));
vi.mock('@/lib/text-ai-call', () => ({ runTextAiCall: ai.runTextAiCall }));

type Answer = { status: number; body: any; headers: Headers };
type Options = { locale?: string; isGuest?: boolean };

// AC-3, AC-6 and the limiter of AC-4 (AGE-1980) on real PostgreSQL, through the real routes.
describe.skipIf(!url)('making, renaming and deleting an own variant', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));
  beforeEach(async () => {
    limiter.real = false;
    limiter.calls = [];
    limiter.between = async () => {};
    ai.analyzeSmartProduct.mockClear();
    ai.runTextAiCall.mockClear();
    await h.seedPeople();
    // The last id of the catalogue: its variants are the last of equal cards.
    await product('zz-grapes', 'Виноград', 'Grapes');
  });

  const product = (id: string, name: string, nameEn = name, data: object = {}) =>
    h.db.product.create({
      data: { id, name, nameEn, emoji: '', categoryId: 'fruit', ...data },
    });
  const variant = (
    id: string,
    productId: string,
    name: string,
    createdById: string | null = null
  ) =>
    h.db.productVariant.create({
      data: { id, productId, name, nameEn: name, emoji: '', createdById },
    });
  const headers = (locale = 'ru') => ({ 'accept-language': locale });
  const answered = async (response: Response): Promise<Answer> => ({
    status: response.status,
    body: await response.json(),
    headers: response.headers,
  });

  const create = (id: string, body: unknown, productId = 'zz-grapes', options: Options = {}) =>
    as(
      id,
      async () => {
        const { POST } = await import('@/app/api/products/[productId]/variants/route');
        return answered(
          await POST(request('POST', body, { headers: headers(options.locale) }), {
            params: Promise.resolve({ productId }),
          })
        );
      },
      options.isGuest
    );
  const one = async (
    method: 'PATCH' | 'DELETE',
    id: string,
    variantId: string,
    body?: unknown,
    { productId = 'zz-grapes', locale }: Options & { productId?: string } = {}
  ) =>
    as(id, async () => {
      const route = await import('@/app/api/products/[productId]/variants/[variantId]/route');
      return answered(
        await route[method](request(method, body, { headers: headers(locale) }), {
          params: Promise.resolve({ productId, variantId }),
        })
      );
    });
  const rename = (id: string, variantId: string, body: unknown, options?: object) =>
    one('PATCH', id, variantId, body, options);
  const remove = (id: string, variantId: string, options?: object) =>
    one('DELETE', id, variantId, undefined, options);

  const rows = () => h.db.productVariant.findMany({ orderBy: { id: 'asc' } });
  const shownIds = ({ body }: Answer) =>
    body.cards.map((card: any) => card.matchedVariant?.id ?? card.id);

  it.each([
    ['ru', null],
    ['en', null],
    ['es', 'Белый Кишмиш'],
  ])('saves the typed name in every language of %s, at the first press', async (locale, nameEs) => {
    const { status, body } = await create('anna', { name: '  Белый   Кишмиш ' }, undefined, {
      locale,
    });
    expect([status, body]).toMatchObject([
      200,
      { variant: { name: 'Белый Кишмиш', nameEn: 'Белый Кишмиш', nameEs, isOwn: true } },
    ]);
    expect(Object.keys(body.variant)).not.toEqual(expect.arrayContaining(['createdById']));
    expect(await h.db.productVariant.findUnique({ where: { id: body.variant.id } })).toMatchObject({
      name: 'Белый Кишмиш',
      nameEn: 'Белый Кишмиш',
      nameEs,
      emoji: '',
      imageUrl: null,
      imageUrlEn: null,
      imageTextLocale: null,
      localizedImages: null,
      productId: 'zz-grapes',
      createdById: 'anna',
    });
    expect(ai.analyzeSmartProduct).not.toHaveBeenCalled();
    expect(ai.runTextAiCall).not.toHaveBeenCalled();
    expect(limiter.calls).toEqual([
      { key: 'own-variant:save:anna', limit: 20, windowMs: 3_600_000 },
    ]);
  });

  it('finds the new variant by its name in each language', async () => {
    const { body } = await create('anna', { name: 'Изабелла' });
    const { searchProducts } = await import('./product-search');
    for (const locale of ['ru', 'en', 'es'] as const) {
      const cards = await searchProducts({ term: 'изабелла', locale, userId: 'anna' });
      expect(cards.map((card) => card.matchedVariant?.id)).toEqual([body.variant.id]);
      expect(await searchProducts({ term: 'изабелла', locale, userId: 'boris' })).toEqual([]);
    }
  });

  describe.each(['create', 'rename'] as const)('to %s', (action) => {
    /** The same press through the form of a new variant and of a present one. */
    const save = async (name: unknown, confirmation?: object, options: Options = {}) => {
      const body = { name, confirmation };
      if (action === 'create') return create('anna', body, 'zz-grapes', options);
      const id = 'mine';
      if (!(await h.db.productVariant.count({ where: { id } }))) {
        await variant(id, 'zz-grapes', 'Ладанный', 'anna');
      }
      return rename('anna', id, body, options);
    };
    const refusal = async (press: () => Promise<Answer>) => {
      const answer = await press();
      const before = await rows();
      expect(await press()).toMatchObject({ status: answer.status, body: answer.body });
      expect(await rows()).toEqual(before);
      return answer;
    };

    it.each([
      ['the parent itself', 'виноград', 'zz-grapes'],
      ['the parent in another language', 'Grapes', 'zz-grapes'],
      ['another product', 'Груша', 'pear'],
      ['a shared variant of the parent', 'Изабелла', 'izabella'],
      ['that variant with the name of the parent', 'Изабелла виноград', 'izabella'],
      ['an own variant of the parent', 'Мускат', 'muscat'],
    ])('refuses the name of %s and never lets it through', async (_what, name, id) => {
      await variant('izabella', 'zz-grapes', 'Изабелла');
      await variant('muscat', 'zz-grapes', 'Мускат', 'anna');
      const answer = await refusal(() => save(name, { name, rejected: [id] }));
      expect(answer).toMatchObject({
        status: 409,
        body: { code: 'PRODUCT_CHOICE_REQUIRED', canReject: false },
      });
      expect(shownIds(answer)).toEqual([id]);
      expect(limiter.calls).toEqual([]);
    });

    it('offers the variant of another product and saves after «it is another one»', async () => {
      const answer = await refusal(() => save('Гала'));
      expect(answer).toMatchObject({ status: 409, body: { canReject: true } });
      expect(shownIds(answer)).toEqual(['gala']);
      for (const wrong of [
        { name: 'Другая', rejected: ['gala'] },
        { name: 'Гала', rejected: ['apple'] },
        { name: 'Гала', rejected: 'gala' },
        'yes',
      ]) {
        expect((await save('Гала', wrong as object)).status).toBe(409);
      }
      expect(limiter.calls).toEqual([]);
      const saved = await save('Гала', { name: 'гала', rejected: ['gala'] });
      expect(saved).toMatchObject({
        status: 200,
        body: { variant: { name: 'Гала', isOwn: true } },
      });
    });

    it('does not tell of what the person may not see', async () => {
      await product('boris-persimmon', 'Хурма', 'Persimmon', {
        isGlobal: false,
        createdById: 'boris',
      });
      await variant('boris-kind', 'zz-grapes', 'Хурма', 'boris');
      const { id: familyId } = await h.db.family.create({ data: { name: 'Семья' } });
      await h.familyProduct(familyId);
      const saved = await save('Хурма');
      expect(saved.status).toBe(200);
      expect(JSON.stringify(saved.body)).not.toContain('boris');
      expect((await save('Наше варенье')).status).toBe(200);
    });

    it('shows a taken variant although ten better cards stand before it', async () => {
      for (let index = 10; index < 22; index += 1) {
        await product(`p${index}`, `Товар ${index}`);
        await variant(`v${index}`, `p${index}`, 'Особый');
      }
      await variant('taken', 'zz-grapes', 'Особый');
      const { searchProducts } = await import('./product-search');
      const shown = await searchProducts({ term: 'Особый', locale: 'ru', userId: 'anna' });
      expect(shown.map((card) => card.matchedVariant?.id)).not.toContain('taken');
      const answer = await save('Особый', {
        name: 'Особый',
        rejected: Array.from({ length: 12 }, (_, index) => `v${index + 10}`),
      });
      expect(answer).toMatchObject({ status: 409, body: { canReject: false } });
      expect(shownIds(answer)).toEqual(['taken']);
    });

    it('asks about the best ten, and again when a new card enters them', async () => {
      for (let index = 10; index < 22; index += 1) await product(`p${index}`, `Сорт ${index}`);
      const first = await refusal(() => save('Сорт'));
      const ids = Array.from({ length: 10 }, (_, index) => `p${index + 10}`);
      expect(first).toMatchObject({ status: 409, body: { canReject: true } });
      expect(shownIds(first)).toEqual(ids);
      const nine = { name: 'Сорт', rejected: ids.slice(1) };
      expect(shownIds(await save('Сорт', nine))).toEqual(ids);

      await product('new', 'Сорт 05');
      const again = await save('Сорт', { name: 'Сорт', rejected: ids });
      expect(again).toMatchObject({ status: 409, body: { canReject: true } });
      expect(shownIds(again)).toEqual(['new', ...ids.slice(0, 9)]);
      // The two that are below the ten are not asked about.
      const saved = await save('Сорт', { name: 'Сорт', rejected: shownIds(again) });
      expect(saved.status).toBe(200);
    });

    it('decides once more inside the transaction', async () => {
      limiter.between = async () => {
        limiter.between = async () => {};
        await variant('fast', 'zz-grapes', 'Быстрый');
      };
      const answer = await save('Быстрый');
      expect(answer).toMatchObject({ status: 409, body: { canReject: false } });
      expect(shownIds(answer)).toEqual(['fast']);
      expect(limiter.calls).toHaveLength(1);
      expect(await h.db.productVariant.count({ where: { name: 'Быстрый' } })).toBe(1);
    });

    it('never takes a failed search for «nothing found»', async () => {
      const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
      const broken = async (press: () => Promise<Answer>) => {
        const before = await rows();
        try {
          expect(await press()).toMatchObject({
            status: 503,
            body: { code: 'PRODUCT_SEARCH_FAILED' },
          });
        } finally {
          await h.db.$executeRaw`ALTER FUNCTION similarity_off(text, text) RENAME TO similarity`;
        }
        expect(await rows()).toEqual(before);
      };
      const breakIt = () =>
        h.db.$executeRaw`ALTER FUNCTION similarity(text, text) RENAME TO similarity_off`;
      if (action === 'rename') await variant('mine', 'zz-grapes', 'Ладанный', 'anna');
      await breakIt();
      await broken(() => save('Секретное имя'));
      expect(limiter.calls).toEqual([]);
      limiter.between = async () => {
        limiter.between = async () => {};
        await breakIt();
      };
      await broken(() => save('Секретное имя'));
      expect(JSON.stringify(logs.mock.calls)).not.toMatch(/Секретное|createdById/);
      logs.mockRestore();
      expect((await save('Секретное имя')).status).toBe(200);
    });

    it.each([
      ['an empty name', '', 400],
      ['spaces', '   ', 400],
      ['no word', '!!! 🍇', 400],
      ['a name over the limit', 'я'.repeat(121), 400],
      ['a character PostgreSQL cannot store', 'Бел\u0000ый', 400],
      ['a number', 5, 400],
      ['no name', undefined, 400],
      ['a body over the limit', 'я'.repeat(9000), 413],
    ])('refuses %s', async (_what, name, status) => {
      if (action === 'rename') await variant('mine', 'zz-grapes', 'Ладанный', 'anna');
      const before = await rows();
      expect((await save(name)).status).toBe(status);
      expect(await rows()).toEqual(before);
      expect(limiter.calls).toEqual([]);
    });

    it('refuses a body that is not an object', async () => {
      if (action === 'rename') await variant('mine', 'zz-grapes', 'Ладанный', 'anna');
      for (const body of [undefined, null, 'x', ['name'], 7]) {
        const { status } =
          action === 'create' ? await create('anna', body) : await rename('anna', 'mine', body);
        expect(status).toBe(400);
      }
    });

    it('takes a name of the full length', async () => {
      expect((await save('я'.repeat(120))).status).toBe(200);
    });
  });

  it('answers one 404 for every parent the person does not see', async () => {
    await product('boris-product', 'Чужой', 'Foreign', { isGlobal: false, createdById: 'boris' });
    const { id: familyId } = await h.db.family.create({ data: { name: 'Семья' } });
    await h.familyProduct(familyId);
    const before = await rows();
    const answers = [];
    for (const id of ['no-such-product', 'boris-product', 'fam-jam', 'a\u0000b', 'x'.repeat(500)]) {
      const { status, body } = await create('anna', { name: 'Белый' }, id);
      answers.push({ status, body });
    }
    expect(answers).toEqual(Array(5).fill({ status: 404, body: { error: 'Товар не найден' } }));
    expect(await rows()).toEqual(before);
  });

  it('refuses a guest and a visitor before the body is read', async () => {
    await h.db.user.create({ data: { id: 'guest', email: 'guest@example.test', isGuest: true } });
    const guest = await create('guest', 'not an object', undefined, { isGuest: true });
    expect(guest).toMatchObject({
      status: 403,
      body: { error: 'AI-функции доступны после регистрации или входа в аккаунт.' },
    });
    const { POST } = await import('@/app/api/products/[productId]/variants/route');
    const visitor = await POST(request('POST', { name: 'Белый' }), {
      params: Promise.resolve({ productId: 'zz-grapes' }),
    });
    expect(visitor.status).toBe(401);
  });

  describe('an administrator', () => {
    it('makes a shared variant of a shared product, blind to the private names', async () => {
      await variant('own-anna', 'zz-grapes', 'Белый', 'anna');
      await variant('own-admin', 'zz-grapes', 'Чёрный', 'admin');
      for (const name of ['Белый', 'Чёрный']) {
        const { status, body } = await create('admin', { name });
        expect([status, body]).toMatchObject([200, { variant: { name, isOwn: false } }]);
        expect(
          await h.db.productVariant.findUnique({ where: { id: body.variant.id } })
        ).toMatchObject({ createdById: null });
      }
      // The own one was there first; it stays, and a second one of the name is refused.
      expect(await h.db.productVariant.count({ where: { name: 'Белый' } })).toBe(2);
      const second = await create('anna', { name: 'Белый' });
      expect(second).toMatchObject({ status: 409, body: { canReject: false } });
      expect(shownIds(second).sort()).toContain('own-anna');
    });

    it('makes an own variant of a private product', async () => {
      await product('admin-product', 'Моё', 'Mine', { isGlobal: false, createdById: 'admin' });
      const { body } = await create('admin', { name: 'Белый' }, 'admin-product');
      expect(body.variant.isOwn).toBe(true);
      expect(
        await h.db.productVariant.findUnique({ where: { id: body.variant.id } })
      ).toMatchObject({ createdById: 'admin' });
    });

    it('is asked for the role again inside the transaction', async () => {
      limiter.between = async () => {
        await h.db.user.update({ where: { id: 'admin' }, data: { role: 'USER' } });
      };
      const { body } = await create('admin', { name: 'Белый' });
      expect(body.variant.isOwn).toBe(true);
    });
  });

  it('renames only an own variant under its own product', async () => {
    await variant('mine', 'zz-grapes', 'Белый', 'anna');
    await variant('shared', 'zz-grapes', 'Красный');
    const before = await rows();
    const answers: { status: number; body: unknown }[] = [];
    const tries: [string, string, string?][] = [
      ['boris', 'mine'],
      ['admin', 'mine'],
      ['admin', 'shared'],
      ['anna', 'shared'],
      ['anna', 'mine', 'apple'],
      ['anna', 'mine', 'no-such-product'],
      ['anna', 'no-such-variant'],
    ];
    for (const [id, variantId, productId] of tries) {
      const renamed = await rename(id, variantId, { name: 'Захват' }, { productId });
      const removed = await remove(id, variantId, { productId });
      answers.push(...[renamed, removed].map(({ status, body }) => ({ status, body })));
    }
    expect(answers).toEqual(Array(14).fill({ status: 404, body: { error: 'Товар не найден' } }));
    expect(await rows()).toEqual(before);
  });

  it('keeps the name in every language on a rename, and may keep it as it is', async () => {
    await variant('mine', 'zz-grapes', 'Белый', 'anna');
    const same = await rename('anna', 'mine', { name: 'белый' });
    expect(same).toMatchObject({ status: 200, body: { variant: { id: 'mine', name: 'белый' } } });
    const spanish = await rename('anna', 'mine', { name: 'Blanco' }, { locale: 'es' });
    expect(spanish.body.variant).toMatchObject({
      name: 'Blanco',
      nameEn: 'Blanco',
      nameEs: 'Blanco',
    });
    const english = await rename('anna', 'mine', { name: 'White' }, { locale: 'en' });
    expect(english.body.variant).toMatchObject({ name: 'White', nameEn: 'White', nameEs: null });
    expect(await h.db.productVariant.findUnique({ where: { id: 'mine' } })).toMatchObject({
      name: 'White',
      createdById: 'anna',
    });
  });

  it('leaves the plain product in lists and the names stored in the history after a deletion', async () => {
    const { body } = await create('anna', { name: 'Белый' });
    const { id } = body.variant;
    await h.db.list.create({
      data: {
        id: 'list',
        name: 'Мой',
        userId: 'anna',
        items: { create: { id: 'item', productId: 'zz-grapes', variantId: id, note: '2 кг' } },
      },
    });
    await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: id } });
    const { POST: complete } = await import('@/app/api/history/route');
    const { GET: history } = await import('@/app/api/history/route');
    await as('anna', () => complete(request('POST', { listId: 'list' })));
    await h.db.item.create({
      data: { id: 'item', listId: 'list', productId: 'zz-grapes', variantId: id, note: '2 кг' },
    });

    expect(await remove('anna', id)).toMatchObject({ status: 200, body: { success: true } });
    expect(await h.db.item.findUnique({ where: { id: 'item' } })).toMatchObject({
      productId: 'zz-grapes',
      variantId: null,
      note: '2 кг',
    });
    expect(await h.db.variantFavorite.count()).toBe(0);
    const [entry] = await (await as('anna', () => history(request('GET')))).json();
    // A detached name does not say whose it was, so it is not shown until its origin is recorded
    // (AGE-2156, D3). The stored snapshot keeps it.
    expect(entry.items).toMatchObject([{ variantId: null, variantName: null, isOwn: false }]);
    expect(
      await h.db.listHistoryItem.findUnique({ where: { id: entry.items[0].id } })
    ).toMatchObject({ variantId: null, variantName: 'Белый' });
    expect((await remove('anna', id)).status).toBe(404);
    expect(limiter.calls).toHaveLength(1);
  });

  describe('the limit of saving', () => {
    beforeEach(() => {
      limiter.real = true;
    });
    // Without its storage the limiter counts in this process, and it is never reset: each test has
    // a person of its own.
    const person = (id: string) =>
      h.db.user.create({ data: { id, email: `${id}@example.test`, emailVerified: new Date() } });

    it('lets twenty attempts an hour through, of two at the last place only one', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      await person('limited');
      const attempt = async (index: number) =>
        (await create('limited', { name: `Сорт${String.fromCharCode(1072 + index)}` })).status;
      const first = await create('limited', { name: 'Номер' });
      expect(first.status).toBe(200);
      // Renames share the counter; what ends at the first decision is no attempt.
      for (let index = 0; index < 18; index += 1) {
        const name = `Номер ${'абвгдежзиклмнопрст'[index]}`;
        const { id } = first.body.variant;
        expect((await rename('limited', id, { name })).status).toBe(200);
      }
      for (let index = 0; index < 5; index += 1) {
        expect((await create('limited', { name: 'Виноград' })).status).toBe(409);
      }
      const last = await Promise.all([attempt(0), attempt(1)]);
      expect(last.sort()).toEqual([200, 429]);
      const refused = await create('limited', { name: 'Ещё' });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(3000);
      // A deletion is no attempt, and another person has a counter of their own.
      expect((await remove('limited', first.body.variant.id)).status).toBe(200);
      expect((await create('anna', { name: 'Ещё' })).status).toBe(200);
      quiet.mockRestore();
    });

    it('counts an attempt whose name was taken between the two decisions', async () => {
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      await person('unlucky');
      // Words that are not alike: a similar name would end at the first decision.
      const names =
        'лев кот еж рысь волк барс бобр хорь заяц тигр зубр сом щука ерш карп налим язь окунь мышь жук';
      for (const name of names.split(' ')) {
        limiter.between = async () => void (await variant(`v-${name}`, 'zz-grapes', name));
        expect((await create('unlucky', { name })).body.canReject).toBe(false);
      }
      expect(limiter.calls).toHaveLength(20);
      limiter.between = async () => {};
      expect((await create('unlucky', { name: 'Свободное' })).status).toBe(429);
      quiet.mockRestore();
    });
  });
});
