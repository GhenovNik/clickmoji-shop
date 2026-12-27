import { cleanUp } from '@/test/disposable-cleanup';
import { useDisposableDatabase } from '@/test/own-database';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { modalFooterDatabaseUrl } from '../../../tests/e2e/fixtures/modal-footer-db-config';
import { writeCells } from '../../../scripts/emoji-es-publish';
import { createPrismaPgAdapter } from '../prisma-adapter';
import { productPictureCandidates } from '../product-image';
import { applyCell, cellRef, loadCatalogIndex, planProduct } from './emoji-batch-import';
import {
  auditImageLocaleCells,
  ImageLocaleConflict,
  importImageLocaleCell,
} from './image-locale-cells';

let fixtureUrl = modalFooterDatabaseUrl(process.env.IMAGE_LOCALE_TEST_DATABASE_URL);
const base = 'batch-1667#1';
const categoryId = 'image-locale-integration';
const main = 'https://utfs.io/f/age1667-fixture-main.webp';
const es = 'https://utfs.io/f/age1667-fixture-es.webp';
const en = 'https://utfs.io/f/age1667-fixture-en.webp';
const unrelated = 'https://utfs.io/f/age1667-fixture-unrelated.webp';
const unknown = 'https://utfs.io/f/age1667-fixture-unconfirmed.webp';
const moved = 'https://utfs.io/f/age1667-fixture-manual.webp';
const old = 'https://utfs.io/f/age1667-fixture-es-old.webp';
const products = ['age1667-atomic-product', 'age1667-atomic-unrelated'] as const;
const [productId, otherId] = products;
const variantId = 'age1667-atomic-variant';
const input = { sourceRef: `${base}:es`, groupKey: base, locale: 'es', imageUrl: es };
const enInput = { ...input, sourceRef: `${base}:en`, locale: 'en', imageUrl: en };
const otherInput = { ...input, sourceRef: 'batch-1668#1:es', imageUrl: old };
const originalDictionary = {
  de: 'https://utfs.io/f/age1667-fixture-de.webp',
  opaque: { kept: true },
};

