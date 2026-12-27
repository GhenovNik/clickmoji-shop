// @vitest-environment node
import { Prisma, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import {
  adoptableLibraryItem,
  applyCell,
  boundToId,
  libraryTags,
  normalizeCatalogName,
  ownsLibraryItem,
  planProduct,
  requiresLink,
  type CatalogIndex,
  type CellPlan,
  type ManifestCell,
} from './emoji-batch-import';

// AGE-1465 OCR r2 #7–9 and #20: an update never writes a picture to another product, and never
// reuses a library record or a URL whose owner changed.

const REF = 'batch-101#3';
const OLD = 'https://utfs.io/f/old.webp';
const NEW = 'https://utfs.io/f/new.webp';
const IDENTITY = { isGlobal: true, name: 'Кефир', categoryId: 'c1' };
const CATEGORY_TAG = normalizeCatalogName('Молочные продукты');

const refreshCell = (overrides: Partial<ManifestCell> = {}): ManifestCell => ({
  cell: 3,
  category: 'Молочные продукты',
  name: 'Кефир',
  nameEn: 'Kefir',
  action: 'update-image',
  refresh: true,
  ...overrides,
});

const planOf = (overrides: Partial<CellPlan> = {}): CellPlan => ({
  ref: REF,
  batch: 'batch-101',
  batchKind: 'universal',
  cell: refreshCell(),
  images: { ru: Buffer.from('ru') },
  stored: {},
  product: { kind: 'link', productId: 'p1', productName: 'Кефир', categoryId: 'c1' },
  ...overrides,
});

type LibraryRow = {
  id: string;
  sourceRef: string;
  imageUrl: string;
  name: string;
  nameEn: string | null;
  tags: string[];
  source: string;
  locale: string | null;
  groupKey: string | null;
};

// A library table with the two calls a non-queue cell makes: a read by reference and an upsert.
function library(seed: Omit<LibraryRow, 'id'>[] = []) {
  const rows = new Map<string, LibraryRow>(
    seed.map((row, i) => [row.sourceRef, { ...row, id: `lib${i + 1}` }])
  );
  return {
    rows,
    findUnique: vi.fn(async ({ where }: { where: { sourceRef: string } }) => {
      const row = rows.get(where.sourceRef);
      return row ? { ...row, tags: [...row.tags] } : null;
    }),
    // A queue cell inserts its record once.
    create: vi.fn(async ({ data }: { data: Omit<LibraryRow, 'id'> }) => {
      rows.set(data.sourceRef, { ...data, id: `lib${rows.size + 1}` });
      return {};
    }),
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: { sourceRef: string };
        create: Omit<LibraryRow, 'id'>;
        update: Partial<LibraryRow>;
      }) => {
        const row = rows.get(where.sourceRef);
        if (row) Object.assign(row, update);
        else rows.set(where.sourceRef, { ...create, id: `lib${rows.size + 1}` });
        return {};
      }
    ),
  };
}

const libraryRow = (tags: string[], imageUrl = OLD): Omit<LibraryRow, 'id'> => ({
  sourceRef: REF,
  imageUrl,
  name: 'Кефир',
  nameEn: 'Kefir',
  tags,
  source: 'batch',
  locale: null,
  groupKey: REF,
});

