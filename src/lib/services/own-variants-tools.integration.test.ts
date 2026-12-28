// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFamilyDatabase, url } from '@/test/family-harness';
import { ownDatabase } from '@/test/own-database';
import { applyCatalogCleanup, type CatalogCleanupPlan } from './catalog-cleanup';
import { auditCatalogPrimaryImages } from './catalog-image-audit';
import { applyCatalogImageRepairs, dryRunCatalogImageRepairs } from './catalog-image-repair';
import { buildCatalogInventory, type CatalogInventoryDbReader } from './catalog-inventory';
import { applyCell, loadCatalogIndex } from './emoji-batch-import';
import { readImageLocaleCatalog } from './image-locale-membership';
import { formatMissingPictures, readMissingPictures } from './missing-pictures-report';
import { formatSpanishNames, readSpanishNames } from './spanish-names-report';
import { createdDeviations, loadCreateState } from '../../../scripts/lib/import-plan-binding';

const NAME = 'Тайная антоновка';

// AC-5 of AGE-1980: the tools of the shared catalogue beside own variants of people.
describe.skipIf(!url)('a tool of the catalogue beside own variants', () => {
  const database = ownDatabase();
  let h: ReturnType<typeof openFamilyDatabase>;
  beforeAll(async () => {
    h = openFamilyDatabase(await database.create());
  });
  afterAll(() => database.remove({ 'the client': () => h?.db.$disconnect() }));

  const insertOwn = (id: string, owner: string, productId: string, name: string) =>
    h.db.$executeRaw`
      INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt")
      VALUES (${id}, ${name}, ${name}, '', ${productId}, ${owner}, now())`;
  const owned = () =>
    h.db.$queryRaw<Record<string, unknown>[]>`
      SELECT id, name, "productId", "createdById" FROM product_variants
      WHERE "createdById" IS NOT NULL ORDER BY id`;

  beforeEach(async () => {
    await h.seedPeople();
    await h.db.productVariant.update({
      where: { id: 'gala' },
      data: { imageUrl: PLAN[0].expectedImageUrl },
    });
    // A private product with a variant of its own: "without an owner" does not mean "shared" there.
    await h.db.product.create({
      data: {
        id: 'anna-jam',
        name: 'Варенье Анны',
        nameEn: 'Jam of Anna',
        emoji: '',
        categoryId: 'home',
        isGlobal: false,
        createdById: 'anna',
        variants: { create: { id: 'anna-jam-old', name: 'Старое', nameEn: 'Old', emoji: '' } },
      },
    });
  });
  const addOwn = async () => {
    await insertOwn('own-anna', 'anna', 'apple', NAME);
    // The same name as the shared variant: a tool that counts it finds the name twice.
    await insertOwn('own-boris', 'boris', 'apple', 'Гала');
    await insertOwn('own-admin', 'admin', 'pear', 'Дюшес');
  };

  const PLAN = [
    {
      target: 'variant' as const,
      category: 'Фрукты',
      parent: 'Яблоко',
      name: 'Гала',
      expectedImageUrl: 'https://utfs.io/f/gala-old.webp',
      newImageUrl: 'https://3kv5vvupx6.ufs.sh/f/gala-new.webp',
    },
  ];
  const webp = Buffer.from(
    'UklGRkAAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAIAAAAAAFZQOCAYAAAAMAEAnQEqAQABAAFAJiWkAANwAP79NmgA',
    'base64'
  );
  // Only the new picture can be opened.
  const web = {
    fetchImpl: (async (address: string | URL | Request) =>
      String(address).includes('new')
        ? new Response(webp, { status: 200, headers: { 'content-type': 'image/webp' } })
        : new Response('', { status: 404 })) as typeof fetch,
  };
  const created = (name: string, nameEn: string) =>
    ({
      product: { name, nameEn, imageUrl: 'ru', imageUrlEn: null, localizedImages: null },
      library: [],
    }) as unknown as Parameters<typeof createdDeviations>[2];

  const READERS: [string, () => Promise<unknown>][] = [
    [
      'the inventory',
      async () => {
        const { generatedAt: _generatedAt, ...inventory } = (await buildCatalogInventory(
          h.db as unknown as CatalogInventoryDbReader,
          web
        )) as unknown as Record<string, unknown>;
        return inventory;
      },
    ],
    ['the picture audit', () => auditCatalogPrimaryImages(h.db as never, web)],
    ['the dry run of a repair', () => dryRunCatalogImageRepairs(h.db as never, PLAN as never, web)],
    [
      'the index of the batch import',
      async () => {
        const { variants, products } = await loadCatalogIndex(h.db);
        return { variants: [...variants], products: [...products] };
      },
    ],
    ['the rule of a creation', () => loadCreateState(h.db, [])],
    ['the readback of a creation', () => createdDeviations(h.db, 'ref', created(NAME, NAME))],
    [
      'the report of missing pictures',
      async () => formatMissingPictures(await readMissingPictures(h.db)),
    ],
    ['the check of localized pictures', () => h.db.$transaction(readImageLocaleCatalog)],
  ];

  it.each(READERS)('%s gives the report there is without them', async (_name, read) => {
    const before = await read();
    await addOwn();
    const after = await read();
    expect(after).toEqual(before);
    expect(JSON.stringify(after)).not.toMatch(/антоновка|own-|Дюшес/i);
  });

  it('the report of Spanish names counts them as private, under any product', async () => {
    const before = await readSpanishNames(h.db);
    await addOwn();
    const after = await readSpanishNames(h.db);
    expect(after).toEqual({ ...before, privateVariants: expect.anything() });
    expect([before.privateVariants.total, after.privateVariants.total]).toEqual([1, 4]);
    expect(formatSpanishNames(after)).not.toMatch(/антоновка/i);
  });

  it('the repair and the import change the shared row and never an own one', async () => {
    await addOwn();
    const before = await owned();
    expect(await applyCatalogImageRepairs(h.db, PLAN as never, web)).toMatchObject({
      updatedCount: 1,
      exitCode: 0,
    });
    const gala = await h.db.productVariant.findUniqueOrThrow({ where: { id: 'gala' } });
    expect(gala.imageUrl).toBe(PLAN[0].newImageUrl);

    // The plan of an import names a row by its id; one with the id of an own row is refused.
    const background = { r: 200, g: 40, b: 40, alpha: 1 };
    const ru = await sharp({ create: { width: 90, height: 90, channels: 4, background } })
      .png()
      .toBuffer();
    const apply = (variantId: string) =>
      applyCell(
        h.db,
        {
          ref: 'batch-900#1',
          batch: 'batch-900',
          batchKind: 'universal',
          cell: {
            cell: 1,
            name: 'Гала',
            nameEn: 'Gala',
            category: 'Фрукты',
            action: 'update-image',
          },
          images: { ru },
          stored: {},
          product: {
            kind: 'variant',
            variantId,
            variantName: 'Гала',
            productId: 'apple',
            productName: 'Яблоко',
          },
        } as unknown as Parameters<typeof applyCell>[1],
        async () => 'https://utfs.io/f/new.webp'
      ).then(
        ({ product }) => product as string,
        (error: Error) => error.message
      );
    expect(await apply('own-anna')).toBe('The variant of the plan is not in the shared catalogue');
    expect(await owned()).toEqual(before);
    expect(await h.db.productVariant.count({ where: { imageUrl: { not: null } } })).toBe(1);
  });

  const names = (id: 'apple' | 'pear' | 'plum') =>
    ({
      apple: { name: 'Яблоко', nameEn: 'Apple' },
      pear: { name: 'Груша', nameEn: 'Pear' },
      plum: { name: 'Слива', nameEn: 'Plum' },
    })[id];
  const cleanup = async (plan: Partial<CatalogCleanupPlan>) => {
    const lines: string[] = [];
    await h.db.$transaction((tx) =>
      applyCatalogCleanup(
        tx,
        { merges: [], variants: [], moves: [], renames: [], ...plan },
        (line) => lines.push(line)
      )
    );
    return lines.join('\n');
  };

  it('a merge moves them with their owner and keeps two rows of one name', async () => {
    await insertOwn('own-1', 'anna', 'apple', NAME);
    await insertOwn('own-2', 'anna', 'pear', NAME);
    await insertOwn('own-3', 'boris', 'pear', 'Конференция');
    await h.db.variantFavorite.create({ data: { userId: 'anna', variantId: 'own-2' } });
    const report = await cleanup({ merges: [{ keep: names('apple'), drop: names('pear') }] });
    expect(await owned()).toEqual([
      { id: 'own-1', name: NAME, productId: 'apple', createdById: 'anna' },
      { id: 'own-2', name: NAME, productId: 'apple', createdById: 'anna' },
      { id: 'own-3', name: 'Конференция', productId: 'apple', createdById: 'boris' },
    ]);
    expect(await h.db.variantFavorite.count({ where: { variantId: 'own-2' } })).toBe(1);
    // The line counts what the catalogue lost: one shared variant.
    expect(report).toContain('1 variants');
    expect(report).not.toMatch(/антоновка|own-/i);
  });

  it('a conversion is refused for a product that has one, and reuses only a shared row', async () => {
    const step = { parent: names('apple'), child: names('plum'), name: 'Слива', nameEn: 'Plum' };
    await insertOwn('own-1', 'anna', 'plum', NAME);
    await expect(cleanup({ variants: [step] })).rejects.toThrow('has variants of its own');
    expect(await h.db.product.count({ where: { id: 'plum' } })).toBe(1);
    await h.db.$executeRaw`DELETE FROM product_variants WHERE id = 'own-1'`;

    // The very names of the step belong to a person: the tool makes its own shared row.
    await h.db.$executeRaw`
      INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt")
      VALUES ('own-1', 'Слива', 'Plum', '', 'apple', 'anna', now())`;
    const before = await owned();
    await cleanup({ variants: [step] });
    expect(await owned()).toEqual(before);
    expect(
      await h.db.productVariant.findMany({
        where: { productId: 'apple' },
        orderBy: { name: 'asc' },
      })
    ).toMatchObject([{ id: 'gala', createdById: null }, { name: 'Слива' }, { name: 'Слива' }]);
  });

  it('the replacement of the catalogue refuses to remove a product that has one', async () => {
    const work = mkdtempSync(join(tmpdir(), 'age-1980-'));
    let target = '';
    const root = process.cwd();
    const script = async (file: string, args: string[], cwd = root) => {
      const env = { ...process.env, ...(target && { CLICKMOJI_LOCAL_TARGET: target }) };
      const run = promisify(execFile)(
        join(root, 'node_modules/.bin/tsx'),
        [join(root, 'scripts', file), ...args],
        { cwd, env }
      );
      return run.then(
        ({ stdout, stderr }) => ({ status: 0, output: stdout + stderr }),
        (error: { stdout: string; stderr: string }) => ({
          status: 1,
          output: error.stdout + error.stderr,
        })
      );
    };
    try {
      const made = (await script('db-target.ts', ['init'])).output.trim();
      expect(made, 'PostgreSQL 17 tools must be in PATH').toMatch(/^cm-local-[a-zA-Z0-9]{6}$/);
      // Only now is it the name of a target that the program has made, and may be removed.
      target = made;
      const migrations = join(root, 'prisma/migrations');
      const seed = join(work, 'seed.sql');
      writeFileSync(
        seed,
        `${readdirSync(migrations, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => readFileSync(join(migrations, name, 'migration.sql'), 'utf8'))
          .join('\n')}
        INSERT INTO users (id, email, "updatedAt") VALUES ('anna', 'anna@example.test', now());
        INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
          VALUES ('fruit', 'Фрукты', 'Fruit', '', 1, now());
        INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "updatedAt")
          VALUES ('pear', 'Груша', 'Pear', '', 'fruit', now());
        INSERT INTO product_variants (id, name, "nameEn", emoji, "productId", "createdById", "updatedAt")
          VALUES ('own', '${NAME}', '${NAME}', '', 'pear', 'anna', now());`
      );
      const psql = (...args: string[]) =>
        script('db-target.ts', ['psql', '-qAt', '-v', 'ON_ERROR_STOP=1', ...args]);
      const seeded = await psql('-f', seed);
      expect(seeded.status, seeded.output).toBe(0);
      const rows = () =>
        psql(
          '-c',
          'SELECT to_jsonb(p) FROM products p',
          '-c',
          'SELECT to_jsonb(v) FROM product_variants v'
        );
      const before = await rows();
      const replace = () => {
        const category = { id: 'veg', name: 'Овощи', nameEn: 'Vegetables', emoji: '', order: 1 };
        writeFileSync(
          join(work, 'neon-export.json'),
          JSON.stringify({
            categories: [{ ...category, isCustom: false, imageUrl: null, products: [] }],
          })
        );
        return script('db-transfer.ts', ['import-to-local'], work);
      };
      const refused = await replace();
      expect(refused.status).toBe(1);
      expect(refused.output).toContain('Replacement would remove products');
      expect(refused.output).not.toMatch(/антоновка|anna/i);
      expect(await rows()).toEqual(before);
      // A product with nothing but a shared variant goes, as before.
      await psql('-c', `UPDATE product_variants SET "createdById" = NULL`);
      expect(await replace()).toMatchObject({ status: 0 });
      expect((await rows()).output.trim()).toBe('');
    } finally {
      if (target) rmSync(join('/tmp', target), { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
