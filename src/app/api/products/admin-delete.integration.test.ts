// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { modalFooterDatabaseUrl } from '../../../../tests/e2e/fixtures/modal-footer-db-config';
import { as, openFamilyDatabase, request } from '@/test/family-harness';
import { useDisposableDatabase } from '@/test/own-database';
import { DELETE as removeCategory } from '../categories/[categoryId]/route';
import { POST as addItems } from '../lists/[listId]/items/route';
import { POST as star } from '../favorites/route';
import { POST as create } from './route';
import { DELETE, PUT } from './[productId]/route';
import { POST as move } from './move-category/route';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);

// Use only the server of the loopback PostgreSQL 17 fixture. Our own database starts at template0.
const source =
  process.env.ADMIN_DELETE_TEST_DATABASE_URL ??
  modalFooterDatabaseUrl(process.env.MODAL_FOOTER_TEST_DATABASE_URL);

describe.skipIf(!source)('admin catalogue deletion on PostgreSQL', () => {
  const fresh = useDisposableDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  beforeAll(async () => {
    const path = new URL(source!).pathname;
    if (!['/admin_delete_test', '/clickmoji_modal_footer_test'].includes(path)) {
      throw new Error('Expected the disposable admin deletion or CI fixture');
    }
    h = openFamilyDatabase(await fresh(source!));
    const [v] = await h.db.$queryRaw<{ major: number }[]>`
      SELECT current_setting('server_version_num')::int / 10000 AS major`;
    expect(v.major).toBe(17);
  }, 60_000);
  afterAll(async () => h?.db.$disconnect());
  beforeEach(async () => {
    await h.seedPeople();
    await h.db.category.create({
      data: { id: 'empty', name: 'New', nameEn: 'New', order: 3, emoji: '' },
    });
    await h.db.list.create({ data: { id: 'list', userId: 'anna', name: 'List' } });
  });

  const admin = (run: () => Promise<Response>) => as('admin', run);
  const params = (productId: string) => ({ params: Promise.resolve({ productId }) });
  const category = (categoryId: string, locale = 'en') =>
    admin(() =>
      removeCategory(request('DELETE', undefined, { headers: { 'accept-language': locale } }), {
        params: Promise.resolve({ categoryId }),
      })
    );
  const remove = (id = 'apple') => admin(() => DELETE(request('DELETE'), params(id)));
  const save = (id = 'apple') =>
    admin(() => PUT(request('PUT', { name: 'Changed', variants: [] }), params(id)));
  const privateCard = async (kind: string) => {
    if (kind === 'family') {
      await h.db.family.create({ data: { id: 'fam', name: 'Family' } });
      await h.familyProduct('fam');
      return 'fam-jam';
    }
    await h.db.product.update({
      where: { id: 'soap' },
      data: { isGlobal: false, createdById: kind === 'orphan' ? null : 'anna' },
    });
    return 'soap';
  };
  const refused = async (run: () => Promise<Response>, status = 409) => {
    const before = await h.stateOf();
    const response = await run();
    expect(response.status).toBe(status);
    const { error } = await response.json();
    expect(error).toMatch(/\S/);
    expect(await h.stateOf()).toEqual(before);
    return error as string;
  };

  it.each(['shared', 'personal', 'family'])('keeps a category with a %s product', async (kind) => {
    if (kind !== 'shared') await privateCard(kind);
    if (kind === 'family') await h.db.product.delete({ where: { id: 'soap' } });
    await refused(() => category('home'));
  });

  it('explains a nonempty category without naming any family in all three languages', async () => {
    for (const [locale, text] of [
      ['ru', /товар/],
      ['en', /product/],
      ['es', /producto/],
    ] as const) {
      const reason = await refused(() => category('fruit', locale));
      expect(reason).toMatch(text);
      expect(reason).not.toMatch(/семь|famil/i);
    }
  });

  it('allows empty category, unused product and omitted unused variant', async () => {
    expect((await category('empty')).status).toBe(200);
    expect((await remove('pear')).status).toBe(200);
    expect((await save()).status).toBe(200);
    expect(await h.db.productVariant.count()).toBe(0);
  });

  it('protects a personal variant even with no references', async () => {
    await h.db.productVariant.create({
      data: { name: 'Mine', nameEn: 'Mine', emoji: '', productId: 'apple', createdById: 'anna' },
    });
    await refused(remove);
  });

  it('protects a saved picture even on an inconsistent shared card', async () => {
    await h.db.personalEmoji.create({
      data: { token: 'x'.repeat(43), userId: 'anna', productId: 'apple', bytes: Buffer.from('x') },
    });
    await refused(remove);
  });

  it('explains a single star in each locale and never partially saves the form', async () => {
    await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'gala' } });
    for (const [locale, text] of [
      ['ru', /избранном/],
      ['en', /favorites/],
      ['es', /favoritos/],
    ] as const) {
      const headers = { 'accept-language': locale };
      const target = params('apple');
      const edit = { name: 'Other', categoryId: 'empty', variants: [] };
      const product = await refused(() =>
        admin(() => DELETE(request('DELETE', undefined, { headers }), target))
      );
      const variant = await refused(() =>
        admin(() => PUT(request('PUT', edit, { headers }), target))
      );
      expect(product).toMatch(text);
      expect(variant).toMatch(text);
      expect(variant).not.toBe(product);
    }
  });

  async function link(kind: string, variant: boolean) {
    // The two foreign keys are independent. No direct product reference may mask a variant bug.
    const productId = variant ? 'pear' : 'apple';
    const variantId = variant ? 'gala' : null;
    const userId = 'anna';
    if (kind === 'item') {
      await h.db.item.create({ data: { productId, variantId, listId: 'list', note: '2 kg' } });
    } else if (kind === 'family') {
      await h.db.familyList.create({
        data: {
          family: { create: { name: 'Family' } },
          name: 'List',
          items: { create: { productId, variantId, productName: 'Fruit' } },
        },
      });
    } else if (kind === 'history') {
      await h.db.listHistory.create({
        data: {
          userId,
          listName: 'Done',
          items: {
            create: {
              productId: variant ? null : productId,
              variantId,
              productName: 'Fruit',
              categoryName: 'Food',
              productEmoji: '',
              addedAt: new Date(),
            },
          },
        },
      });
    } else if (variantId) {
      await h.db.variantFavorite.create({ data: { userId, variantId } });
    } else {
      await h.db.favorite.create({ data: { userId, productId } });
    }
  }

  describe.each(['item', 'family', 'history', 'favorite'])('%s', (kind) => {
    it('blocks product deletion by product id', async () => {
      await link(kind, false);
      await refused(remove);
    });
    it('blocks product deletion by variant id alone', async () => {
      await link(kind, true);
      await refused(remove);
    });
    it('rejects the entire form when a referenced variant disappears', async () => {
      await link(kind, true);
      await refused(save);
    });
  });

  describe.each(['personal', 'orphan', 'family'])('%s product', (kind) => {
    it.each(['edit', 'delete', 'move'])('refuses %s like a missing id', async (action) => {
      const id = await privateCard(kind);
      const run = (target: string) => {
        if (action === 'edit') return save(target);
        if (action === 'delete') return remove(target);
        return admin(() =>
          move(request('POST', { productIds: ['apple', target], newCategoryId: 'empty' }))
        );
      };
      expect(await refused(() => run(id), 404)).toEqual(await refused(() => run('unknown'), 404));
    });
  });

  const cases = [
    ['item', 'products', 'apple'],
    ['favorite', 'products', 'apple'],
    ['variant star', 'product_variants', 'gala'],
    ['form vs star', 'product_variants', 'gala'],
    ['create', 'categories', 'empty'],
  ] as const;
  describe.each(cases)('%s vs removal', (kind, table, id) => {
    it.each([true, false])('add first: %s', async (first) => {
      const add = () => {
        if (kind === 'create') {
          return admin(() =>
            create(request('POST', { categoryId: id, name: 'Tea', nameEn: 'Tea' }))
          );
        }
        if (kind === 'item') {
          return as('anna', () =>
            addItems(request('POST', { items: [{ productId: id, note: '2 kg' }] }), {
              params: Promise.resolve({ listId: 'list' }),
            })
          );
        }
        const body = kind === 'favorite' ? { productId: id } : { variantId: id };
        return as('anna', () => star(request('POST', body)));
      };
      const drop = () => {
        if (kind === 'create') return category(id);
        return kind === 'form vs star' ? save() : remove();
      };
      const [a, b] = await h.inOrder(table, id, first ? add : drop, first ? drop : add);
      const [added, removed] = first ? [a, b] : [b, a];
      expect([added.status, removed.status]).toEqual(first ? [200, 409] : [404, 200]);
      const { db } = h;
      const live = first ? 1 : 0;
      if (kind === 'create') {
        expect(await db.category.count({ where: { id } })).toBe(live);
        expect(await db.product.count({ where: { categoryId: id } })).toBe(live);
        return;
      }
      expect(await db.product.count({ where: { id: 'apple' } })).toBe(
        kind === 'form vs star' ? 1 : live
      );
      expect(await db.productVariant.count({ where: { id: 'gala' } })).toBe(live);
      if (kind === 'item') expect(await db.item.count({ where: { note: '2 kg' } })).toBe(live);
      else if (kind === 'favorite') expect(await db.favorite.count()).toBe(live);
      else expect(await db.variantFavorite.count()).toBe(live);
    });
  });
});
