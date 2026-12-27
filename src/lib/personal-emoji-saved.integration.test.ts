// @vitest-environment node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupInactiveGuests } from '@/lib/guest-cleanup';
import { promoteGuestAccount } from '@/lib/guest-promotion';
import { savePersonalPicture } from '@/lib/personal-emoji';
import { cardId } from '@/lib/product-card';
import { undoRegistration } from '@/lib/registration-undo';
import { newImportRequestId } from '@/lib/import-request';
import { lockProductCreation } from '@/lib/services/product-creation';
import { familyApi, openFamilyDatabase, PASSWORD, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import {
  brokenPictures,
  call,
  drawn,
  google,
  limit,
  makeDraft,
  makeProduct,
  pictureFor,
  press,
  readLogs,
  save,
  textPress,
  type Viewer,
} from '@/test/personal-emoji-harness';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/personal-emoji-harness')).limitMock(original as () => Promise<object>)
);
vi.mock('@google/genai', async () => (await import('@/test/personal-emoji-harness')).googleMock);

const NAME = 'Quince jelly';
const HOUR = 60 * 60 * 1000;
const MINUTE = 60_000;
const OTHERS: Viewer[] = ['boris', 'admin', 'guest', null];

const database = ownDatabase();

// AC-9, AC-10, AC-11 and AC-14 of AGE-2098: what is kept, who gets it, and how it goes.
describe.skipIf(!url)('a kept personal picture', { timeout: 30_000 }, () => {
  let h: ReturnType<typeof openFamilyDatabase>;

  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
  }, 60_000);
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  beforeEach(async () => {
    vi.stubEnv('PERSONAL_EMOJI_ENABLED', '1');
    vi.stubEnv('OWN_VARIANTS_ENABLED', '1');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    limit.keys = [];
    limit.allowed = true;
    readLogs();
    google.mockReset().mockImplementation(() => drawn());
    await emptyPictureAccount(h.db);
    await h.seedPeople();
    await acceptPictures(h.db);
    await h.db.user.create({ data: { id: 'guest', email: 'guest@example.test', isGuest: true } });
  }, 30_000);
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    // The rule of the two rows holds after every story.
    expect(await brokenPictures(h.db)).toBe(0);
    const rows = await h.db.personalEmoji.findMany({ include: { product: true } });
    for (const { token, userId, product } of rows) {
      expect([product.imageUrl, product.createdById, product.isGlobal]).toEqual([
        `/api/personal-emoji/${token}`,
        userId,
        false,
      ]);
    }
  });

  const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  const keep = (viewer: string, token: string, more: object = {}) =>
    save(viewer, { token, name: NAME, categoryId: 'home', ...more });
  const privateProducts = (createdById: string) =>
    h.db.product.findMany({ where: { createdById } });
  const productOf = (id: string) => h.db.product.findUnique({ where: { id } });

  describe('AC-9 the save', () => {
    it('AC-9 a draft of 23:59 hours becomes one private product; no attempt, no money', async () => {
      const token = await makeDraft('anna');
      const money = await h.db.aiMonthlyBudget.findMany();
      later(24 * HOUR - MINUTE);
      const { status, body } = await keep('anna', token);
      expect([status, body.alreadySaved]).toEqual([200, false]);
      expect(await privateProducts('anna')).toMatchObject([
        {
          id: body.product.id,
          isGlobal: false,
          familyId: null,
          categoryId: 'home',
          name: NAME,
          nameEn: NAME,
          imageUrl: `/api/personal-emoji/${token}`,
          emojiPending: false,
        },
      ]);
      expect((await pictureFor('anna', token)).status).toBe(200);
      expect(await h.db.personalEmojiDraft.count()).toBe(0);
      expect(await h.db.aiMonthlyBudget.findMany()).toEqual(money);
      expect(await h.db.imageAiCall.count()).toBe(1);
      expect(google).toHaveBeenCalledTimes(1);
      expect((await h.db.user.findUnique({ where: { id: 'anna' } }))!.createdProductsCount).toBe(1);
    });

    it('AC-9 a draft of 24:01 hours is refused, shown to nobody and deleted', async () => {
      const token = await makeDraft('anna');
      later(24 * HOUR + MINUTE);
      expect((await pictureFor('anna', token)).status).toBe(404);
      const { status, body } = await keep('anna', token);
      expect([status, body.code]).toEqual([409, 'personal_draft_expired']);
      expect(await privateProducts('anna')).toEqual([]);
      expect(await h.db.personalEmojiDraft.count()).toBe(0);
      expect((await keep('anna', token)).body.code).toBe('personal_draft_expired');
      expect((await call('anna', 'personal-emoji GET')).body.draft).toBeNull();
    });

    it('AC-9 one request deletes at most 100 expired drafts, of anybody, and no other', async () => {
      const ids = Array.from({ length: 103 }, (_, index) => `old-${index}`);
      await h.db.user.createMany({ data: ids.map((id) => ({ id, email: `${id}@example.test` })) });
      await h.db.personalEmojiDraft.createMany({
        data: ids.map((userId) => ({
          userId,
          token: userId.padEnd(43, 'x'),
          name: '',
          source: 'text',
          bytes: Buffer.from('x'),
          expiresAt: new Date(Date.now() - MINUTE),
        })),
      });
      const token = await makeDraft('anna');
      expect(await h.db.personalEmojiDraft.count()).toBe(4);
      await call('boris', 'personal-emoji GET');
      expect(await h.db.personalEmojiDraft.findMany()).toMatchObject([{ token }]);
    });

    it('AC-9 a draft replaced in another tab is refused and the newer one stays', async () => {
      const first = await makeDraft('anna');
      const second = await makeDraft('anna', 'Medlar paste');
      const { status, body } = await keep('anna', first);
      expect([status, body.code]).toEqual([409, 'personal_draft_replaced']);
      expect(await privateProducts('anna')).toEqual([]);
      expect((await pictureFor('anna', first)).status).toBe(404);
      expect((await pictureFor('anna', second)).status).toBe(200);
      expect((await keep('anna', second, { name: 'Medlar paste' })).status).toBe(200);
    });

    it('AC-9 saved twice at once and once later: one product', async () => {
      const token = await makeDraft('anna');
      const both = await h.inOrder(
        'users',
        'anna',
        () => keep('anna', token),
        () => keep('anna', token, { name: 'Another name' })
      );
      const third = await keep('anna', token);
      expect([...both, third].map(({ status }) => status)).toEqual([200, 200, 200]);
      expect([...both, third].map(({ body }) => body.alreadySaved).sort()).toEqual([
        false,
        true,
        true,
      ]);
      expect(new Set([...both, third].map(({ body }) => body.product.id)).size).toBe(1);
      expect(await privateProducts('anna')).toHaveLength(1);
      expect(await h.db.personalEmoji.count()).toBe(1);
    });

    it('AC-9 five saves at the same moment: one product', async () => {
      const token = await makeDraft('anna');
      const all = await Promise.all(Array.from({ length: 5 }, () => keep('anna', token)));
      expect(all.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200]);
      expect(await privateProducts('anna')).toHaveLength(1);
    });

    it('AC-9 after its product was deleted a save makes no second one', async () => {
      const { token, id } = await makeProduct('anna');
      await h.db.product.delete({ where: { id } });
      const { status, body } = await keep('anna', token);
      expect([status, body.code]).toEqual([409, 'personal_saved_gone']);
      expect(await privateProducts('anna')).toEqual([]);
      expect(await h.db.personalEmoji.count()).toBe(0);
    });

    it('AC-9 the product of an administrator is private too', async () => {
      const { id, token } = await makeProduct('admin');
      expect(await productOf(id)).toMatchObject({ isGlobal: false, createdById: 'admin' });
      expect((await call('anna', 'products GET')).text).not.toContain(token);
    });

    it('AC-9 an equal card refuses, a similar one asks, and the draft waits', async () => {
      const token = await makeDraft('anna');
      const exact = await keep('anna', token, { name: 'apple' });
      expect([exact.status, exact.body.code]).toEqual([409, 'personal_exact_card']);
      const similar = await keep('anna', token, { name: 'Plum jam' });
      expect([similar.status, similar.body.code, similar.body.canReject]).toEqual([
        409,
        'PRODUCT_CHOICE_REQUIRED',
        true,
      ]);
      expect(await privateProducts('anna')).toEqual([]);
      const confirmation = { name: 'Plum jam', rejected: similar.body.cards.map(cardId) };
      const created = await keep('anna', token, { name: 'Plum jam', confirmation });
      expect(created.status, created.text).toBe(200);
    });

    it('AC-9 a token of another person is refused like one that nobody has', async () => {
      const token = await makeDraft('anna');
      const nobodys = await keep('boris', 'x'.repeat(43));
      for (const viewer of ['boris', 'admin']) {
        expect(await keep(viewer, token)).toEqual(nobodys);
      }
      expect(nobodys.status).toBe(409);
      expect(await keep('boris', "' OR 1=1")).toEqual(nobodys);
      expect((await keep('guest', token)).status).toBe(403);
      expect((await call(null, 'personal-emoji/save POST', { body: { token } })).status).toBe(401);
      expect(await h.db.personalEmoji.count()).toBe(0);
      expect((await pictureFor('anna', token)).status).toBe(200);
    });

    it('AC-9 a wrong name, category or body changes nothing', async () => {
      const token = await makeDraft('anna');
      const codes = [];
      for (const more of [{ name: ' ' }, { name: 7 }, { categoryId: 'nowhere' }, { categoryId: 5 }])
        codes.push((await keep('anna', token, more)).body.code);
      expect(codes).toEqual([
        'personal_name_invalid',
        'personal_name_invalid',
        'personal_category_invalid',
        'personal_category_invalid',
      ]);
      expect(await privateProducts('anna')).toEqual([]);
      expect((await keep('anna', token)).status).toBe(200);
    });

    it('AC-9 a save and a new picture at once: the draft is saved or replaced, never lost', async () => {
      const token = await makeDraft('anna');
      const [saved, pressed] = await Promise.all([
        keep('anna', token),
        press('anna', textPress({ name: 'Medlar paste' })),
      ]);
      expect(pressed.status, pressed.text).toBe(200);
      const kept = await h.db.personalEmoji.count();
      expect([saved.status, kept]).toEqual(saved.status === 200 ? [200, 1] : [409, 0]);
      expect(await h.db.personalEmojiDraft.count()).toBe(1);
    });

    it('AC-9 a save waits for another creation of the person and finds its product', async () => {
      const token = await makeDraft('anna');
      const saving = await h.db.$transaction(
        async (tx) => {
          await lockProductCreation(tx, { id: 'anna', role: 'USER' });
          const running = keep('anna', token);
          await h.waitForLocks(1);
          await tx.product.create({
            data: {
              name: NAME,
              nameEn: NAME,
              emoji: '',
              categoryId: 'home',
              isGlobal: false,
              createdById: 'anna',
            },
          });
          return { running };
        },
        { timeout: 20_000 }
      );
      const { status, body } = await saving.running;
      expect([status, body.code]).toEqual([409, 'personal_exact_card']);
      expect(await privateProducts('anna')).toHaveLength(1);
      expect((await pictureFor('anna', token)).status).toBe(200);
    });

    it('AC-9 the deletion of the account first: the save finds nobody', async () => {
      const token = await makeDraft('anna');
      const [deleted, saved] = await h.inOrder(
        'users',
        'anna',
        () => familyApi('anna').deleteAccount(),
        () => keep('anna', token)
      );
      expect(deleted.status).toBe(200);
      expect([saved.status, saved.body.code]).toEqual([409, 'personal_press_invalid']);
      expect(await h.db.product.count({ where: { isGlobal: false } })).toBe(0);
    });

    it('AC-9 the save first: the deletion of the account takes the new product too', async () => {
      const token = await makeDraft('anna');
      const [saved, deleted] = await h.inOrder(
        'users',
        'anna',
        () => keep('anna', token),
        () => familyApi('anna').deleteAccount()
      );
      expect([saved.status, deleted.status]).toEqual([200, 200]);
      expect(await h.db.product.count({ where: { isGlobal: false } })).toBe(0);
      expect(await h.db.personalEmoji.count()).toBe(0);
    });
  });

  describe('AC-10 only the owner', () => {
    it('AC-10 the bytes with private headers for the owner; one equal 404 for everybody else', async () => {
      const replaced = await makeDraft('anna', 'First try');
      const kept = await makeProduct('anna');
      const draft = await makeDraft('anna', 'Medlar paste');
      for (const token of [kept.token, draft]) {
        const { status, headers, text } = await pictureFor('anna', token);
        expect(status).toBe(200);
        expect(text.startsWith('RIFF')).toBe(true);
        expect(headers).toMatchObject({
          'content-type': 'image/webp',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        });
      }
      const missing = await pictureFor('anna', 'x'.repeat(43));
      expect([missing.status, missing.text]).toEqual([404, '']);
      expect(missing.headers['cache-control']).toBe('private, no-store');
      for (const viewer of OTHERS) {
        for (const token of [kept.token, draft, replaced, 'x', '%00', 'x'.repeat(43)]) {
          expect([viewer, await pictureFor(viewer, token)]).toEqual([viewer, missing]);
        }
      }
      expect(await pictureFor('anna', replaced)).toEqual(missing);
      later(24 * HOUR + MINUTE);
      expect(await pictureFor('anna', draft)).toEqual(missing);
      expect((await pictureFor('anna', kept.token)).status).toBe(200);
    });

    it('AC-10 a row that its product does not show is served to nobody', async () => {
      const { id, token, imageUrl } = await makeProduct('anna');
      const statusWith = async (data: object) => {
        await h.db.product.update({ where: { id }, data });
        const { status } = await pictureFor('anna', token);
        await h.db.product.update({ where: { id }, data: { imageUrl, createdById: 'anna' } });
        return status;
      };
      expect(await statusWith({ imageUrl: null })).toBe(404);
      expect(await statusWith({ imageUrl: 'https://example.test/x.webp' })).toBe(404);
      expect(await statusWith({ createdById: 'boris' })).toBe(404);
      expect((await pictureFor('anna', token)).status).toBe(200);
    });

    /** Every route that answers with products, for a person who has a list, a history and favorites. */
    const readings = (id: string): [string, Parameters<typeof call>[2]?][] => [
      ['products GET'],
      ['products GET', { query: 'categoryId=home' }],
      ['search GET', { query: `q=${encodeURIComponent(NAME)}` }],
      ['products/smart-create POST', { body: { productName: 'Quince jely' } }],
      ['lists GET'],
      ['lists/[listId] GET', { params: { listId: `${id}-list` } }],
      [
        'lists/import-text POST',
        { body: { listId: `${id}-list`, requestId: newImportRequestId(), text: NAME } },
      ],
      [
        'lists/[listId]/items/[itemId] PUT',
        { params: { listId: `${id}-list`, itemId: `${id}-item` }, body: { note: 'x' } },
      ],
      ['history POST', { body: { listId: `${id}-list` } }],
      ['history GET'],
      ['history/[historyId]/restore POST', { params: { historyId: `${id}-history` }, body: {} }],
      ['favorites GET'],
      ['account/export GET'],
      ['personal-emoji GET'],
    ];
    /** Rows of this person that name the product, also when they should not exist. */
    async function rowsNaming(id: string, productId: string, imageUrl: string | null) {
      await h.db.list.create({
        data: {
          id: `${id}-list`,
          name: 'Mine',
          userId: id,
          isActive: true,
          items: { create: { id: `${id}-item`, productId } },
        },
      });
      await h.db.favorite.create({ data: { userId: id, productId } });
      await h.db.listHistory.create({
        data: {
          id: `${id}-history`,
          userId: id,
          listName: 'Yesterday',
          items: {
            create: {
              productId,
              productName: NAME,
              productEmoji: '',
              productImageUrl: imageUrl,
              categoryName: 'Home',
              addedAt: new Date(),
            },
          },
        },
      });
    }

    it('AC-10 no answer about products to another person has the token, and the owner sees it', async () => {
      const { id, token, imageUrl } = await makeProduct('anna');
      // An own variant shows the picture of its product: both switches are on.
      const variant = await call('anna', 'products/[productId]/variants POST', {
        params: { productId: id },
        body: { name: 'Sweet one' },
      });
      expect(variant.status, variant.text).toBeLessThan(300);
      for (const person of ['anna', 'boris', 'admin', 'guest']) {
        await rowsNaming(person, id, person === 'anna' ? imageUrl : null);
      }
      for (const viewer of ['boris', 'admin', 'guest', null]) {
        for (const [route, options] of readings(viewer ?? 'nobody')) {
          const { status, text, headers } = await call(viewer, route, options);
          const answer = `${viewer} ${route} ${status} ${text} ${JSON.stringify(headers)}`;
          expect(answer).not.toContain(token);
          expect(answer).not.toContain('Sweet one');
        }
      }
      const shown = [];
      for (const [route, options] of readings('anna')) {
        const { status, text } = await call('anna', route, options);
        expect([route, status < 400 || route.includes('smart-create')]).toEqual([route, true]);
        if (text.includes(token)) shown.push(route);
      }
      expect(shown).toEqual(
        expect.arrayContaining([
          'products GET',
          'search GET',
          'lists/[listId] GET',
          'history GET',
          'favorites GET',
        ])
      );
      expect(shown).not.toContain('account/export GET');
    });

    it('AC-10 INV-1 the download of the account has null in every place, and the row is there', async () => {
      const { id, imageUrl } = await makeProduct('anna');
      await rowsNaming('anna', id, imageUrl);
      const { status, text } = await call('anna', 'account/export GET');
      expect(status).toBe(200);
      expect(text).toContain(NAME);
      expect(text).not.toContain('/api/personal-emoji/');
    });

    const edit = (viewer: string, productId: string, body: object) =>
      call(viewer, 'products/[productId] PUT', { params: { productId }, body });
    const baselineOf = async (id: string, imageUrl: string | null) => {
      const { updatedAt, imageTextLocale, isCustom } = (await productOf(id))!;
      return { updatedAt: updatedAt.toISOString(), imageUrl, imageTextLocale, isCustom };
    };

    it('AC-10 another administrator sees null, may send it back, and changes only the rest', async () => {
      const { id, token, imageUrl } = await makeProduct('anna');
      for (const body of [
        { name: 'New name' },
        { name: 'New name 2', imageUrl: null },
        { name: 'New name 3', imageUrl: '' },
        {
          name: 'New name 4',
          imageUrl: null,
          imageTextLocale: null,
          isCustom: (await productOf(id))!.isCustom,
          mainImageBaseline: await baselineOf(id, null),
        },
      ]) {
        const fresh =
          'mainImageBaseline' in body
            ? { ...body, mainImageBaseline: await baselineOf(id, null) }
            : body;
        const { status, text } = await edit('admin', id, fresh);
        expect([status, text]).toEqual([200, expect.not.stringContaining(token)]);
        expect((await productOf(id))!).toMatchObject({ name: body.name, imageUrl });
      }
      expect((await pictureFor('anna', token)).status).toBe(200);
    });

    it('AC-10 the address is written by hand nowhere', async () => {
      const { id, imageUrl } = await makeProduct('anna');
      const sent = [
        { imageUrl },
        { imageUrl: imageUrl.toUpperCase() },
        { imageUrl: `https://clickmoji.example${imageUrl}` },
        { localizedImages: { es: imageUrl } },
      ];
      for (const pictures of sent) {
        for (const answer of [
          await edit('admin', 'apple', pictures),
          await edit('admin', id, pictures),
          await call('admin', 'products POST', {
            body: { name: 'Medlar', categoryId: 'home', ...pictures },
          }),
        ]) {
          expect([answer.status, answer.text.includes(imageUrl)]).toEqual([400, false]);
        }
      }
      expect((await productOf('apple'))!.imageUrl).toBeNull();
      expect((await productOf(id))!.imageUrl).toBe(imageUrl);
    });

    it('AC-10 FR-15 a category takes no such address and keeps its own', async () => {
      const { imageUrl } = await makeProduct('anna');
      const own = 'https://utfs.io/f/category.webp';
      const put = (body: object) =>
        call('admin', 'categories/[categoryId] PUT', { params: { categoryId: 'home' }, body });
      expect((await put({ imageUrl: own })).status).toBe(200);
      const before = await h.db.category.findMany({ orderBy: { id: 'asc' } });
      for (const address of [
        imageUrl,
        imageUrl.toUpperCase(),
        `https://clickmoji.example${imageUrl}`,
      ]) {
        for (const answer of [
          await put({ name: 'New name', order: 5, imageUrl: address }),
          await call('admin', 'categories POST', {
            body: { name: 'Jars', nameEn: 'Jars', order: 1, imageUrl: address },
          }),
        ]) {
          expect([answer.status, answer.body.error]).toEqual([400, 'Invalid image URL format']);
        }
      }
      expect(await h.db.category.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
      expect((await call(null, 'categories GET')).text).not.toContain('personal-emoji');
    });

    it('AC-10 FR-15 the picture of a user takes no such address, and the own photo stays', async () => {
      const { imageUrl } = await makeProduct('anna');
      const photo = await h.givePhoto('boris');
      const put = (image: string) =>
        call('admin', 'users/[userId] PUT', {
          params: { userId: 'boris' },
          body: { name: 'New name', image },
        });
      const before = await h.stateOf();
      // The answer is that of the path of a photo, which was refused before.
      const refused = await put(photo);
      expect(refused.status).toBe(400);
      for (const address of [
        imageUrl,
        imageUrl.toUpperCase(),
        `https://clickmoji.example${imageUrl}`,
      ]) {
        const { status, body } = await put(address);
        expect([status, body]).toEqual([400, refused.body]);
      }
      expect(await h.stateOf()).toEqual(before);
      expect((await h.db.user.findUnique({ where: { id: 'boris' } }))!.image).toBe(photo);
      expect(await h.db.userAvatarPhoto.count({ where: { userId: 'boris' } })).toBe(1);
      // Any other picture still takes its place.
      expect((await put('/avatars/milk.webp')).body.image).toBe('/avatars/milk.webp');
    });

    it('AC-10 an address sent with a variant is written nowhere', async () => {
      const { imageUrl } = await makeProduct('anna');
      const pictures = { imageUrl, imageUrlEn: imageUrl, localizedImages: { es: imageUrl } };
      const variant = (name: string) => ({ name, nameEn: name, ...pictures });
      const made = await call('admin', 'products POST', {
        body: { name: 'Medlar', nameEn: 'Medlar', categoryId: 'home', variants: [variant('Red')] },
      });
      const { id } = made.body;
      const [red] = await h.db.productVariant.findMany({ where: { productId: id } });
      const changed = await edit('admin', id, {
        variants: [{ ...variant('Dark red'), id: red.id }, variant('Green')],
      });
      expect([made.status, changed.status]).toEqual([200, 200]);
      const rows = await h.db.productVariant.findMany({ where: { productId: id } });
      expect(rows.map(({ name }) => name).sort()).toEqual(['Dark red', 'Green']);
      expect(JSON.stringify([made.body, changed.body, red, rows])).not.toContain('personal-emoji');
    });

    it('AC-10 a replacement by an administrator deletes the saved picture', async () => {
      const { id, token } = await makeProduct('anna');
      const other = 'https://utfs.io/f/other.webp';
      expect((await edit('admin', id, { imageUrl: other })).status).toBe(200);
      expect((await productOf(id))!.imageUrl).toBe(other);
      expect(await h.db.personalEmoji.count()).toBe(0);
      expect((await pictureFor('anna', token)).status).toBe(404);
      expect((await keep('anna', token)).body.code).toBe('personal_saved_gone');
    });

    it('AC-10 an administrator who is the owner sees it, keeps it and may remove it', async () => {
      const { id, token, imageUrl } = await makeProduct('admin');
      const kept = await edit('admin', id, { name: 'New name', imageUrl });
      expect([kept.status, kept.body.imageUrl]).toEqual([200, imageUrl]);
      expect((await pictureFor('admin', token)).status).toBe(200);
      expect((await edit('admin', id, { imageUrl: null })).status).toBe(200);
      expect((await productOf(id))!.imageUrl).toBeNull();
      expect(await h.db.personalEmoji.count()).toBe(0);
    });

    it('AC-10 a product deleted by an administrator takes the picture and the own variant', async () => {
      const { id, token } = await makeProduct('anna');
      await h.db.productVariant.create({
        data: {
          name: 'Sweet one',
          nameEn: 'Sweet one',
          emoji: '',
          productId: id,
          createdById: 'anna',
        },
      });
      const { status } = await call('admin', 'products/[productId] DELETE', {
        params: { productId: id },
      });
      expect(status).toBe(200);
      expect(await h.db.personalEmoji.count()).toBe(0);
      expect(await h.db.productVariant.count({ where: { createdById: 'anna' } })).toBe(0);
      expect((await pictureFor('anna', token)).status).toBe(404);
    });

    it('AC-10 the script that removes duplicates leaves it alone', async () => {
      const { id } = await makeProduct('anna');
      const card = { name: NAME, nameEn: NAME, emoji: '', categoryId: 'home' };
      const old = new Date('2020-01-01T00:00:00Z');
      await h.db.product.createMany({
        data: [
          { ...card, id: 'card', createdAt: old },
          { ...card, id: 'twin' },
        ],
      });
      await promisify(execFile)(process.execPath, [
        'node_modules/tsx/dist/cli.mjs',
        'scripts/db-products.ts',
        'remove-duplicate-products',
      ]);
      const left = await h.db.product.findMany({ where: { name: NAME }, orderBy: { id: 'asc' } });
      expect(left.map((row) => row.id).sort()).toEqual(['card', id].sort());
    });

    it.each(['replacement', 'deletion'])(
      'AC-10 a %s of the product locks its owner first and only then the product',
      async (change) => {
        const { id } = await makeProduct('anna');
        const { running } = await h.db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM users WHERE id = 'anna' FOR UPDATE`;
            const running =
              change === 'replacement'
                ? edit('admin', id, { imageUrl: 'https://utfs.io/f/other.webp' })
                : call('admin', 'products/[productId] DELETE', { params: { productId: id } });
            await h.waitForLocks(1);
            // It waits without holding the product, so whoever has the owner can go on.
            await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE NOWAIT`;
            return { running };
          },
          { timeout: 20_000 }
        );
        expect((await running).status).toBe(200);
        expect(await h.db.personalEmoji.count()).toBe(0);
      }
    );

    it.each(['first', 'second'])(
      'AC-10 a replacement %s and the deletion of the account wait for each other',
      async (place) => {
        const { id } = await makeProduct('anna');
        const replace = () => edit('admin', id, { imageUrl: 'https://utfs.io/f/other.webp' });
        const remove = () => familyApi('admin').deleteUser('anna');
        const answers = await h.inOrder(
          'users',
          'anna',
          ...(place === 'first' ? [replace, remove] : [remove, replace])
        );
        expect(answers.map(({ status }) => status)).toEqual([200, 200]);
        expect(await h.db.personalEmoji.count()).toBe(0);
      }
    );
  });

  describe('AC-11 the deletion of an account', () => {
    it.each(['first', 'second'])(
      'AC-11 by an administrator, with the save %s: nothing of the person stays',
      async (place) => {
        const token = await makeDraft('anna');
        const saving = () => keep('anna', token);
        const removing = () => familyApi('admin').deleteUser('anna');
        const isFirst = place === 'first';
        const answers = await h.inOrder(
          'users',
          'anna',
          ...(isFirst ? [saving, removing] : [removing, saving])
        );
        expect(answers.map(({ status }) => status)).toEqual([200, isFirst ? 200 : 409]);
        expect(await h.db.user.count({ where: { id: 'anna' } })).toBe(0);
        // The product stays without a creator, as before, and has no picture.
        expect(await h.db.product.findMany({ where: { isGlobal: false } })).toMatchObject(
          isFirst ? [{ createdById: null, imageUrl: null }] : []
        );
        expect(await h.db.personalEmoji.count()).toBe(0);
        expect(await h.db.personalEmojiDraft.count()).toBe(0);
      }
    );

    describe('a guest who becomes an account during the cleanup', () => {
      const becomeGuest = (id: string) =>
        h.db.user.update({
          where: { id },
          data: { isGuest: true, guestLastActiveAt: new Date(Date.now() - 100 * 24 * HOUR) },
        });
      const promote = () =>
        promoteGuestAccount({
          userId: 'anna',
          guestId: null,
          email: 'anna@example.test',
          passwordHash: 'synthetic',
          name: 'Anna',
          emailVerified: new Date(),
        });
      const cleanup = (handOff: () => Promise<number>, beforeLock?: () => Promise<unknown>) =>
        cleanupInactiveGuests({
          db: {
            user: h.db.user,
            $transaction: async (run: never) => {
              await beforeLock?.();
              return h.db.$transaction(run, { timeout: 20_000 });
            },
          } as never,
          inactiveDays: 30,
          handOff,
        });

      it('AC-11 before the lock: the account and what it saves meanwhile stay', async () => {
        const token = await makeDraft('anna');
        const carls = await makeProduct('carl', 'Rowan syrup');
        await becomeGuest('anna');
        await becomeGuest('carl');
        let saving: ReturnType<typeof keep>;
        const result = await cleanup(
          async () => {
            // The rows of both are locked now, and only one of them goes.
            saving = keep('anna', token);
            await h.waitForLocks(1);
            return 0;
          },
          async () => expect((await promote()).status).toBe('promoted')
        );
        expect(result).toMatchObject({ matchedCount: 2, deletedCount: 1 });
        expect((await saving!).status).toBe(200);
        expect((await pictureFor('anna', token)).status).toBe(200);
        expect(await h.db.user.count({ where: { id: { in: ['anna', 'carl'] } } })).toBe(1);
        expect(await h.db.personalEmoji.findMany()).toMatchObject([{ userId: 'anna', token }]);
        expect((await productOf(carls.id))!.imageUrl).toBeNull();
      });

      it('AC-11 after the lock: the guest goes, saves nothing and leaves no address', async () => {
        const kept = await makeProduct('anna', 'Medlar paste');
        const token = await makeDraft('anna');
        await h.db.list.create({
          data: { userId: 'boris', name: 'Mine', items: { create: { productId: kept.id } } },
        });
        await becomeGuest('anna');
        let promoting: ReturnType<typeof promote>;
        let saved: Awaited<ReturnType<typeof savePersonalPicture>>;
        const result = await cleanup(async () => {
          promoting = promote();
          await h.waitForLocks(1);
          // It does not wait: the row is still that of a guest.
          saved = await savePersonalPicture({
            userId: 'anna',
            token,
            name: NAME,
            categoryId: 'home',
            locale: 'en',
          });
          return 0;
        });
        expect(result).toMatchObject({ matchedCount: 1, deletedCount: 1 });
        expect((await promoting!).status).toBe('expired');
        expect(saved!.status).toBe('no_account');
        expect((await keep('anna', token)).status).toBe(401);
        expect(await h.db.user.count({ where: { id: 'anna' } })).toBe(0);
        expect((await productOf(kept.id))!.imageUrl).toBeNull();
        expect(await h.db.personalEmoji.count()).toBe(0);
        expect(JSON.stringify(await h.stateOf())).not.toContain('personal-emoji');
      });
    });

    /** Each place that deletes a user, with what makes the person fit for it. */
    const PLACES: Record<string, { before?: () => Promise<unknown>; run: () => Promise<unknown> }> =
      {
        'the person': { run: () => familyApi('anna').deleteAccount() },
        'an administrator': { run: () => familyApi('admin').deleteUser('anna') },
        'the cleanup of guests': {
          before: () =>
            h.db.user.update({
              where: { id: 'anna' },
              data: { isGuest: true, guestLastActiveAt: new Date(Date.now() - 100 * 24 * HOUR) },
            }),
          run: () => cleanupInactiveGuests({ db: h.db as never, inactiveDays: 30 }),
        },
        'the undoing of a registration': {
          before: () => h.db.user.update({ where: { id: 'anna' }, data: { emailVerified: null } }),
          run: () => undoRegistration('anna'),
        },
      };

    it.each(Object.keys(PLACES))(
      'AC-11 by %s: nothing of the person stays, the rows of others and the money do',
      async (place) => {
        const own = await makeProduct('anna', 'Medlar paste');
        const kept = await makeProduct('anna');
        const draft = await makeDraft('anna', 'Third thing');
        await call('anna', 'products/[productId]/variants POST', {
          params: { productId: kept.id },
          body: { name: 'Sweet one' },
        });
        const carls = await makeProduct('carl', 'Rowan syrup');
        const list = await h.db.list.create({
          data: {
            userId: 'boris',
            name: 'Mine',
            items: { create: { productId: kept.id, note: 'two' } },
          },
          include: { items: true },
        });
        const money = await h.db.aiMonthlyBudget.findMany();
        const record = await h.db.imageAiCall.findMany({ orderBy: { number: 'asc' } });
        expect(record.map(({ accountDeleted }) => accountDeleted)).toEqual(Array(4).fill(false));
        const annas = await h.db.personalEmojiAttempt.findMany({ where: { userId: 'anna' } });
        expect(annas).toHaveLength(3);

        await PLACES[place].before?.();
        await PLACES[place].run();

        expect(await h.db.user.count({ where: { id: 'anna' } })).toBe(0);
        const where = { userId: 'anna' };
        expect([
          await h.db.personalEmoji.count({ where }),
          await h.db.personalEmojiDraft.count({ where }),
          await h.db.personalEmojiAttempt.count({ where }),
        ]).toEqual([0, 0, 0]);
        const marked = new Set(annas.map(({ id }) => id));
        expect(await h.db.imageAiCall.findMany({ orderBy: { number: 'asc' } })).toEqual(
          record.map((row) => ({ ...row, accountDeleted: marked.has(row.callId) }))
        );
        expect(await h.db.aiMonthlyBudget.findMany()).toEqual(money);

        expect(await h.db.item.findMany({ where: { listId: list.id } })).toEqual(list.items);
        expect(await productOf(kept.id)).toMatchObject({ imageUrl: null, name: NAME });
        const state = JSON.stringify(await h.stateOf());
        for (const token of [own.token, kept.token, draft]) {
          expect(state.includes(token)).toBe(false);
          expect((await pictureFor('anna', token)).status).toBe(404);
        }
        expect((await pictureFor('carl', carls.token)).status).toBe(200);
      }
    );
  });
});