// A catalogue product whose reads come from `reads` in order; the last one repeats.
function product(...reads: Record<string, unknown>[]) {
  const findUnique = vi.fn();
  for (const read of reads) findUnique.mockResolvedValueOnce(read);
  findUnique.mockResolvedValue(reads[reads.length - 1]);
  return {
    findUnique,
    update: vi.fn().mockResolvedValue({}),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

const kefir = (extra: Record<string, unknown> = {}) => ({
  ...IDENTITY,
  imageUrl: null,
  imageUrlEn: null,
  localizedImages: null,
  isCustom: true,
  ...extra,
});

const client = (parts: Record<string, unknown>) => parts as unknown as PrismaClient;

describe('a product that moved while its library records were staged (OCR r2 #8)', () => {
  const moved = [
    { label: 'renamed', change: { name: 'Кефир 1%' } },
    { label: 'moved to another category', change: { categoryId: 'c9' } },
    { label: 'made personal', change: { isGlobal: false } },
  ];
  const cells: { label: string; cell: ManifestCell }[] = [
    { label: 'refresh cell', cell: refreshCell() },
    {
      label: 'queue cell',
      cell: refreshCell({ refresh: undefined, target: 'product' }),
    },
  ];

  for (const { label: cellLabel, cell } of cells) {
    for (const { label, change } of moved) {
      it(`${cellLabel}, ${label}: a conflict, even though the picture is already there`, async () => {
        // The first read is the check before staging; the second one is the write's own read, and it
        // already shows the uploaded picture, so a writer that returned early would report `linked`.
        const prisma = {
          emojiLibraryItem: library(),
          product: product(kefir(), kefir({ ...change, imageUrl: NEW })),
        };

        const result = await applyCell(
          client(prisma),
          planOf({ cell, ref: 'queue-001#1', batch: 'queue-001' }),
          vi.fn(async () => NEW)
        );

        expect(result).toMatchObject({ product: 'conflict' });
        expect(result.conflict).toContain('товар изменился');
        expect(prisma.product.updateMany).not.toHaveBeenCalled();
        expect(prisma.product.update).not.toHaveBeenCalled();
      });
    }
  }
});

describe('the Russian entry a refresh relies on (OCR r2 #9)', () => {
  it('a refresh that only changes the picture is conditioned on the dictionary it read', async () => {
    const prisma = {
      emojiLibraryItem: library(),
      product: product(kefir({ imageUrl: OLD }), kefir({ imageUrl: OLD })),
    };

    await applyCell(
      client(prisma),
      planOf(),
      vi.fn(async () => NEW)
    );

    // No Russian entry was read, so the write must fail when one appears before it runs.
    expect(prisma.product.updateMany.mock.calls[0][0].where).toMatchObject({
      id: 'p1',
      ...IDENTITY,
      imageUrl: OLD,
      localizedImages: { equals: Prisma.DbNull },
    });
  });

  it('reports a conflict when an admin adds a Russian override between the read and the write', async () => {
    const override = { ru: 'https://utfs.io/f/override.webp' };
    const record = product(
      kefir({ imageUrl: OLD }),
      kefir({ imageUrl: OLD }),
      // What the failed write finds when it reads again.
      kefir({ imageUrl: OLD, localizedImages: override })
    );
    record.updateMany.mockResolvedValue({ count: 0 });

    const result = await applyCell(
      client({ emojiLibraryItem: library(), product: record }),
      planOf(),
      vi.fn(async () => NEW)
    );

    expect(result).toMatchObject({ product: 'conflict' });
    expect(record.updateMany).toHaveBeenCalledTimes(1);
  });

  it('a historical cell that keeps the Russian entry is not conditioned on it', async () => {
    const prisma = {
      emojiLibraryItem: library(),
      product: product(kefir({ imageUrl: OLD }), kefir({ imageUrl: OLD })),
    };

    await applyCell(
      client(prisma),
      planOf({ cell: refreshCell({ refresh: undefined }) }),
      vi.fn(async () => NEW)
    );

    expect(prisma.product.updateMany.mock.calls[0][0].where).not.toHaveProperty('localizedImages');
  });
});

describe('a refresh record belongs to the product it was written for (OCR r2 #7)', () => {
  it('tags the record with the owner product and nothing else changes for other cells', () => {
    expect(libraryTags(refreshCell(), 'p1')).toEqual([CATEGORY_TAG, 'product:p1']);
    expect(libraryTags(refreshCell())).toEqual([CATEGORY_TAG]);
    expect(libraryTags(refreshCell({ refresh: undefined, target: 'product' }))).toEqual([
      CATEGORY_TAG,
      'queue:product',
    ]);
  });

  it('reuses the record of the same product without an upload', async () => {
    const lib = library([libraryRow([CATEGORY_TAG, 'product:p1'])]);
    const prisma = { emojiLibraryItem: lib, product: product(kefir(), kefir()) };
    const upload = vi.fn(async () => NEW);

    const result = await applyCell(client(prisma), planOf(), upload);

    expect(upload).not.toHaveBeenCalled();
    expect(result).toMatchObject({ product: 'linked', uploaded: 0 });
    expect(prisma.product.updateMany.mock.calls[0][0].data).toMatchObject({
      imageUrl: 'https://3kv5vvupx6.ufs.sh/f/old.webp',
    });
  });

  it('does not reuse the picture of a product that was deleted and created again under a new id', async () => {
    const lib = library([libraryRow([CATEGORY_TAG, 'product:p-deleted'])]);
    const prisma = { emojiLibraryItem: lib, product: product(kefir(), kefir()) };
    const upload = vi.fn(async () => NEW);

    const result = await applyCell(client(prisma), planOf(), upload);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ product: 'linked', uploaded: 1 });
    // The new product gets the new picture, and the record now names it as its owner.
    expect(prisma.product.updateMany.mock.calls[0][0].data).toMatchObject({ imageUrl: NEW });
    expect(lib.rows.get(REF)).toMatchObject({
      imageUrl: NEW,
      tags: [CATEGORY_TAG, 'product:p1'],
    });
  });

  it('adopts a record without an owner once, while the product shows exactly its picture', async () => {
    const lib = library([libraryRow([CATEGORY_TAG])]);
    const prisma = {
      emojiLibraryItem: lib,
      product: product(kefir({ imageUrl: OLD }), kefir({ imageUrl: OLD })),
    };
    const upload = vi.fn(async () => NEW);

    const result = await applyCell(client(prisma), planOf(), upload);

    expect(upload).not.toHaveBeenCalled();
    expect(result).toMatchObject({ product: 'linked', uploaded: 0 });
    expect(lib.rows.get(REF)).toMatchObject({
      imageUrl: 'https://3kv5vvupx6.ufs.sh/f/old.webp',
      tags: [CATEGORY_TAG, 'product:p1'],
    });
  });

  it('does not adopt a record without an owner when the product shows another picture', async () => {
    const lib = library([libraryRow([CATEGORY_TAG])]);
    const prisma = {
      emojiLibraryItem: lib,
      product: product(
        kefir({ imageUrl: 'https://utfs.io/f/other.webp' }),
        kefir({ imageUrl: 'https://utfs.io/f/other.webp' })
      ),
    };
    const upload = vi.fn(async () => NEW);

    const result = await applyCell(client(prisma), planOf(), upload);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ uploaded: 1 });
  });

  it('adoption needs the same name, the legacy tags and an owner to adopt for', () => {
    const row = { name: 'Кефир', tags: [CATEGORY_TAG], imageUrl: OLD };
    const shown = new Set([OLD]);
    expect(adoptableLibraryItem(row, refreshCell(), 'p1', shown)).toBe(true);
    const migrated = 'https://3kv5vvupx6.ufs.sh/f/old.webp';
    expect(adoptableLibraryItem(row, refreshCell(), 'p1', new Set([migrated]))).toBe(true);
    expect(adoptableLibraryItem({ ...row, imageUrl: migrated }, refreshCell(), 'p1', shown)).toBe(
      true
    );
    expect(adoptableLibraryItem(row, refreshCell(), undefined, shown)).toBe(false);
    expect(adoptableLibraryItem({ ...row, name: 'Груша' }, refreshCell(), 'p1', shown)).toBe(false);
    expect(
      adoptableLibraryItem(
        { ...row, tags: [CATEGORY_TAG, 'product:p-old'] },
        refreshCell(),
        'p1',
        shown
      )
    ).toBe(false);
    expect(adoptableLibraryItem(row, refreshCell(), 'p1', new Set())).toBe(false);
    expect(ownsLibraryItem(row, refreshCell(), 'p1')).toBe(false);
  });
});

