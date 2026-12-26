// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  familyApi,
  makeFamily,
  openFamilyDatabase,
  request,
  url,
  type State,
} from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/family-harness')).rateLimitMock(original as () => Promise<object>)
);

const NAME = 'Тайная антоновка';
const PRIVATE = 'Тайный пирог';
const SECRET = /антоновка|пирог|own-anna|secret-pie/i;

// AC-7 of AGE-1980: the owner of own variants, who is also in a family, deletes the account.
describe.skipIf(!url)('the deletion of a person with own variants', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  let familyList: string;
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  /** Anna is author and buyer in the family; boris has bought the shared variant there. */
  async function seed({ own }: { own: boolean }) {
    await h.seedPeople();
    await makeFamily('anna', 'boris');
    const anna = familyApi('anna');
    const boris = familyApi('boris');
    familyList = (await anna.newList('Ужин')).body.id;
    const added = await anna.add(
      familyList,
      { productId: 'apple', variantId: 'gala', note: 'две штуки' },
      { productId: 'pear', note: 'спелые' }
    );
    expect(added.status).toBe(200);
    expect((await anna.publish(familyList)).status).toBe(200);
    const { items } = (await boris.list(familyList)).body.list;
    expect((await boris.update(familyList, items[0].id, { isPurchased: true })).status).toBe(200);
    expect((await anna.update(familyList, items[1].id, { isPurchased: true })).status).toBe(200);

    if (own) {
      await h.db.productVariant.create({
        data: {
          id: 'own-anna',
          name: NAME,
          nameEn: NAME,
          emoji: '',
          productId: 'apple',
          createdById: 'anna',
        },
      });
      await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'own-anna' } });
    }
    for (const userId of ['anna', 'boris']) {
      const variantId = userId === 'boris' ? 'gala' : own ? 'own-anna' : null;
      await h.db.list.create({
        data: { userId, name: 'Мой', items: { create: { productId: 'apple', variantId } } },
      });
      await h.db.listHistory.create({
        data: {
          userId,
          listName: 'Прошлый',
          items: {
            create: {
              productId: 'apple',
              variantId,
              productName: 'Яблоко',
              productNameEn: 'Apple',
              variantName: userId === 'boris' ? 'Гала' : own ? NAME : null,
              categoryName: 'Фрукты',
              categoryNameEn: 'Fruit',
              productEmoji: '',
              addedAt: new Date(),
            },
          },
        },
      });
    }
  }

  /** Answers the question of the family, as a screen does. */
  const DELETIONS = {
    'the person': (consent?: unknown) => familyApi('anna').deleteAccount(consent),
    'an administrator': (consent?: unknown) => familyApi('admin').deleteUser('anna', consent),
  };
  async function deleteAnna(by: keyof typeof DELETIONS) {
    const question = await DELETIONS[by]();
    expect(question.body.code).toBe('CONSENT_REQUIRED');
    expect((await DELETIONS[by](question.body.consent)).status).toBe(200);
    expect(await h.db.user.count({ where: { id: 'anna' } })).toBe(0);
  }

  /** Two runs of one story differ in times, hashes and the ids of new rows; nothing else may. */
  const comparable = (state: State) =>
    Object.fromEntries(
      Object.entries(state).map(([table, rows]) => [
        table,
        rows
          // The marks of removals are never deleted, so those of the earlier runs are still there.
          .filter((row) => table !== 'family_removals' || row.familyId === state.families[0].id)
          .map((row) =>
            JSON.stringify(row)
              .replace(/"\d{4}-\d\d-\d\dT[^"]*"/g, '"T"')
              .replace(/"\$2[^"]+"/g, '"HASH"')
              .replace(/"(c[a-z0-9]{24}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})"/g, '"ID"')
          )
          .sort(),
      ])
    );

  it.each(Object.keys(DELETIONS) as (keyof typeof DELETIONS)[])(
    'by %s: everything else ends as without own variants',
    async (by) => {
      await seed({ own: false });
      await deleteAnna(by);
      const without = comparable(await h.stateOf());

      await seed({ own: true });
      const { GET } = await import('@/app/api/account/export/route');
      const exported = await (await as('anna', () => GET(request('GET')))).json();
      expect(exported.createdVariants).toMatchObject([{ name: NAME }]);
      await deleteAnna(by);
      const state = await h.stateOf();
      expect(comparable(state)).toEqual(without);
      expect(JSON.stringify(state)).not.toMatch(SECRET);

      // And that end is the lawful one: boris has all of it.
      expect(state.product_variants).toHaveLength(2);
      expect(state.items).toMatchObject([{ variantId: 'gala' }]);
      expect(state.list_history_items).toMatchObject([{ variantId: 'gala', variantName: 'Гала' }]);
      const { items } = (await familyApi('boris').list(familyList)).body.list;
      expect(
        items.map(
          (item: { isPurchased: boolean; note: string; variant: { name: string } | null }) => [
            item.variant?.name,
            item.note,
            item.isPurchased,
          ]
        )
      ).toEqual([
        ['Гала', 'две штуки', true],
        [undefined, 'спелые', true],
      ]);
    }
  );

  // No route writes such a row. Only its reference is wrong: the names in it are lawful or empty.
  describe('a wrong reference in the item of another member', () => {
    beforeEach(async () => {
      await seed({ own: true });
      await h.db.product.create({
        data: {
          id: 'secret-pie',
          name: PRIVATE,
          nameEn: PRIVATE,
          emoji: '',
          categoryId: 'home',
          isGlobal: false,
          createdById: 'anna',
        },
      });
    });

    it.each([
      [
        'the own variant, with a shared name',
        { productId: 'apple', variantId: 'own-anna' },
        'Гала',
      ],
      ['the own variant, without a name', { productId: 'apple', variantId: 'own-anna' }, null],
      ['the private product', { productId: 'secret-pie', variantId: null }, null],
      ['both', { productId: 'secret-pie', variantId: 'own-anna' }, null],
    ])('%s: the item stays and no name of anna is shown', async (_name, reference, variantName) => {
      const boris = familyApi('boris');
      const [wrong] = await h.db.familyItem.findMany({ where: { variantId: 'gala' } });
      await h.db.familyItem.update({
        where: { id: wrong.id },
        data: {
          ...reference,
          variantName,
          variantNameEn: variantName,
          variantNameEs: null,
          addedById: 'boris',
        },
      });
      const look = async (listId: string) => {
        const answer = await boris.list(listId);
        expect(answer.status).toBe(200);
        expect(JSON.stringify(answer.body)).not.toMatch(SECRET);
        const items: { note: string; product: { name: string } }[] = answer.body.list.items;
        expect(items.map(({ note, product }) => [note, product.name])).toEqual([
          ['две штуки', 'Яблоко'],
          ['спелые', 'Груша'],
        ]);
      };
      await look(familyList);
      await deleteAnna('the person');
      await look(familyList);
      expect((await boris.complete(familyList)).status).toBe(200);
      const again = await boris.again(familyList);
      expect(again.status).toBe(200);
      await look(again.body.id);
      expect(JSON.stringify(await h.stateOf())).not.toMatch(SECRET);
    });

    it('control: a lawful shared name is still shown after its variant is gone', async () => {
      await h.db.productVariant.delete({ where: { id: 'gala' } });
      const [item] = (await familyApi('boris').list(familyList)).body.list.items;
      expect(item).toMatchObject({ note: 'две штуки', variant: { name: 'Гала' } });
      expect(await h.db.familyItem.count({ where: { variantId: { not: null } } })).toBe(0);
    });
  });
});
