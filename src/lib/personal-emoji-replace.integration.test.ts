// @vitest-environment node
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { savePersonalPicture } from '@/lib/personal-emoji';
import { personalPicturePath } from '@/lib/personal-picture-path';
import { lockOwnerOfPersonalPicture } from '@/lib/personal-picture-rows';
import { prisma } from '@/lib/prisma';
import { ownPictures } from '@/lib/services/pending-emoji-request';
import { familyApi, makeFamily, openFamilyDatabase, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import {
  ask,
  brokenPictures,
  call,
  drawn,
  google,
  limit,
  makeDraft,
  makeProduct,
  photoPress,
  pictureFor,
  press,
  readLogs,
  save,
  textPress,
  type Viewer,
} from '@/test/personal-emoji-harness';
import { photoFile } from '@/test/photo-files';
import { acceptPictures, emptyPictureAccount } from '@/test/picture-account';

vi.mock('@/lib/auth', async () => (await import('@/test/family-harness')).authMock);
vi.mock('@/lib/auth-security', async (original) =>
  (await import('@/test/personal-emoji-harness')).limitMock(original as () => Promise<object>)
);
vi.mock('@google/genai', async () => (await import('@/test/personal-emoji-harness')).googleMock);
// A new picture for an own product (AGE-2090, part 2: AC-22 to AC-25 and AC-29), through the real
// routes on a real PostgreSQL with a fake Google.

const PAUSE = 2091;
const MARKER = 'маркер-4711';
const ENGLISH = 'https://utfs.io/f/former-en.webp';
const database = ownDatabase();

describe.skipIf(!url)('a new picture for an own product', { timeout: 30_000 }, () => {
  let h: ReturnType<typeof openFamilyDatabase>;
  let gate: pg.Client;
  let logged: string[];

  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
    gate = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await gate.connect();
    await gate.query(`CREATE FUNCTION zz_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(${PAUSE}); RETURN coalesce(NEW, OLD); END $$`);
    await gate.query(`CREATE FUNCTION zz_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'broken on purpose ${MARKER}'; END $$`);
  }, 60_000);
  afterAll(() =>
    database.remove({ 'the gate': () => gate?.end(), 'the client': () => h?.db.$disconnect() })
  );

  const triggers: [name: string, table: string][] = [];
  const addTrigger = async (name: string, table: string, event: string, fn = name) => {
    await gate.query(
      `CREATE TRIGGER ${name} AFTER ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`
    );
    triggers.push([name, table]);
  };
  const dropTriggers = async () => {
    for (const [name, table] of triggers.splice(0)) {
      await gate.query(`DROP TRIGGER ${name} ON ${table}`);
    }
  };

  beforeEach(async () => {
    vi.stubEnv('PERSONAL_EMOJI_ENABLED', '1');
    vi.stubEnv('GOOGLE_GENAI_API_KEY', 'synthetic-key');
    vi.stubEnv('PERSONAL_EMOJI_ATTEMPTS_PER_MONTH', '');
    limit.keys = [];
    limit.allowed = true;
    limit.meanwhile = undefined;
    logged = readLogs();
    google.mockReset().mockImplementation(() => drawn());
    await emptyPictureAccount(h.db);
    await h.seedPeople();
    await acceptPictures(h.db);
  }, 30_000);
  afterEach(async () => {
    await gate.query('SELECT pg_advisory_unlock_all()');
    await dropTriggers();
    vi.restoreAllMocks();
    // INV-5 after every story.
    expect(await brokenPictures(h.db)).toBe(0);
    for (const { token, productId } of await h.db.personalEmoji.findMany()) {
      const product = await h.db.product.findUnique({ where: { id: productId } });
      expect(product?.imageUrl).toBe(personalPicturePath(token));
    }
  });

  const productOf = (id: string) => h.db.product.findUnique({ where: { id } });
  const versionOf = async (id: string) => (await productOf(id))!.updatedAt.toISOString();
  /** A product of Anna without any picture. */
  const bare = (id = 'bare', more: Record<string, unknown> = {}) =>
    h.db.product.create({
      data: {
        id,
        name: `Product ${id}`,
        nameEn: `Product ${id}`,
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: 'anna',
        emojiPending: true,
        ...more,
      },
    });
  const patch = (productId: string, body: object, viewer: Viewer = 'anna', locale = 'en') =>
    call(viewer, 'account/products/[productId] PATCH', { params: { productId }, body, locale });
  /** What the screen sends: the version it shows and the picture it shows. */
  const put = async (productId: string, pictureToken: string, locale?: string) =>
    patch(
      productId,
      { updatedAt: await versionOf(productId), pictureToken },
      'anna',
      locale ?? 'en'
    );
  const units = async () =>
    (await h.db.ownProductSaves.findUnique({ where: { userId: 'anna' } }))?.savedAt.length ?? 0;
  const counters = async () => {
    const { ai_monthly_budgets, image_ai_calls, ai_usage_counters } = await h.stateOf();
    return {
      money: ai_monthly_budgets,
      calls: image_ai_calls,
      usage: ai_usage_counters,
      attempts: (await h.db.personalEmojiAttempt.findMany()).map(({ outcome }) => outcome),
      created: (await h.db.user.findUnique({ where: { id: 'anna' } }))!.createdProductsCount,
    };
  };
  const paid = async () => ({
    calls: await h.db.imageAiCall.count(),
    attempts: await h.db.personalEmojiAttempt.count(),
    day: (await h.db.aiUsageCounter.findMany()).reduce((sum, row) => sum + row.count, 0),
    money: (await h.stateOf()).ai_monthly_budgets,
  });

  /** Holds `first` where a trigger stops it; only then starts `second`, and lets go. */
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

  /** Google answers only when the test says so. */
  function waitingGoogle() {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<unknown>();
    google.mockImplementationOnce(async () => {
      asked.resolve();
      return answer.promise;
    });
    return { asked: asked.promise, answer };
  }

  describe('AC-22 a press for an own product', () => {
    /** Runs once, between the first question about the id and the look at the product. */
    function between(run: () => Promise<void>) {
      const count = prisma.category.count.bind(prisma.category);
      const spy = vi.spyOn(prisma.category, 'count');
      spy.mockImplementationOnce((async (args: Parameters<typeof count>[0]) => {
        spy.mockRestore();
        await run();
        return count(args);
      }) as never);
    }
    const forProduct = (productId: string, more = {}) => textPress({ productId, ...more });
    const outcomeOf = async (fields: ReturnType<typeof textPress>) => ({
      again: (await press('anna', fields)).body,
      asked: (await ask('anna', fields)).body,
    });

    it.each<[string, (productId: string) => Promise<void>]>([
      [
        'after the press was admitted',
        async (productId) => {
          limit.meanwhile = async () => {
            await h.db.product.delete({ where: { id: productId } });
          };
        },
      ],
      [
        'while the picture was drawn',
        async (productId) => {
          google.mockImplementationOnce(async () => {
            await h.db.product.delete({ where: { id: productId } });
            return drawn();
          });
        },
      ],
    ])('keeps one outcome when the product went %s', async (_when, vanish) => {
      await bare();
      await vanish('bare');
      const fields = forProduct('bare');
      const first = await press('anna', fields);
      expect(first.body).toMatchObject({ outcome: 'stored', picture: { state: 'draft' } });
      expect(await productOf('bare')).toBeNull();
      const { again, asked } = await outcomeOf(fields);
      expect(again).toEqual(first.body);
      expect(asked).toEqual(first.body);
      expect(google).toHaveBeenCalledTimes(1);
      expect(await paid()).toMatchObject({ calls: 1, attempts: 1, day: 1 });
    });

    it('gives the outcome, not 404, when the product went between two questions about the id', async () => {
      await bare();
      const fields = forProduct('bare');
      let first: Awaited<ReturnType<typeof press>>;
      between(async () => {
        // The first press with this id is accepted and ends, and then the product goes.
        first = await press('anna', fields);
        await h.db.product.delete({ where: { id: 'bare' } });
      });
      const late = await press('anna', fields);
      expect(first!.status).toBe(200);
      expect(late.body).toEqual(first!.body);
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('refuses the same id with another product or without one, unpaid', async () => {
      await bare();
      await bare('other');
      const fields = forProduct('bare');
      expect((await press('anna', fields)).status).toBe(200);
      const before = await paid();
      for (const productId of ['other', undefined]) {
        for (const send of [press, ask]) {
          const answer = await send('anna', { ...fields, productId });
          expect([answer.status, answer.body.code]).toEqual([409, 'personal_press_invalid']);
        }
      }
      expect(await paid()).toEqual(before);
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('gives the same draft for a lost answer of a photo with a product', async () => {
      await bare();
      const fields = photoPress(await photoFile({ width: 300, height: 200 }), {
        productId: 'bare',
      });
      const first = await press('anna', fields);
      const { again, asked } = await outcomeOf(fields);
      expect(again).toEqual(first.body);
      expect(asked).toEqual(first.body);
      expect(google).toHaveBeenCalledTimes(1);
    });

    it('answers one 404 for five kinds of product that are not mine, and takes nothing', async () => {
      await bare('boris-own', { createdById: 'boris' });
      await bare('shared-mine', { isGlobal: true });
      await makeFamily('anna', 'dora');
      const family = (await h.db.family.findFirst())!;
      await h.familyProduct(family.id);
      const before = await h.stateOf();
      const answers = [];
      for (const productId of ['boris-own', 'shared-mine', 'fam-jam', 'apple', 'nowhere']) {
        const answer = await press('anna', forProduct(productId));
        answers.push([answer.status, answer.body]);
      }
      expect(answers[0]).toEqual([
        404,
        { code: 'personal_product_gone', error: expect.any(String) },
      ]);
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      expect(await h.stateOf()).toEqual(before);
      expect(limit.keys).toEqual([]);
      expect(google).not.toHaveBeenCalled();
    });

    it('draws a name that is a card of others, which a new product still refuses', async () => {
      await bare();
      // Without a product the card stops the press before any payment.
      const plain = await press('anna', textPress({ name: 'Apple' }));
      expect(plain.body.code).toBe('personal_exact_card');
      const made = await press('anna', forProduct('bare', { name: 'Apple' }));
      expect(made.body).toMatchObject({ outcome: 'stored', picture: { state: 'draft' } });
      const { token } = made.body.picture.draft;
      const saved = await save('anna', { token, name: 'Apple', categoryId: 'home' });
      expect(saved.body.code).toBe('personal_exact_card');
    });

    it('asks the outcome again after an error of the preparation', async () => {
      await bare();
      const fields = forProduct('bare');
      let first: Awaited<ReturnType<typeof press>>;
      between(async () => {
        first = await press('anna', fields);
        throw new Error(MARKER);
      });
      expect((await press('anna', fields)).body).toEqual(first!.body);
    });
  });

  describe('AC-23 the change of the picture', () => {
    it('puts the draft on the product under its own token and takes the old picture away', async () => {
      const { id, token: old } = await makeProduct('anna');
      const token = await makeDraft('anna', 'Another jelly');
      const before = await counters();
      const version = await versionOf(id);
      const answer = await patch(id, { updatedAt: version, pictureToken: token });
      expect(answer.status, answer.text).toBe(200);
      expect(answer.body).toMatchObject({
        accountId: 'anna',
        product: { id, imageUrl: personalPicturePath(token), hasPicture: true, isCustom: true },
      });
      expect(Date.parse(answer.body.product.updatedAt)).toBeGreaterThan(Date.parse(version));
      expect(await productOf(id)).toMatchObject({ emojiPending: false, imageTextLocale: null });
      expect((await pictureFor('anna', token)).status).toBe(200);
      expect((await pictureFor('anna', old)).status).toBe(404);
      expect((await h.db.personalEmoji.findMany()).map((row) => row.token)).toEqual([token]);
      expect(await h.db.personalEmojiDraft.count()).toBe(0);
      expect(
        (await h.db.personalEmojiAttempt.findFirst({ where: { token } }))!.savedAt
      ).not.toBeNull();
      expect(await counters()).toEqual(before);
      expect(await units()).toBe(1);

      // The same request once more: a success that writes and spends nothing, also with the old version.
      const state = await h.stateOf();
      const repeated = await patch(id, { updatedAt: version, pictureToken: token });
      expect(repeated.body).toEqual(answer.body);
      expect(await h.stateOf()).toEqual(state);
    });

    it('makes the first picture, also while the switch is off', async () => {
      await bare();
      const token = await makeDraft('anna');
      vi.stubEnv('PERSONAL_EMOJI_ENABLED', '');
      const answer = await put('bare', token);
      expect(answer.body.product).toMatchObject({
        imageUrl: personalPicturePath(token),
        hasPicture: true,
      });
    });

    it('takes the dictionary and the former English picture with it', async () => {
      await bare('bare', {
        imageUrl: 'https://utfs.io/f/former.webp',
        imageUrlEn: ENGLISH,
        localizedImages: { en: ENGLISH },
        imageTextLocale: 'ru',
        isCustom: true,
      });
      const token = await makeDraft('anna');
      expect((await put('bare', token)).status).toBe(200);
      expect(await productOf('bare')).toMatchObject({
        imageUrl: personalPicturePath(token),
        imageUrlEn: null,
        localizedImages: null,
        imageTextLocale: null,
        isCustom: true,
        emojiPending: false,
      });
    });

    it('refuses a former version and writes nothing', async () => {
      const { id } = await makeProduct('anna');
      const token = await makeDraft('anna', 'Another jelly');
      const state = await h.stateOf();
      const answer = await patch(id, {
        updatedAt: '2026-01-01T00:00:00.000Z',
        pictureToken: token,
      });
      expect([answer.status, answer.body.code]).toEqual([409, 'PRODUCT_CHANGED']);
      expect(await h.stateOf()).toEqual(state);
    });

    const GONE = 'This picture is not there any more. Make a new one.';
    it.each<[string, string, () => Promise<string>]>([
      [
        'an expired one',
        'This picture has expired. Make a new one.',
        async () => {
          const token = await makeDraft('anna');
          await h.db.personalEmojiDraft.update({
            where: { token },
            data: { expiresAt: new Date(Date.now() - 1000) },
          });
          return token;
        },
      ],
      [
        'one that a newer picture has replaced',
        'A newer picture has replaced this one.',
        async () => {
          const token = await makeDraft('anna');
          await makeDraft('anna', 'Newer jelly');
          return token;
        },
      ],
      ['a used one', GONE, async () => (await makeProduct('anna', 'Used jelly')).token],
      ['one of another person', GONE, () => makeDraft('boris')],
      ['an invented one', GONE, async () => 'z'.repeat(43)],
      ['one of no form', GONE, async () => '../x'],
      ['an empty one', GONE, async () => ''],
    ])('does not put %s', async (_what, error, tokenOf) => {
      await bare();
      const pictureToken = await tokenOf();
      // A used token is on its own product, not on this one.
      const state = await h.stateOf();
      const answer = await put('bare', pictureToken);
      expect([answer.status, answer.body]).toEqual([409, { code: 'PICTURE_NOT_AVAILABLE', error }]);
      expect(await h.stateOf()).toEqual(state);
    });

    it.each<[string, object]>([
      ['a name', { name: 'Jam' }],
      ['a category', { categoryId: 'fruit' }],
      ['the removal', { removeImage: true }],
      ['a confirmation', { confirmation: { name: 'Jam', rejected: [] } }],
    ])('refuses a token together with %s', async (_what, more) => {
      await bare();
      const token = await makeDraft('anna');
      const state = await h.stateOf();
      expect((await patch('bare', await body(token, more))).status).toBe(400);
      expect(await h.stateOf()).toEqual(state);
    });
    const body = async (pictureToken: unknown, more: object) => ({
      updatedAt: await versionOf('bare'),
      pictureToken,
      ...more,
    });

    it('refuses a token that is no text', async () => {
      await bare();
      for (const token of [1, null, ['a'], { token: 'a' }]) {
        expect((await patch('bare', await body(token, {}))).status).toBe(400);
      }
    });

    it('answers 404 for a product that is not mine, with a draft of mine', async () => {
      await bare('boris-own', { createdById: 'boris' });
      const token = await makeDraft('anna');
      expect((await put('boris-own', token)).status).toBe(404);
      expect((await put('apple', token)).status).toBe(404);
    });
  });

  describe('AC-24 one replacement, whole or nothing', () => {
    let id: string;
    let old: string;
    let token: string;
    beforeEach(async () => {
      ({ id, token: old } = await makeProduct('anna'));
      token = await makeDraft('anna', 'Another jelly');
    });

    it('makes one replacement and one unit of two identical requests at once', async () => {
      const body = { updatedAt: await versionOf(id), pictureToken: token };
      await addTrigger('zz_pause', 'personal_emojis', 'INSERT');
      const [first, second] = await meet(
        () => patch(id, body),
        () => patch(id, body)
      );
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(second.body).toEqual(first.body);
      expect(await units()).toBe(1);
    });

    it.each([
      ['the old picture is deleted', 'personal_emojis', 'DELETE'],
      ['the new picture is written', 'personal_emojis', 'INSERT'],
      ['the product is written', 'products', 'UPDATE'],
      ['the draft is deleted', 'personal_emoji_drafts', 'DELETE'],
      ['the attempt is marked', 'personal_emoji_attempts', 'UPDATE'],
      ['the save is counted', 'own_product_saves', 'INSERT OR UPDATE'],
    ])(
      'keeps the old picture and the draft when it fails after %s',
      async (_step, table, event) => {
        await addTrigger('zz_fail', table, event);
        const state = await h.stateOf();
        const answer = await put(id, token);
        expect(answer.status).toBe(500);
        expect(await h.stateOf()).toEqual(state);
        expect((await pictureFor('anna', old)).status).toBe(200);
        expect((await pictureFor('anna', token)).status).toBe(200);
        expect(logged.join('\n')).not.toContain(token);
        expect(logged.join('\n')).not.toContain(MARKER);
      }
    );

    const asNewProduct = () =>
      savePersonalPicture({
        userId: 'anna',
        token,
        name: 'Rosehip syrup',
        categoryId: 'home',
        locale: 'en',
      });

    it.each(['the replacement', 'the save'])(
      'applies a token once when %s is first',
      async (leader) => {
        const body = { updatedAt: await versionOf(id), pictureToken: token };
        await addTrigger('zz_pause', 'personal_emojis', 'INSERT');
        if (leader === 'the replacement') {
          const [replaced, saved] = await meet(() => patch(id, body), asNewProduct);
          expect(replaced.status).toBe(200);
          // The token is used: the save finds the product that has it.
          expect(saved).toMatchObject({ status: 'already_saved', product: { id } });
        } else {
          const [saved, replaced] = await meet(asNewProduct, () => patch(id, body));
          expect(saved.status).toBe('saved');
          expect([replaced.status, replaced.body.code]).toEqual([409, 'PICTURE_NOT_AVAILABLE']);
          expect((await pictureFor('anna', old)).status).toBe(200);
        }
        expect(await h.db.personalEmoji.count({ where: { token } })).toBe(1);
      }
    );
  });

  describe('AC-25 the owner is locked before the product (FR-20)', () => {
    const FORMER = 'https://utfs.io/f/admin.webp';
    let token: string;
    beforeEach(async () => {
      // The product has no personal picture yet: the lock of its owner must not wait for one.
      await bare();
      token = await makeDraft('anna');
    });

    type Writer = {
      name: string;
      run: () => Promise<{ status: number | string } | unknown>;
      /** Where the writer is stopped when it goes first. */
      at: [table: string, event: string];
    };
    it('takes the owner of a product that has no personal picture yet', async () => {
      await prisma.$transaction(async (tx) => {
        await lockOwnerOfPersonalPicture(tx, 'bare');
        await expect(
          gate.query("SELECT id FROM users WHERE id = 'anna' FOR UPDATE NOWAIT")
        ).rejects.toMatchObject({ code: '55P03' });
      });
    });

    const json = async (viewer: Viewer, route: string, body?: unknown) =>
      call(viewer, route, { params: { productId: 'bare' }, body });
    const writers: Writer[] = [
      {
        name: 'the administrator changes the picture',
        run: () => json('admin', 'products/[productId] PUT', { imageUrl: FORMER }),
        at: ['products', 'UPDATE'],
      },
      {
        name: 'the administrator deletes the product',
        run: () => json('admin', 'products/[productId] DELETE'),
        at: ['products', 'DELETE'],
      },
      {
        name: 'the person deletes the product',
        run: () => json('anna', 'account/products/[productId] DELETE'),
        at: ['products', 'DELETE'],
      },
      {
        name: 'the account is deleted',
        run: () => familyApi('anna').deleteAccount(),
        at: ['users', 'DELETE'],
      },
      {
        name: 'the picture is removed',
        run: async () => patch('bare', { updatedAt: await versionOf('bare'), removeImage: true }),
        at: ['products', 'UPDATE'],
      },
      {
        name: 'a newer picture is ready',
        run: () => press('anna', textPress({ name: 'Newest jelly', productId: 'bare' })),
        at: ['personal_emoji_drafts', 'UPDATE'],
      },
      {
        name: 'the pending picture of the product is saved',
        run: () => ownPictures({ id: 'anna', role: 'USER' }).save('bare', FORMER),
        at: ['products', 'UPDATE'],
      },
    ];
    const statusOf = (result: unknown) =>
      typeof result === 'boolean' ? (result ? 200 : 404) : (result as { status: number }).status;

    it.each(writers.flatMap((writer) => [true, false].map((first) => ({ ...writer, first }))))(
      '$name, the replacement first: $first',
      async ({ name, run, at, first }) => {
        if (name === 'the picture is removed' && !first) {
          // There is something to remove only after a picture.
          await h.db.product.update({ where: { id: 'bare' }, data: { isCustom: true } });
        }
        const body = { updatedAt: await versionOf('bare'), pictureToken: token };
        const replace = () => patch('bare', body);
        const [table, event] = first ? ['personal_emojis', 'INSERT'] : at;
        await addTrigger('zz_pause', table, event);
        const results = first ? await meet(replace, run) : await meet(run, replace);
        const [replaced, other] = first ? results : [results[1], results[0]];

        expect([200, 401, 404, 409]).toContain(statusOf(replaced));
        expect([200, 401, 404, 409]).toContain(statusOf(other));
        if (first) expect(statusOf(replaced)).toBe(200);
        expect(logged.join('\n')).not.toMatch(/40P01|deadlock/);
        // INV-5 and the broken links are asked after every case.
      }
    );
  });

  describe('AC-29 nothing private goes to the logs', () => {
    it('logs no token, words, photo or text of an error, at success and at failure', async () => {
      await bare();
      const photo = await photoFile({ width: 300, height: 200 });
      const answer = await press('anna', photoPress(photo, { productId: 'bare', hint: MARKER }));
      const { token } = answer.body.picture.draft;
      google.mockRejectedValueOnce(new Error(`${MARKER}-google`));
      await press('anna', textPress({ name: MARKER, productId: 'bare' }));
      await addTrigger('zz_fail', 'products', 'UPDATE');
      expect((await put('bare', token)).status).toBe(500);
      await dropTriggers();
      expect((await put('bare', token)).status).toBe(200);

      expect(logged.length).toBeGreaterThan(0);
      const all = logged.join('\n');
      for (const secret of [
        token,
        MARKER,
        photo.subarray(100, 130).toString('base64'),
        photo.subarray(100, 130).toString('hex'),
        '/api/personal-emoji/',
      ]) {
        expect(all.includes(secret), secret).toBe(false);
      }
    });
  });
});
