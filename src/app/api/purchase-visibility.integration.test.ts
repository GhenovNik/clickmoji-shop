// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { as, openFamilyDatabase, PASSWORD, request, url } from '@/test/family-harness';
import { useDisposableDatabase } from '@/test/own-database';
import { deleteUserAsAdministrator } from '@/lib/family/membership';
import { cleanupInactiveGuests } from '@/lib/guest-cleanup';
import { undoRegistration } from '@/lib/registration-undo';
import { DELETE as closeAccount } from './account/route';
import { GET as exportAccount } from './account/export/route';
import { GET as categories } from './categories/route';
import { GET as history } from './history/route';
import { POST as init } from './lists/init/route';
import { GET as products } from './products/route';
import { DELETE, PUT } from './users/[userId]/route';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) => ({
  ...(await original<typeof import('@/lib/auth-security')>()),
  checkRateLimit: async () => ({ allowed: true }),
}));

describe.skipIf(!url)('personal purchases on disposable PostgreSQL', () => {
  const fresh = useDisposableDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  beforeAll(async () => {
    h = openFamilyDatabase(await fresh());
    const [version] = await h.db.$queryRaw<{ major: number }[]>`
      SELECT current_setting('server_version_num')::int / 10000 AS major`;
    expect(version.major).toBe(17);
  }, 60_000);
  afterAll(async () => h?.db.$disconnect());
  beforeEach(async () => {
    await h.seedPeople();
    vi.stubEnv('ADMIN_OWNER_ID', 'admin');
  });

  it.each([
    ['en', 'ru', 'Main'],
    ['ru', 'en', 'Основной'],
  ])('queues %s before %s on the same guest row', async (first, second, name) => {
    const { id } = await h.db.user.create({
      data: {
        email: 'guest_first@guest.clickmoji.invalid',
        isGuest: true,
        guestLastActiveAt: new Date(),
      },
    });
    const start = (locale: string) => () => {
      const headers = { 'accept-language': locale };
      return as(id, () => init(request('POST', undefined, { headers })), true);
    };
    const [a, b] = await h.inOrder('users', id, start(first), start(second));
    expect([a.status, b.status]).toEqual([200, 200]);
    const lists = await h.db.list.findMany({ where: { userId: id } });
    expect(lists).toMatchObject([{ name, isActive: true }]);
    const result = await a.json();
    expect(result).toMatchObject([{ id: lists[0].id, name, _count: { items: 0 } }]);
    expect(await b.json()).toEqual(result);
    expect(await h.db.funnelEvent.count({ where: { userId: id, type: 'LIST_CREATE' } })).toBe(1);
  });

  it('protects the owner until another administrator takes over', async () => {
    await h.db.user.update({ where: { id: 'anna' }, data: { role: 'ADMIN' } });
    const target = { params: Promise.resolve({ userId: 'admin' }) };
    const demote = (actor: string) =>
      as(actor, () => PUT(request('PUT', { role: 'USER' }), target));
    const close = () => as('admin', () => closeAccount(request('DELETE', { password: PASSWORD })));
    expect((await demote('anna')).status).toBe(403);
    const before = await h.stateOf();
    expect((await close()).status).toBe(409);
    expect((await demote('admin')).status).toBe(409);
    expect((await as('admin', () => DELETE(request('DELETE'), target))).status).toBe(409);
    expect(await h.stateOf()).toEqual(before);
    vi.stubEnv('ADMIN_OWNER_ID', 'anna');
    expect((await demote('admin')).status).toBe(403);
    expect((await demote('anna')).status).toBe(200);
    expect((await close()).status).toBe(200);
    expect(await h.db.user.findUnique({ where: { id: 'admin' } })).toBeNull();
  });

  // Every internal deletion, on a row that would go if it were not the owner's.
  const longAgo = new Date('2020-01-01T00:00:00Z');
  it.each([
    [
      'the undone registration',
      { emailVerified: null },
      async (id: string) => (await undoRegistration(id)) === 'removed',
    ],
    [
      'the deletion by an administrator',
      {},
      (userId: string) => deleteUserAsAdministrator({ userId, actorId: 'admin', consent: null }),
    ],
    [
      'the cleanup of guests',
      { isGuest: true, guestLastActiveAt: longAgo },
      async () => (await cleanupInactiveGuests({ db: h.db })).deletedCount === 1,
    ],
  ] as const)('%s keeps the owner and removes another', async (_name, data, run) => {
    await h.db.user.create({ data: { id: 'target', email: 'target@example.test', ...data } });
    vi.stubEnv('ADMIN_OWNER_ID', 'target');
    expect(await run('target')).toBe(false);
    expect(await h.db.user.count({ where: { id: 'target' } })).toBe(1);
    vi.stubEnv('ADMIN_OWNER_ID', 'admin');
    expect(await run('target')).toBe(true);
    expect(await h.db.user.count({ where: { id: 'target' } })).toBe(0);
  });

  async function privateProducts() {
    await h.db.family.create({ data: { id: 'fam', name: 'Family' } });
    await h.familyProduct('fam');
    for (const [id, createdById] of [
      ['plum', 'anna'],
      ['cherry', 'boris'],
    ]) {
      await h.db.product.update({ where: { id }, data: { isGlobal: false, createdById } });
    }
  }

  it('counts exactly the anonymous catalogue, excluding personal and family rows', async () => {
    await privateProducts();
    const counts = await (await categories()).json();
    expect(counts).toHaveLength(2);
    for (const { id, _count } of counts) {
      const path = `/api/products?categoryId=${id}`;
      const response = await products(request('GET', undefined, { path }));
      expect(response.status).toBe(200);
      expect(await response.json()).toHaveLength(_count.products);
    }
  });

  it('applies the same provenance and variant rules in both reads', async () => {
    await privateProducts();
    await h.db.productVariant.create({
      data: {
        id: 'foreign-variant',
        productId: 'cherry',
        name: 'Gala',
        nameEn: 'Gala en',
        emoji: '*',
        createdById: 'boris',
      },
    });
    const row = (id: string, productId: string | null, variantId: string | null = null) => ({
      id,
      productId,
      variantId,
      productName: id,
      productNameEn: `${id} en`,
      productNameEs: `${id} es`,
      productEmoji: '*',
      variantName: 'Gala',
      variantNameEn: 'Gala en',
      variantNameEs: 'Gala es',
      variantEmoji: '*',
      note: 'two',
      categoryName: 'Fruit',
      addedAt: new Date(),
    });
    await h.db.listHistory.create({
      data: {
        userId: 'anna',
        listName: 'Done',
        items: {
          create: [
            row('shared', 'apple', 'gala'),
            row('own', 'plum'),
            row('foreign', 'cherry'),
            row('family', 'fam-jam'),
            row('unknown', null),
            row('linked', null, 'gala'),
            { ...row('marked', null), productWasOwn: true },
            { ...row('verified', null), variantWasVisible: true },
            { ...row('crossed', 'plum', 'gala'), variantWasVisible: true },
            {
              ...row('marked-foreign', null, 'foreign-variant'),
              productWasOwn: true,
              variantWasVisible: true,
            },
          ],
        },
      },
    });
    const shown = await as('anna', () => history(request('GET')));
    const file = await as('anna', () => exportAccount(request('GET')));
    expect([shown.status, file.status]).toEqual([200, 200]);
    for (const [entry] of [await shown.json(), (await file.json()).history]) {
      const rows = Object.fromEntries(entry.items.map((item: { id: string }) => [item.id, item]));
      expect(Object.keys(rows).sort()).toEqual([
        'crossed',
        'linked',
        'marked',
        'marked-foreign',
        'own',
        'shared',
        'unknown',
        'verified',
      ]);
      expect(rows.verified).toMatchObject({
        productName: '—',
        variantName: 'Gala',
        variantNameEn: 'Gala en',
        variantNameEs: 'Gala es',
      });
      expect(rows.shared).toMatchObject({ productName: 'shared', variantName: 'Gala' });
      expect(rows.linked).toMatchObject({ productName: '—', variantName: 'Gala' });
      expect(rows.unknown).toMatchObject({
        productName: '—',
        productNameEn: null,
        productNameEs: null,
        note: 'two',
      });
      expect(rows.own.productName).toBe('own');
      // The mark speaks for the product only: a variant with no link could be anybody's.
      expect(rows.marked.productName).toBe('marked');
      expect(rows['marked-foreign'].productName).toBe('marked-foreign');
      for (const id of ['unknown', 'own', 'marked', 'marked-foreign', 'crossed']) {
        const item = rows[id];
        expect(item).toMatchObject({ variantName: null, variantNameEn: null, variantNameEs: null });
        expect(item.variantEmoji ?? null).toBeNull();
      }
      for (const item of entry.items) {
        expect(item).not.toHaveProperty('productWasOwn');
        expect(item).not.toHaveProperty('variantWasVisible');
      }
    }
  });
});
