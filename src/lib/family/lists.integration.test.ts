// @vitest-environment node
import { useDisposableDatabase } from '@/test/own-database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  familyApi,
  makeFamily,
  makeList,
  openFamilyDatabase,
  request,
  url,
  as,
} from '@/test/family-harness';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);

// AC-5, FR-7, FR-8 and FR-8b on real PostgreSQL, through the real routes.
describe.skipIf(!url)('family lists on disposable PostgreSQL', () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  const anna = familyApi('anna');
  const boris = familyApi('boris');
  const seven = ['apple', 'pear', 'plum', 'cherry', 'melon', 'lemon', 'soap'];

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    h = openFamilyDatabase(await createDatabase(url));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.db.$disconnect();
  });
  beforeEach(() => h.seedPeople());

  const types = async (family: string) => (await h.eventsOf(family)).map(({ type }) => type);

  it('prepares, buys and completes: one effect, one author, one event each', async () => {
    const family = await makeFamily('anna', 'boris');
    const personal = await h.db.list.create({
      data: {
        name: 'Personal',
        userId: 'boris',
        isActive: true,
        items: { create: { productId: 'apple' } },
      },
    });
    const listId = await makeList('anna', 'На ужин', seven, { publish: false });
    const note = (await anna.list(listId)).body.list.items[0];
    await anna.update(listId, note.id, { note: '  2 кг ' });

    // Nobody but the author knows the draft, and the journal does not mention it.
    expect((await boris.lists()).body.lists).toEqual([]);
    expect((await boris.list(listId)).status).toBe(404);
    expect(await types(family)).toEqual(['family_created', 'member_joined']);

    const [first, second] = await Promise.all([anna.publish(listId), anna.publish(listId)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const { items, state, author } = (await boris.list(listId)).body.list;
    expect(state).toBe('published');
    expect(author).toEqual({ id: 'anna', name: 'Anna', image: '/avatars/anna.webp' });
    expect(items.map((item: { product: { nameEn: string } }) => item.product.nameEn)).toEqual([
      'Apple',
      'Pear',
      'Plum',
      'Cherry',
      'Melon',
      'Lemon',
      'Soap',
    ]);
    expect(items[0].note).toBe('2 кг');

    for (const item of items.slice(0, 6)) {
      const both = await Promise.all([
        boris.update(listId, item.id, { isPurchased: true }),
        boris.update(listId, item.id, { isPurchased: true }),
      ]);
      expect(both.map(({ status }) => status)).toEqual([200, 200]);
    }
    // The mark of somebody else does not replace the buyer.
    await anna.update(listId, items[0].id, { isPurchased: true });

    const presses = await Promise.all([boris.complete(listId), boris.complete(listId)]);
    expect(presses.map(({ status }) => status)).toEqual([200, 200]);
    expect((await anna.complete(listId)).status).toBe(200);

    const done = (await anna.list(listId)).body.list;
    expect(done).toMatchObject({
      state: 'completed',
      itemCount: 7,
      boughtCount: 6,
      completedBy: { id: 'boris', name: 'Boris' },
      buyers: [{ id: 'boris', name: 'Boris', count: 6 }],
    });
    const stored = await h.db.familyItem.findMany({ where: { listId } });
    expect(stored.every(({ addedById }) => addedById === 'anna')).toBe(true);
    expect(stored.filter(({ purchasedById }) => purchasedById === 'boris')).toHaveLength(6);

    const events = (await h.eventsOf(family)).slice(2);
    expect(events.map(({ type }) => type)).toEqual([
      'list_published',
      ...Array(6).fill('item_bought'),
      'list_completed',
    ]);
    expect(events[0]).toMatchObject({ actorId: 'anna', listId, listName: 'На ужин' });
    expect(events[1]).toMatchObject({ actorId: 'boris', productNameEn: 'Apple' });
    expect(events.at(-1)).toMatchObject({
      actorId: 'boris',
      data: { total: 7, bought: 6, buyers: [{ userId: 'boris', count: 6 }] },
    });
    expect(JSON.stringify(events)).not.toMatch(/Anna|Boris/);

    // The personal side of the buyer has not moved.
    expect(
      await h.db.list.findMany({ where: { userId: 'boris' }, include: { items: true } })
    ).toMatchObject([
      {
        id: personal.id,
        isActive: true,
        updatedAt: personal.updatedAt,
        items: [{ isPurchased: false }],
      },
    ]);
    expect(await h.db.listHistory.count()).toBe(0);
  });

  it('writes one event for each change of a published list, and none for a repeated one', async () => {
    const family = await makeFamily('anna', 'boris');
    const listId = await makeList('anna', 'Список', ['apple']);
    await boris.add(listId, { productId: 'pear', variantId: 'conference', note: 'спелые' });
    const pear = (await boris.list(listId)).body.list.items[1];
    expect(pear).toMatchObject({ note: 'спелые', variant: { id: 'conference' } });
    await boris.update(listId, pear.id, { isPurchased: true });
    await anna.update(listId, pear.id, { isPurchased: false });
    await anna.update(listId, pear.id, { isPurchased: false });
    expect(await h.db.familyItem.findUnique({ where: { id: pear.id } })).toMatchObject({
      purchasedById: null,
      purchasedAt: null,
      isPurchased: false,
      addedById: 'boris',
    });
    await anna.update(listId, pear.id, { note: '' });
    expect((await anna.removeItem(listId, pear.id)).status).toBe(200);
    expect((await boris.removeItem(listId, pear.id)).status).toBe(404);
    expect((await types(family)).slice(3)).toEqual([
      'item_added',
      'item_bought',
      'item_unmarked',
      'item_removed',
    ]);
    expect((await h.eventsOf(family))[3]).toMatchObject({
      actorId: 'boris',
      productName: 'Груша',
      productNameEn: 'Pear',
      productNameEs: 'Pear ES',
    });
  });

  it('leaves no event when the action is rolled back', async () => {
    const family = await makeFamily('anna');
    const listId = await makeList('anna', 'Список', ['apple']);
    const before = await h.stateOf();
    // The transaction fails after the event was written: at its commit.
    await h.db.$executeRawUnsafe(`CREATE FUNCTION test_fail() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'forced rollback'; END $$`);
    await h.db.$executeRawUnsafe(`CREATE CONSTRAINT TRIGGER test_fail AFTER INSERT ON family_events
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_fail()`);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await anna.complete(listId)).body.code).toBe('FAMILY_FAILED');
      expect((await anna.add(listId, { productId: 'pear' })).status).toBe(500);
      expect((await anna.deleteList(listId)).status).toBe(500);
      // The text of the error is not written down: it can quote a row.
      const failure = ['Family request failed:', { errorName: 'DriverAdapterError' }];
      expect(log.mock.calls).toEqual([failure, failure, failure]);
    } finally {
      log.mockRestore();
      await h.db.$executeRawUnsafe('DROP FUNCTION test_fail() CASCADE');
    }
    expect(await h.stateOf()).toEqual(before);
    expect(await types(family)).toEqual(['family_created', 'list_published']);
    // Only the forced failure stood in the way.
    expect((await anna.complete(listId)).status).toBe(200);
  });

  it('refuses an empty list, a draft that is completed and any change after completion', async () => {
    await makeFamily('anna', 'boris');
    const { body } = await anna.newList('Пусто');
    expect((await anna.publish(body.id)).body.code).toBe('LIST_EMPTY');
    await anna.add(body.id, { productId: 'apple' });
    expect((await anna.complete(body.id)).body.code).toBe('LIST_DRAFT');
    expect((await anna.again(body.id)).body.code).toBe('LIST_NOT_COMPLETED');
    await anna.publish(body.id);
    const item = (await anna.list(body.id)).body.list.items[0];
    await anna.removeItem(body.id, item.id);
    expect((await boris.complete(body.id)).body.code).toBe('LIST_EMPTY');
    await anna.add(body.id, { productId: 'apple' });
    const again = (await anna.list(body.id)).body.list.items[0];
    await boris.complete(body.id);
    const before = await h.stateOf();
    for (const refused of [
      await anna.add(body.id, { productId: 'pear' }),
      await anna.removeItem(body.id, again.id),
      await boris.update(body.id, again.id, { isPurchased: true }),
      await anna.update(body.id, again.id, { note: 'x' }),
    ]) {
      expect(refused).toMatchObject({ status: 409, body: { code: 'LIST_COMPLETED' } });
    }
    expect(await h.stateOf()).toEqual(before);
  });

  it('accepts only products of the shared catalogue and variants of the same product', async () => {
    await makeFamily('anna', 'boris');
    await h.db.product.create({
      data: {
        id: 'anna-private',
        name: 'Тайна',
        nameEn: 'Secret',
        emoji: '',
        categoryId: 'fruit',
        isGlobal: false,
        createdById: 'anna',
      },
    });
    const listId = await makeList('anna', 'Список', ['apple']);
    const before = await h.stateOf();
    const refusals: [unknown[], string][] = [
      [[{ productId: 'pear' }, { productId: 'anna-private' }], 'PRODUCT_NOT_FOUND'],
      [[{ productId: 'missing' }], 'PRODUCT_NOT_FOUND'],
      [[{ productId: 'apple', variantId: 'conference' }], 'VARIANT_MISMATCH'],
      [[{ productId: 'apple', variantId: 'missing' }], 'VARIANT_MISMATCH'],
      [[], 'INVALID_REQUEST'],
      [[{ productId: 5 }], 'INVALID_REQUEST'],
      [[{ productId: 'apple', note: 7 }], 'INVALID_REQUEST'],
      [[{ productId: 'apple', note: 'a\u0000b' }], 'INVALID_REQUEST'],
      [[{ productId: 'apple', note: 'x'.repeat(1001) }], 'INVALID_REQUEST'],
      [Array(101).fill({ productId: 'apple' }), 'INVALID_REQUEST'],
    ];
    for (const [items, code] of refusals) {
      expect((await anna.add(listId, ...items)).body.code).toBe(code);
    }
    expect(await h.stateOf()).toEqual(before);
    expect((await anna.add(listId, ...Array(100).fill({ productId: 'apple' }))).body.added).toBe(
      100
    );
    expect((await anna.add(listId, { productId: 'apple', note: 'x'.repeat(1000) })).status).toBe(
      200
    );
    // The hints do not offer the own private product either.
    expect((await anna.search('Secret')).body.products).toEqual([]);
    expect((await anna.search('Apple')).body.products[0]).toMatchObject({ id: 'apple' });
  });

  it('shows and copies an item by its stored names when the product is gone or closed', async () => {
    await makeFamily('anna', 'boris');
    const { body } = await anna.newList('Список');
    await anna.add(
      body.id,
      { productId: 'apple', variantId: 'gala', note: 'две' },
      { productId: 'pear', variantId: 'conference' },
      { productId: 'plum' },
      { productId: 'cherry' }
    );
    await anna.publish(body.id);
    const items = (await anna.list(body.id)).body.list.items;
    await boris.update(body.id, items[0].id, { isPurchased: true });
    await boris.complete(body.id);
    // Gone; now of another product; now a private product of somebody.
    await h.db.product.delete({ where: { id: 'apple' } });
    await h.db
      .$executeRaw`UPDATE product_variants SET "productId" = 'plum', name = 'Чужое' WHERE id = 'conference'`;
    await h.db.product.update({
      where: { id: 'cherry' },
      data: {
        isGlobal: false,
        createdById: 'carl',
        name: 'Личное Карла',
        nameEn: 'Private',
        imageUrl: 'https://x.test/p.webp',
      },
    });

    const { status, body: copy } = await boris.again(body.id);
    expect(status).toBe(200);
    for (const [reader, id] of [
      [anna, body.id],
      [boris, copy.id],
    ] as const) {
      const shown = (await reader.list(id)).body.list;
      expect(shown.items).toMatchObject([
        {
          note: 'две',
          product: {
            name: 'Яблоко',
            nameEn: 'Apple',
            nameEs: 'Apple ES',
            imageUrl: null,
            category: null,
          },
          variant: { name: 'Гала' },
        },
        { product: { id: 'pear' }, variant: { name: 'Конференция' } },
        { product: { id: 'plum' }, variant: null },
        { product: { name: 'Вишня', nameEn: 'Cherry', imageUrl: null, category: null } },
      ]);
      expect(JSON.stringify(shown)).not.toMatch(/Private|Карла|Чужое|x\.test/);
    }
    const stored = await h.db.familyItem.findMany({
      where: { listId: copy.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(
      stored.map(({ productId, variantId, isPurchased, purchasedById, addedById }) => [
        productId,
        variantId,
        isPurchased,
        purchasedById,
        addedById,
      ])
    ).toEqual([
      [null, null, false, null, 'boris'],
      ['pear', null, false, null, 'boris'],
      ['plum', null, false, null, 'boris'],
      [null, null, false, null, 'boris'],
    ]);
    expect((await boris.list(copy.id)).body.list).toMatchObject({
      state: 'draft',
      name: 'Список',
      author: { id: 'boris' },
    });
    expect((await anna.list(copy.id)).status).toBe(404);
  });

  it('lets only the author delete a draft, and the author or the organizer a published list', async () => {
    const family = await makeFamily('anna', 'boris', 'carl');
    const draft = await makeList('boris', 'Черновик', ['apple'], { publish: false });
    const published = await makeList('boris', 'Общий', ['apple']);
    expect((await anna.deleteList(draft)).status).toBe(404);
    expect((await familyApi('carl').deleteList(published)).body.code).toBe('LIST_DELETE_FORBIDDEN');
    const flags = async (api: typeof anna) =>
      (await api.lists()).body.lists.map((l: { name: string; canDelete: boolean }) => [
        l.name,
        l.canDelete,
      ]);
    expect(await flags(anna)).toEqual([['Общий', true]]);
    expect(await flags(familyApi('carl'))).toEqual([['Общий', false]]);
    expect(await flags(boris)).toEqual([
      ['Черновик', true],
      ['Общий', true],
    ]);
    expect((await boris.deleteList(draft)).status).toBe(200);
    expect((await anna.deleteList(published)).status).toBe(200);
    const events = await h.eventsOf(family);
    expect(events.map(({ type }) => type).slice(3)).toEqual(['list_published', 'list_deleted']);
    expect(events.at(-1)).toMatchObject({ actorId: 'anna', listId: null, listName: 'Общий' });
    expect(await h.db.familyList.count()).toBe(0);
  });

  it('completes once when two people press at the same time, in both orders', async () => {
    const family = await makeFamily('anna', 'boris');
    for (const [first, second] of [
      [anna, boris],
      [boris, anna],
    ]) {
      const listId = await makeList('anna', 'Гонка', ['apple']);
      await h.inOrder(
        'families',
        family,
        () => first.complete(listId),
        () => second.complete(listId)
      );
      const list = await h.db.familyList.findUniqueOrThrow({ where: { id: listId } });
      expect(list.completedById).toBe(first === anna ? 'anna' : 'boris');
      expect(await h.db.familyEvent.count({ where: { listId, type: 'list_completed' } })).toBe(1);
    }
  });

  it('takes a product that is deleted at the same time either whole or not at all', async () => {
    const family = await makeFamily('anna');
    const listId = await makeList('anna', 'Список', ['pear']);
    const removed = await h.inOrder('families', family, () =>
      anna.add(listId, { productId: 'apple' })
    );
    expect(removed[0].status).toBe(200);
    await h.db.product.delete({ where: { id: 'apple' } });
    expect((await anna.add(listId, { productId: 'apple' })).body.code).toBe('PRODUCT_NOT_FOUND');
    expect((await anna.list(listId)).body.list.items).toHaveLength(2);
  });

  // FR-8: PostgreSQL ends one of two transactions that wait for each other; the request succeeds.
  it('repeats a write that lost a deadlock, a bounded number of times', async () => {
    const family = await makeFamily('anna');
    const listId = await makeList('anna', 'Список', ['pear']);
    const ready = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    // The family first and the person after it: the wrong order on purpose.
    const rival = h.db.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '10s'`);
        await tx.$queryRaw`SELECT id FROM families WHERE id = ${family} FOR UPDATE`;
        ready.resolve();
        await go.promise;
        await tx.$queryRaw`SELECT id FROM users WHERE id = 'anna' FOR UPDATE`;
      },
      { timeout: 20_000 }
    );
    await ready.promise;
    const added = anna.add(listId, { productId: 'apple' });
    await h.waitForLocks(1);
    go.resolve();
    expect((await added).status).toBe(200);
    await rival;
    expect((await anna.list(listId)).body.list.items).toHaveLength(2);
    expect(await h.db.familyEvent.count({ where: { type: 'item_added' } })).toBe(1);
  });

  describe('the public catalogue next to a product of a family (FR-8a, AC-1a)', () => {
    it('keeps public counts and rejects deletion of either nonempty category', async () => {
      const family = await makeFamily('anna', 'boris');
      await h.familyProduct(family);
      const before = await h.stateOf();
      const { GET } = await import('@/app/api/categories/route');
      const counts = (await (await as('anna', () => GET(request('GET')))).json()) as {
        id: string;
        _count: { products: number };
      }[];
      expect(counts.map((c) => [c.id, c._count.products])).toEqual([
        ['fruit', 6],
        ['home', 1],
      ]);

      const { DELETE } = await import('@/app/api/categories/[categoryId]/route');
      const remove = async (categoryId: string) => {
        const response = await as('admin', () =>
          DELETE(request('DELETE'), { params: Promise.resolve({ categoryId }) })
        );
        return { status: response.status, body: await response.json() };
      };
      expect(await remove('home')).toMatchObject({
        status: 409,
        body: { code: 'CATEGORY_IN_USE' },
      });
      expect(await h.stateOf()).toEqual(before);
      expect((await remove('fruit')).status).toBe(409);
      expect(await h.stateOf()).toEqual(before);
    });

    it('accepts and shows the product in a list of this family only', async () => {
      const family = await makeFamily('anna', 'boris');
      await makeFamily('carl');
      await h.familyProduct(family);
      const listId = await makeList('anna', 'Список', ['fam-jam']);
      expect((await boris.list(listId)).body.list.items[0].product).toMatchObject({
        id: 'fam-jam',
        name: 'Наше варенье',
      });
      const other = await makeList('carl', 'Чужой', ['apple']);
      expect((await familyApi('carl').add(other, { productId: 'fam-jam' })).body.code).toBe(
        'PRODUCT_NOT_FOUND'
      );
    });
  });
});
