// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from '@/lib/prisma-adapter';
import {
  formatMissingPictures,
  IncompleteReadError,
  readMissingPictures,
  readOnlyTransaction,
} from './missing-pictures-report';

// The read-only report on a real PostgreSQL (AGE-1979, AC-11). Set INTEGRATION_DATABASE_URL to a
// disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;
const run = promisify(execFile);

describe.skipIf(!url)('missing pictures report on PostgreSQL', () => {
  const tag = Math.random().toString(36).slice(2, 8);
  let db: PrismaClient;
  let categoryId: string;
  let userId: string;

  beforeAll(async () => {
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
    userId = (await db.user.create({ data: { email: `pictures-${tag}@example.test` } })).id;
    const order = 3_000_000 + Math.floor(Math.random() * 1_000_000);
    const category = { name: `Фрукты ${tag}`, nameEn: `Fruit ${tag}`, emoji: '🍎', order };
    categoryId = (await db.category.create({ data: category })).id;
    const create = (
      name: string,
      data: Partial<Prisma.ProductUncheckedCreateInput> = {},
      variants: Prisma.ProductVariantCreateWithoutProductInput[] = []
    ) =>
      db.product.create({
        data: {
          name: `${name} ${tag}`,
          nameEn: `${name} en ${tag}`,
          emoji: '🍎',
          categoryId,
          ...data,
          variants: { create: variants },
        },
      });
    const variant = (name: string, data: object = {}) => ({
      name,
      nameEn: `${name} en`,
      emoji: '🍏',
      ...data,
    });
    await create('Main', { imageUrl: '/main.png' }, [
      variant('inherits'),
      variant('own', { imageUrl: '/own.png' }),
    ]);
    await create('Localized', { localizedImages: { en: '/en.png' } });
    await create('Blank', { imageUrl: '  ', localizedImages: { en: '' } });
    await create('Empty', { imageUrl: '' }, [
      variant('localized', { localizedImages: { es: '/s' } }),
    ]);
    await create('# <b>None</b>');
    await create('Private', { isGlobal: false, createdById: userId }, [variant('hidden')]);
  });

  afterAll(async () => {
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      user: () => db?.user.deleteMany({ where: { id: userId } }),
      db: () => db?.$disconnect(),
    });
  });

  it('counts shared products and variants without an own picture, by category', async () => {
    const report = await readMissingPictures(db);
    const own = report.categories.find(({ name }) => name === `Фрукты ${tag}`)!;
    expect(own.products.map(({ name }) => name.replace(` ${tag}`, '')).sort()).toEqual([
      '# <b>None</b>',
      'Blank',
      'Empty',
    ]);
    expect(own.variants.map(({ name }) => name)).toEqual([`Main ${tag} (inherits)`]);
    expect(report.products.total).toBe(await db.product.count({ where: { isGlobal: true } }));
    expect(report.products.missing).toBe(
      report.categories.reduce((sum, { products }) => sum + products.length, 0)
    );
    const text = formatMissingPictures(report);
    expect(text).toContain(`- Products: ${report.products.missing} of ${report.products.total}`);
    expect(text).toContain('- \\# \\<b\\>None');
    expect(text).not.toContain(`Private ${tag}`);
    expect(text).not.toContain('hidden');
  });

  it('refuses a write in the same transaction', async () => {
    const write = readOnlyTransaction(db, (tx) =>
      tx.product.updateMany({ where: { categoryId }, data: { imageUrl: '/written.png' } })
    );
    await expect(write).rejects.toThrow(/read-only transaction/i);
    expect(await db.product.count({ where: { imageUrl: '/written.png' } })).toBe(0);
  });

  it('fails instead of reporting a part of the catalogue', async () => {
    const partial = {
      $transaction: (work: (tx: unknown) => Promise<unknown>) =>
        work({
          $executeRaw: async () => 0,
          product: { count: async () => 2 },
          productVariant: { count: async () => 0 },
          category: { findMany: async () => [] },
        }),
    } as unknown as PrismaClient;
    await expect(readMissingPictures(partial)).rejects.toBeInstanceOf(IncompleteReadError);
  });

  it('the command prints the report, and on an error only a tag', async () => {
    const command = (DATABASE_URL: string) =>
      run('npx', ['tsx', 'scripts/report-missing-pictures.ts'], {
        env: { ...process.env, DATABASE_URL },
      });
    const { stdout } = await command(url!);
    expect(stdout).toContain(`Фрукты ${tag}`);
    expect(stdout).not.toContain(new URL(url!).host);

    const closed = 'postgresql://secret-user:secret-password@127.0.0.1:1/secret-db';
    const failure = await command(closed).catch((error) => error);
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).toMatch(/^missing-pictures-report failed: [A-Z0-9_]+\n$/);
  }, 30_000);
});