describe('a refresh cell without an id links its one product or stops (OCR r2 #20)', () => {
  const dairy = { id: 'c1', name: 'Молочные продукты', emoji: '🥛' };
  const fruit = { id: 'c2', name: 'Фрукты', emoji: '🍎' };
  const inFruit = { id: 'p-fruit', name: 'Кефир', categoryId: 'c2', categoryName: 'Фрукты' };
  const inDairy = { id: 'p-dairy', name: 'Кефир', categoryId: 'c1', categoryName: dairy.name };
  const indexOf = (products: (typeof inFruit)[]): CatalogIndex => ({
    products: new Map([[normalizeCatalogName('Кефир'), products]]),
    productsById: new Map(),
    variants: new Map(),
    categories: new Map([
      [normalizeCatalogName(dairy.name), dairy],
      [normalizeCatalogName(fruit.name), fruit],
    ]),
    categoriesByKey: new Map([
      [normalizeCatalogName(dairy.name), [dairy]],
      [normalizeCatalogName(fruit.name), [fruit]],
    ]),
  });

  it('links the unique product of the cell category', () => {
    expect(planProduct(refreshCell(), indexOf([inFruit, inDairy]))).toEqual({
      kind: 'link',
      productId: 'p-dairy',
      productName: 'Кефир',
      categoryId: 'c1',
    });
  });

  it('does not take a same-named product of another category', () => {
    const plan = planProduct(refreshCell(), indexOf([inFruit]));
    expect(plan.kind).toBe('not-found');
  });

  it('never creates a missing product', () => {
    expect(planProduct(refreshCell(), indexOf([])).kind).toBe('not-found');
  });

  it('stops the preflight for every plan except a link', () => {
    const link = planProduct(refreshCell(), indexOf([inDairy]));
    expect(requiresLink(refreshCell())).toBe(true);
    expect(boundToId(refreshCell(), link)).toBe(true);
    expect(
      boundToId(refreshCell(), { kind: 'create', categoryId: 'c1', categoryEmoji: '🥛' })
    ).toBe(false);
    expect(boundToId(refreshCell(), { kind: 'ambiguous', productNames: ['Кефир', 'Кефир'] })).toBe(
      false
    );
    expect(boundToId(refreshCell(), null)).toBe(false);
    // A historical cell keeps its fallback.
    const historical = refreshCell({ refresh: undefined, action: 'create' });
    expect(requiresLink(historical)).toBe(false);
    expect(boundToId(historical, { kind: 'create', categoryId: 'c1', categoryEmoji: '🥛' })).toBe(
      true
    );
    // An id still names exactly that product.
    expect(boundToId(refreshCell({ productId: 'p-other' }), link)).toBe(false);
    expect(boundToId(refreshCell({ productId: 'p-dairy' }), link)).toBe(true);
  });

  it('applyCell uploads and writes nothing for an id-less refresh without a product', async () => {
    const lib = library();
    const record = product(kefir());
    const upload = vi.fn(async () => NEW);

    const result = await applyCell(
      client({ emojiLibraryItem: lib, product: record }),
      planOf({ product: { kind: 'create', categoryId: 'c1', categoryEmoji: '🥛' } }),
      upload
    );

    expect(result).toMatchObject({ product: 'not-found', uploaded: 0, changed: false });
    expect(upload).not.toHaveBeenCalled();
    expect(lib.findUnique).not.toHaveBeenCalled();
    expect(lib.upsert).not.toHaveBeenCalled();
    expect(record.updateMany).not.toHaveBeenCalled();
  });
});
