// @vitest-environment node
import { cleanUp } from '@/test/disposable-cleanup';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import {
  countSpanishNames,
  readSpanishNames,
  type SpanishNamesReport,
} from './spanish-names-report';

// The table comes from the display rule; the command reads a real database. Opt-in part: set
// INTEGRATION_DATABASE_URL to a disposable, migrated database.

const url = process.env.INTEGRATION_DATABASE_URL;
const run = promisify(execFile);

it('counts what a Spanish shopper reads for every kind of row', () => {
  const rows = [
    { name: 'Штука', nameEn: 'Gadget', nameEs: 'Cosa' },
    { name: 'Молоко', nameEn: 'Milk', nameEs: null }, // in the dictionary
    { name: 'Штука', nameEn: 'Gadget', nameEs: ' ' },
    { name: 'Штука', nameEn: '', nameEs: null },
  ];
  expect(countSpanishNames(rows)).toEqual({
    total: 4,
    blank: 3,
    shownInEnglish: 1,
    shownInRussian: 1,
  });
});

describe.skipIf(!url)('the report on PostgreSQL', () => {
  let db: PrismaClient;
  let categoryId: string;
  let userId: string;
  let before: SpanishNamesReport;
  const tag = Math.random().toString(36).slice(2, 10);

  beforeAll(async () => {
    const { PrismaClient } = await import('@prisma/client');
    const { createPrismaPgAdapter } = await import('@/lib/prisma-adapter');
    db = new PrismaClient({ adapter: createPrismaPgAdapter(url) });
    before = await readSpanishNames(db);
    const order = 600000 + Math.floor(Math.random() * 90000);
    categoryId = (
      await db.category.create({
        data: { name: `К ${tag}`, nameEn: `C ${tag}`, emoji: '🧪', order },
      })
    ).id;
    userId = (await db.user.create({ data: { email: `report-${tag}@example.test` } })).id;
    const variants = { create: { name: `в ${tag}`, nameEn: '', emoji: '' } };
    const row = { name: `П ${tag}`, nameEn: `P ${tag}`, emoji: '', categoryId };
    await db.product.create({ data: { ...row, variants } });
    await db.product.create({ data: { ...row, nameEs: 'Cosa' } });
    await db.product.create({ data: { ...row, isGlobal: false, createdById: userId } });
  });
  afterAll(async () => {
    await cleanUp({
      category: () => db?.category.deleteMany({ where: { id: categoryId } }),
      user: () => db?.user.deleteMany({ where: { id: userId } }),
      db: () => db?.$disconnect(),
    });
  });

  it('counts products, variants and categories apart, and private rows by themselves', async () => {
    const after = await readSpanishNames(db);
    const added = (kind: keyof SpanishNamesReport) => {
      const [now, then] = [after[kind], before[kind]];
      return [
        now.total - then.total,
        now.blank - then.blank,
        now.shownInEnglish - then.shownInEnglish,
        now.shownInRussian - then.shownInRussian,
      ];
    };
    expect(added('products')).toEqual([2, 1, 1, 0]);
    expect(added('variants')).toEqual([1, 1, 0, 1]);
    expect(added('categories')).toEqual([1, 1, 1, 0]);
    expect(added('privateProducts')).toEqual([1, 1, 1, 0]);
    expect(added('privateVariants')).toEqual([0, 0, 0, 0]);
  });

  it('the command prints numbers only, and on an error only a tag', async () => {
    const command = (DATABASE_URL: string) =>
      run('npx', ['tsx', 'scripts/report-spanish-names.ts'], {
        env: { ...process.env, DATABASE_URL },
      });
    const { stdout } = await command(url!);
    expect(stdout).toMatch(/\| Shared products \| \d+ \| \d+ \| \d+ \| \d+ \| \d+ \|/);
    expect(stdout).not.toContain(tag);
    expect(stdout).not.toContain(new URL(url!).host);

    const closed = 'postgresql://secret-user:secret-password@127.0.0.1:1/secret-db';
    const failure = await command(closed).catch((error) => error);
    expect(failure.code).toBe(1);
    expect(failure.stdout).toBe('');
    expect(failure.stderr).toMatch(/^spanish-names-report failed: [A-Z0-9_]+\n$/);
  }, 30_000);
});