describe.skipIf(!fixtureUrl)('Ya5 on local PostgreSQL', () => {
  let db: PrismaClient;
  let writer: PrismaClient;

  const createDatabase = useDisposableDatabase();
  beforeAll(async () => {
    fixtureUrl = await createDatabase(fixtureUrl!);
    db = new PrismaClient({ adapter: createPrismaPgAdapter(fixtureUrl!) });
    writer = new PrismaClient({ adapter: createPrismaPgAdapter(fixtureUrl!) });
  });
  afterAll(async () => {
    await Promise.all([db?.$disconnect(), writer?.$disconnect()]);
  });

  beforeEach(async () => {
    await db.category.create({
      data: { id: categoryId, name: categoryId, nameEn: categoryId, emoji: '🥛', order: 166700 },
    });
    await db.emojiLibraryItem.createMany({
      data: [
        {
          sourceRef: base,
          groupKey: base,
          locale: 'ru',
          imageUrl: main,
          source: 'batch',
          name: 'Кефир',
        },
        {
          sourceRef: 'batch-1670#1',
          groupKey: 'batch-1670#1',
          locale: 'ru',
          imageUrl: unrelated,
          source: 'batch',
          name: 'Кефир',
        },
      ],
    });
    await db.product.createMany({
      data: [
        {
          id: productId,
          categoryId,
          name: 'Кефир',
          nameEn: 'Kefir',
          emoji: '🥛',
          isCustom: true,
          imageUrl: main,
          imageTextLocale: 'ru',
          localizedImages: originalDictionary,
        },
        {
          id: otherId,
          categoryId,
          name: 'Кефир',
          nameEn: 'Kefir',
          emoji: '🥛',
          isCustom: true,
          imageUrl: unrelated,
          imageTextLocale: 'ru',
        },
      ],
    });
    await db.productVariant.create({
      data: {
        id: variantId,
        productId,
        name: 'Бутылка',
        nameEn: 'Bottle',
        emoji: '🥛',
        imageUrl: main,
        imageTextLocale: 'ru',
        localizedImages: originalDictionary,
      },
    });
  });

  afterEach(async () => {
    await cleanUp({
      category: () => db.category.deleteMany({ where: { id: categoryId } }),
      images: () =>
        db.emojiLibraryItem.deleteMany({
          where: {
            OR: [
              { imageUrl: { in: [main, es, en, unrelated, unknown, old] } },
              { groupKey: { in: ['text-301#2', 'text-301#3'] } },
            ],
          },
        }),
    });
  });

  const getRows = async () => {
    const product = await db.product.findUniqueOrThrow({ where: { id: productId } });
    const variant = await db.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    const other = await db.product.findUniqueOrThrow({ where: { id: otherId } });
    const cell = await db.emojiLibraryItem.findUnique({ where: { sourceRef: input.sourceRef } });
    return { product, variant, other, cell };
  };

  function barrier() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  // Synchronise with PostgreSQL itself. The blocker stays open until the import has entered
  // the transaction and reached its write-excluding lock.
  async function waitForLockRequests(relation: string, count: number) {
    await expect
      .poll(
        async () => {
          const [row] = await db.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting
        FROM pg_locks JOIN pg_class ON pg_class.oid = pg_locks.relation
        WHERE relname = ${relation} AND mode = 'ExclusiveLock' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
          return row?.waiting;
        },
        { timeout: 3000, interval: 20 }
      )
      .toBe(count);
  }

  const spanish = 'https://3kv5vvupx6.ufs.sh/f/age1465-es.webp';

  it('AC-9: extends the batch group of a refreshed old product, never its previous ref', async () => {
    const cell = {
      cell: 2,
      name: 'Кефир',
      nameEn: 'Kefir',
      category: categoryId,
      productId,
      action: 'update-image' as const,
      refresh: true as const,
      text: true,
    };
    const where = { id: productId };
    await db.product.update({ where, data: { isGlobal: true, localizedImages: { ru: main } } });
    const batch = 'text-301';
    const ref = cellRef(batch, cell.cell);
    const ruUrl = 'https://3kv5vvupx6.ufs.sh/f/age1465-ru.webp';
    const enUrl = 'https://3kv5vvupx6.ufs.sh/f/age1465-en.webp';
    const product = planProduct(cell, await loadCatalogIndex(db, [productId]));
    const images = { ru: Buffer.from('ru'), en: Buffer.from('en') };
    const applied = await applyCell(
      db,
      { ref, batch, batchKind: 'text', cell, product, images, stored: {} },
      async (bytes) => (bytes === images.ru ? ruUrl : enUrl)
    );
    expect(applied.product).toBe('linked');
    expect(await db.emojiLibraryItem.findUnique({ where: { sourceRef: ref } })).toMatchObject({
      groupKey: 'text-301#2',
      source: 'batch',
      locale: 'ru',
    });
    const refreshed = await db.product.findUniqueOrThrow({ where });
    expect(refreshed).toMatchObject({
      imageUrl: ruUrl,
      imageUrlEn: enUrl,
      localizedImages: { en: enUrl },
    });
    // A Russian dictionary override is independent of the refreshed primary column.
    const before = await db.product.update({
      where,
      data: { localizedImages: { ru: ruUrl, en: enUrl } },
    });
    const run = () => writeCells(db, [{ key: 'text-301:2', imageUrl: spanish }], 0);
    expect(await run()).toMatchObject({ changed: 1, errors: [] });
    const after = await db.product.findUniqueOrThrow({ where });
    expect(after).toEqual({
      ...before,
      updatedAt: after.updatedAt,
      localizedImages: { ru: ruUrl, en: enUrl, es: spanish },
    });
    expect(
      await db.emojiLibraryItem.findUnique({ where: { sourceRef: 'text-301#2:es' } })
    ).toMatchObject({
      groupKey: ref,
      locale: 'es',
      imageUrl: spanish,
    });
    expect(await run()).toMatchObject({ changed: 0, errors: [] });
    const different = await writeCells(db, [{ key: 'text-301:2', imageUrl: `${spanish}-other` }]);
    expect(different.exitCode).toBe(1);
    expect(await db.product.findUnique({ where })).toEqual(after);
  });

  it('AC-10: reports a conflict, preserves manual ES, and writes the next group', async () => {
    const where = { id: productId };
    const before = await db.product.update({ where, data: { localizedImages: { es: moved } } });
    for (const [sourceRef, groupKey] of [
      [base, 'text-301#2'],
      ['batch-1670#1', 'text-301#3'],
    ]) {
      await db.emojiLibraryItem.update({
        where: { sourceRef },
        data: { groupKey, sourceRef: groupKey },
      });
    }
    const next = 'https://3kv5vvupx6.ufs.sh/f/age1465-next.webp';
    const result = await writeCells(
      db,
      [
        { key: 'text-301:2', imageUrl: spanish },
        { key: 'text-301:3', imageUrl: next },
      ],
      0
    );
    expect(result.errors).toEqual([expect.stringContaining('text-301:2')]);
    expect(result.exitCode).toBe(1);
    expect(await db.product.findUnique({ where })).toEqual(before);
    expect(
      await db.emojiLibraryItem.findUnique({ where: { sourceRef: 'text-301#2:es' } })
    ).toBeNull();
    expect((await getRows()).other.localizedImages).toEqual({ es: next });
  });

  it('writes only proven members, preserves JSON and primary pictures, repeats without writes, and audits controls', async () => {
    const before = await getRows();
    expect(await importImageLocaleCell(db, input)).toEqual({
      libraryChanged: true,
      changed: { product: 1, variant: 1 },
    });
    const after = await getRows();
    expect(after.product).toMatchObject({
      imageUrl: main,
      imageTextLocale: 'ru',
      localizedImages: { ...originalDictionary, es },
    });
    expect(after.variant).toMatchObject({
      imageUrl: main,
      imageTextLocale: 'ru',
      localizedImages: { ...originalDictionary, es },
    });
    expect(after.other).toEqual(before.other);
    expect(after.cell).toMatchObject(input);
    expect(await importImageLocaleCell(db, input)).toEqual({
      libraryChanged: false,
      changed: { product: 0, variant: 0 },
    });
    expect(await getRows()).toEqual(after);
    expect(await auditImageLocaleCells(db)).toEqual({ findings: [], unconfirmed: [] });

    await db.product.update({
      where: { id: productId },
      data: { localizedImages: originalDictionary },
    });
    await db.productVariant.update({
      where: { id: variantId },
      data: { localizedImages: { es: moved } },
    });
    expect((await auditImageLocaleCells(db)).findings).toEqual([
      expect.objectContaining({
        id: productId,
        group: base,
        locale: 'es',
        expected: [es],
        actual: null,
        reason: 'пропущенная привязка',
      }),
      expect.objectContaining({
        id: variantId,
        group: base,
        locale: 'es',
        expected: [es],
        actual: moved,
        reason: 'несовпадающая привязка',
      }),
    ]);
  });

  // A hand-set Spanish picture can be the main one. The dictionary entry is chosen before it.
  it.each(['product', 'variant'] as const)(
    'a bulk addition keeps the Spanish main picture of a linked %s',
    async (kind) => {
      await importImageLocaleCell(db, enInput);
      const where = { id: kind === 'product' ? productId : variantId };
      const put = async (imageUrl: string) => {
        const data = { imageUrl, imageTextLocale: 'es', localizedImages: { en } };
        if (kind === 'product') await db.product.update({ where, data });
        else await db.productVariant.update({ where, data });
      };
      await put(moved);
      const before = await getRows();
      expect(productPictureCandidates(before[kind], 'es')[0]).toBe(moved);
      await expect(importImageLocaleCell(db, input, { addOnly: true })).rejects.toThrow(
        new ImageLocaleConflict(`${kind} ${where.id}: независимая картинка для языка es`)
      );
      expect(await getRows()).toEqual(before);

      // The same address as the main picture is not a replacement.
      await put(es);
      await importImageLocaleCell(db, input, { addOnly: true });
      const after = await getRows();
      expect(after[kind]).toMatchObject({ imageUrl: es, localizedImages: { en, es } });
      expect(productPictureCandidates(after[kind], 'es')[0]).toBe(es);
      expect(productPictureCandidates(after[kind], 'en')[0]).toBe(en);

      // The individual repair command may still replace it.
      await put(moved);
      expect((await importImageLocaleCell(db, input)).changed[kind]).toBe(1);
    }
  );

  it('resolves members using either the previous or the proposed address on replacement', async () => {
    await importImageLocaleCell(db, { ...input, imageUrl: old });
    const prior = (await getRows()).cell;
    await db.productVariant.update({
      where: { id: variantId },
      data: { imageUrl: null, localizedImages: { es: old } },
    });
    await db.product.update({
      where: { id: otherId },
      data: { imageUrl: null, localizedImages: { es } },
    });
    expect(await importImageLocaleCell(db, input)).toEqual({
      libraryChanged: true,
      changed: { product: 1, variant: 1 },
    });
    const after = await getRows();
    expect(after.cell?.id).toBe(prior?.id);
    expect(after.variant.localizedImages).toEqual({ es });
    const audit = await auditImageLocaleCells(db);
    expect(audit.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: otherId,
          group: base,
          locale: 'ru',
          expected: [main],
          actual: null,
        }),
      ])
    );
  });

  it.each(['product', 'variant'] as const)(
    'preserves all records when a linked %s has an independent target-language URL',
    async (kind) => {
      const where = { id: kind === 'product' ? productId : variantId };
      const data = { localizedImages: { ...originalDictionary, es: moved } };
      if (kind === 'product') await db.product.update({ where, data });
      else await db.productVariant.update({ where, data });

      const beforeInsert = await getRows();
      await expect(importImageLocaleCell(db, input)).rejects.toThrow(
        new ImageLocaleConflict(`${kind} ${where.id}: независимая картинка для языка es`)
      );
      expect(await getRows()).toEqual(beforeInsert);

      // An existing cell authorises replacement of its own address, not the manual URL.
      await db.emojiLibraryItem.create({
        data: { ...input, imageUrl: old, source: 'batch', name: 'Кефир' },
      });
      const beforeReplacement = await getRows();
      await expect(importImageLocaleCell(db, input)).rejects.toThrow(ImageLocaleConflict);
      expect(await getRows()).toEqual(beforeReplacement);
    }
  );

  it('preserves an independent English address still stored only in the rollback column', async () => {
    await db.productVariant.update({ where: { id: variantId }, data: { imageUrlEn: moved } });
    const before = await getRows();
    await expect(importImageLocaleCell(db, enInput)).rejects.toThrow(ImageLocaleConflict);
    expect(await getRows()).toEqual(before);
    expect(
      await db.emojiLibraryItem.findUnique({ where: { sourceRef: enInput.sourceRef } })
    ).toBeNull();
  });

  it('does not accept a primary address whose text language disagrees with the library', async () => {
    await db.product.update({ where: { id: productId }, data: { imageTextLocale: 'none' } });
    expect((await auditImageLocaleCells(db)).findings).toEqual([
      expect.objectContaining({
        id: productId,
        locale: 'ru',
        expected: [main],
        actual: null,
        mainImageUrl: main,
        mainTextLocale: 'none',
      }),
    ]);
  });

  it('diagnoses ambiguous and unconfirmed memberships without linking by equal names', async () => {
    await db.emojiLibraryItem.create({
      data: { imageUrl: unknown, name: 'Кефир', source: 'batch', locale: 'en' },
    });
    await db.product.update({ where: { id: otherId }, data: { imageUrl: unknown } });
    await db.productVariant.update({
      where: { id: variantId },
      data: { localizedImages: { en: unrelated } },
    });
    const before = await getRows();
    await expect(importImageLocaleCell(db, input)).rejects.toThrow(/неоднозначное членство/);
    await expect(importImageLocaleCell(db, { ...input, groupKey: 'unknown' })).rejects.toThrow(
      /не подтверждена/
    );
    await expect(importImageLocaleCell(db, { ...input, imageUrl: unknown })).rejects.toThrow(
      /Адрес уже принадлежит/
    );
    expect(await getRows()).toEqual(before);
    const audit = await auditImageLocaleCells(db);
    expect(audit.findings).toEqual([
      expect.objectContaining({ id: otherId, actual: unknown, reason: 'связь не подтверждена' }),
      expect.objectContaining({
        id: variantId,
        groups: [base, 'batch-1670#1'],
        reason: 'неоднозначное членство',
      }),
    ]);
    expect(audit.unconfirmed).toEqual([expect.objectContaining({ imageUrl: unknown })]);
  });

  it('rejects an invalid source and a change to the group of an established cell', async () => {
    await expect(
      importImageLocaleCell(db, { ...input, imageUrl: 'https://untrusted.invalid/f/test.webp' })
    ).rejects.toThrow(/Некорректные/);
    await expect(importImageLocaleCell(db, { ...input, sourceRef: `${base}:en` })).rejects.toThrow(
      /Некорректные/
    );
    await importImageLocaleCell(db, input);
    await expect(
      importImageLocaleCell(db, { ...input, groupKey: 'batch-1670#1' })
    ).rejects.toBeInstanceOf(ImageLocaleConflict);
  });

  it('rejects a new cell from another batch row without changing either group', async () => {
    const before = await getRows();
    const libraryBefore = await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } });
    await expect(
      importImageLocaleCell(db, { ...input, sourceRef: 'batch-1670#1:es' })
    ).rejects.toThrow(/Связь ячейки с группой не подтверждена/);
    expect(await getRows()).toEqual(before);
    expect(await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } })).toEqual(libraryBefore);
  });

  it('requires the original batch row and rejects URLs whose stored reference differs from the preview', async () => {
    const before = await getRows();
    await expect(
      importImageLocaleCell(db, { ...input, imageUrl: 'https://utfs.io/wrong/../f/age1667.webp' })
    ).rejects.toThrow(/Некорректные/);
    await db.emojiLibraryItem.update({
      where: { sourceRef: base },
      data: { sourceRef: `${base}:ru` },
    });
    const libraryBefore = await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } });
    await expect(importImageLocaleCell(db, input)).rejects.toThrow(
      /Связь ячейки с группой не подтверждена/
    );
    expect(await getRows()).toEqual(before);
    expect(await db.emojiLibraryItem.findMany({ orderBy: { id: 'asc' } })).toEqual(libraryBefore);
  });

  it('rolls back library and product writes when the variant write fails', async () => {
    await db.$executeRaw`CREATE FUNCTION age1667_test_fail_variant() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.id = 'age1667-atomic-variant' THEN RAISE EXCEPTION 'age1667 fixture failure'; END IF;
        RETURN NEW;
      END $$`;
    try {
      await db.$executeRaw`CREATE TRIGGER age1667_test_fail_variant BEFORE UPDATE ON product_variants
        FOR EACH ROW EXECUTE FUNCTION age1667_test_fail_variant()`;
      const before = await getRows();
      await expect(importImageLocaleCell(db, input)).rejects.toThrow(/age1667 fixture failure/);
      expect(await getRows()).toEqual(before);
    } finally {
      await db.$executeRaw`DROP TRIGGER IF EXISTS age1667_test_fail_variant ON product_variants`;
      await db.$executeRaw`DROP FUNCTION age1667_test_fail_variant()`;
    }
  });

  it('uses membership committed while the import waits for the catalogue write lock', async () => {
    const entered = barrier();
    const unblock = barrier();
    const holding = writer.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
      entered.release();
      await unblock.promise;
      await tx.product.update({
        where: { id: productId },
        data: { imageUrl: moved, localizedImages: originalDictionary },
      });
    });
    await entered.promise;
    const pending = importImageLocaleCell(db, input);
    try {
      await waitForLockRequests('products', 1);
    } finally {
      unblock.release();
      await holding;
      await pending;
    }
    expect(await pending).toEqual({ libraryChanged: true, changed: { product: 0, variant: 1 } });
    expect((await getRows()).product).toMatchObject({
      imageUrl: moved,
      localizedImages: originalDictionary,
    });
  });

  async function runQueuedImports(second: typeof input) {
    const entered = barrier();
    const unblock = barrier();
    const holding = writer.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE emoji_library_items IN ROW EXCLUSIVE MODE`;
      entered.release();
      await unblock.promise;
    });
    await entered.promise;
    const firstRun = importImageLocaleCell(db, input);
    const firstResult = Promise.allSettled([firstRun]);
    let secondResult: Promise<PromiseSettledResult<Awaited<typeof firstRun>>[]> | undefined;
    try {
      await waitForLockRequests('emoji_library_items', 1);
      secondResult = Promise.allSettled([importImageLocaleCell(db, second)]);
      await waitForLockRequests('emoji_library_items', 2);
    } finally {
      unblock.release();
      await holding;
      await Promise.all([firstResult, secondResult]);
    }
    return [...(await firstResult), ...(await secondResult!)];
  }

  it('retains both concurrent language imports starting with the same JSON', async () => {
    const results = await runQueuedImports(enInput);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
    const { product, variant } = await getRows();
    for (const row of [product, variant]) {
      expect(row.localizedImages).toEqual({ ...originalDictionary, es, en });
      expect(row.imageUrlEn).toBe(en);
    }
  });

  it('allows exactly one concurrent cell for a group and language and audits a duplicate if one is already present', async () => {
    const [first, second] = await runQueuedImports(otherInput);
    expect(first?.status).toBe('fulfilled');
    expect(second).toMatchObject({ status: 'rejected', reason: expect.any(ImageLocaleConflict) });
    expect(await db.emojiLibraryItem.count({ where: { groupKey: base, locale: 'es' } })).toBe(1);
    expect((await getRows()).product.localizedImages).toMatchObject({ es });

    await db.emojiLibraryItem.create({ data: { ...otherInput, name: 'Кефир', source: 'batch' } });
    expect((await auditImageLocaleCells(db)).findings).toEqual([
      expect.objectContaining({
        id: productId,
        locale: 'es',
        reason: 'несколько ячеек для пары группа/язык',
      }),
      expect.objectContaining({
        id: variantId,
        locale: 'es',
        reason: 'несколько ячеек для пары группа/язык',
      }),
    ]);
  });
});
